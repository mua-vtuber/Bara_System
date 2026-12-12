/**
 * conflict-merge-cycle.ts — 서버 자체 정리 회차의 충돌 정리·중복 합치기 단계(2026-12-08 단계 F 설계 6.2, 판정 R61·R98).
 *
 * 흐름: F1b 후보 조회(conflict-merge-candidate-query.ts) → 묶음(batchSize, 그 안에서 호출당 입력 상한 microbatch)
 * → CleanupLlmExecutor 호출(지시문 conflict-merge-prompt.ts 의 batch 모양) → 쌍마다 답을 주입받은 제출 함수로 넘긴다.
 *
 * 제출 함수(ConflictMergeCycleSink.submit)는 server-internal 이 외부 제출과 같은 함수(submitExternalProposal)로 구현해
 * 부팅 배선이 넘긴다 — 이 층(memory/)은 server-internal 을 가져오지 못하고, 서버 칸 채우기·구조 검사·지금 상태 대조·
 * "제안 + 원장 completed 한 트랜잭션" 규칙은 한 벌로 남아야 하기 때문이다(판정 R98 방법 가).
 *
 * 원장 규칙(설계 공통 원칙 6): 제안이 들어간 쌍은 제출 함수가 원장 completed 를 남긴다. 판단하지 않아 답에서 뺀 쌍은
 * completed_noop. 답이 검사를 통과하지 못하면(400) 결정적 실패로 attempt 를 올리고 상한이면 terminal. 그 사이 대상이
 * 바뀌었거나 다른 제출이 먼저 끝냈으면(404·409) 원장에 쓰지 않는다 — 다음 회차가 새 지문으로 다시 본다. 일시 오류는
 * retryable, 설정 결함은 회차 전체 중단(CleanupConfigError), 예산 도달은 남은 묶음을 이월한다.
 *
 * 이 단계는 제안만 넣는다. 기억 행·엣지를 바꾸는 길이 없다(적용은 대시보드 승인뿐, 설계 4.2·판정 R61 가).
 */
import type { SqliteMemoryStore } from "../../db/store.ts";
import type { EventPublisher } from "../events/event-contract.ts";
import { describeConflictJudgeOff, type ConflictJudgeOffNotice, type ConflictJudgeState } from "../conflict-judge-off.ts";
import { CLEANUP_PROPOSALS_READY_EVENT } from "../person-link-infer-cycle.ts";
import type { CleanupLlmExecutor } from "./cleanup-llm-executor.ts";
import {
  CONFLICT_RESOLVE_LEDGER_STAGE, MEMORY_MERGE_LEDGER_STAGE, findConflictResolveCandidates, findDuplicateMergeCandidates,
  type ConflictResolveCandidate, type DuplicateMergeCandidate, type PairSide,
} from "./conflict-merge-candidate-query.ts";
import { buildConflictResolveInstruction, buildDuplicateMergeInstruction } from "./conflict-merge-prompt.ts";
import type { StageCycleRecord } from "./cycle-budget.ts";
import { estimateTextTokens, splitIntoMicrobatches } from "./input-estimate.ts";
import { extractLlmJson } from "./llm-json-response.ts";
import { redactSecrets } from "./redact-secrets.ts";
import {
  CLEANUP_STAGE_TEMPERATURE, cleanupStageLlmLimitsOf, cleanupStageMaxItemsPerCall, cleanupStageMaxOutputTokensFor,
  type CleanupStageLlmKey,
} from "./stage-constants.ts";
import { CleanupConfigError, runOutcomeToNonOk, type StageInferResult } from "./stage-execution.ts";
import type { CleanupStage } from "./stage-fingerprint.ts";
import {
  getStageResult, recordStageDeterministicFailure, recordStageRetryable, recordStageSuccess, recordStageTerminal,
} from "./stage-results-ledger.ts";
import { DEFAULT_RETRY_REAPPEAR_DELAY_MS, nextRetryAt } from "./stage-retry.ts";

/** 이 파일이 맡는 두 회차 단계(CycleStage 의 부분집합, 설계 5.1 — 외부 단계 이름과 같다). */
export type ConflictMergeCycleStage = "conflictResolve" | "duplicateMerge";

/** run 집계 실패 사유를 남기는 최대 개수(항목 등록 단계와 같은 크기 감각 — 이 단계 전용 상수). */
const CONFLICT_MERGE_FAILURE_REASONS_KEPT = 10;

/** 제출 함수에 넘기는 쌍 하나(후보 열쇠 + 정리 AI 답). */
export interface ConflictMergeSubmitInput {
  stage: ConflictMergeCycleStage;
  candidate: { targetKey: string; inputFingerprint: string; stageVersion: number };
  /** 정리 AI 답 원소 하나(pairKey 포함) — 서버 칸은 제출 함수가 채운다. */
  answer: Record<string, unknown>;
}

/** 제출 결과 — 외부 제출(submitExternalProposal)의 결과 모양 중 이 단계가 쓰는 칸. */
export type ConflictMergeSubmitResult =
  | { ok: true; proposalId: string | null }
  | { ok: false; httpStatus: 400 | 404 | 409 | 503; message: string };

/**
 * 부팅 배선이 server-internal 에서 만들어 넘기는 묶음(판정 R98 — RunCycleDeps 필수 칸). 제안 종류 이름의 단일 출처가
 * server-internal 이라 kinds 도 함께 받는다. mergeSim 은 서버 조립이 푼 중복 합치기 하한(resolveConflictBand, R67 M2).
 */
export interface ConflictMergeCycleSink {
  submit(input: ConflictMergeSubmitInput): Promise<ConflictMergeSubmitResult>;
  kinds: Record<ConflictMergeCycleStage, string>;
  mergeSim: number;
  /** 설정 extractor.aiRecords.decompose 의 지금 값(판정 대기 판정에 쓴다). */
  aiRecordsDecompose(): boolean;
  /**
   * 저장 뒤 충돌 판정기 상태(ConflictScanQueue.judgeState) — 꺼져 있으면 회차 집계에 판정 AI 꺼짐 알림을 싣는다(R110).
   * 대기열이 배선되지 않은 조립이면 null(상태를 알 수 없어 알림을 싣지 않는다).
   */
  conflictJudge(): ConflictJudgeState | null;
}

/** 두 단계 설정(settings.cleanupDeepPass.conflictResolve·duplicateMerge 중 회차가 읽는 칸). */
export interface ConflictMergeStageConfig { batchSize: number }

type PairCandidate = ConflictResolveCandidate | DuplicateMergeCandidate;

interface StageSpec {
  llmKey: CleanupStageLlmKey;
  ledgerStage: CleanupStage;
  instruction: string;
}

function specOf(stage: ConflictMergeCycleStage): StageSpec {
  return stage === "conflictResolve"
    ? { llmKey: "conflict_resolve", ledgerStage: CONFLICT_RESOLVE_LEDGER_STAGE, instruction: buildConflictResolveInstruction("batch") }
    : { llmKey: "memory_merge", ledgerStage: MEMORY_MERGE_LEDGER_STAGE, instruction: buildDuplicateMergeInstruction("batch") };
}

function assertBatchSize(stage: ConflictMergeCycleStage, batchSize: number): void {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`${stage} 회차: cleanupDeepPass.${stage}.batchSize 는 1 이상의 정수여야 함 (받은 값: ${batchSize})`);
  }
}

function sideLine(side: PairSide): Record<string, unknown> {
  return { id: side.id, content: side.content, createdAt: side.createdAt };
}

/** 쌍 하나를 사용자 메시지 한 줄로(토큰 추정과 실제 호출이 같은 글을 쓴다). */
function renderPairLine(c: PairCandidate): string {
  return JSON.stringify({ pairKey: c.pairKey, left: sideLine(c.left), right: sideLine(c.right) });
}

const USER_HEADER = "pairs:\n";

function fixedOverheadTokens(spec: StageSpec): number {
  return estimateTextTokens(spec.instruction) + estimateTextTokens(USER_HEADER);
}

/** 후보를 호출 단위로 나눈다 — batchSize 개씩, 그 안에서 호출당 입력 상한·출력 한도 상한 microbatch. 회차와 dryRun 이 같이 쓴다. */
export function planConflictMergeBatches<T extends PairCandidate>(
  stage: ConflictMergeCycleStage,
  rows: readonly T[],
  opts: { batchSize: number; perCallInputCap: number },
): { batches: T[][]; oversized: T[]; fixedOverheadTokens: number } {
  assertBatchSize(stage, opts.batchSize);
  const spec = specOf(stage);
  const overhead = fixedOverheadTokens(spec);
  const plan = { batches: [] as T[][], oversized: [] as T[], fixedOverheadTokens: overhead };
  for (let i = 0; i < rows.length; i += opts.batchSize) {
    const { batches, oversized } = splitIntoMicrobatches(rows.slice(i, i + opts.batchSize), {
      fixedOverheadTokens: overhead,
      perCallCap: opts.perCallInputCap,
      tokensOf: (c) => estimateTextTokens(renderPairLine(c)),
      maxItemsPerBatch: cleanupStageMaxItemsPerCall(spec.llmKey),
    });
    plan.batches.push(...batches);
    plan.oversized.push(...oversized);
  }
  return plan;
}

/** 묶음 답 파싱 — JSON 배열, 원소마다 pairKey(문자열). 나머지 칸 검사는 제출 함수가 한다. */
export function parseConflictMergeBatchResponse(raw: string): Array<Record<string, unknown>> {
  const parsed = extractLlmJson(raw, "array");
  if (!Array.isArray(parsed)) throw new Error("LLM 응답이 배열이 아님");
  return parsed.map((item, i) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new Error(`응답 [${i}] 가 객체가 아님`);
    const o = item as Record<string, unknown>;
    if (typeof o.pairKey !== "string") throw new Error(`응답 [${i}] 의 pairKey 가 문자열이 아님`);
    return o;
  });
}

type InferFn = (pairs: readonly PairCandidate[]) => Promise<StageInferResult<Array<Record<string, unknown>>>>;

function createInferFn(executor: CleanupLlmExecutor, spec: StageSpec): InferFn {
  return async (pairs) => {
    const outcome = await executor.run({
      messages: [
        { role: "system", content: spec.instruction },
        { role: "user", content: `${USER_HEADER}${pairs.map(renderPairLine).join("\n")}` },
      ],
      maxOutputTokens: cleanupStageMaxOutputTokensFor(spec.llmKey, pairs.length),
      maxOutputTokensCap: cleanupStageLlmLimitsOf(spec.llmKey).maxOutputTokensCap,
      temperature: CLEANUP_STAGE_TEMPERATURE,
    });
    if (outcome.kind !== "ok") return runOutcomeToNonOk(outcome);
    try {
      return { kind: "ok", parsed: parseConflictMergeBatchResponse(outcome.text) };
    } catch (e) {
      return { kind: "deterministic", reason: `${spec.llmKey} 응답 파싱 실패: ${e instanceof Error ? e.message : String(e)}` };
    }
  };
}

/**
 * readOnly: dryRun 이면 true — 중복 합치기 훑기 표시(memory_merge_scan)를 쓰지 않는다(판정 R100).
 * scanPendingPairs: 중복 합치기만 — 이번 조회에서 충돌 판정 대기로 뺀 쌍 수(충돌 정리는 null).
 */
async function collectCandidates(
  stage: ConflictMergeCycleStage, store: SqliteMemoryStore, sink: ConflictMergeCycleSink, limit: number, readOnly: boolean,
): Promise<{ rows: PairCandidate[]; scanPendingPairs: number | null }> {
  const stageVersion = cleanupStageLlmLimitsOf(specOf(stage).llmKey).stageVersion;
  if (stage === "conflictResolve") {
    return { rows: findConflictResolveCandidates({ store, stageVersion, limit, proposalKind: sink.kinds.conflictResolve }), scanPendingPairs: null };
  }
  const { candidates, stats } = await findDuplicateMergeCandidates({
    store, stageVersion, limit, mergeSim: sink.mergeSim, proposalKind: sink.kinds.duplicateMerge,
    aiRecordsDecompose: sink.aiRecordsDecompose(), readOnly,
  });
  return { rows: candidates, scanPendingPairs: stats.scanPendingPairs };
}

/** 판정기가 꺼져 있으면 회차 집계에 실을 알림(R110), 켜져 있거나 대기열이 배선되지 않았으면 null. */
function judgeOffNoticeOf(
  stage: ConflictMergeCycleStage, store: SqliteMemoryStore, sink: ConflictMergeCycleSink, scanPendingPairs: number | null,
): ConflictJudgeOffNotice | null {
  const state = sink.conflictJudge();
  if (state === null) return null;
  return describeConflictJudgeOff(store.getRawDb(), {
    scope: stage, state, aiRecordsDecompose: sink.aiRecordsDecompose(),
    ...(scanPendingPairs === null ? {} : { pendingPairs: scanPendingPairs }),
  });
}

export interface ConflictMergeStageArgs {
  stage: ConflictMergeCycleStage;
  store: SqliteMemoryStore;
  executor: CleanupLlmExecutor;
  eventBus: EventPublisher;
  sink: ConflictMergeCycleSink;
  config: ConflictMergeStageConfig;
  maxAttemptsPerTarget: number;
  perCallInputCap: number;
  logPrefix?: string;
}

/** 한 단계 회차를 돌리고 run 집계 한 줄을 돌려준다. 후보 수 상한은 batchSize(다른 단계와 같은 뜻 — 한 회차에 다룰 대상 수). */
async function runConflictMergeStage(args: ConflictMergeStageArgs): Promise<StageCycleRecord> {
  const { stage, store, sink } = args;
  const logPrefix = args.logPrefix ?? `[${stage}]`;
  const spec = specOf(stage);
  const db = store.getRawDb();
  const record: StageCycleRecord = {
    stage, processed: 0, completed: 0, completedNoop: 0, failures: 0, terminal: 0, proposed: 0, alreadyProcessed: 0, failureReasons: [],
  };
  const reasons = record.failureReasons!;
  const reason = (text: string): void => {
    if (reasons.length < CONFLICT_MERGE_FAILURE_REASONS_KEPT) reasons.push(redactSecrets(text));
  };
  assertBatchSize(stage, args.config.batchSize);
  const { rows, scanPendingPairs } = await collectCandidates(stage, store, sink, args.config.batchSize, false);
  record.processed = rows.length;
  const judgeOff = judgeOffNoticeOf(stage, store, sink, scanPendingPairs);
  if (judgeOff !== null) {
    record.conflictJudgeOff = judgeOff;
    console.log(`${logPrefix} ${judgeOff.message}`);
  }
  if (rows.length === 0) return record;

  const keyOf = (c: PairCandidate) => ({
    stage: spec.ledgerStage, targetKey: c.targetKey, inputFingerprint: c.inputFingerprint, stageVersion: c.stageVersion,
  });
  const failDeterministic = (c: PairCandidate, why: string): void => {
    const r = recordStageDeterministicFailure(db, { ...keyOf(c), maxAttemptsPerTarget: args.maxAttemptsPerTarget, lastError: why });
    record.failures += 1;
    if (r.status === "terminal_failure") record.terminal += 1;
    reason(`쌍 ${c.pairKey}: ${why}${r.status === "terminal_failure" ? ` — ${r.attemptCount}번 실패해 처리 불가로 확정` : ""}`);
  };

  const plan = planConflictMergeBatches(stage, rows, { batchSize: args.config.batchSize, perCallInputCap: args.perCallInputCap });
  for (const c of plan.oversized) {
    recordStageTerminal(db, { ...keyOf(c), lastError: `input_over_cap — 쌍 하나와 지시문이 호출당 상한(${args.perCallInputCap}) 초과` });
    record.failures += 1;
    record.terminal += 1;
    reason(`쌍 ${c.pairKey}: 너무 길어 처리 불가(input_over_cap)`);
  }

  const infer = createInferFn(args.executor, spec);
  for (const batch of plan.batches) {
    const res = await infer(batch);
    if (res.kind === "config") throw new CleanupConfigError(res.reason);
    if (res.kind === "budget") {
      console.log(`${logPrefix} 예산 도달(${res.dimension}: ${res.detail}) — 남은 ${stage} 묶음 이월.`);
      break;
    }
    if (res.kind === "transient") {
      const retryAt = nextRetryAt(res.retryAfterMs, DEFAULT_RETRY_REAPPEAR_DELAY_MS);
      for (const c of batch) recordStageRetryable(db, { ...keyOf(c), nextRetryAt: retryAt, lastError: res.reason });
      record.failures += batch.length;
      reason(`일시 오류로 쌍 ${batch.length}개를 다음 정리로 미룸: ${res.reason}`);
      continue;
    }
    if (res.kind === "deterministic") {
      for (const c of batch) failDeterministic(c, res.reason);
      continue;
    }

    const byKey = new Map(batch.map((c) => [c.pairKey, c]));
    const answers = new Map<string, Array<Record<string, unknown>>>();
    for (const answer of res.parsed) {
      const key = answer.pairKey as string;
      if (!byKey.has(key)) {
        console.warn(`${logPrefix} 보내지 않은 쌍 열쇠(${key})로 온 답을 버림.`);
        reason(`보내지 않은 쌍 열쇠(${key})로 온 답을 버림`);
        continue;
      }
      answers.set(key, [...(answers.get(key) ?? []), answer]);
    }
    for (const c of batch) {
      const got = answers.get(c.pairKey) ?? [];
      if (got.length > 1) {
        // 같은 쌍에 답이 둘 이상 = 형식 오류. 어느 답을 믿을지 고르지 않는다.
        failDeterministic(c, `응답에 같은 쌍의 답이 ${got.length}개(형식 오류)`);
        continue;
      }
      if (got.length === 0) {
        // 판단하지 않아 뺀 쌍 = 무산출. 그 사이 다른 제출이 같은 지문으로 끝냈으면 그 기록을 덮지 않는다.
        const row = getStageResult(db, spec.ledgerStage, c.targetKey);
        if (row !== null && row.status === "completed" && row.inputFingerprint === c.inputFingerprint && row.stageVersion === c.stageVersion) {
          record.alreadyProcessed! += 1;
          continue;
        }
        recordStageSuccess(db, { ...keyOf(c), noop: true });
        record.completedNoop += 1;
        continue;
      }
      const out = await sink.submit({
        stage, candidate: { targetKey: c.targetKey, inputFingerprint: c.inputFingerprint, stageVersion: c.stageVersion }, answer: got[0]!,
      });
      if (out.ok) {
        record.completed += 1;
        if (out.proposalId !== null) record.proposed! += 1;
        continue;
      }
      if (out.httpStatus === 503) {
        throw new Error(`${stage} 회차: 제안 넣기 배선 결함 — ${out.message}`);
      }
      if (out.httpStatus === 400) {
        failDeterministic(c, `답이 제출 검사를 통과하지 못함: ${out.message}`);
        continue;
      }
      // 404·409 — 그 사이 대상이 바뀌었거나 다른 제출이 먼저 끝냈다. 원장에 쓰지 않아 다음 회차가 새 지문으로 다시 본다.
      record.alreadyProcessed! += 1;
      console.log(`${logPrefix} 쌍 ${c.pairKey} 제안 넣지 않음(${out.httpStatus}): ${out.message}`);
    }
  }

  if (record.proposed! > 0) {
    args.eventBus.emit(CLEANUP_PROPOSALS_READY_EVENT, { count: record.proposed, kind: sink.kinds[stage] });
  }
  console.log(
    `${logPrefix} cycle: 후보 ${record.processed} → 제안 +${record.proposed}, 무산출 ${record.completedNoop}, 실패 ${record.failures}, 처리 불가 ${record.terminal}, 건너뜀 ${record.alreadyProcessed}`,
  );
  return record;
}

/** 충돌 정리 단계(설계 6.2). */
export function runConflictResolveStage(args: Omit<ConflictMergeStageArgs, "stage">): Promise<StageCycleRecord> {
  return runConflictMergeStage({ ...args, stage: "conflictResolve" });
}

/** 중복 합치기 단계(설계 6.2). */
export function runDuplicateMergeStage(args: Omit<ConflictMergeStageArgs, "stage">): Promise<StageCycleRecord> {
  return runConflictMergeStage({ ...args, stage: "duplicateMerge" });
}

/**
 * dryRun — 후보 수와 추정 입력 토큰만 센다(LLM 호출 0). 회차와 같은 나누기로 호출 수 × 지시문 몫 + 쌍 몫을 잰다.
 * 중복 합치기 후보 조회는 읽기 전용으로 부른다 — dryRun 은 훑기 표시(memory_merge_scan)를 포함해 DB 에 아무것도 쓰지 않는다(판정 R100).
 */
export async function detectConflictMergeDryRun(args: {
  stage: ConflictMergeCycleStage; store: SqliteMemoryStore; sink: ConflictMergeCycleSink; config: ConflictMergeStageConfig;
  perCallInputCap: number;
}): Promise<{ candidatesFound: number; estimatedInputTokens: number }> {
  assertBatchSize(args.stage, args.config.batchSize);
  const { rows } = await collectCandidates(args.stage, args.store, args.sink, args.config.batchSize, true);
  const plan = planConflictMergeBatches(args.stage, rows, { batchSize: args.config.batchSize, perCallInputCap: args.perCallInputCap });
  let tokens = plan.batches.length * plan.fixedOverheadTokens;
  for (const batch of plan.batches) for (const c of batch) tokens += estimateTextTokens(renderPairLine(c));
  return { candidatesFound: rows.length, estimatedInputTokens: tokens };
}
