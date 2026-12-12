/**
 * 시험 전용 — 충돌 정리·중복 합치기 승인·되돌리기 시험의 공통 준비(실제 SQLite + 실제 bge-m3 + 실제 저장소 함수).
 * 운영 코드는 이 파일을 가져오지 않는다. 글은 모두 지어낸 것이다.
 */
import type { Database } from "bun:sqlite";
import type { SqliteMemoryStore } from "../../../db/store.ts";
import type { CleanupProposalsRepository } from "../../../db/store-internal/cleanup-proposals-repository.ts";
import { claimHash } from "../../../memory/claim-text.ts";
import { buildConflictScanMark, CONFLICT_SCAN_METADATA_KEY } from "../../../memory/conflict-scan-targets.ts";
import { readSharedMemory } from "../../../memory/shared-memory-contract.ts";
import {
  CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND, pairKeyFor,
} from "../../cleanup-external/conflict-merge-payload.ts";

export type Row = Record<string, unknown>;

export function revisionOf(db: Database, id: number): number {
  const row = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(id) as { metadata_json: string };
  return readSharedMemory(JSON.parse(row.metadata_json) as Record<string, unknown>).revision;
}

export function statusOf(db: Database, id: number): string {
  const row = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(id) as { metadata_json: string };
  return readSharedMemory(JSON.parse(row.metadata_json) as Record<string, unknown>).status;
}

/** 저장 뒤 충돌 검사가 끝난 것으로 표시한다(판정 대기 아님). revision 은 그대로다. */
export function settleConflictScan(db: Database, id: number): void {
  const row = db.query("SELECT content, metadata_json FROM knowledge_nodes WHERE id = ?").get(id) as { content: string; metadata_json: string };
  const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
  metadata[CONFLICT_SCAN_METADATA_KEY] = buildConflictScanMark({
    claimHash: claimHash(row.content), contentHash: null, judgeModel: "fixture-judge", pendingPairs: 0, aiBlockedPairs: 0,
  });
  db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(JSON.stringify(metadata), id);
}

/** 열린 contradicts 엣지가 있는 두 기억(newer → older). */
export async function flaggedPair(store: SqliteMemoryStore, label: string, projectId?: string): Promise<{ older: number; newer: number }> {
  const extra = projectId === undefined ? {} : { project_id: projectId };
  const older = await store.addNode({ content: `가상 ${label} 공원은 화요일에 문을 닫는다`, ...extra });
  const newer = await store.addNode({ content: `가상 ${label} 공원은 화요일에도 문을 연다`, ...extra });
  await store.addEdge({ sourceId: newer, targetId: older, relation: "contradicts", provenance: "system", sourceNodeId: newer, weight: 0.7 });
  return { older, newer };
}

export function proposeConflict(
  repo: CleanupProposalsRepository, db: Database, leftId: number, rightId: number, decision = "not_conflict", reason = "지어낸 판정 이유",
): string {
  return repo.insert(CONFLICT_RESOLVE_KIND, {
    pairKey: pairKeyFor(leftId, rightId), leftId, rightId, decision, reason,
    fingerprintGuard: { leftRevision: revisionOf(db, leftId), rightRevision: revisionOf(db, rightId) },
  });
}

export function proposeMerge(repo: CleanupProposalsRepository, db: Database, survivorId: number, mergedId: number, similarity = 0.93): string {
  return repo.insert(MEMORY_MERGE_KIND, {
    pairKey: pairKeyFor(survivorId, mergedId), survivorId, mergedId, similarity, reason: "지어낸 중복 이유",
    fingerprintGuard: { survivorRevision: revisionOf(db, survivorId), mergedRevision: revisionOf(db, mergedId) },
  });
}

/** 되돌리기 대조 대상 표(기록 표 memory_revisions·memory_mutations 는 따로 센다). */
const TABLES = {
  knowledge_nodes: ["id", "*"],
  knowledge_edges: ["id", "*"],
  chunk_summaries: ["summary_id", "rowid AS rowid, *"],
  relation_summaries: ["summary_id", "rowid AS rowid, *"],
  chunk_summary_vec: ["summary_rowid", "summary_rowid, embedding"],
  relation_summary_vec: ["summary_rowid", "summary_rowid, embedding"],
  concept_edges: ["source_concept_id || '|' || target_concept_id || '|' || relation", "*"],
  documents: ["document_id", "*"],
} as const;

function normalize(row: Row): Row {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? [...v] : v]));
}

/**
 * 표마다 키 → 행. compareIgnoringRevision 이면 노드 행에서 updated_at 과 sharedMemory.revision 을 뺀다(되돌리기는 이 둘만
 * 적용 전과 다르다 — 설계 4.9-2).
 */
export function snapshotTables(db: Database, compareIgnoringRevision = false): Record<string, Record<string, Row>> {
  const out: Record<string, Record<string, Row>> = {};
  for (const [table, [key, select]] of Object.entries(TABLES)) {
    const rows = db.query(`SELECT ${select}, ${key} AS snapshot_key FROM ${table}`).all() as Array<Row & { snapshot_key: unknown }>;
    out[table] = Object.fromEntries(rows.map(({ snapshot_key, ...row }) => {
      const r = normalize(row);
      if (compareIgnoringRevision && table === "knowledge_nodes") {
        const metadata = JSON.parse(r.metadata_json as string) as Record<string, unknown>;
        const shared = metadata.sharedMemory as Record<string, unknown> | undefined;
        if (shared !== undefined) {
          const { revision: _revision, ...rest } = shared;
          if (Object.keys(rest).length === 0) delete metadata.sharedMemory; else metadata.sharedMemory = rest;
        }
        const { updated_at: _updatedAt, ...kept } = r;
        return [String(snapshot_key), { ...kept, metadata_json: metadata }];
      }
      return [String(snapshot_key), r];
    }));
  }
  return out;
}

export function countRows(db: Database, table: "memory_revisions" | "memory_mutations"): number {
  return (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}
