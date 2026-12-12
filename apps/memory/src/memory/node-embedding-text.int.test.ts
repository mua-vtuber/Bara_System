/**
 * memory/node-embedding-text.int.test.ts — 기억 벡터를 태그·분류 사슬을 뗀 본문으로 만드는 저장 경로와, 옛 벡터(사슬 포함)와
 * 새 벡터가 섞인 DB 의 검색·저장 중복 관문·충돌 1차 거름(단계 H3, 방침 P5).
 *
 * 실제 SQLite(+sqlite-vec) + 실제 bge-m3. 모의 객체 없음. 옛 벡터 행은 H3 이전 저장 경로가 남긴 모습 그대로 만든다:
 * 벡터 = 본문 전체 임베딩, embedding_text = NULL. 모든 글과 이름은 지어낸 것이다.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { conflictThresholdsOf, storeDuplicateThresholdOf } from "../embedding/factory.ts";
import { cosineSimilarity } from "../embedding/vector-utils.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { checkDuplicateBeforeStore, DuplicateMemoryError } from "../server-internal/write-guard/duplicate-check.ts";
import { ConflictChecker } from "./conflict-checker.ts";
import {
  findStaleEmbeddingInputNodeIds,
  nodeEmbeddingText,
  storedEmbeddingTextOf,
} from "./node-embedding-text.ts";

const PROJECT = "prj_dalbit_garden";
const CHAIN = "#프로젝트:코딩, #코딩:달빛정원, #AI기록,";
const chained = (body: string) => `${CHAIN} ${body}`;
/** 같은 벡터로 보는 하한 — 같은 글을 같은 방식(한 건씩, 또는 같은 묶음)으로 임베딩하면 같은 벡터다. */
const SAME_SINGLE = 0.9999;
/** 다른 글로 만든 벡터임을 보는 상한 — 사슬을 뗀 글과 사슬 있는 글의 벡터는 이보다 멀다. */
const DIFFERENT_TEXT_MAX = 0.999;

const LONG_BODY = [
  "결정: 달빛정원 앱의 물주기 알림은 화분마다 따로 시각을 정하지 않고 하루 한 번 오전 7시에 몰아서 보낸다.",
  "이유: 시험 사용자 다섯 명 가운데 넷이 알림이 하루에 여러 번 오면 끈다고 답했고, 한 번에 몰아 보낸 주에는 끄는 사람이 없었다.",
  "대안: 화분별 알림을 그대로 두고 조용한 시간만 정하는 방식도 견줬지만 설정 화면이 두 단계 늘어 뺐다.",
  "남은 일: 흙 습도 센서가 붙은 화분은 몰아 보내기에서 빼고 센서 값이 기준 아래로 내려갈 때만 알린다.",
].join("\n");

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: embedder.dimension });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => {
  db.close();
});

function embeddingTextColumn(id: number): string | null {
  return (db.query("SELECT embedding_text AS t FROM knowledge_nodes WHERE id = ?").get(id) as { t: string | null }).t;
}

async function storedVector(id: number): Promise<Float32Array> {
  const vector = await store.getVectorById(id);
  if (vector === null) throw new Error(`기억 ${id} 의 벡터가 없다`);
  return vector;
}

/** H3 이전 저장 경로가 남긴 행으로 되돌린다 — 벡터는 본문 전체 임베딩, embedding_text 는 NULL. */
async function makeLegacy(id: number): Promise<void> {
  const content = (db.query("SELECT content FROM knowledge_nodes WHERE id = ?").get(id) as { content: string }).content;
  const vector = await embedder.embed(content);
  db.transaction(() => {
    db.run("DELETE FROM vec_nodes WHERE node_id = ?", [id]);
    db.run("INSERT INTO vec_nodes (node_id, embedding) VALUES (?, ?)", [id, vector]);
    db.run("UPDATE knowledge_nodes SET embedding_text = NULL WHERE id = ?", [id]);
  })();
}

describe("저장 경로는 태그·분류 사슬을 뗀 본문으로 벡터를 만든다", () => {
  test("한 건 저장 — 사슬 있는 글은 뗀 본문 벡터와 그 글의 표시, 사슬 없는 글은 본문 벡터와 NULL", async () => {
    const tagged = await store.addNode({ content: chained("결정: 물주기 알림은 오전 7시에 보낸다."), project_id: PROJECT });
    const plain = await store.addNode({ content: "내일 저녁 7시 반 요가 수업" });
    const strippedText = "결정: 물주기 알림은 오전 7시에 보낸다.";
    expect(embeddingTextColumn(tagged)).toBe(strippedText);
    expect(embeddingTextColumn(plain)).toBeNull();
    expect(cosineSimilarity(await storedVector(tagged), await embedder.embed(strippedText))).toBeGreaterThan(SAME_SINGLE);
    expect(cosineSimilarity(await storedVector(plain), await embedder.embed("내일 저녁 7시 반 요가 수업"))).toBeGreaterThan(SAME_SINGLE);
    expect(findStaleEmbeddingInputNodeIds(db)).toEqual([]);
  });

  test("묶음 저장도 같은 규칙이다", async () => {
    const contents = [chained("메모: 씨앗 상자는 베란다 왼쪽 선반에 둔다."), "택배 상자 세 개 분리수거"];
    const results = await store.addNodesBatch(contents.map((content) => ({ content })));
    // 묶음 저장은 묶음 임베딩(채움 때문에 한 건씩과 조금 다르다)이므로 같은 글 묶음을 묶음으로 임베딩한 벡터와 견준다.
    const expected = await embedder.embedBatch(contents.map(nodeEmbeddingText));
    for (const [index, { id }] of results.entries()) {
      expect(embeddingTextColumn(id)).toBe(storedEmbeddingTextOf(contents[index]!));
      expect(cosineSimilarity(await storedVector(id), expected[index]!)).toBeGreaterThan(SAME_SINGLE);
    }
    const legacyBatch = await embedder.embedBatch(contents);
    expect(cosineSimilarity(await storedVector(results[0]!.id), legacyBatch[0]!)).toBeLessThan(DIFFERENT_TEXT_MAX);
    expect(findStaleEmbeddingInputNodeIds(db)).toEqual([]);
  });

  test("본문 고치기는 벡터와 표시를 함께 바꾼다(사슬을 빼면 표시가 NULL 이 된다)", async () => {
    const id = await store.addNode({ content: chained("결정: 물주기 알림은 오전 7시에 보낸다.") });
    const edited = "결정: 물주기 알림은 오전 8시에 보낸다.";
    expect(await store.editNodeContent({ nodeId: id, content: edited })).not.toBeNull();
    expect(embeddingTextColumn(id)).toBeNull();
    expect(cosineSimilarity(await storedVector(id), await embedder.embed(edited))).toBeGreaterThan(SAME_SINGLE);
    expect(findStaleEmbeddingInputNodeIds(db)).toEqual([]);
  });

  test("옛 벡터 행을 고치면 지금 규칙으로 다시 만들어 옛 입력 목록에서 빠진다", async () => {
    const id = await store.addNode({ content: chained("결정: 화분 사진은 한 달에 한 번 찍는다.") });
    await makeLegacy(id);
    expect(findStaleEmbeddingInputNodeIds(db)).toEqual([id]);
    await store.editNodeContent({ nodeId: id, content: chained("결정: 화분 사진은 두 주에 한 번 찍는다.") });
    expect(embeddingTextColumn(id)).toBe("결정: 화분 사진은 두 주에 한 번 찍는다.");
    expect(findStaleEmbeddingInputNodeIds(db)).toEqual([]);
  });

  test("휴지통에서 되살리면 지금 규칙으로 다시 임베딩하고 그 표시를 적는다(옛 벡터 행이었어도)", async () => {
    const content = chained("결정: 분갈이는 봄과 가을에만 한다.");
    const id = await store.addNode({ content });
    await makeLegacy(id);
    expect((await store.trashNodes([id], "cascade")).movedIds).toEqual([id]);
    expect(await store.restoreArchived(id, "node-embedding-text-test")).not.toBeNull();
    expect(embeddingTextColumn(id)).toBe(nodeEmbeddingText(content));
    expect(cosineSimilarity(await storedVector(id), await embedder.embed(nodeEmbeddingText(content)))).toBeGreaterThan(SAME_SINGLE);
    expect(findStaleEmbeddingInputNodeIds(db)).toEqual([]);
  });
});

describe("옛 벡터(사슬 포함)와 새 벡터가 섞인 DB", () => {
  test("옛 입력 목록은 사슬 있는 옛 벡터 행만 가리킨다(사슬 없는 옛 행·새 행은 빠진다)", async () => {
    const legacyTagged = await store.addNode({ content: chained("메모: 거름은 한 달에 한 번 준다.") });
    const legacyPlain = await store.addNode({ content: "우산 챙기기" });
    const fresh = await store.addNode({ content: chained("메모: 물받이는 주말마다 비운다.") });
    await makeLegacy(legacyTagged);
    await makeLegacy(legacyPlain);
    expect(findStaleEmbeddingInputNodeIds(db)).toEqual([legacyTagged]);
    expect(embeddingTextColumn(fresh)).not.toBeNull();
  });

  test("벡터 검색은 옛 행과 새 행을 모두 제 질문의 첫 줄로 찾는다", async () => {
    const legacy = await store.addNode({ content: chained("결정: 물주기 알림은 오전 7시에 한 번 몰아서 보낸다."), project_id: PROJECT });
    const fresh = await store.addNode({ content: chained("결정: 흙 습도 센서 값은 십 분마다 읽어 기록한다."), project_id: PROJECT });
    await store.addNode({ content: "내일 저녁 7시 반 요가 수업" });
    await makeLegacy(legacy);
    expect((await store.searchByVector("물주기 알림은 몇 시에 보내?", 3))[0]!.nodeId).toBe(legacy);
    expect((await store.searchByVector("습도 센서는 얼마나 자주 읽어?", 3))[0]!.nodeId).toBe(fresh);
  });

  test("저장 중복 관문은 옛 벡터 행과 거의 같은 새 글을 중복으로 잡는다", async () => {
    const legacy = await store.addNode({ content: chained(LONG_BODY), project_id: PROJECT });
    await makeLegacy(legacy);
    const nearCopy = chained(`${LONG_BODY}\n덧붙임: 이 내용은 다음 정기 회의에서 한 번 더 확인한다.`);
    const threshold = storeDuplicateThresholdOf("bge-m3");
    let caught: unknown = null;
    try {
      await checkDuplicateBeforeStore(store, nearCopy, threshold, [PROJECT]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DuplicateMemoryError);
    expect((caught as DuplicateMemoryError).existingId).toBe(legacy);
    expect((caught as DuplicateMemoryError).similarity).toBeGreaterThanOrEqual(threshold);
  });

  test("충돌 1차 거름은 옛 벡터 행과 바뀐 사실을 담은 새 글을 후보로 고른다", async () => {
    const legacy = await store.addNode({ content: chained("결정: 달빛정원 주간 점검 회의는 화요일 오후 3시에 한다."), project_id: PROJECT });
    await makeLegacy(legacy);
    const newContent = chained("결정: 달빛정원 주간 점검 회의를 목요일 오후 3시로 옮겼다.");
    const fresh = await store.addNode({ content: newContent, project_id: PROJECT });
    const node = (await store.getNode(fresh))!;
    const checker = new ConflictChecker(store, { simLow: conflictThresholdsOf("bge-m3").conflictLow, mode: "flag" });
    const pairs = await checker.findPairs({
      newNodeId: fresh, content: node.content, memoryType: node.memoryType, vector: await storedVector(fresh), projectId: PROJECT,
    });
    expect(pairs.map((pair) => pair.node.id)).toContain(legacy);
  });
});
