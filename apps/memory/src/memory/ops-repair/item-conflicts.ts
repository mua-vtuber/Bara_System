/**
 * memory/ops-repair/item-conflicts.ts — 충돌 표시 정리와 판정 기록 정리(단계 I, 작업 I1).
 *
 *   disputed_cleanup          — 지금 정밀도 규칙에 안 맞는 contradicts 엣지를 지운다: 두 노드가 같은 원본 계보(같은 원문에서 나온
 *                               형제·부모·자식 — originWholeLineageSync), 또는 한쪽이 지금 충돌 검사 대상이 아님(shouldCheckConflict —
 *                               종류가 fact·preference 아님, 또는 inputKind 가 question·idea). 그 결과 열린 상대가 없어진 disputed 는
 *                               reconcileDisputedSync 가 active 로 돌린다(revision 줄·이유가 남는다). 남는 엣지·disputed 는 그대로 두고
 *                               "사람이 풀 것" 목록에 싣는다(판정 R20 — 엣지만 정리, 일괄 active 없음).
 *   conflict_judgments_prune  — 판정 기록(conflict_judgments) 중 두 쪽 주장 해시가 모두 지금 살아 있는 어떤 기억의 주장 해시와도 맞지
 *                               않는 줄을 지운다. pair_key 는 두 해시를 정렬해 '|' 로 이은 값(conflictJudgmentPairKey)이라 되찾을 수 있다.
 */

import { claimHash, claimSentences } from "../claim-text.ts";
import { shouldCheckConflict } from "../conflict-checker.ts";
import { reconcileDisputedSync } from "../conflict-status.ts";
import { originAndAncestorsSync, originWholeLineageSync } from "../extractor-internal/origin-lineage.ts";
import { readInputKind } from "../input-kind.ts";
import {
  OPS_REPAIR_ACTOR,
  parseMetadataOf,
  type OpsRepairApplyResult,
  type OpsRepairContext,
  type OpsRepairItemDef,
  type OpsRepairPreviewBody,
  type OpsRepairSkip,
  type OpsRepairTarget,
} from "./items.ts";

const CONTRADICTS = "contradicts";
const DISPUTED_STATUS = "disputed";

interface EdgeRow {
  edge_id: number;
  source_id: number;
  target_id: number;
  source_type: string;
  source_meta: string | null;
  target_type: string;
  target_meta: string | null;
}

/** 노드와 같은 계보 — 노드의 조상(원본 포함) 각각의 계보 전체를 합친 것. 같은 원문에서 나온 형제가 여기 든다. */
function lineageOf(ctx: OpsRepairContext, nodeId: number, cache: Map<number, ReadonlySet<number>>): ReadonlySet<number> {
  const cached = cache.get(nodeId);
  if (cached !== undefined) return cached;
  const lineage = new Set<number>();
  for (const ancestor of originAndAncestorsSync(ctx.db, nodeId)) {
    for (const id of originWholeLineageSync(ctx.db, ancestor)) lineage.add(id);
  }
  cache.set(nodeId, lineage);
  return lineage;
}

/** 엣지가 지금 규칙에 안 맞는 이유. 맞으면 null. */
function staleReason(ctx: OpsRepairContext, edge: EdgeRow, cache: Map<number, ReadonlySet<number>>): string | null {
  if (lineageOf(ctx, edge.source_id, cache).has(edge.target_id)) return "same_lineage";
  const sourceKind = readInputKind(parseMetadataOf(edge.source_id, edge.source_meta));
  const targetKind = readInputKind(parseMetadataOf(edge.target_id, edge.target_meta));
  if (!shouldCheckConflict(edge.source_type, sourceKind) || !shouldCheckConflict(edge.target_type, targetKind)) {
    return "not_conflict_eligible";
  }
  return null;
}

export const disputedCleanupItem: OpsRepairItemDef = {
  name: "disputed_cleanup",
  selectable: false,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const edges = ctx.db.query(
      `SELECT e.id AS edge_id, e.source_id AS source_id, e.target_id AS target_id,
              s.memory_type AS source_type, s.metadata_json AS source_meta, t.memory_type AS target_type, t.metadata_json AS target_meta
         FROM knowledge_edges e
         JOIN knowledge_nodes s ON s.id = e.source_id
         JOIN knowledge_nodes t ON t.id = e.target_id
        WHERE e.relation = '${CONTRADICTS}' ORDER BY e.id`,
    ).all() as EdgeRow[];
    const cache = new Map<number, ReadonlySet<number>>();
    const targets: OpsRepairTarget[] = [];
    const remainingEdges: Array<{ edgeId: number; sourceId: number; targetId: number }> = [];
    const touched = new Set<number>();
    for (const edge of edges) {
      const reason = staleReason(ctx, edge, cache);
      if (reason === null) {
        remainingEdges.push({ edgeId: edge.edge_id, sourceId: edge.source_id, targetId: edge.target_id });
        continue;
      }
      touched.add(edge.source_id);
      touched.add(edge.target_id);
      targets.push({ id: edge.edge_id, current: { sourceId: edge.source_id, targetId: edge.target_id, reason }, next: null });
    }
    const disputedRows = ctx.db.query(
      `SELECT id, metadata_json FROM knowledge_nodes WHERE (metadata_json ->> '$.sharedMemory.status') = '${DISPUTED_STATUS}' ORDER BY id`,
    ).all() as Array<{ id: number; metadata_json: string }>;
    // 지운 뒤에도 자기가 source 인 엣지가 남는 disputed 는 reconcileDisputedSync 가 풀지 않는다(나가는 엣지의 상대가 열려 있으면 유지).
    const keepsOutgoing = new Set(remainingEdges.map((edge) => edge.sourceId));
    const remainingDisputed = disputedRows.map((row) => row.id).filter((id) => !touched.has(id) || keepsOutgoing.has(id));
    return {
      targets,
      skipped: [],
      notes: {
        reconcileCandidates: [...touched].sort((a, b) => a - b),
        // 사람이 충돌 화면(C-7)이나 정리 제안(F1)으로 풀 것 — 이 항목은 남은 엣지·disputed 를 건드리지 않는다(R20).
        humanResolve: { edges: remainingEdges, disputed: remainingDisputed },
      },
    };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const touched = new Set<number>();
    let released: number[] = [];
    ctx.db.transaction(() => {
      for (const target of targets) {
        const { sourceId, targetId } = target.current as { sourceId: number; targetId: number };
        const result = ctx.db.query(`DELETE FROM knowledge_edges WHERE id = ? AND source_id = ? AND target_id = ? AND relation = '${CONTRADICTS}'`)
          .run(target.id as number, sourceId, targetId);
        if (result.changes === 0) throw new Error(`disputed_cleanup: 엣지 ${target.id} 가 미리보기 뒤 바뀌었다`);
        touched.add(sourceId);
        touched.add(targetId);
      }
      released = reconcileDisputedSync(ctx.db, [...touched], OPS_REPAIR_ACTOR);
    })();
    if (targets.length > 0) ctx.store.nodeRepo.bumpDbRevision();
    return { changed: targets.map((t) => t.id), skipped: [], notes: { released } };
  },
};

/** 살아 있는 기억의 주장 해시 — 글 전체와 문장마다(판정 기록이 두 단위를 모두 쓴다). */
function liveClaimHashes(ctx: OpsRepairContext): Set<string> {
  const hashes = new Set<string>();
  const rows = ctx.db.query("SELECT content FROM knowledge_nodes").all() as Array<{ content: string }>;
  for (const row of rows) {
    hashes.add(claimHash(row.content));
    for (const sentence of claimSentences(row.content)) hashes.add(claimHash(sentence));
  }
  return hashes;
}

const PAIR_KEY_SEPARATOR = "|";

export const conflictJudgmentsPruneItem: OpsRepairItemDef = {
  name: "conflict_judgments_prune",
  selectable: false,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const live = liveClaimHashes(ctx);
    const rows = ctx.db.query("SELECT rowid AS id, pair_key FROM conflict_judgments ORDER BY rowid").all() as Array<{ id: number; pair_key: string }>;
    const targets: OpsRepairTarget[] = [];
    const skipped: OpsRepairSkip[] = [];
    for (const row of rows) {
      const parts = row.pair_key.split(PAIR_KEY_SEPARATOR);
      if (parts.length !== 2) {
        skipped.push({ id: row.id, reason: "pair_key 가 두 해시를 이은 모양이 아니다" });
        continue;
      }
      if (live.has(parts[0]!) || live.has(parts[1]!)) continue;
      targets.push({ id: row.id, current: { pairKey: row.pair_key }, next: null });
    }
    return { targets, skipped, notes: { judgmentRows: rows.length } };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    ctx.db.transaction(() => {
      for (const target of targets) {
        const { pairKey } = target.current as { pairKey: string };
        const result = ctx.db.query("DELETE FROM conflict_judgments WHERE rowid = ? AND pair_key = ?").run(target.id as number, pairKey);
        if (result.changes === 0) throw new Error(`conflict_judgments_prune: 판정 기록 ${target.id} 가 미리보기 뒤 바뀌었다`);
      }
    })();
    // 판정 기록은 검색 결과에 들지 않아 검색 캐시 키를 올리지 않는다.
    return { changed: targets.map((t) => t.id), skipped: [] };
  },
};
