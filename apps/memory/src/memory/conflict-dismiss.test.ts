/**
 * conflict-dismiss.test.ts — "충돌 아님" 쓰기(2026-12-08 단계 C 설계 6.3·6.6, 작업 C-5).
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3(store.addNode·편집이 임베딩한다) + 실제 저장소 함수. 충돌 엣지와 disputed 상태는
 * 충돌 검사가 남기는 모양 그대로 직접 넣는다. 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { claimHash } from "./claim-text.ts";
import { isDismissedPair, readConflictDismissals } from "./conflict-dismissal.ts";
import {
  ConflictDismissError, ConflictStateTransferOutsideTransactionError, dismissConflict, dismissConflictRecorded,
  recordConflictDismissalSync,
} from "./conflict-dismiss.ts";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => { db = openMemoryDatabase(":memory:"); store = new SqliteMemoryStore(db, embedder); });
afterEach(() => db.close());

const ACTOR = "client-tester";

async function contradicts(sourceId: number, targetId: number, weight = 0.7): Promise<void> {
  await store.addEdge({ sourceId, targetId, relation: "contradicts", provenance: "system", sourceNodeId: sourceId, weight });
}

async function flaggedPair(disputed = false) {
  const older = await store.addNode({ content: "가상 숲길 찻집은 수요일에 쉰다" });
  const newer = await store.addNode({
    content: "가상 숲길 찻집은 수요일에도 문을 연다",
    ...(disputed ? { metadata: { sharedMemory: { status: "disputed", revision: 1 } } } : {}),
  });
  await contradicts(newer, older);
  return { older, newer };
}

function edgeCount(a: number, b: number): number {
  return (db.query(`SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts'
    AND ((source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?))`).get(a, b, b, a) as { n: number }).n;
}

async function node(id: number) {
  return (await store.getNode(id))!;
}

async function expectDismissError(work: Promise<unknown>, code: string): Promise<void> {
  try {
    await work;
    throw new Error("ConflictDismissError expected");
  } catch (error) {
    expect(error).toBeInstanceOf(ConflictDismissError);
    expect((error as ConflictDismissError).code).toBe(code as ConflictDismissError["code"]);
  }
}

describe("dismissConflict", () => {
  test("충돌 아님은 엣지를 지우고 양쪽에 기록한다", async () => {
    const { older, newer } = await flaggedPair();
    await contradicts(older, newer, 0.6); // 반대 방향 엣지도 함께 지워진다
    const before = store.getDbRevision();
    const result = await dismissConflict(store, { aId: newer, bId: older, actor: ACTOR, reason: "서로 다른 지점 이야기" });
    expect(result).toEqual({ pair: [older, newer], alreadyDismissed: false, reconciledNodeIds: [] });
    expect(edgeCount(older, newer)).toBe(0);
    const [o, n] = [await node(older), await node(newer)];
    const oRecords = readConflictDismissals(o.metadata);
    const nRecords = readConflictDismissals(n.metadata);
    expect(oRecords).toEqual([expect.objectContaining({
      otherId: newer, selfClaimHash: claimHash(o.content), otherClaimHash: claimHash(n.content), actor: ACTOR, reason: "서로 다른 지점 이야기",
    })]);
    expect(nRecords).toEqual([expect.objectContaining({ otherId: older, actor: ACTOR })]);
    // 공유 기억 revision 은 그대로, DB 개정 번호는 올라간다(검색 캐시가 옛 표시를 돌려주지 않게).
    expect(o.metadata.sharedMemory).toBeUndefined();
    expect(n.metadata.sharedMemory).toBeUndefined();
    expect(store.getDbRevision()).toBeGreaterThan(before);
    expect(isDismissedPair(o, n)).toBe(true);
  });

  test("hide 의 disputed 쪽은 active 로 돌아온다", async () => {
    const { older, newer } = await flaggedPair(true);
    const result = await dismissConflict(store, { aId: older, bId: newer, actor: ACTOR });
    expect(result.reconciledNodeIds).toEqual([newer]);
    expect((await node(newer)).metadata.sharedMemory).toMatchObject({ status: "active", revision: 2 });
  });

  test("두 번 부르면 alreadyDismissed, 아무것도 바꾸지 않는다", async () => {
    const { older, newer } = await flaggedPair();
    await dismissConflict(store, { aId: older, bId: newer, actor: ACTOR });
    const metadataBefore = db.query("SELECT id, metadata_json FROM knowledge_nodes ORDER BY id").all();
    const revisionBefore = store.getDbRevision();
    const second = await dismissConflictRecorded(store, { aId: newer, bId: older, actor: "another-client" });
    expect(second.result).toEqual({ pair: [older, newer], alreadyDismissed: true, reconciledNodeIds: [] });
    expect(second.changes).toEqual({ nodes: [], insertedRows: [], deletedRows: [], updatedRows: [] });
    expect(db.query("SELECT id, metadata_json FROM knowledge_nodes ORDER BY id").all()).toEqual(metadataBefore);
    expect(store.getDbRevision()).toBe(revisionBefore);
  });

  test("엣지 없는 쌍은 CONFLICT_NOT_FOUND", async () => {
    const a = await store.addNode({ content: "가상 바닷가 서점은 일요일에 쉰다" });
    const b = await store.addNode({ content: "가상 바닷가 서점은 일요일 오전만 연다" });
    await expectDismissError(dismissConflict(store, { aId: a, bId: b, actor: ACTOR }), "CONFLICT_NOT_FOUND");
  });

  test("같은 id·0 이하·행위자 없음은 INVALID_INPUT, 없는 기억은 NOT_FOUND", async () => {
    const { older } = await flaggedPair();
    await expectDismissError(dismissConflict(store, { aId: older, bId: older, actor: ACTOR }), "INVALID_INPUT");
    await expectDismissError(dismissConflict(store, { aId: 0, bId: older, actor: ACTOR }), "INVALID_INPUT");
    await expectDismissError(dismissConflict(store, { aId: older, bId: older + 1, actor: "" }), "INVALID_INPUT");
    await expectDismissError(dismissConflict(store, { aId: older, bId: 9999, actor: ACTOR }), "NOT_FOUND");
  });

  test("dismissConflictRecorded 의 기록은 실제로 지운 엣지·바뀐 메타데이터와 같다", async () => {
    const { older, newer } = await flaggedPair(true);
    await contradicts(older, newer, 0.65);
    const edgesBefore = db.query(`SELECT * FROM knowledge_edges WHERE relation = 'contradicts' ORDER BY id`).all() as Array<Record<string, unknown>>;
    const nodesBefore = new Map((db.query("SELECT id, metadata_json, updated_at FROM knowledge_nodes").all() as
      Array<{ id: number; metadata_json: string; updated_at: string | null }>).map((row) => [row.id, row]));
    const { result, changes } = await dismissConflictRecorded(store, { aId: older, bId: newer, actor: ACTOR });
    expect(result.alreadyDismissed).toBe(false);
    const deleted = [...changes.deletedRows].sort((x, y) => (x.row.id as number) - (y.row.id as number));
    expect(deleted).toEqual(edgesBefore.map((row) => ({ table: "knowledge_edges", row })));
    expect(changes.insertedRows).toEqual([]);
    expect(changes.nodes.map((change) => change.id)).toEqual([older, newer]);
    for (const change of changes.nodes) {
      const before = nodesBefore.get(change.id)!;
      expect(change.before).toEqual({ metadataJson: before.metadata_json, updatedAt: before.updated_at });
      const now = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(change.id) as { metadata_json: string };
      expect(change.after.metadataJson).toBe(now.metadata_json);
      expect(readConflictDismissals(JSON.parse(change.after.metadataJson))).toHaveLength(1);
    }
    // disputed 였던 쪽은 재판정으로 풀린 값까지 after 에 담긴다.
    expect(changes.nodes.find((change) => change.id === newer)!.after).toMatchObject({ status: "active", revision: 2 });
  });

  test("본문을 고쳐도 충돌 아님 기록은 남는다(효력은 해시가 달라져 사라진다)", async () => {
    const { older, newer } = await flaggedPair();
    await dismissConflict(store, { aId: older, bId: newer, actor: ACTOR });
    await store.editNodeContent({ nodeId: newer, content: "가상 숲길 찻집은 이제 목요일에 쉰다", editor: ACTOR, editSource: "api" });
    const [o, n] = [await node(older), await node(newer)];
    expect(readConflictDismissals(n.metadata)).toEqual([expect.objectContaining({ otherId: older })]);
    expect(readConflictDismissals(o.metadata)).toEqual([expect.objectContaining({ otherId: newer })]);
    expect(isDismissedPair(o, n)).toBe(false);
  });

  test("같은 상대의 옛 기록은 새 기록으로 교체된다 — 양쪽 다 기록 1개, 새 해시(작업 Cx2)", async () => {
    const { older, newer } = await flaggedPair();
    await dismissConflict(store, { aId: older, bId: newer, actor: ACTOR, reason: "처음 판단" });
    const edited = "가상 숲길 찻집은 이제 목요일에 쉰다";
    await store.editNodeContent({ nodeId: newer, content: edited, editor: ACTOR, editSource: "api" });
    // 고친 본문으로 다시 충돌 후보가 된 모양을 둔다.
    await contradicts(newer, older);
    const again = await dismissConflict(store, { aId: newer, bId: older, actor: "another-client", reason: "다시 봐도 다른 이야기" });
    expect(again.alreadyDismissed).toBe(false);
    const [o, n] = [await node(older), await node(newer)];
    const oRecords = readConflictDismissals(o.metadata);
    const nRecords = readConflictDismissals(n.metadata);
    expect(oRecords).toEqual([expect.objectContaining({
      otherId: newer, otherClaimHash: claimHash(edited), actor: "another-client", reason: "다시 봐도 다른 이야기",
    })]);
    expect(nRecords).toEqual([expect.objectContaining({
      otherId: older, selfClaimHash: claimHash(edited), actor: "another-client",
    })]);
    expect(isDismissedPair(o, n)).toBe(true);
  });
});

describe("recordConflictDismissalSync", () => {
  test("호출자 트랜잭션 밖이면 이름 붙은 오류", async () => {
    const { older, newer } = await flaggedPair();
    expect(() => recordConflictDismissalSync(db, { aId: older, bId: newer, actor: ACTOR }))
      .toThrow(ConflictStateTransferOutsideTransactionError);
  });

  test("엣지 없는 두 노드에도 기록을 쓰고 엣지·revision 은 건드리지 않는다", async () => {
    const a = await store.addNode({ content: "가상 산마루 우체국은 토요일에 쉰다", metadata: { sharedMemory: { status: "active", revision: 3 } } });
    const b = await store.addNode({ content: "가상 산마루 우체국은 토요일 오후에 연다" });
    const outcome = db.transaction(() => recordConflictDismissalSync(db, { aId: a, bId: b, actor: ACTOR, at: "2026-12-08 09:00:00" }))();
    expect(outcome).toEqual({ alreadyDismissed: false });
    const [na, nb] = [await node(a), await node(b)];
    expect(isDismissedPair(na, nb)).toBe(true);
    expect(readConflictDismissals(na.metadata)[0]).toMatchObject({ otherId: b, dismissedAt: "2026-12-08 09:00:00", actor: ACTOR });
    expect(na.metadata.sharedMemory).toEqual({ status: "active", revision: 3 });
    expect(edgeCount(a, b)).toBe(0);
    // 같은 쌍을 다시 쓰면 이미 유효하다.
    expect(db.transaction(() => recordConflictDismissalSync(db, { aId: b, bId: a, actor: ACTOR }))()).toEqual({ alreadyDismissed: true });
  });
});
