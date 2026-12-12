/**
 * cleanup-external/conflict-merge-candidates.ts — 충돌 정리·중복 합치기의 외부 후보 조회·지문 재계산·제출 준비
 * (2026-12-08 단계 F 설계 5.2~5.5, 판정 R60·R61·R67·R71·R80).
 *
 * candidates.ts·proposals.ts 는 이 파일을 분기에서 부르기만 한다. 후보 검출은 memory 층의
 * conflict-merge-candidate-query.ts 가 하고, 여기서는 설정 켜짐·배선 확인, 외부 후보 모양 만들기, 제출 payload 의 서버
 * 칸 채우기와 지금 상태 대조를 맡는다. 서버 정리 회차(F1d)도 제출 준비 두 함수(prepare·finalize)를 그대로 쓴다.
 *
 * 후보 content: { pairKey, left, right, similarity, detectedAt? } — left·right 는 { id, content, createdAt, revision },
 * left 가 id 가 작은 쪽. 응답 shared { instruction } 은 서버 원본 지시문(쌍 하나용 "single" 모양).
 *
 * 제출 payload 는 정리 AI 의 답(conflict_resolve {decision, reason}, memory_merge {survivorId, reason})만 담아도 된다.
 * 쌍 열쇠·두 id 는 후보 열쇠(targetKey)로 채우고, 준 값이 다르면 400. fingerprintGuard 는 지금 revision 으로 채우고,
 * 준 값이 지금과 다르면 409. memory_merge 의 similarity 는 서버가 저장 벡터로 다시 재서 덮어쓴다.
 */
import type { MemoryApiDeps } from "../types.ts";
import type { MemorySettings } from "../../settings/memory-settings-types.ts";
import {
  findConflictResolveCandidates, findDuplicateMergeCandidates, parsePairKey, readPairSides,
  recomputeConflictResolveFingerprint, recomputeDuplicateMergeFingerprint, storedPairSimilarity,
  type ConflictResolveCandidate, type DuplicateMergeCandidate, type PairSide,
} from "../../memory/cleanup-deep-pass/conflict-merge-candidate-query.ts";
import { buildConflictResolveInstruction, buildDuplicateMergeInstruction } from "../../memory/cleanup-deep-pass/conflict-merge-prompt.ts";
import { conflictMergeBlockSync } from "../../memory/conflict-band.ts";
import { describeConflictJudgeOff, type ConflictJudgeOffNotice } from "../../memory/conflict-judge-off.ts";
import { isSameProjectSync } from "../../memory/same-project.ts";
import { CleanupExternalDisabledError } from "./external-common.ts";
import type { ExternalCandidate, ExternalCandidateList } from "./external-candidate.ts";
import { CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND } from "./conflict-merge-payload.ts";
import { externalStageContractOf } from "./stage-map.ts";

/** 충돌 정리·중복 합치기 외부 단계 이름. */
export type ConflictMergeExternalStage = "conflictResolve" | "duplicateMerge";

export function isConflictMergeExternalStage(stage: string): stage is ConflictMergeExternalStage {
  return stage === "conflictResolve" || stage === "duplicateMerge";
}

/** 설정 경로 이름(오류 문구가 키를 그대로 말한다). */
const SETTING_KEY: Record<ConflictMergeExternalStage, string> = {
  conflictResolve: "cleanupDeepPass.conflictResolve.enabled",
  duplicateMerge: "cleanupDeepPass.duplicateMerge.enabled",
};

function settingsOf(deps: MemoryApiDeps, stage: ConflictMergeExternalStage): MemorySettings {
  if (!deps.getSettings) {
    throw new CleanupExternalDisabledError(`정리 후보 조회 비활성 — getSettings 미주입 (${stage} 는 ${SETTING_KEY[stage]} 와 extractor.aiRecords.decompose 를 읽는다)`);
  }
  return deps.getSettings();
}

/** 단계가 켜져 있는지 본다. 꺼져 있으면 키를 말하는 DisabledError(라우트 503 / MCP DISABLED). */
function assertStageEnabled(settings: MemorySettings, stage: ConflictMergeExternalStage): void {
  if (!settings.cleanupDeepPass[stage].enabled) {
    throw new CleanupExternalDisabledError(`정리 후보 조회 비활성 — ${SETTING_KEY[stage]}=false`);
  }
}

function sideContent(side: PairSide): Record<string, unknown> {
  return { id: side.id, content: side.content, createdAt: side.createdAt, revision: side.revision };
}

function toExternal(candidate: ConflictResolveCandidate | DuplicateMergeCandidate, extra: Record<string, unknown>): ExternalCandidate {
  return {
    targetKey: candidate.targetKey,
    inputFingerprint: candidate.inputFingerprint,
    stageVersion: candidate.stageVersion,
    content: {
      pairKey: candidate.pairKey, left: sideContent(candidate.left), right: sideContent(candidate.right),
      similarity: candidate.similarity, ...extra,
    },
  };
}

/**
 * 판정 AI 꺼짐 알림(R110) — 판정기가 꺼져 있으면 사유·꺼진 설정 키·대기 건수를 싣는다. 대기열(conflictScan)이 배선되지 않은
 * 조립(시험·평가)은 판정기 상태를 알 수 없어 알림을 싣지 않는다(운영 조립 server.ts 는 늘 배선한다 — 그때 저장 응답이
 * "conflict scan queue not wired" 로 따로 알린다).
 */
function judgeOffNotice(
  deps: MemoryApiDeps, settings: MemorySettings, stage: ConflictMergeExternalStage, pendingPairs?: number,
): ConflictJudgeOffNotice | null {
  if (deps.conflictScan === undefined) return null;
  return describeConflictJudgeOff(deps.store.getRawDb(), {
    scope: stage, state: deps.conflictScan.judgeState(), aiRecordsDecompose: settings.extractor.aiRecords.decompose,
    ...(pendingPairs === undefined ? {} : { pendingPairs }),
  });
}

/** 충돌 정리·중복 합치기 외부 후보(candidates.ts listExternalCandidates 의 분기). */
export async function listConflictMergeCandidates(
  deps: MemoryApiDeps,
  stage: ConflictMergeExternalStage,
  limit: number,
): Promise<ExternalCandidateList> {
  const settings = settingsOf(deps, stage);
  assertStageEnabled(settings, stage);
  const stageVersion = externalStageContractOf(stage)!.stageVersion;
  if (stage === "conflictResolve") {
    const rows = findConflictResolveCandidates({ store: deps.store, stageVersion, limit, proposalKind: CONFLICT_RESOLVE_KIND });
    const candidates = rows.map((row) => toExternal(row, { detectedAt: row.detectedAt }));
    const notice = judgeOffNotice(deps, settings, stage);
    return {
      stage, stageVersion, count: candidates.length, candidates, shared: { instruction: buildConflictResolveInstruction("single") },
      ...(notice === null ? {} : { conflictJudgeOff: notice }),
    };
  }
  if (!deps.conflictBand) {
    throw new CleanupExternalDisabledError("정리 후보 조회 비활성 — conflictBand 미주입 (duplicateMerge 는 search.conflictSameMax 를 푼 mergeSim 을 쓴다)");
  }
  const { candidates: rows, stats } = await findDuplicateMergeCandidates({
    store: deps.store, stageVersion, limit, mergeSim: deps.conflictBand.mergeSim, proposalKind: MEMORY_MERGE_KIND,
    aiRecordsDecompose: settings.extractor.aiRecords.decompose,
  });
  const candidates = rows.map((row) => toExternal(row, {}));
  const notice = judgeOffNotice(deps, settings, stage, stats.scanPendingPairs);
  return {
    stage, stageVersion, count: candidates.length, candidates, shared: { instruction: buildDuplicateMergeInstruction("single") },
    ...(notice === null ? {} : { conflictJudgeOff: notice }),
  };
}

/** 지금 지문(candidates.ts recomputeExternalFingerprint 의 분기). 대상이 사라졌거나 후보 조건을 벗어났으면 null(→ 404). */
export function recomputeConflictMergeFingerprint(deps: MemoryApiDeps, stage: ConflictMergeExternalStage, targetKey: string): string | null {
  return stage === "conflictResolve"
    ? recomputeConflictResolveFingerprint(deps.store, targetKey)
    : recomputeDuplicateMergeFingerprint(deps.store, targetKey);
}

export type ConflictMergeSubmitCheck =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; httpStatus: 400 | 404 | 409; message: string };

function badRequest(message: string): ConflictMergeSubmitCheck {
  return { ok: false, httpStatus: 400, message };
}

/**
 * 제출 payload 의 서버 칸을 채운다(proposals.ts 5단 앞). 쌍 열쇠·id 를 후보 열쇠로 채우고 준 값이 다르면 400,
 * fingerprintGuard 는 지금 revision 으로 채운다(준 값은 finalize 가 지금 값과 대조한다). memory_merge 는 survivorId 가 쌍의
 * 한쪽인지 보고 mergedId 를 다른 쪽으로 채우며, similarity 를 저장 벡터로 다시 잰다. 구조 검사는 호출부가 이어서 한다.
 */
export async function prepareConflictMergeSubmission(
  deps: MemoryApiDeps,
  kind: string,
  payload: unknown,
  targetKey: string,
): Promise<ConflictMergeSubmitCheck> {
  const ids = parsePairKey(targetKey);
  if (ids === null) return badRequest(`candidate.targetKey '${targetKey}' 는 쌍 열쇠('작은id:큰id')가 아님`);
  const raw = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  if (raw === null) return badRequest(`${kind} payload 는 객체여야 함`);
  const pl: Record<string, unknown> = { ...raw };
  if (pl.pairKey !== undefined && pl.pairKey !== targetKey) {
    return badRequest(`payload↔candidate 불일치 — ${kind} payload.pairKey 가 candidate.targetKey(${targetKey}) 와 어긋남`);
  }
  pl.pairKey = targetKey;
  const sides = readPairSides(deps.store, targetKey);
  if (sides === null) return { ok: false, httpStatus: 404, message: `대상 부재 — targetKey '${targetKey}' 가 가리키는 기억 없음` };
  const clientGuard = pl.fingerprintGuard;

  if (kind === CONFLICT_RESOLVE_KIND) {
    for (const [field, expected] of [["leftId", ids[0]], ["rightId", ids[1]]] as const) {
      if (pl[field] !== undefined && pl[field] !== expected) {
        return badRequest(`payload↔candidate 불일치 — conflict_resolve payload.${field} 는 ${expected} 여야 함 (candidate.targetKey ${targetKey})`);
      }
      pl[field] = expected;
    }
    pl.fingerprintGuard = { leftRevision: sides.left.revision, rightRevision: sides.right.revision };
  } else {
    const survivorId = pl.survivorId;
    if (survivorId !== ids[0] && survivorId !== ids[1]) {
      return badRequest(`payload↔candidate 불일치 — memory_merge payload.survivorId 는 ${ids[0]} 또는 ${ids[1]} 여야 함`);
    }
    const mergedId = survivorId === ids[0] ? ids[1] : ids[0];
    if (pl.mergedId !== undefined && pl.mergedId !== mergedId) {
      return badRequest(`payload↔candidate 불일치 — memory_merge payload.mergedId 는 ${mergedId} 여야 함`);
    }
    pl.mergedId = mergedId;
    const survivor = survivorId === sides.left.id ? sides.left : sides.right;
    const merged = survivorId === sides.left.id ? sides.right : sides.left;
    pl.fingerprintGuard = { survivorRevision: survivor.revision, mergedRevision: merged.revision };
    pl.similarity = await storedPairSimilarity(deps.store, ids[0], ids[1]);
  }
  if (clientGuard !== undefined && JSON.stringify(normalizedGuard(clientGuard)) !== JSON.stringify(pl.fingerprintGuard)) {
    return {
      ok: false, httpStatus: 409,
      message: `fingerprintGuard 불일치 — 제출한 revision ${JSON.stringify(clientGuard)} 이 지금 값 ${JSON.stringify(pl.fingerprintGuard)} 과 다름. 후보를 다시 조회할 것`,
    };
  }
  return { ok: true, payload: pl };
}

/** 대조용 — 클라이언트가 칸 순서를 달리 보내도 같은 값이면 같게 본다. */
function normalizedGuard(guard: unknown): unknown {
  if (guard === null || typeof guard !== "object" || Array.isArray(guard)) return guard;
  const g = guard as Record<string, unknown>;
  return "leftRevision" in g || "rightRevision" in g
    ? { leftRevision: g.leftRevision, rightRevision: g.rightRevision }
    : { survivorRevision: g.survivorRevision, mergedRevision: g.mergedRevision };
}

/**
 * 지문 대조(7~9단) 뒤 마지막 확인(proposals.ts 10단). 두 기억이 같은 프로젝트인지, memory_merge 는 두 계보 사이에 열린
 * 충돌이나 판정 대기가 새로 생기지 않았는지 본다(R80). 걸리면 409 — 같은 후보를 지금 제안으로 넣지 않는다.
 */
export function finalizeConflictMergeSubmission(
  deps: MemoryApiDeps,
  kind: string,
  payload: Record<string, unknown>,
): ConflictMergeSubmitCheck {
  const sides = readPairSides(deps.store, String(payload.pairKey));
  if (sides === null) return { ok: false, httpStatus: 404, message: `대상 부재 — pairKey '${String(payload.pairKey)}' 가 가리키는 기억 없음` };
  if (!isSameProjectSync(deps.store, sides.left.projectId, sides.right.projectId)) {
    return { ok: false, httpStatus: 409, message: `두 기억(${sides.left.id}, ${sides.right.id})의 프로젝트가 달라 ${kind} 제안을 넣을 수 없음` };
  }
  if (kind === MEMORY_MERGE_KIND) {
    if (!deps.getSettings) {
      throw new CleanupExternalDisabledError("중복 합치기 제출 비활성 — getSettings 미주입 (판정 대기 확인이 extractor.aiRecords.decompose 를 읽는다)");
    }
    const block = conflictMergeBlockSync(deps.store.getRawDb(), sides.left.id, sides.right.id, {
      aiRecordsDecompose: deps.getSettings().extractor.aiRecords.decompose,
    });
    if (block.blocked) {
      return {
        ok: false, httpStatus: 409,
        message: `중복 합치기 보류 — ${block.reason === "open_conflict" ? "두 계보 사이에 열린 충돌" : "충돌 판정 대기"} (기억 ${block.nodeIds.join(", ")})`,
      };
    }
  }
  return { ok: true, payload };
}
