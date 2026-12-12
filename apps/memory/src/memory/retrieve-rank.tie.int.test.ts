/**
 * retrieve-rank 동점 순서 — 점수가 같은 후보는 넣은 순서와 상관없이 노드 번호 오름차순(D1a / 판정 R35 다).
 *
 * 실제 SQLite + 실제 bge-m3 임베더로 만든 노드를 그대로 쓴다(mock 없음). 글 내용은 지어낸 것이다.
 * 벡터·글자 통로의 동점 순서도 같은 DB 에서 직접 확인한다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { searchOriginsByVectorInProjects } from "../db/store-internal/search-repo-vec-fts.ts";
import { rankCandidates, type RankChannelSignals, type RankSettings } from "./retrieve-rank.ts";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
}, 180_000);

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => db.close());

const SETTINGS: RankSettings = {
  limit: 10,
  halfLifeDays: 30,
  importanceHalfLifeDays: 90,
  effectiveRrfBlendWeight: 1,
  effectiveBm25CrossWeight: 0,
  cueGraphBoostFactor: 1,
  effectiveGraphBoost: 1,
  effectiveBm25Boost: 1,
  effectiveVectorBoost: 1,
  effectiveConceptBoost: 1,
  effectiveImageVecBoost: 1,
  effectivePrecisionWeight: 0,
  effectiveMentionBoostPerCount: 0,
  effectivePrecisionMode: "max",
};

const EMPTY_MAP = new Map<number, number>();
const EMPTY_SET = new Set<number>();
const SIGNALS: RankChannelSignals = {
  bm25RrfRaw: EMPTY_MAP, vectorRrfRaw: EMPTY_MAP, graphRrfRaw: EMPTY_MAP, conceptRrfRaw: EMPTY_MAP,
  imageVecRrfRaw: EMPTY_MAP, calibratedVector: EMPTY_MAP, calibratedImageVec: EMPTY_MAP,
  vectorFloor: 0, imageVecFloor: 0, vectorMagnitude: EMPTY_MAP, imageVecMagnitude: EMPTY_MAP,
  vectorIds: EMPTY_SET, ftsIds: EMPTY_SET, graphIds: EMPTY_SET, conceptIdsSet: EMPTY_SET,
  imageVecIdsSet: EMPTY_SET, personIdsSet: EMPTY_SET,
};

describe("최종 정렬 — 점수가 같으면 노드 번호 오름차순", () => {
  test("같은 점수의 두 후보를 어느 순서로 넣어도 [작은 번호, 큰 번호]", async () => {
    const a = await store.addNode({ content: "정원에 토마토 모종을 옮겨 심었다" });
    const b = await store.addNode({ content: "도서관에서 빌린 지도책을 반납했다" });
    // 두 노드의 시각 칸을 같게 맞춰 점수가 정확히 같아지게 한다.
    db.query("UPDATE knowledge_nodes SET last_accessed_at = '2026-01-01 00:00:00', importance = 0.5 WHERE id IN (?, ?)").run(a, b);
    const nodes = await store.getNodesByIds([a, b]);
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    expect(a).toBeLessThan(b);

    const rank = (order: number[]) =>
      rankCandidates(
        store, {}, SETTINGS, SIGNALS,
        new Map(order.map((id) => [id, 0.25] as [number, number])),
        nodeMap, EMPTY_SET, EMPTY_MAP, 0,
      ).trimmed;

    const forward = rank([a, b]);
    const reversed = rank([b, a]);
    expect(forward[0]!.score).toBe(forward[1]!.score);
    expect(forward.map((r) => r.node.id)).toEqual([a, b]);
    expect(reversed.map((r) => r.node.id)).toEqual([a, b]);
  });
});

describe("벡터·글자 통로 — 같은 거리·같은 순위는 노드 번호 오름차순", () => {
  async function addTwinsWithSameVector(): Promise<[number, number, Float32Array]> {
    const a = await store.addNode({ content: "정원에 토마토 모종을 옮겨 심었다 가" });
    const b = await store.addNode({ content: "정원에 토마토 모종을 옮겨 심었다 나" });
    // 두 노드의 벡터를 같은 값으로 맞춘 뒤, 큰 번호를 먼저 다시 넣어 저장 순서를 뒤집는다.
    const vec = await embedder.embed("정원에 토마토 모종을 옮겨 심었다");
    for (const id of [b, a]) {
      db.query("DELETE FROM vec_nodes WHERE node_id = ?").run(id);
      db.query("INSERT INTO vec_nodes (node_id, embedding) VALUES (?, ?)").run(id, vec);
    }
    return [a, b, vec];
  }

  test("searchByVectorRaw: 거리가 같으면 번호 오름차순(필터 있음·없음 모두)", async () => {
    const [a, b, vec] = await addTwinsWithSameVector();
    const open = await store.searchByVectorRaw(vec, 10);
    expect(open.map((h) => h.nodeId)).toEqual([a, b]);
    expect(open[0]!.distance).toBe(open[1]!.distance);
    const filtered = await store.searchByVectorRaw(vec, 10, [b, a]);
    expect(filtered.map((h) => h.nodeId)).toEqual([a, b]);
  });

  test("searchOriginsByVectorInProjects: 거리가 같으면 번호 오름차순", async () => {
    const [a, b, vec] = await addTwinsWithSameVector();
    const hits = await searchOriginsByVectorInProjects(db, embedder, vec, 10, null);
    expect(hits.map((h) => h.nodeId)).toEqual([a, b]);
  });

  test("searchByFts: 같은 글자 순위는 번호 오름차순", async () => {
    // 낱말 구성이 같은 두 글 — 글자 순위가 같다.
    const a = await store.addNode({ content: "토마토 모종 정원 가" });
    const b = await store.addNode({ content: "토마토 모종 정원 나" });
    const hits = await store.searchByFts("토마토 모종", 10);
    const ids = hits.map((h) => h.nodeId);
    expect(ids.indexOf(a)).toBeLessThan(ids.indexOf(b));
  });
});

describe("관련도 눈금 — 최댓값은 limit 으로 자르기 전 모든 후보에서 구한다(D2, 단계 E 판정 R92)", () => {
  test("관련도 최댓값을 가진 후보가 limit 밖으로 밀려도 남은 후보의 눈금은 그 최댓값 기준", async () => {
    const hot = await store.addNode({ content: "옛 방식의 퇴비 만들기 순서" });
    const a = await store.addNode({ content: "새 방식의 퇴비 만들기 순서" });
    const b = await store.addNode({ content: "퇴비통 뚜껑을 닫아 두는 이유" });
    db.query("UPDATE knowledge_nodes SET last_accessed_at = '2026-01-01 00:00:00', importance = 0.5 WHERE id IN (?, ?, ?)").run(hot, a, b);
    const nodes = await store.getNodesByIds([hot, a, b]);
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const relevance = new Map<number, number>([[hot, 0.9], [a, 0.6], [b, 0.55]]);

    // hot 은 관련도가 가장 크지만 대체된 기억이라(supersede 감점) 최종 점수에서 a·b 뒤로 밀리고, limit 2 에 잘린다.
    const { trimmed, afterFiltering } = rankCandidates(
      store, { now: new Date("2026-01-02T00:00:00Z") }, { ...SETTINGS, limit: 2 }, SIGNALS,
      relevance, nodeMap, new Set([hot]), EMPTY_MAP, 0,
    );
    expect(afterFiltering).toBe(3);
    expect(trimmed.map((r) => r.node.id)).toEqual([a, b]);
    // 남은 후보의 눈금은 잘린 hot 의 관련도(0.9)로 나눈 값이다 — 남은 것 중 최댓값(0.6)으로 나눴다면 a 가 1 이 된다.
    expect(trimmed[0]!.components.relevanceScaled).toBeCloseTo(0.6 / 0.9, 12);
    expect(trimmed[1]!.components.relevanceScaled).toBeCloseTo(0.55 / 0.9, 12);
    expect(trimmed[0]!.components.relevanceScaled).toBeLessThan(1);
  });
});
