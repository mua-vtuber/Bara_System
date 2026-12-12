/**
 * memory/conflict-band.ts — 충돌 1차 거름 하한과 중복 합치기 하한의 단일 출처, 그리고 합치기와 충돌의 겹침 판정
 * (2026-12-08 단계 F 설계 4.5·4.2·5.4, 판정 R67 M2·R80·R97).
 *
 * resolveConflictBand 는 설정 칸과 모델별 맵(factory conflictThresholdsOf 가 푼 값)만 읽는다 — 모델 맵을 여기서 직접
 * 읽지 않고, 숫자 리터럴도 두지 않는다. 충돌 판정(ConflictChecker)에는 checkMin 만 넘긴다(R80 뒤 상한 없음).
 * mergeSim 은 정리 의존성(MemoryApiDeps.conflictBand)으로 넘어가 중복 합치기 후보(F1b)가 쓴다.
 *
 * 겹침 판정(conflictMergeBlockSync)은 같은 쌍이 충돌 정리와 중복 합치기 두 종류로 동시에 처리되지 않게 한다:
 * 두 원본의 살아 있는 계보 사이에 열린 contradicts 가 있거나, 그 계보 가운데 C 의 충돌 검사 대상인데 아직 판정이
 * 끝나지 않은 노드가 있으면 막는다. 판정 대기 조건은 C 의 두 함수(conflictScanTargetVerdictInDb, isConflictScanSettled)를
 * 그대로 묶어 쓴다 — 조건을 여기 다시 적지 않는다. 중복 합치기 승인 직전 재확인(F1c)과 후보 거르기(F1b)가 같은 함수를 쓴다.
 */
import type { Database } from "bun:sqlite";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import { rowToNode } from "../db/store-internal/helpers.ts";
import { inIdBatches, sqlPlaceholders } from "../db/store-internal/id-batches.ts";
import { conflictScanTargetVerdictInDb, isConflictScanSettled, listUnsettledConflictScanCandidateIds } from "./conflict-scan-targets.ts";
import { aiAuthoredNodeIds } from "./conflict-sentence-vectors.ts";
import { originWholeLineageSync } from "./extractor-internal/origin-lineage.ts";
import { isOpenConflictParty } from "./open-conflicts.ts";
import { getMemoryVisibilitySnapshot } from "./shared-memory-read.ts";

/** 설정 칸 값이 음수(미지정 sentinel)면 모델값, 0 이상이면 사용자값(baselineVectorCosine 과 같은 규칙). */
export function resolveModelSentinel(settingValue: number, modelDefault: number): number {
  return settingValue >= 0 ? settingValue : modelDefault;
}

export interface ConflictBand {
  /** 충돌 1차 거름 하한 — search.conflictCheckMin 을 모델 conflictLow 로 푼 값. */
  checkMin: number;
  /** 중복 합치기 하한 — search.conflictSameMax 를 모델 conflictHigh 로 푼 값. */
  mergeSim: number;
}

export function resolveConflictBand(
  search: { conflictCheckMin: number; conflictSameMax: number },
  modelThresholds: { conflictLow: number; conflictHigh: number },
): ConflictBand {
  return {
    checkMin: resolveModelSentinel(search.conflictCheckMin, modelThresholds.conflictLow),
    mergeSim: resolveModelSentinel(search.conflictSameMax, modelThresholds.conflictHigh),
  };
}

export interface ConflictScanPendingContext {
  /** 설정 extractor.aiRecords.decompose 의 지금 값. */
  aiRecordsDecompose: boolean;
}

/**
 * ids 가운데 C 의 저장 뒤 충돌 검사 대상이면서 아직 판정이 끝나지 않은 노드(판정 대기). 표지가 ai_blocked(외부
 * 공급자에서 AI 기록 판정 꺼짐 — 판정이 오지 않는다)인 노드는 끝난 것으로 본다(설계 5.4-2, aiRecordsJudging:false).
 * 없는 id 는 건너뛴다.
 */
export function conflictScanPendingIdsSync(db: Database, ids: readonly number[], ctx: ConflictScanPendingContext): Set<number> {
  const pending = new Set<number>();
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return pending;
  const aiIds = aiAuthoredNodeIds(db, wanted);
  const visibility = getMemoryVisibilitySnapshot(db);
  for (const batch of inIdBatches(wanted)) {
    // dynamic SQL: placeholder count varies, keep prepare()
    const rows = db.prepare(`SELECT * FROM knowledge_nodes WHERE id IN (${sqlPlaceholders(batch.length)})`).all(...batch) as KnowledgeNodeRow[];
    for (const row of rows) {
      const node = rowToNode(row);
      const verdict = conflictScanTargetVerdictInDb(db, node, {
        aiAuthored: aiIds.has(node.id), aiRecordsDecompose: ctx.aiRecordsDecompose, visible: visibility.isAllowed(node.id),
      });
      if (verdict.kind !== null && !isConflictScanSettled(node, { aiRecordsJudging: false })) pending.add(node.id);
    }
  }
  return pending;
}

/**
 * 지금 판정 대기인 기억(원본·추출 문장) 수 — conflictScanPendingIdsSync 와 같은 기준. 표지가 끝나지 않은 행만 SQL 로 먼저 좁힌 뒤
 * 그 함수로 가른다. 판정 AI 가 꺼져 있을 때 "후보가 되지 못하는 기억" 수를 알리는 데 쓴다(conflict-judge-off.ts).
 */
export function countConflictScanPendingSync(db: Database, ctx: ConflictScanPendingContext): number {
  return conflictScanPendingIdsSync(db, listUnsettledConflictScanCandidateIds(db), ctx).size;
}

/** 두 노드 묶음 사이의 열린 contradicts 엣지(양쪽 끝이 열린 충돌 당사자) 끝 id 들. */
function openContradictsBetween(db: Database, left: readonly number[], right: ReadonlySet<number>): number[] {
  const hits = new Set<number>();
  const at = Date.now();
  const select = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?");
  const open = (id: number): boolean => {
    const row = select.get(id) as { metadata_json: string } | null;
    return row !== null && isOpenConflictParty(row.metadata_json, at);
  };
  for (const batch of inIdBatches([...left])) {
    const list = sqlPlaceholders(batch.length);
    // dynamic SQL: placeholder count varies, keep prepare()
    const edges = db.prepare(
      `SELECT source_id, target_id FROM knowledge_edges WHERE relation = 'contradicts'
        AND (source_id IN (${list}) OR target_id IN (${list})) AND source_id <> target_id`,
    ).all(...batch, ...batch) as Array<{ source_id: number; target_id: number }>;
    for (const edge of edges) {
      const leftSide = batch.includes(edge.source_id) ? edge.source_id : edge.target_id;
      const other = leftSide === edge.source_id ? edge.target_id : edge.source_id;
      if (!right.has(other) || !open(leftSide) || !open(other)) continue;
      hits.add(leftSide);
      hits.add(other);
    }
  }
  return [...hits].sort((a, b) => a - b);
}

export type ConflictMergeBlock =
  | { blocked: false }
  | { blocked: true; reason: "open_conflict" | "conflict_scan_pending"; nodeIds: number[] };

/**
 * 원본 a·b 를 중복으로 합쳐도 되는가(설계 5.4 겹침 막기, 4.2 승인 직전 재확인). 두 원본의 살아 있는 계보
 * (originWholeLineageSync) 사이에 열린 contradicts 가 있으면 open_conflict, 두 계보 가운데 판정 대기 노드가 있으면
 * conflict_scan_pending. nodeIds 는 걸린 노드 번호.
 */
export function conflictMergeBlockSync(db: Database, aId: number, bId: number, ctx: ConflictScanPendingContext): ConflictMergeBlock {
  const lineageA = originWholeLineageSync(db, aId);
  const lineageB = originWholeLineageSync(db, bId);
  const conflicted = openContradictsBetween(db, [...lineageA], lineageB);
  if (conflicted.length > 0) return { blocked: true, reason: "open_conflict", nodeIds: conflicted };
  const pending = conflictScanPendingIdsSync(db, [...lineageA, ...lineageB], ctx);
  if (pending.size > 0) return { blocked: true, reason: "conflict_scan_pending", nodeIds: [...pending].sort((x, y) => x - y) };
  return { blocked: false };
}
