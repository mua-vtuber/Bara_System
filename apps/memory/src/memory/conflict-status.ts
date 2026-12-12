/**
 * memory/conflict-status.ts — 충돌 상대가 사라진 뒤 "확인 필요"(disputed) 다시 판정(2026-12-08 단계 C 설계 5장, 작업 C-4).
 *
 * 충돌 검사의 옛 동작(hide)은 새 쪽을 disputed 로 숨기고 새 쪽 -> 옛 쪽 contradicts 엣지를 남긴다. 그 상대가 휴지통·영구
 * 삭제·철회·대체·연쇄 철회로 사라져도 남은 쪽이 주인 없는 disputed 로 남아 기본 검색에서 계속 숨던 결점을 닫는다.
 * 사건마다 호출자가 같은 트랜잭션 안에서 부른다(상태가 반만 바뀐 채 남지 않게, 예외는 사건 전체를 되돌린다):
 *
 *   휴지통(archiveNodesSync)·영구 삭제(deleteNodesPermanentlySync) — 지우기 전에 conflictCounterpartIdsSync 로 모은 상대
 *   철회·대체(mutate)                                         — 대상과 affectedNodeIds 의 상대
 *   연쇄 철회(invalidateSharedMemoryDerivatives)               — 이번에 철회한 id 들의 상대
 *   되살리기(commitRestoreSync)                               — 되살린 id 자신(메타데이터를 그대로 되돌려 옛 disputed 가 남을 수 있다)
 *   "충돌 아님"(C-5)                                          — 두 쪽
 *
 * 열린 상대의 뜻은 열린 충돌 판정(open-conflicts.ts, 설계 4.5)과 같다: 상태가 active 또는 disputed 이고 지금이 유효기간
 * (validFrom <= at < validUntil) 안. 여기서는 상대 쪽만 잰다 — 재판정 대상은 이미 disputed 라 자기 기간과 무관하게,
 * 남은 상대가 있는지만 묻는다.
 *
 * 노드 수와 무관한 질의 수: 상대 찾기와 재판정은 ID_BATCH_SIZE 묶음마다 정해진 수의 질의로 끝난다(노드마다 질의하지
 * 않는다). 바꾼 노드의 메타데이터는 SQLite json_set 한 번으로 묶어 고치고, 수정 이력도 INSERT … SELECT 한 번으로 남긴다.
 * 자동 휴지통처럼 한 번에 많은 노드를 옮기는 사건이 노드 수만큼 질의를 늘리지 않게 하기 위해서다.
 */
import type { Database } from "bun:sqlite";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import { nowKst, rowToNode } from "../db/store-internal/helpers.ts";
import { inIdBatches, sqlPlaceholders } from "../db/store-internal/id-batches.ts";
import { sharedMemorySchema } from "./shared-memory-contract.ts";
import { isOpenConflictParty } from "./open-conflicts.ts";
import type { SharedMemoryChangeRecorder } from "./shared-memory-change-set.ts";

/** 재판정이 남기는 수정 이력의 이유(memory_revisions.reason). */
export const CONFLICT_RECONCILE_REASON = "충돌 상대가 사라져 확인 필요 해제";
/** 재판정이 남기는 수정 이력의 출처(memory_revisions.edit_source). */
export const CONFLICT_RECONCILE_EDIT_SOURCE = "conflict_reconcile";
/**
 * 사건이 행위자를 모르는 길의 행위자 이름. 휴지통·영구 삭제 함수는 행위자 인자가 없고(사용자 휴지통·자동 휴지통·메시지
 * 삭제가 같은 함수를 지난다), 편집이 일으킨 연쇄 철회는 편집 이력 행에 편집자가 비어 있을 수 있다.
 */
export const CONFLICT_RECONCILE_ACTORS = {
  trash: "system:trash",
  permanentDelete: "system:permanent-delete",
  lineageInvalidation: "system:lineage-invalidation",
} as const;

/**
 * ids 와 contradicts 엣지(어느 방향이든)로 이어진 상대 id. 입력 id 자신은 빼고 오름차순·겹침 없이 돌려준다.
 * 묶음마다 질의 한 번. 휴지통·영구 삭제는 엣지가 ON DELETE CASCADE 로 사라지므로 지우기 전에 부른다.
 */
export function conflictCounterpartIdsSync(db: Database, ids: readonly number[]): number[] {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return [];
  const inputs = new Set(wanted);
  const counterparts = new Set<number>();
  for (const batch of inIdBatches(wanted)) {
    const list = sqlPlaceholders(batch.length);
    // dynamic SQL: placeholder count varies, keep prepare()
    const rows = db.prepare(
      `SELECT source_id, target_id FROM knowledge_edges
       WHERE relation = 'contradicts' AND (source_id IN (${list}) OR target_id IN (${list}))`,
    ).all(...batch, ...batch) as Array<{ source_id: number; target_id: number }>;
    for (const row of rows) {
      if (!inputs.has(row.source_id)) counterparts.add(row.source_id);
      if (!inputs.has(row.target_id)) counterparts.add(row.target_id);
    }
  }
  return [...counterparts].sort((a, b) => a - b);
}

/**
 * 재판정 대상인가 — sharedMemory 칸이 있고 형식이 맞으며 disputed. 칸이 없으면(옛 행은 active 로 읽힌다) 대상이 아니고,
 * 형식이 깨진 칸은 readSharedMemory 가 이미 disputed 로 읽으므로 건드리지 않는다(설계 5.3 첫 줄).
 */
function isReconcilableDisputed(row: KnowledgeNodeRow): boolean {
  const raw = rowToNode(row).metadata.sharedMemory;
  if (raw === undefined) return false;
  const parsed = sharedMemorySchema.safeParse(raw);
  return parsed.success && parsed.data.status === "disputed";
}

function selectNodesSync(db: Database, ids: readonly number[]): KnowledgeNodeRow[] {
  // dynamic SQL: placeholder count varies, keep prepare()
  return db.prepare(`SELECT * FROM knowledge_nodes WHERE id IN (${sqlPlaceholders(ids.length)})`).all(...ids) as KnowledgeNodeRow[];
}

/**
 * ids 가운데 disputed 이고 나가는 contradicts 엣지의 상대 중 열린 것이 하나도 없는 노드를 active 로 돌린다:
 * revision+1, updated_at 갱신, memory_revisions 한 줄(이유 CONFLICT_RECONCILE_REASON, 행위자 actor). 없는 노드·
 * sharedMemory 가 없거나 깨진 노드·disputed 가 아닌 노드·열린 상대가 남은 노드는 그대로 둔다. 바꾼 노드 id 를
 * 오름차순으로 돌려준다.
 *
 * 호출자의 트랜잭션 안에서 부른다(bun:sqlite 가 저장점으로 중첩한다). 검색 캐시 키(bumpDbRevision)는 사건을 마친
 * 호출자가 올린다 — 재판정은 같은 트랜잭션 안의 일부라 사건 한 번에 한 번이면 된다. recorder 를 주면 바꾼 노드의
 * 쓰기 전 값을 남긴다.
 */
export function reconcileDisputedSync(
  db: Database,
  ids: readonly number[],
  actor: string,
  at: Date = new Date(),
  recorder?: SharedMemoryChangeRecorder,
): number[] {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return [];
  const atMs = at.getTime();
  return db.transaction((): number[] => {
    const released: number[] = [];
    for (const batch of inIdBatches(wanted)) {
      const disputed = selectNodesSync(db, batch).filter(isReconcilableDisputed);
      if (disputed.length === 0) continue;
      const disputedIds = disputed.map((row) => row.id);
      // dynamic SQL: placeholder count varies, keep prepare()
      const edges = db.prepare(
        `SELECT source_id, target_id FROM knowledge_edges
         WHERE relation = 'contradicts' AND source_id IN (${sqlPlaceholders(disputedIds.length)}) AND source_id <> target_id`,
      ).all(...disputedIds) as Array<{ source_id: number; target_id: number }>;
      const counterpartIds = [...new Set(edges.map((edge) => edge.target_id))];
      const open = new Set<number>();
      for (const counterpartBatch of inIdBatches(counterpartIds)) {
        for (const row of selectNodesSync(db, counterpartBatch)) if (isOpenConflictParty(row.metadata_json, atMs)) open.add(row.id);
      }
      const stillOpen = new Set(edges.filter((edge) => open.has(edge.target_id)).map((edge) => edge.source_id));
      const toRelease = disputed.filter((row) => !stillOpen.has(row.id));
      if (toRelease.length === 0) continue;
      for (const row of toRelease) {
        recorder?.noteNodeBefore(row.id, { metadataJson: row.metadata_json, updatedAt: row.updated_at ?? null });
      }
      const releaseIds = toRelease.map((row) => row.id);
      const list = sqlPlaceholders(releaseIds.length);
      const now = nowKst();
      // dynamic SQL: placeholder count varies, keep prepare()
      db.prepare(
        `UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json,
           '$.sharedMemory.status', 'active',
           '$.sharedMemory.revision', COALESCE(json_extract(metadata_json, '$.sharedMemory.revision'), 0) + 1),
         updated_at = ? WHERE id IN (${list})`,
      ).run(now, ...releaseIds);
      // dynamic SQL: placeholder count varies, keep prepare()
      db.prepare(
        `INSERT INTO memory_revisions
           (old_node_id, new_node_id, revision_type, reason, old_content, new_content, editor, edit_source, created_at)
         SELECT id, id, 'manual', ?, content, content, ?, ?, ? FROM knowledge_nodes WHERE id IN (${list})`,
      ).run(CONFLICT_RECONCILE_REASON, actor, CONFLICT_RECONCILE_EDIT_SOURCE, now, ...releaseIds);
      released.push(...releaseIds);
    }
    return released.sort((a, b) => a - b);
  })();
}
