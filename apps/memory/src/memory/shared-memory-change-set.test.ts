/**
 * shared-memory-change-set.test.ts — 내부판 대체(supersedeSharedMemoryRecorded)가 돌려주는 바뀐 것 기록이 실제로 바뀐 행과
 * 하나도 빠짐없이 같은가(2026-12-08 단계 C 작업 C-4 의 단계 F 조건, 단계 F 설계 4.3).
 *
 * 적용 전후의 DB 를 표마다 읽어 견준다: 바뀐 노드 = 기록의 nodes, 사라진 행 = 기록의 deletedRows, 새 행 = insertedRows
 * (memory_revisions·memory_mutations 는 DB 에 생기지만 기록에는 없다), documents.has_summary = updatedRows.
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 저장소 함수. 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { supersedeSharedMemory, supersedeSharedMemoryRecorded, retractSharedMemoryRecorded } from "./shared-memory-mutations.ts";
import type { SharedMemoryChangeSet } from "./shared-memory-change-set.ts";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => { db = openMemoryDatabase(":memory:"); store = new SqliteMemoryStore(db, embedder); });
afterEach(() => db.close());

const ACTOR = "cleanup-approver";
type Row = Record<string, unknown>;

/** 표 하나를 키 → 행 맵으로 읽는다. 벡터 칸(Uint8Array)은 견줄 수 있게 배열로 바꾼다. */
function snapshot(table: string, keySql: string, select = "*"): Map<string, Row> {
  const rows = db.query(`SELECT ${select}, ${keySql} AS snapshot_key FROM ${table}`).all() as Array<Row & { snapshot_key: unknown }>;
  return new Map(rows.map(({ snapshot_key, ...row }) => [String(snapshot_key), normalize(row)]));
}
function normalize(row: Row): Row {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? [...v] : v]));
}
const TABLES = {
  knowledge_nodes: ["id", "*"],
  knowledge_edges: ["id", "*"],
  chunk_summaries: ["summary_id", "rowid AS rowid, *"],
  relation_summaries: ["summary_id", "rowid AS rowid, *"],
  chunk_summary_vec: ["summary_rowid", "summary_rowid, embedding"],
  relation_summary_vec: ["summary_rowid", "summary_rowid, embedding"],
  concept_edges: ["source_concept_id || '|' || target_concept_id || '|' || relation", "*"],
  documents: ["document_id", "*"],
  memory_revisions: ["id", "*"],
  memory_mutations: ["request_id", "*"],
} as const;
function snapshotAll(): Record<keyof typeof TABLES, Map<string, Row>> {
  return Object.fromEntries(Object.entries(TABLES).map(([table, [key, select]]) => [table, snapshot(table, key, select)])) as never;
}
const sortRows = (rows: Row[]) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

async function seedChainedReplacement() {
  db.query("INSERT INTO asset_files (sha256, asset_type, asset_path, byte_size, first_imported_at) VALUES ('asset', 'text', 'fixture.md', 1, '2026-09-20')").run();
  const documentId = store.documentRepo.createDocument({ assetSha256: "asset", title: "가상 문서", documentType: "free" });
  db.query("UPDATE documents SET has_summary = 1 WHERE document_id = ?").run(documentId);
  const root = await store.addNode({ content: "가상 항해 일지 첫 장", sourceType: "document", metadata: { documentId } });
  const chunk = await store.addNode({ content: "가상 항해 일지의 첫 단락", sourceType: "document_chunk", metadata: { parentId: documentId } });
  await store.addEdge({ sourceId: chunk, targetId: root, relation: "parent_of", provenance: "system", sourceNodeId: chunk, weight: 1 });
  const claim = await store.addNode({ content: "가상 배는 북쪽으로 항해했다", sourceType: "llm_extract" });
  await store.addEdge({ sourceId: claim, targetId: chunk, relation: "merged_into", provenance: "system", sourceNodeId: claim, weight: 1 });
  // 자기 출처 행이 있는 노드 — 철회되지 않고 계보에서 떼어진다(엣지 삭제 + 원본 extractedTo 고침).
  const kept = await store.addNode({ content: "가상 배의 선장은 따로 저장한 기록이다", sourceType: "llm_extract" });
  await store.addEdge({ sourceId: kept, targetId: root, relation: "merged_into", provenance: "system", sourceNodeId: kept, weight: 1 });
  db.query("INSERT INTO memory_node_sources (node_id, source_key, kind, created_at) VALUES (?, 'direct_save:fixture', 'direct_save', '2026-09-20')").run(kept);
  const rootRow = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(root) as { metadata_json: string };
  db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...JSON.parse(rootRow.metadata_json), extractedTo: [kept] }), root);
  await store.summaryRepo.insertChunkSummary({ summaryId: "cs_fixture", parentChunkId: chunk, parentDocumentId: documentId, summaryText: "단락 요약", generatedBy: "llm" });
  const from = await store.findOrCreateTagConcept("항해");
  const to = await store.findOrCreateTagConcept("북쪽");
  await store.summaryRepo.insertRelationSummary({ summaryId: "rs_fixture", sourceDocumentId: documentId, fromConceptId: from, toConceptId: to, relationName: "방향", summaryText: "항해 방향", confidence: 0.9, generatedBy: "llm" });
  await store.addConceptEdge({ sourceConceptId: from, targetConceptId: to, relation: "llm_relation", provenance: "llm_extract", sourceNodeId: null, weight: 0.9 });
  const disputed = { sharedMemory: { status: "disputed", revision: 1 } };
  const replacement = await store.addNode({ content: "가상 항해 일지는 남쪽 항해로 고쳐 적는다", metadata: disputed });
  const againstRoot = await store.addNode({ content: "가상 배는 항구를 떠나지 않았다", metadata: disputed });
  const againstClaim = await store.addNode({ content: "가상 배는 남쪽으로 항해했다", metadata: disputed });
  for (const [source, target] of [[replacement, root], [againstRoot, root], [againstClaim, claim]] as const) {
    await store.addEdge({ sourceId: source, targetId: target, relation: "contradicts", provenance: "system", sourceNodeId: source, weight: 0.7 });
  }
  return { root, chunk, claim, kept, replacement, againstRoot, againstClaim };
}

function assertMatchesDb(changes: SharedMemoryChangeSet, before: ReturnType<typeof snapshotAll>, after: ReturnType<typeof snapshotAll>): void {
  // nodes: 바뀐 노드 행 전부, before·after 칸이 DB 값과 같다.
  const changedNodeIds = [...before.knowledge_nodes.keys()]
    .filter((id) => JSON.stringify(before.knowledge_nodes.get(id)) !== JSON.stringify(after.knowledge_nodes.get(id)))
    .map(Number).sort((a, b) => a - b);
  expect(changes.nodes.map((node) => node.id)).toEqual(changedNodeIds);
  for (const node of changes.nodes) {
    const was = before.knowledge_nodes.get(String(node.id))!;
    const now = after.knowledge_nodes.get(String(node.id))!;
    expect(node.before).toEqual({ metadataJson: was.metadata_json as string, updatedAt: (was.updated_at ?? null) as string | null });
    expect(node.after.metadataJson).toBe(now.metadata_json as string);
    const state = JSON.parse(now.metadata_json as string).sharedMemory as { status: string; revision: number };
    expect(node.after).toMatchObject({ status: state.status, revision: state.revision });
  }
  // deletedRows: 표마다 사라진 행 전 칸.
  const deleted = (Object.keys(TABLES) as Array<keyof typeof TABLES>).flatMap((table) =>
    [...before[table]].filter(([key]) => !after[table].has(key)).map(([, row]) => ({ table, row })));
  expect(sortRows(changes.deletedRows.map((entry) => ({ table: entry.table, row: normalize(entry.row) }))))
    .toEqual(sortRows(deleted));
  // insertedRows: 기록 대상 표의 새 행만. 이력·재생 장부 행은 DB 에 생기지만 기록에 없다.
  const insertedEdges = [...after.knowledge_edges].filter(([key]) => !before.knowledge_edges.has(key))
    .map(([, row]) => ({ table: "knowledge_edges", key: { source_id: row.source_id, target_id: row.target_id, relation: row.relation } }));
  expect(changes.insertedRows).toEqual(insertedEdges);
  expect(after.memory_revisions.size).toBeGreaterThan(before.memory_revisions.size);
  expect(after.memory_mutations.size).toBe(before.memory_mutations.size + 1);
  expect(changes.insertedRows.some((row) => row.table === "memory_revisions" || row.table === "memory_mutations")).toBe(false);
}

test("연쇄 철회가 있는 대체의 기록은 실제로 바뀐 행과 하나도 빠짐없이 같다", async () => {
  const seeded = await seedChainedReplacement();
  const before = snapshotAll();
  const { result, changes } = await supersedeSharedMemoryRecorded(store, {
    nodeId: seeded.root, replacementId: seeded.replacement, expectedRevision: 0, requestId: "recorded-supersede", actor: ACTOR,
  });
  const after = snapshotAll();
  expect(result.replayed).toBe(false);
  expect(changes).not.toBeNull();
  assertMatchesDb(changes!, before, after);

  const byId = new Map(changes!.nodes.map((node) => [node.id, node]));
  expect(byId.get(seeded.root)!.after.status).toBe("superseded");
  expect(byId.get(seeded.replacement)!.after).toMatchObject({ status: "active", revision: 2 }); // adoptDisputedReplacement
  expect(byId.get(seeded.chunk)!.after.status).toBe("retracted");
  expect(byId.get(seeded.claim)!.after.status).toBe("retracted");
  expect(byId.get(seeded.againstRoot)!.after).toMatchObject({ status: "active", revision: 2 }); // 대상의 상대 재판정
  expect(byId.get(seeded.againstClaim)!.after).toMatchObject({ status: "active", revision: 2 }); // 연쇄 철회의 상대 재판정
  expect(byId.has(seeded.kept)).toBe(false); // 떼어진 노드 자신의 메타데이터는 그대로다
  expect(changes!.deletedRows.map((entry) => entry.table)).toEqual(expect.arrayContaining([
    "knowledge_edges", "chunk_summaries", "chunk_summary_vec", "relation_summaries", "relation_summary_vec", "concept_edges",
  ]));
  expect(changes!.updatedRows).toEqual([{ table: "documents", key: { document_id: expect.any(String) }, before: { has_summary: 1 }, after: { has_summary: 0 } }]);
});

test("재생이면 기록은 null 이고, 공개 함수는 결과만 돌려준다", async () => {
  const prior = await store.addNode({ content: "가상 등대는 밤에만 켠다" });
  const replacement = await store.addNode({ content: "가상 등대는 안개 낀 낮에도 켠다" });
  const args = { nodeId: prior, replacementId: replacement, expectedRevision: 0, requestId: "replay-recorded", actor: ACTOR };
  const first = await supersedeSharedMemory(store, args);
  expect(first).not.toHaveProperty("changes");
  const replay = await supersedeSharedMemoryRecorded(store, args);
  expect(replay.result.replayed).toBe(true);
  expect(replay.changes).toBeNull();
});

test("철회 내부판도 같은 기록을 만든다", async () => {
  const prior = await store.addNode({ content: "가상 시계탑은 정오에 울린다" });
  const disputed = await store.addNode({ content: "가상 시계탑은 울리지 않는다", metadata: { sharedMemory: { status: "disputed", revision: 1 } } });
  await store.addEdge({ sourceId: disputed, targetId: prior, relation: "contradicts", provenance: "system", sourceNodeId: disputed, weight: 0.7 });
  const before = snapshotAll();
  const { changes } = await retractSharedMemoryRecorded(store, { nodeId: prior, expectedRevision: 0, requestId: "recorded-retract", actor: ACTOR });
  const after = snapshotAll();
  assertMatchesDb(changes!, before, after);
  expect(changes!.nodes.map((node) => [node.id, node.after.status])).toEqual([[prior, "retracted"], [disputed, "active"]]);
});
