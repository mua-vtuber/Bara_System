/**
 * conflict-mode.int.test.ts — 충돌 후보 처리 방식(search.conflictMode)과 후보 고르기/엣지 쓰기 나눔
 * (2026-12-08 단계 C 3.3·3.5·16.7.3·16.10.7, 작업 C-3c).
 *
 *  - flag(기본): 어긋난 두 선호를 저장해도 둘 다 active, contradicts 엣지만 남는다. 새 기억이 기본 검색에 보인다.
 *  - hide: 새 쪽과 상대의 작성자가 둘 다 비어 있지 않고 같을 때만 새 쪽이 disputed·revision+1·memory_revisions
 *    "충돌 후보" 줄. 작성자가 다르면 flag 처럼 엣지만 남고 둘 다 active(C-3c 작성자 규칙).
 *  - findConflictPairCandidates 는 DB 에 쓰지 않고, 그 결과의 상대가 대기열이 판정 뒤 쓴 엣지의 상대와 같다.
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 저장 뒤 충돌 검사 대기열. 판정은 실제 OllamaClient 가 시험용 판정 HTTP
 * 서버(정해 둔 판정 값)를 부른다 — 처리 방식을 보는 시험이라 판정 값을 고정한다. 두 선호의 유사도는 실행마다 재서
 * 하한 이상인지 먼저 단언한다.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { cosineSimilarity } from "../embedding/vector-utils.ts";
import { EMBEDDING_CONFLICT_THRESHOLDS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { ConflictChecker, findConflictPairCandidates, type ConflictPairCandidate } from "./conflict-checker.ts";
import type { JudgedConflictPair } from "./conflict-judge.ts";
import type { ConflictScanQueue } from "./conflict-scan-queue.ts";
import { getMemoryVisibilitySnapshot } from "./shared-memory-read.ts";
import { readSharedMemory } from "./shared-memory-contract.ts";
import type { ConflictMode } from "../settings/memory-settings-types.ts";
import {
  startConflictJudgeChatServer, verdictReply, type ConflictJudgeChatServer,
} from "../test-utils/conflict-judge-chat-server.ts";
import { CHAT_SERVER_JUDGE_MODEL, chatServerConflictJudge, createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";

const BGE_M3 = EMBEDDING_CONFLICT_THRESHOLDS["bge-m3"];
const BAND = { simLow: BGE_M3.conflictLow };
// 어긋난 두 선호(지어낸 글). bge-m3 실측 약 0.75.
const OLD_PREFERENCE = "답변은 한국어로 해 주세요";
const NEW_PREFERENCE = "앞으로 답변은 영어로 받고 싶다";
// 지어낸 작성자 이름 둘.
const AUTHOR_A = "writer-a";
const AUTHOR_B = "writer-b";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
let judgeServer: ConflictJudgeChatServer;
let queue: ConflictScanQueue | null;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  judgeServer = startConflictJudgeChatServer(() => verdictReply("contradiction"));
  queue = null;
});
afterEach(async () => {
  if (queue) await queue.stop();
  judgeServer.stop();
  db.close();
});

async function addPreference(content: string, author = AUTHOR_A): Promise<number> {
  return store.addNode({ content, memoryType: "preference", sourceType: "user_explicit", author });
}

async function seedPair(oldAuthor = AUTHOR_A, newAuthor = AUTHOR_A): Promise<{ oldId: number; newId: number; similarity: number }> {
  const oldId = await addPreference(OLD_PREFERENCE, oldAuthor);
  const newId = await addPreference(NEW_PREFERENCE, newAuthor);
  const similarity = cosineSimilarity((await store.getVectorById(newId))!, (await store.getVectorById(oldId))!);
  expect(similarity).toBeGreaterThanOrEqual(BAND.simLow);
  return { oldId, newId, similarity };
}

/** 새 쪽을 대기열에 넣고 판정·쓰기가 끝날 때까지 기다린다. */
async function scanNew(mode: ConflictMode, newId: number): Promise<void> {
  const q = createTestConflictScan(store, embedder, { judge: chatServerConflictJudge(judgeServer.url), mode });
  queue = q;
  expect(q.enqueue(newId).status).toBe("queued");
  await q.drain();
}

/** 판정이 모순이라 한 쌍(시험 자료) — 엣지 쓰기 단계만 보는 시험이 쓴다. */
function asJudged(pairs: readonly ConflictPairCandidate[], newText: string): JudgedConflictPair[] {
  return pairs.map((pair) => ({ ...pair, verdict: "contradiction", judgeModel: CHAT_SERVER_JUDGE_MODEL, newText }));
}

function contradicts(): Array<{ source_id: number; target_id: number }> {
  return db.query("SELECT source_id, target_id FROM knowledge_edges WHERE relation = 'contradicts' ORDER BY source_id, target_id")
    .all() as Array<{ source_id: number; target_id: number }>;
}

function candidateRevisionRows(): number {
  return (db.query("SELECT COUNT(*) AS n FROM memory_revisions WHERE reason LIKE '충돌 후보%'").get() as { n: number }).n;
}

/** 쓰기 여부를 비교할 표 내용 — 엣지, 노드 metadata·updated_at, 개정 기록. */
function tableState(): string {
  return JSON.stringify({
    edges: db.query("SELECT * FROM knowledge_edges ORDER BY id").all(),
    nodes: db.query("SELECT id, metadata_json, updated_at FROM knowledge_nodes ORDER BY id").all(),
    revisions: db.query("SELECT * FROM memory_revisions ORDER BY id").all(),
  });
}

describe("처리 방식 — flag(기본)와 hide", () => {
  test("flag: 어긋난 두 선호를 저장해도 둘 다 active, 대기열 판정 뒤 엣지 하나", async () => {
    const { oldId, newId, similarity } = await seedPair();
    console.log(`[conflict-mode] 두 선호 bge-m3 유사도 ${similarity.toFixed(3)}`);

    await scanNew("flag", newId);

    // 모순 판정은 두 순서로 묻는다(conflict-judge.ts 두 순서 규칙) — 쌍 하나에 요청 둘.
    expect(judgeServer.requests()).toHaveLength(2);
    expect(readSharedMemory((await store.getNode(newId))!.metadata)).toMatchObject({ status: "active", revision: 0 });
    expect(readSharedMemory((await store.getNode(oldId))!.metadata)).toMatchObject({ status: "active", revision: 0 });
    expect(contradicts()).toEqual([{ source_id: newId, target_id: oldId }]);
    expect(candidateRevisionRows()).toBe(0);
  }, 60_000);

  test("hide + 같은 작성자: 새 쪽만 disputed", async () => {
    const { oldId, newId } = await seedPair(AUTHOR_A, AUTHOR_A);

    await scanNew("hide", newId);

    expect(readSharedMemory((await store.getNode(newId))!.metadata)).toMatchObject({ status: "disputed", revision: 1 });
    expect(readSharedMemory((await store.getNode(oldId))!.metadata)).toMatchObject({ status: "active", revision: 0 });
    expect(contradicts()).toEqual([{ source_id: newId, target_id: oldId }]);
    expect(candidateRevisionRows()).toBe(1);
  }, 60_000);

  test("hide + 다른 작성자: 둘 다 active 그대로이고 엣지 하나만 남는다(C-3c 작성자 규칙)", async () => {
    const { oldId, newId } = await seedPair(AUTHOR_A, AUTHOR_B);

    await scanNew("hide", newId);

    expect(readSharedMemory((await store.getNode(newId))!.metadata)).toMatchObject({ status: "active", revision: 0 });
    expect(readSharedMemory((await store.getNode(oldId))!.metadata)).toMatchObject({ status: "active", revision: 0 });
    expect(contradicts()).toEqual([{ source_id: newId, target_id: oldId }]);
    expect(candidateRevisionRows()).toBe(0);
  }, 60_000);

  test("hide + 한쪽 작성자가 비면 숨기지 않는다", async () => {
    const { oldId, newId } = await seedPair("", "");

    await scanNew("hide", newId);

    expect(readSharedMemory((await store.getNode(newId))!.metadata)).toMatchObject({ status: "active", revision: 0 });
    expect(readSharedMemory((await store.getNode(oldId))!.metadata).status).toBe("active");
    expect(contradicts()).toEqual([{ source_id: newId, target_id: oldId }]);
  }, 60_000);

  test("flag 에서 새 기억이 기본 검색에 나온다", async () => {
    const { oldId, newId } = await seedPair();
    await scanNew("flag", newId);
    const snapshot = getMemoryVisibilitySnapshot(store);
    expect(snapshot.isAllowed(newId)).toBe(true);
    expect(snapshot.isAllowed(oldId)).toBe(true);
  }, 60_000);

  test("flag 도 낙관적 확인을 한다 — 고르기 뒤 새 쪽 본문이 바뀌면 쓰지 않는다", async () => {
    const { newId } = await seedPair();
    const checker = new ConflictChecker(store, BAND);
    const vector = (await store.getVectorById(newId))!;
    const pairs = await checker.findPairs({ newNodeId: newId, content: NEW_PREFERENCE, vector, memoryType: "preference" });
    expect(pairs).toHaveLength(1);
    const node = (await store.getNode(newId))!;
    const expected = { revision: readSharedMemory(node.metadata).revision, content: node.content };
    db.query("UPDATE knowledge_nodes SET content = ? WHERE id = ?").run("앞으로 답변은 일본어로 받고 싶다", newId);

    const written = await checker.writePairEdges(newId, expected, asJudged(pairs, NEW_PREFERENCE));

    expect(written).toMatchObject({ hits: [], stale: true });
    expect(contradicts()).toEqual([]);
  }, 60_000);
});

describe("후보 고르기와 엣지 쓰기 나눔(단계 C 16.7.3)", () => {
  test("같은 입력에서 findConflictPairCandidates 의 상대와 대기열이 판정 뒤 쓴 엣지의 상대가 같고, 고르기는 DB 에 쓰지 않는다", async () => {
    const { oldId, newId } = await seedPair();
    // 상대가 둘인 경우도 덮는다 — 같은 주제의 다른 선호 하나를 더 둔다(새 선호와 유사도 0.749, 1차 거름 conflictLow 위).
    const another = await addPreference("앞으로 답변은 짧게 받고 싶다");
    const vector = (await store.getVectorById(newId))!;
    const args = { newNodeId: newId, content: NEW_PREFERENCE, vector, memoryType: "preference" };

    const before = tableState();
    const pairs = await findConflictPairCandidates(store, args, BAND);
    expect(tableState()).toBe(before);

    await scanNew("hide", newId);
    const pairIds = pairs.map((pair) => pair.node.id).sort((a, b) => a - b);
    expect(pairIds).toContain(oldId);
    expect(pairIds).toContain(another);
    expect(judgeServer.requests()).toHaveLength(pairIds.length * 2); // 쌍마다 두 순서
    expect(contradicts().map((edge) => edge.target_id).sort((a, b) => a - b)).toEqual(pairIds);
    for (const pair of pairs) expect(pair.matchedText).toBe(pair.node.content);
  }, 60_000);

  test("writePairEdges 는 revisionAfter 를 돌려준다 — flag 는 그대로, hide(같은 작성자)는 자기가 올린 값", async () => {
    const { newId } = await seedPair();
    const vector = (await store.getVectorById(newId))!;
    const args = { newNodeId: newId, content: NEW_PREFERENCE, vector, memoryType: "preference" };
    const expected = { revision: 0, content: NEW_PREFERENCE };

    const flag = new ConflictChecker(store, BAND);
    const flagPairs = asJudged(await flag.findPairs(args), NEW_PREFERENCE);
    expect(await flag.writePairEdges(newId, expected, flagPairs)).toMatchObject({ revisionAfter: 0, stale: false });
    db.query("DELETE FROM knowledge_edges WHERE relation = 'contradicts'").run();

    const hide = new ConflictChecker(store, { ...BAND, mode: "hide" });
    const written = await hide.writePairEdges(newId, expected, asJudged(await hide.findPairs(args), NEW_PREFERENCE));
    expect(written.hits).toHaveLength(1);
    expect(written).toMatchObject({ revisionAfter: 1, stale: false });
    expect(readSharedMemory((await store.getNode(newId))!.metadata).revision).toBe(1);
  }, 60_000);
});
