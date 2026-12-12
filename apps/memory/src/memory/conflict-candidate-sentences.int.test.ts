/**
 * conflict-candidate-sentences.int.test.ts — 후보 고르기의 종류 규칙과 후보 문장 펼침
 * (2026-12-08 단계 C 16.7.3, 16.8.1 판정 R74).
 *
 *  - 여러 문장 AI 원본 후보는 공급자를 주면 문장으로 펼쳐 견준다. 다섯 문장 중 한 문장만 어긋나면 글 전체
 *    벡터로는 띠 밖이라 쌍이 없고, 펼치면 그 문장으로 쌍이 된다. 재분해가 켜져 있으면 펼치지 않는다.
 *  - requireSameType:false 면 fact·preference 후보는 종류와 무관하게 들어오고 그 밖 종류는 빠진다.
 *  - AI 기록 원본 후보는 재분해가 꺼져 있으면 저장 종류(insight 등)를 보지 않는다. 사람 기록은 그대로 종류를 본다.
 *  - 엣지는 저장 뒤 충돌 검사 대기열이 판정 뒤에만 쓴다(작업 C-3c). 판정은 실제 OllamaClient 가 시험용 판정 HTTP 서버를
 *    부른다(펼침으로 찾은 상대에 엣지가 붙는지를 보는 시험이라 판정 값을 고정한다).
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3(펼침 시험). 종류 규칙 시험은 벡터를 직접 넣어 띠 안을 결정론적으로 만든다.
 * 글은 모두 지어낸 것이다.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { cosineSimilarity } from "../embedding/vector-utils.ts";
import { EMBEDDING_CONFLICT_THRESHOLDS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { ConflictChecker, ConflictCheckerAiRecordsDecomposeMissingError } from "./conflict-checker.ts";
import { createCandidateSentenceVectorSource } from "./conflict-sentence-vectors.ts";
import { AI_AUTHORED_PLATFORM } from "./ai-authored.ts";
import type { MemoryType } from "./types.ts";
import { startConflictJudgeChatServer, verdictReply } from "../test-utils/conflict-judge-chat-server.ts";
import { chatServerConflictJudge, createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";

const BGE_M3 = EMBEDDING_CONFLICT_THRESHOLDS["bge-m3"];
const BAND = { simLow: BGE_M3.conflictLow };

// 다섯 문장 AI 기록 — 셋째 문장만 새 메모와 어긋난다(bge-m3 실측: 글 전체 0.49, 셋째 문장 0.84).
const AI_RECORD = "새 노트북은 다음 달에 도착한다. 사무실 온도는 23도로 맞춘다. 답변은 한국어로 해 주세요. "
  + "주말에는 등산 모임이 있다. 고양이 사료는 월초에 주문한다.";
const AI_RECORD_OPPOSED = "답변은 한국어로 해 주세요.";
const HUMAN_MEMO = "답변은 영어로 해 주세요";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => db.close());

describe("후보 문장 펼침(16.7.3)", () => {
  async function seed() {
    const record = await store.addNode({
      content: AI_RECORD, memoryType: "preference", sourceType: "user_explicit",
      author: "claude-code", platform: AI_AUTHORED_PLATFORM,
    });
    const memo = await store.addNode({ content: HUMAN_MEMO, memoryType: "preference", sourceType: "user_explicit", author: "owner" });
    const memoVector = (await store.getVectorById(memo))!;
    const whole = cosineSimilarity(memoVector, (await store.getVectorById(record))!);
    const sentence = cosineSimilarity(memoVector, await embedder.embed(AI_RECORD_OPPOSED));
    console.log(`[candidate-sentences] 새 메모 × AI 기록 글 전체 ${whole.toFixed(3)}, × 어긋난 문장 ${sentence.toFixed(3)}`);
    expect(whole).toBeLessThan(BAND.simLow);
    expect(sentence).toBeGreaterThanOrEqual(BAND.simLow);
    const args = { newNodeId: memo, content: HUMAN_MEMO, vector: memoVector, memoryType: "preference" };
    return { record, memo, args };
  }

  test("새 한 문장 × 여러 문장 AI 원본: 펼침 없이는 쌍 0, 펼치면 쌍 1 이고 matchedText 가 어긋난 문장", async () => {
    const { record, args } = await seed();
    let decompose = false;
    const checker = new ConflictChecker(store, { ...BAND, aiRecordsDecompose: () => decompose });

    expect(await checker.findPairs(args)).toEqual([]);

    const pairs = await checker.findPairs({
      ...args, candidateSentences: createCandidateSentenceVectorSource({ db, embedder, aiRecordsDecompose: () => decompose }),
    });
    expect(pairs.map((pair) => pair.node.id)).toEqual([record]);
    expect(pairs[0]!.matchedText).toBe(AI_RECORD_OPPOSED);

    // 재분해가 켜지면 AI 기록도 추출 문장이 있으므로 펼치지 않는다.
    decompose = true;
    expect(await checker.findPairs({
      ...args, candidateSentences: createCandidateSentenceVectorSource({ db, embedder, aiRecordsDecompose: () => decompose }),
    })).toEqual([]);
  }, 60_000);

  test("대기열이 펼쳐서 찾은 상대를 판정하고 모순이면 엣지가 붙는다(엣지는 원본 노드에)", async () => {
    const { record, memo } = await seed();
    const server = startConflictJudgeChatServer(() => verdictReply("contradiction"));
    const queue = createTestConflictScan(store, embedder, { judge: chatServerConflictJudge(server.url) });
    try {
      expect(queue.enqueue(memo).status).toBe("queued");
      await queue.drain();
      // 판정기가 본 상대 쪽 글은 글 전체가 아니라 어긋난 문장이다.
      expect(server.requests().map((request) => request.b)).toContain(AI_RECORD_OPPOSED);
      expect(db.query("SELECT source_id, target_id FROM knowledge_edges WHERE relation = 'contradicts'").all())
        .toEqual([{ source_id: memo, target_id: record }]);
    } finally {
      await queue.stop();
      server.stop();
    }
  }, 60_000);

  test("공급자는 같은 (노드, 주장 해시) 를 한 번만 임베딩한다", async () => {
    const { args } = await seed();
    const checker = new ConflictChecker(store, { ...BAND, aiRecordsDecompose: () => false });
    let batches = 0;
    const counted = Object.create(embedder) as Bgem3Embedder;
    counted.embedBatch = async (texts: string[]) => { batches += 1; return embedder.embedBatch(texts); };
    const source = createCandidateSentenceVectorSource({ db, embedder: counted, aiRecordsDecompose: () => false });
    await checker.findPairs({ ...args, candidateSentences: source });
    await checker.findPairs({ ...args, candidateSentences: source });
    expect(batches).toBe(1);
  }, 60_000);
});

describe("종류 규칙(16.7.3 requireSameType, 16.8.1 AI 기록 원본)", () => {
  const vector = (similarity: number) => {
    const v = new Float32Array(1024);
    v[0] = similarity;
    v[1] = Math.sqrt(1 - similarity * similarity);
    return v;
  };
  const addAt = (content: string, memoryType: MemoryType, similarity: number, platform = "dashboard") =>
    store.addNode({ content, memoryType, sourceType: "user_explicit", author: "owner", platform, embedding: vector(similarity) });
  async function newFact() {
    const id = await addAt("커피 원두 새 사실", "fact", 1);
    return { newNodeId: id, content: "커피 원두", vector: vector(1), memoryType: "fact" };
  }
  const ids = (pairs: Array<{ node: { id: number } }>) => pairs.map((pair) => pair.node.id).sort((a, b) => a - b);

  test("requireSameType:false 면 preference 후보도 fact 새 쪽의 후보가 되고, fact·preference 가 아닌 후보는 빠진다", async () => {
    const preference = await addAt("커피 원두 선호", "preference", 0.7);
    const insight = await addAt("커피 원두 통찰", "insight", 0.7);
    const args = await newFact();
    const checker = new ConflictChecker(store, { ...BAND, aiRecordsDecompose: () => false });

    expect(ids(await checker.findPairs(args))).toEqual([]);
    const loose = ids(await checker.findPairs({ ...args, requireSameType: false }));
    expect(loose).toEqual([preference]);
    expect(loose).not.toContain(insight);
  });

  test("같은 프로젝트의 AI insight 기록이 사실 새 쪽의 후보가 된다 / 사람의 insight 는 아니다 / 재분해를 켜면 AI insight 도 아니다", async () => {
    const aiInsight = await addAt("커피 원두 AI 통찰", "insight", 0.7, AI_AUTHORED_PLATFORM);
    const humanInsight = await addAt("커피 원두 사람 통찰", "insight", 0.7);
    const args = await newFact();
    let decompose = false;
    const checker = new ConflictChecker(store, { ...BAND, aiRecordsDecompose: () => decompose });

    expect(ids(await checker.findPairs(args))).toEqual([aiInsight]);
    expect(ids(await checker.findPairs(args))).not.toContain(humanInsight);
    decompose = true;
    expect(ids(await checker.findPairs(args))).toEqual([]);
  });

  test("AI 기록 원본 후보의 종류를 판단해야 하는데 재분해 설정 읽기가 없으면 이름 붙은 오류로 멈춘다", async () => {
    await addAt("커피 원두 AI 통찰", "insight", 0.7, AI_AUTHORED_PLATFORM);
    const args = await newFact();
    const checker = new ConflictChecker(store, BAND);
    await expect(checker.findPairs(args)).rejects.toThrow(ConflictCheckerAiRecordsDecomposeMissingError);
  });

  test("질문으로 저장된 AI 기록은 종류를 보지 않는 규칙에서도 빠진다", async () => {
    await store.addNode({
      content: "커피 원두 AI 질문", memoryType: "insight", sourceType: "user_explicit", author: "owner",
      platform: AI_AUTHORED_PLATFORM, embedding: vector(0.7), metadata: { inputKind: "question" },
    });
    const args = await newFact();
    const checker = new ConflictChecker(store, { ...BAND, aiRecordsDecompose: () => false });
    expect(await checker.findPairs(args)).toEqual([]);
  });
});
