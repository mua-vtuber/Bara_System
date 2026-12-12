/**
 * 접근 이력만 다른 두 기억 — 관련도가 높은 글이 최근에 본 덜 관련된 글에 밀리지 않는다(D2 / 설계 10.4).
 *
 * D2 전에는 관련도 두 항(RRF·벡터 정밀 항)의 점수 폭이 최근성·중요도 항의 폭과 같은 크기라,
 * 오래 안 본 관련 글이 방금 본 덜 관련된 글에 밀렸다. D2 는 관련도 합을 그 질의 후보 중
 * 최댓값으로 나눠 0~1 로 맞춘다(가중치는 그대로).
 *
 * 실제 SQLite + 실제 bge-m3 를 쓴다(mock 없음). 리랭커는 검색기 밖(search-service)이라 여기엔 없다.
 * 글 내용은 모두 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { nowKst, pastCutoffInZone } from "../db/store-internal/helpers.ts";
import { HybridRetriever } from "./retriever.ts";

const DAY_MS = 24 * 3600 * 1000;
/** A 의 마지막 접근 — 180일 전(설계 10.4). */
const STALE_ACCESS_DAYS = 180;
const SAME_IMPORTANCE = 0.5;
const QUERY = "베란다 화분에 물 주는 주기를 일주일에 한 번으로 정했다";
const CLOSE_CONTENT = "베란다 화분에 물 주는 주기를 일주일에 한 번으로 정했다. 흙이 마르면 조금 더 준다.";
const LOOSE_CONTENT = "동네 꽃집에서 작은 다육이 하나와 배양토 한 봉지를 샀다.";
/** 굳음 방지 — 같은 질의를 되풀이하는 횟수(설계 10.4). */
const REPEAT_COUNT = 5;

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
}, 180_000);

let db: Database;
let store: SqliteMemoryStore;
let retriever: HybridRetriever;
let closeId: number;
let looseId: number;

beforeEach(async () => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
  retriever = new HybridRetriever(store, embedder);
  closeId = await store.addNode({ content: CLOSE_CONTENT });
  looseId = await store.addNode({ content: LOOSE_CONTENT });
  // 저장 시각은 설정 시간대 벽시계 글자로 적힌다(touchNodesBatch 와 같은 양식).
  const staleAt = pastCutoffInZone(Date.now() - STALE_ACCESS_DAYS * DAY_MS);
  const update = db.query("UPDATE knowledge_nodes SET last_accessed_at = ?, importance = ? WHERE id = ?");
  update.run(staleAt, SAME_IMPORTANCE, closeId);
  update.run(nowKst(), SAME_IMPORTANCE, looseId);
});
afterEach(() => db.close());

function positionOf(ids: number[], id: number): number {
  const index = ids.indexOf(id);
  if (index < 0) throw new Error(`검색 결과에 노드 ${id} 가 없다: [${ids.join(", ")}]`);
  return index;
}

describe("접근 이력만 다른 두 기억", () => {
  test("질의를 거의 담은 A(180일 전 접근)가 느슨한 B(방금 접근)보다 앞", async () => {
    const results = await retriever.retrieve(QUERY);
    const ids = results.map((r) => r.node.id);
    const close = results[positionOf(ids, closeId)]!;
    const loose = results[positionOf(ids, looseId)]!;
    console.log(
      `[access-history] A score=${close.score} recency=${close.components.recency} ` +
        `B score=${loose.score} recency=${loose.components.recency}`,
    );
    expect(positionOf(ids, closeId)).toBeLessThan(positionOf(ids, looseId));
  }, 60_000);

  test("굳음 방지 — 같은 질의 5번(응답 접근 갱신 포함) 뒤에도 A 가 앞", async () => {
    for (let i = 0; i < REPEAT_COUNT; i++) {
      const results = await retriever.retrieve(QUERY);
      // 응답에 실린 노드만 접근 기록을 고친다(search-service 의 touchReturnedNodes 와 같은 호출).
      await store.touchNodesBatch(results.map((r) => r.node.id));
      const ids = results.map((r) => r.node.id);
      expect(positionOf(ids, closeId)).toBeLessThan(positionOf(ids, looseId));
    }
  }, 120_000);
});
