/**
 * conflict-merge-undo.int.test.ts — 정리 제안 적용 되돌리기(2026-12-08 단계 F 설계 4.3·4.9-2·3·3a·3b, 판정 R59·R71).
 *
 * 적용(approveConflictMergeProposal) → 되돌리기(undoConflictMergeProposal → reverseSharedMemoryChanges) 를 실제 SQLite(:memory:)
 * + 실제 bge-m3 + 실제 저장소 함수로 돌리고, 적용 전 DB 와 되돌린 뒤 DB 를 표마다 견준다. 견줄 때 노드의 updated_at 과
 * sharedMemory.revision 만 빼고, revision 은 적용 직후 + 1 인지 따로 본다. 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { CleanupProposalsRepository } from "../../db/store-internal/cleanup-proposals-repository.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { dismissConflict } from "../../memory/conflict-dismiss.ts";
import { readConflictDismissals } from "../../memory/conflict-dismissal.ts";
import { retractSharedMemory, SharedMemoryMutationError, updateSharedMemory } from "../../memory/shared-memory-mutations.ts";
import { parseChangeSet } from "../../memory/shared-memory-reversal.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import type { MemoryApiDeps } from "../types.ts";
import { approveConflictMergeProposal, undoConflictMergeProposal } from "./conflict-merge-apply.ts";
import {
  countRows, flaggedPair, proposeConflict, revisionOf, snapshotTables, statusOf,
} from "./test-utils/conflict-merge-fixtures.ts";

const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
const ACTOR = "owner-client";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
let repo: CleanupProposalsRepository;
let deps: MemoryApiDeps;

beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  repo = new CleanupProposalsRepository(db);
  deps = { cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings };
});
afterEach(() => db.close());

/** 문서·청크·추출 문장·요약 캐시·개념 엣지가 달린 원본 하나와, 그것과 충돌하는 disputed 대체 후보. */
async function seedChained() {
  db.query("INSERT INTO asset_files (sha256, asset_type, asset_path, byte_size, first_imported_at) VALUES ('asset', 'text', 'fixture.md', 1, '2026-09-20')").run();
  const documentId = store.documentRepo.createDocument({ assetSha256: "asset", title: "가상 문서", documentType: "free" });
  db.query("UPDATE documents SET has_summary = 1 WHERE document_id = ?").run(documentId);
  const root = await store.addNode({ content: "가상 등반 기록 첫 장", sourceType: "document", metadata: { documentId } });
  const chunk = await store.addNode({ content: "가상 등반 기록의 첫 단락", sourceType: "document_chunk", metadata: { parentId: documentId } });
  await store.addEdge({ sourceId: chunk, targetId: root, relation: "parent_of", provenance: "system", sourceNodeId: chunk, weight: 1 });
  const claim = await store.addNode({ content: "가상 등반대는 동쪽 능선으로 올랐다", sourceType: "llm_extract" });
  await store.addEdge({ sourceId: claim, targetId: chunk, relation: "merged_into", provenance: "system", sourceNodeId: claim, weight: 1 });
  // 자기 출처 행이 있는 노드 — 철회되지 않고 계보에서 떼어진다(계보 엣지 삭제 + 원본 extractedTo 고침).
  const kept = await store.addNode({ content: "가상 등반대 대장은 따로 저장한 기록이다", sourceType: "llm_extract" });
  await store.addEdge({ sourceId: kept, targetId: root, relation: "merged_into", provenance: "system", sourceNodeId: kept, weight: 1 });
  db.query("INSERT INTO memory_node_sources (node_id, source_key, kind, created_at) VALUES (?, 'direct_save:fixture', 'direct_save', '2026-09-20')").run(kept);
  const rootRow = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(root) as { metadata_json: string };
  db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...JSON.parse(rootRow.metadata_json), extractedTo: [kept] }), root);
  await store.summaryRepo.insertChunkSummary({ summaryId: "cs_fixture", parentChunkId: chunk, parentDocumentId: documentId, summaryText: "단락 요약", generatedBy: "llm" });
  const from = await store.findOrCreateTagConcept("등반");
  const to = await store.findOrCreateTagConcept("능선");
  await store.summaryRepo.insertRelationSummary({ summaryId: "rs_fixture", sourceDocumentId: documentId, fromConceptId: from, toConceptId: to, relationName: "경로", summaryText: "등반 경로", confidence: 0.9, generatedBy: "llm" });
  await store.addConceptEdge({ sourceConceptId: from, targetConceptId: to, relation: "llm_relation", provenance: "llm_extract", sourceNodeId: null, weight: 0.9 });
  const replacement = await store.addNode({ content: "가상 등반 기록은 서쪽 능선 등반으로 고쳐 적는다", metadata: { sharedMemory: { status: "disputed", revision: 1 } } });
  const againstClaim = await store.addNode({ content: "가상 등반대는 서쪽 능선으로 올랐다", metadata: { sharedMemory: { status: "disputed", revision: 1 } } });
  await store.addEdge({ sourceId: replacement, targetId: root, relation: "contradicts", provenance: "system", sourceNodeId: replacement, weight: 0.7 });
  await store.addEdge({ sourceId: againstClaim, targetId: claim, relation: "contradicts", provenance: "system", sourceNodeId: againstClaim, weight: 0.7 });
  return { root, chunk, claim, kept, replacement, againstClaim };
}

async function approve(id: string, body?: unknown) {
  const outcome = await approveConflictMergeProposal(deps, repo, id, body, ACTOR);
  if (!outcome.ok) throw new Error(`approve failed: ${outcome.status} ${JSON.stringify(outcome.body)}`);
  return outcome.body;
}

function appliedChangeSet(id: string) {
  const entry = repo.listJournal(id).find((j) => j.itemKey === "apply")!;
  const detail = JSON.parse(entry.detail!) as { fn: string; targetNodeId: number; changeSet: unknown };
  return { ...detail, changeSet: parseChangeSet(detail.changeSet) };
}

/** 적용 → 되돌리기 뒤 표가 적용 전과 같고(노드 updated_at·revision 제외) revision 이 적용 직후 + 1 인가. */
async function expectFullReversal(proposalId: string, body?: unknown) {
  const before = snapshotTables(db, true);
  const revisionsBefore = countRows(db, "memory_revisions");
  const mutationsBefore = countRows(db, "memory_mutations");
  await approve(proposalId, body);
  const { changeSet } = appliedChangeSet(proposalId);
  const revisionsAfterApply = countRows(db, "memory_revisions");
  const mutationsAfterApply = countRows(db, "memory_mutations");
  const undone = await undoConflictMergeProposal(deps, repo, proposalId, ACTOR);
  expect(undone).toMatchObject({ ok: true, body: { status: "undone", replayed: false } });
  expect(snapshotTables(db, true)).toEqual(before);
  for (const node of changeSet.nodes) expect(`${node.id}:${revisionOf(db, node.id)}`).toBe(`${node.id}:${node.after.revision + 1}`);
  // 적용 때 남은 이력·재생 줄은 지우지 않고, 되돌리기가 한 줄씩 더한다.
  expect(countRows(db, "memory_revisions")).toBe(revisionsAfterApply + 1);
  expect(countRows(db, "memory_mutations")).toBe(mutationsAfterApply + 1);
  expect(revisionsAfterApply).toBeGreaterThanOrEqual(revisionsBefore);
  expect(mutationsAfterApply).toBeGreaterThanOrEqual(mutationsBefore);
  const undoRevision = db.query("SELECT revision_type, edit_source, reason, editor FROM memory_revisions ORDER BY id DESC LIMIT 1").get();
  expect(undoRevision).toEqual({ revision_type: "manual", edit_source: "cleanup_undo", reason: `정리 제안 ${proposalId} 되돌리기`, editor: ACTOR });
  expect(db.query("SELECT 1 FROM memory_mutations WHERE request_id = ?").get(`cleanup-undo:${proposalId}`)).not.toBeNull();
  expect(repo.findById(proposalId)!.status).toBe("undone");
  expect(repo.listJournal(proposalId).find((j) => j.itemKey === "undo")).toMatchObject({ status: "applied" });
  return changeSet;
}

describe("되돌리기 행 대조(설계 4.9-2)", () => {
  test("supersede(연쇄 철회·요약 캐시·개념 엣지·disputed 대체 기억 채택 포함) → undo 하면 적용 전과 같다", async () => {
    const s = await seedChained();
    const id = proposeConflict(repo, db, s.replacement, s.root, "left_newer");
    const changeSet = await expectFullReversal(id);
    const tables = new Set(changeSet.deletedRows.map((r) => r.table));
    for (const t of ["knowledge_edges", "chunk_summaries", "chunk_summary_vec", "relation_summaries", "relation_summary_vec", "concept_edges"]) {
      expect(`${t}:${tables.has(t)}`).toBe(`${t}:true`);
    }
    expect(changeSet.updatedRows.map((r) => r.table)).toEqual(["documents"]);
    expect(changeSet.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([s.root, s.replacement, s.chunk, s.claim]));
    expect(statusOf(db, s.root)).toBe("active");
    expect(statusOf(db, s.replacement)).toBe("disputed");
    // 떼어 낸 노드의 계보 엣지와 원본 extractedTo 도 돌아왔다.
    expect(db.query("SELECT 1 FROM knowledge_edges WHERE source_id = ? AND target_id = ? AND relation = 'merged_into'").get(s.kept, s.root)).not.toBeNull();
    expect((await store.getNode(s.root))!.metadata.extractedTo).toEqual([s.kept]);
  });

  test("retract(연쇄 철회 파생물 포함) → undo 하면 적용 전과 같다", async () => {
    const s = await seedChained();
    const id = proposeConflict(repo, db, s.replacement, s.root, "not_conflict");
    const changeSet = await expectFullReversal(id, { decision: "retract_right" });
    expect(changeSet.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([s.root, s.chunk, s.claim]));
    expect(statusOf(db, s.chunk)).toBe("active");
  });

  test("dismiss(충돌 아님) → undo 하면 엣지·충돌 아님 기록·상태가 적용 전과 같다", async () => {
    const pair = await flaggedPair(store, "단풍");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict");
    await expectFullReversal(id);
    expect(readConflictDismissals((await store.getNode(pair.older))!.metadata)).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts'").get()).toEqual({ n: 1 });
  });
});

describe("되돌리기 거부(설계 4.9-3·3a·3b)", () => {
  // 기록의 nodes 에 든 기억만 본다(설계 4.3). "충돌 아님"은 두 기억 모두에 기록을 써서 둘 다 nodes 에 든다.
  // (대체에서는 살린 쪽이 상태가 안 바뀌면 nodes 에 없고, 되돌리기도 그 기억을 건드리지 않는다.)
  test("3 적용 뒤 한쪽을 고치면 409 와 그 번호, 아무것도 안 바뀐다", async () => {
    const pair = await flaggedPair(store, "갈대");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict");
    await approve(id);
    await updateSharedMemory(store, {
      nodeId: pair.newer, expectedRevision: revisionOf(db, pair.newer), requestId: "edit-after-apply", actor: ACTOR,
      content: "가상 갈대 공원은 화요일 오후에만 문을 연다",
    });
    const before = snapshotTables(db);
    const outcome = await undoConflictMergeProposal(deps, repo, id, ACTOR);
    expect(outcome).toMatchObject({ ok: false, status: 409, body: { code: "CLEANUP_UNDO_STALE", changedNodeIds: [pair.newer] } });
    expect(snapshotTables(db)).toEqual(before);
    expect(repo.findById(id)!.status).toBe("applied");
  });

  test("3a 낡은 클라이언트: 적용 직후 revision 으로 되돌린 뒤 수정 요청하면 revision 비교에 걸린다", async () => {
    const pair = await flaggedPair(store, "억새");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "left_newer");
    await approve(id);
    const readByStaleClient = revisionOf(db, pair.older); // 적용 직후 값(N+1)
    await undoConflictMergeProposal(deps, repo, id, ACTOR);
    expect(revisionOf(db, pair.older)).toBe(readByStaleClient + 1);
    await updateSharedMemory(store, {
      nodeId: pair.older, expectedRevision: readByStaleClient + 1, requestId: "user-edit", actor: ACTOR,
      content: "가상 억새 공원은 화요일 오전에만 문을 닫는다",
    });
    const stale = retractSharedMemory(store, { nodeId: pair.older, expectedRevision: readByStaleClient, requestId: "stale-client", actor: ACTOR });
    await expect(stale).rejects.toBeInstanceOf(SharedMemoryMutationError);
    await expect(stale).rejects.toMatchObject({ code: "CONFLICT" });
    expect(statusOf(db, pair.older)).toBe("active");
  });

  test("3b revision 을 올리지 않는 변경(다른 쌍의 충돌 아님) 뒤 undo 는 409, 그 사이 변경은 남는다", async () => {
    const pair = await flaggedPair(store, "들꽃");
    const third = await store.addNode({ content: "가상 들꽃 공원은 화요일 저녁에 문을 닫는다" });
    await store.addEdge({ sourceId: third, targetId: pair.older, relation: "contradicts", provenance: "system", sourceNodeId: third, weight: 0.7 });
    const id = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict");
    await approve(id);
    const revisionBefore = revisionOf(db, pair.older);
    await dismissConflict(store, { aId: third, bId: pair.older, actor: ACTOR });
    expect(revisionOf(db, pair.older)).toBe(revisionBefore); // revision 은 그대로인데 메타데이터가 바뀌었다
    const outcome = await undoConflictMergeProposal(deps, repo, id, ACTOR);
    expect(outcome).toMatchObject({ ok: false, status: 409, body: { code: "CLEANUP_UNDO_STALE" } });
    if (outcome.ok) throw new Error("undo should have been refused");
    expect(outcome.body.changedNodeIds).toContain(pair.older);
    const others = readConflictDismissals((await store.getNode(pair.older))!.metadata).map((d) => d.otherId);
    expect(others).toEqual(expect.arrayContaining([pair.newer, third]));
  });

  test("되돌리기는 applied 인 두 새 종류만 — pending·undone·다른 종류는 400", async () => {
    const pair = await flaggedPair(store, "솔숲");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict");
    expect(await undoConflictMergeProposal(deps, repo, id, ACTOR)).toMatchObject({ ok: false, status: 400 });
    await approve(id);
    expect(await undoConflictMergeProposal(deps, repo, id, ACTOR)).toMatchObject({ ok: true });
    expect(await undoConflictMergeProposal(deps, repo, id, ACTOR)).toMatchObject({ ok: false, status: 400 });
    const other = repo.insert("metadata_fill", { nodeId: pair.older, field: "place", value: "가상 광장" });
    expect(await undoConflictMergeProposal(deps, repo, other, ACTOR)).toMatchObject({ ok: false, status: 400 });
    expect(await undoConflictMergeProposal(deps, repo, "cp_missing", ACTOR)).toMatchObject({ ok: false, status: 404 });
  });
});
