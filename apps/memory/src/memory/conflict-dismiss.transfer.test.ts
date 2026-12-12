/**
 * conflict-dismiss.transfer.test.ts — "충돌 아님" 기록과 열린 엣지 옮기기(2026-12-08 단계 C 설계 16.8.6, 작업 C-5).
 *
 * 옛 파생 문장 S(원본 A 에 merged_into 로 붙음)의 기록·엣지를 A 로 옮긴다. 실제 SQLite(:memory:) + 실제 bge-m3. 엣지·
 * 기록·상태는 직접 넣는다. 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { isDismissedPair, readConflictDismissals } from "./conflict-dismissal.ts";
import {
  ConflictStateTransferOutsideTransactionError, recordConflictDismissalSync, transferConflictStateSync,
} from "./conflict-dismiss.ts";
import { SharedMemoryChangeRecorder } from "./shared-memory-change-set.ts";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => { db = openMemoryDatabase(":memory:"); store = new SqliteMemoryStore(db, embedder); });
afterEach(() => db.close());

const ACTOR = "client-tester";
const EDGE_CREATED_AT = "2026-11-30 08:00:00";

function edge(sourceId: number, targetId: number, weight: number): void {
  db.query(`INSERT INTO knowledge_edges (source_id, target_id, relation, provenance, source_node_id, weight, created_at)
    VALUES (?, ?, 'contradicts', 'system', ?, ?, ?)`).run(sourceId, targetId, sourceId, weight, EDGE_CREATED_AT);
}

function contradictsRows() {
  return db.query(`SELECT source_id, target_id, weight, provenance, source_node_id, created_at FROM knowledge_edges
    WHERE relation = 'contradicts' ORDER BY source_id, target_id`).all();
}

async function node(id: number) {
  return (await store.getNode(id))!;
}

/** 원본 A, 그 파생 문장 S·형제 문장 Sib, 상대들. */
async function scene() {
  const a = await store.addNode({ content: "가상 강변 공방 모임 기록: 공방은 금요일에 쉰다. 재료는 목요일에 들어온다." });
  const s = await store.addNode({ content: "가상 강변 공방은 금요일에 쉰다", sourceType: "llm_extract" });
  const sib = await store.addNode({ content: "가상 강변 공방 재료는 목요일에 들어온다", sourceType: "llm_extract" });
  for (const child of [s, sib]) {
    await store.addEdge({ sourceId: child, targetId: a, relation: "merged_into", provenance: "system", sourceNodeId: child, weight: 1 });
  }
  const x = await store.addNode({ content: "가상 강변 공방은 금요일 저녁에만 연다" });
  const y = await store.addNode({ content: "가상 강변 공방은 금요일에도 문을 연다" });
  const y2 = await store.addNode({ content: "가상 강변 공방은 금요일 오전에 연다" });
  const closed = await store.addNode({
    content: "가상 강변 공방은 금요일 내내 연다", metadata: { sharedMemory: { status: "retracted", revision: 1 } },
  });
  const stale = await store.addNode({ content: "가상 강변 공방은 금요일 점심에 연다" });
  return { a, s, sib, x, y, y2, closed, stale };
}

test("호출자 트랜잭션 밖이면 이름 붙은 오류", async () => {
  const { a, s } = await scene();
  expect(() => transferConflictStateSync(db, { fromNodeId: s, toNodeId: a, actor: ACTOR }))
    .toThrow(ConflictStateTransferOutsideTransactionError);
});

test("S→A: 기록은 A 기준으로, 열린 엣지는 방향·무게를 지켜 A 로, 겹치면 하나로, 계보·닫힌 상대는 옮기지 않는다", async () => {
  const { a, s, sib, x, y, y2, closed, stale } = await scene();
  db.transaction(() => {
    recordConflictDismissalSync(db, { aId: s, bId: x, actor: "earlier-client" });
    recordConflictDismissalSync(db, { aId: stale, bId: s, actor: "earlier-client" });
  })();
  // stale 의 본문이 바뀌어 S–stale 기록은 효력을 잃었다.
  await store.editNodeContent({ nodeId: stale, content: "가상 강변 공방은 이제 금요일 점심에 쉰다", editor: ACTOR, editSource: "api" });
  edge(s, y, 0.66);   // 옮겨진다
  edge(y2, s, 0.71);  // 방향 유지(y2 -> A), 그런데 이미 y2 -> A 가 있어 합쳐진다
  edge(y2, a, 0.58);
  edge(s, sib, 0.6);  // A 의 계보라 지워진다
  edge(s, closed, 0.62); // 철회된 상대라 그대로 남는다
  const recorder = new SharedMemoryChangeRecorder();
  const result = db.transaction(() => {
    const out = transferConflictStateSync(db, { fromNodeId: s, toNodeId: a, actor: ACTOR, at: "2026-12-08 11:00:00" }, recorder);
    recorder.finish(db);
    return out;
  })();
  expect(result.dismissalsWritten).toBe(1);
  expect(result.edgesMoved).toBe(1);
  expect(result.edgesMerged).toBe(1);
  expect(result.skipped).toEqual(expect.arrayContaining([
    { otherId: stale, reason: "hash_stale" },
    { otherId: sib, reason: "self_or_lineage" },
    { otherId: closed, reason: "counterpart_not_open" },
  ]));
  expect(result.skipped).toHaveLength(3);

  const [na, nx] = [await node(a), await node(x)];
  expect(isDismissedPair(na, nx)).toBe(true);
  expect(readConflictDismissals(na.metadata)).toEqual([expect.objectContaining({ otherId: x, actor: ACTOR, dismissedAt: "2026-12-08 11:00:00" })]);
  // S 의 기록은 지우지 않는다.
  expect(readConflictDismissals((await node(s)).metadata).map((r) => r.otherId)).toEqual([x, stale]);
  expect(contradictsRows()).toEqual([
    { source_id: a, target_id: y, weight: 0.66, provenance: "system", source_node_id: a, created_at: EDGE_CREATED_AT },
    { source_id: s, target_id: closed, weight: 0.62, provenance: "system", source_node_id: s, created_at: EDGE_CREATED_AT },
    { source_id: y2, target_id: a, weight: 0.58, provenance: "system", source_node_id: y2, created_at: EDGE_CREATED_AT },
  ].sort((p, q) => p.source_id - q.source_id || p.target_id - q.target_id));
  // 상태는 바꾸지 않는다.
  expect(na.metadata.sharedMemory).toBeUndefined();
  // 바뀐 행이 수집기에 남는다: 지운 엣지 3개(y, y2, sib), 넣은 엣지 1개, 기록을 쓴 노드 A·X.
  const changes = recorder.changeSet();
  expect(changes.deletedRows).toHaveLength(3);
  expect(changes.insertedRows).toEqual([{ table: "knowledge_edges", key: { source_id: a, target_id: y, relation: "contradicts" } }]);
  expect(changes.nodes.map((change) => change.id)).toEqual([a, x]);
});

test("이미 A 와 충돌 아님인 상대의 엣지는 옮기지 않고 지운다", async () => {
  const { a, s, y } = await scene();
  db.transaction(() => recordConflictDismissalSync(db, { aId: a, bId: y, actor: ACTOR }))();
  edge(s, y, 0.66);
  const result = db.transaction(() => transferConflictStateSync(db, { fromNodeId: s, toNodeId: a, actor: ACTOR }))();
  expect(result).toEqual({ dismissalsWritten: 0, edgesMoved: 0, edgesMerged: 0, skipped: [] });
  expect(contradictsRows()).toEqual([]);
});

test("호출자 트랜잭션을 되돌리면 전부 원래대로", async () => {
  const { a, s, x, y } = await scene();
  db.transaction(() => recordConflictDismissalSync(db, { aId: s, bId: x, actor: ACTOR }))();
  edge(s, y, 0.66);
  const nodesBefore = db.query("SELECT id, metadata_json FROM knowledge_nodes ORDER BY id").all();
  const edgesBefore = db.query("SELECT * FROM knowledge_edges ORDER BY id").all();
  expect(() => db.transaction(() => {
    transferConflictStateSync(db, { fromNodeId: s, toNodeId: a, actor: ACTOR });
    throw new Error("caller rolls back");
  })()).toThrow("caller rolls back");
  expect(db.query("SELECT id, metadata_json FROM knowledge_nodes ORDER BY id").all()).toEqual(nodesBefore);
  expect(db.query("SELECT * FROM knowledge_edges ORDER BY id").all()).toEqual(edgesBefore);
});
