/**
 * 편집 뒤 충돌 재검사(작업 C-3c, 설계 16.10.3) — 실제 SQLite + 합성 벡터 + 실제 저장 뒤 충돌 검사 대기열.
 *
 * recheckAfterEdit 는 엣지를 쓰지 않고 고친 기억을 대기열에 넣기만 한다. 판정은 실제 OllamaClient 가 시험용 판정 HTTP
 * 서버(정해 둔 판정 값)를 불러 실제 판정기가 해석한다. 대기열 drain() 뒤 판정된 엣지만 본다. 옛 supersedes 권위는 그대로다.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { recheckAfterEdit } from "./conflict-checker.ts";
import type { ConflictScanQueue } from "./conflict-scan-queue.ts";
import { readSharedMemory } from "./shared-memory-contract.ts";
import {
  startConflictJudgeChatServer, verdictReply, type ConflictJudgeChatServer,
} from "../test-utils/conflict-judge-chat-server.ts";
import { chatServerConflictJudge, createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";

let db: Database;
let store: SqliteMemoryStore;
let judgeServer: ConflictJudgeChatServer | null;
let queue: ConflictScanQueue | null;

function vector(sim: number): Float32Array {
  const result = new Float32Array(1024); result[0] = sim; result[1] = Math.sqrt(1 - sim * sim); return result;
}

/** 판정 서버가 늘 같은 판정 값을 주는 hide 방식 대기열. */
function hideQueue(
  verdict: "contradiction" | "compatible",
  aiRecordsDecompose: () => boolean = () => false,
): { q: ConflictScanQueue; server: ConflictJudgeChatServer } {
  const server = startConflictJudgeChatServer(() => verdictReply(verdict));
  judgeServer = server;
  const q = createTestConflictScan(store, new Bgem3Embedder(), { judge: chatServerConflictJudge(server.url), mode: "hide", aiRecordsDecompose });
  queue = q;
  return { q, server };
}

function contradictsCount(): number {
  return (db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts'").get() as { n: number }).n;
}

beforeEach(() => {
  db = openMemoryDatabase(":memory:");
  store = new SqliteMemoryStore(db, new Bgem3Embedder());
  judgeServer = null;
  queue = null;
});
afterEach(async () => {
  if (queue) await queue.stop();
  judgeServer?.stop();
  db.close();
});

test.each(["source", "target"])("editing the %s endpoint cannot undo an existing supersedes edge", async (endpoint) => {
  const old = await store.addNode({ content: "커피 옛 사실", author: "owner", importance: 0.49, embedding: vector(1) });
  const current = await store.addNode({ content: "커피 새 사실", author: "owner", embedding: vector(0.7) });
  await store.addEdge({ sourceId: current, targetId: old, relation: "supersedes", provenance: "system", sourceNodeId: current, weight: 0.7 });
  const { q } = hideQueue("compatible");
  const outcome = recheckAfterEdit(q, endpoint === "source" ? current : old);
  // 두 끝 모두 대기열에 들어간다(supersedes 엣지는 생애 상태를 바꾸지 않는다). 판정이 양립이라 엣지가 없다.
  expect(outcome).toEqual({ status: "queued", warning: null });
  await q.drain();
  expect(contradictsCount()).toBe(0);
  expect(await store.getSupersededNodeIds([old])).toEqual(new Set([old]));
  expect((await store.getNode(old))!.importance).toBe(0.49);
  expect(await store.getRevisionsForNode(old)).toEqual([]);
});

test("편집 응답 안에서는 엣지가 없고, 대기열이 모순이라 판정한 뒤 고친 기억만 disputed 가 된다(같은 작성자)", async () => {
  const old = await store.addNode({ content: "커피 옛 사실", author: "owner", importance: 0.7, embedding: vector(1) });
  const edited = await store.addNode({ content: "커피 변경 사실", author: "owner", embedding: vector(0.7) });
  const { q, server } = hideQueue("contradiction");
  expect(recheckAfterEdit(q, edited)).toEqual({ status: "queued", warning: null });
  expect(contradictsCount()).toBe(0);
  await q.drain();
  expect(server.requests().length).toBeGreaterThan(0);
  expect(contradictsCount()).toBe(1);
  expect(readSharedMemory((await store.getNode(edited))!.metadata).status).toBe("disputed");
  expect(readSharedMemory((await store.getNode(old))!.metadata).status).toBe("active");
  expect((await store.getNode(old))!.importance).toBe(0.7);
  expect(await store.getSupersededNodeIds([old])).toEqual(new Set());
});

test("여러 문장 원본을 고쳐도 재검사하지 않는다(단계 C 16.1)", async () => {
  await store.addNode({ content: "커피 원두는 산미가 적은 것을 산다. 그라인더는 매주 청소한다.", author: "owner", embedding: vector(1) });
  const edited = await store.addNode({ content: "커피 원두는 산미가 강한 것을 산다. 필터는 종이를 쓴다.", author: "owner", embedding: vector(0.7) });
  const { q, server } = hideQueue("contradiction");
  expect(recheckAfterEdit(q, edited)).toEqual({ status: "skipped", warning: null });
  await q.drain();
  expect(server.requests()).toHaveLength(0);
  expect(contradictsCount()).toBe(0);
  expect(readSharedMemory((await store.getNode(edited))!.metadata)).toMatchObject({ status: "active", revision: 0 });
});

test("판정기가 꺼져 있으면 넣지 않고 꺼진 사유를 경고로 돌려준다", async () => {
  const edited = await store.addNode({ content: "커피 변경 사실", author: "owner", embedding: vector(0.7) });
  const q = createTestConflictScan(store, new Bgem3Embedder());
  queue = q;
  const outcome = recheckAfterEdit(q, edited);
  expect(outcome.status).toBe("disabled");
  expect(outcome.warning).toStartWith("conflict check disabled: ");
  expect(contradictsCount()).toBe(0);
});

test("재분해가 켜져 있어도 사람 한 문장 메모를 고치면 대기열에 들어가 판정된 엣지가 생긴다(작업 Cx2)", async () => {
  const old = await store.addNode({ content: "커피 옛 사실", author: "owner", embedding: vector(1) });
  const edited = await store.addNode({ content: "커피 변경 사실", author: "owner", embedding: vector(0.7) });
  const { q, server } = hideQueue("contradiction", () => true);
  // 재분해는 AI 기록만 다시 나눈다 — 사람 원본은 decompose_on 으로 빠지지 않는다(옛 동작: skipped, 엣지 0).
  expect(recheckAfterEdit(q, edited)).toEqual({ status: "queued", warning: null });
  await q.drain();
  expect(server.requests().length).toBeGreaterThan(0);
  expect(contradictsCount()).toBe(1);
  expect(readSharedMemory((await store.getNode(edited))!.metadata).status).toBe("disputed");
  expect(readSharedMemory((await store.getNode(old))!.metadata).status).toBe("active");
});
