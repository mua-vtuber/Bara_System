/**
 * server-internal/routes/search-touch.int.test.ts — 접근 기록은 응답에 실은 노드만 고친다(D1a / 판정 R35 가·R55).
 *
 * 검색기(HybridRetriever)는 DB 에 쓰지 않고, runSearchPipeline 이 응답을 다 만든 뒤 돌려준 노드만 갱신한다.
 * 실제 SQLite + 실제 bge-m3 + 실제 retriever + 실제 SearchCache(mock 없음). 글 내용은 전부 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../../embedding/factory.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { SearchCache } from "../../memory/search-cache.ts";
import { Reranker } from "../../memory/reranker.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemoryApiDeps } from "../types.ts";
import { runSearchPipeline } from "./search-service.ts";

let embedder: Bgem3Embedder;
let reranker: Reranker;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  // 회신 건수를 1건으로 좁힌 실제 리랭커 — 잘려 나간 후보는 접근 기록이 안 바뀌어야 한다.
  reranker = new Reranker({
    model: MEMORY_DEFAULTS.reranker.model,
    topKInput: 10,
    topKOutput: 1,
    host: "local",
    maxPairTokens: MEMORY_DEFAULTS.reranker.maxPairTokens,
  });
  await reranker.load();
}, 360_000);

const OLD_ACCESS = "2020-01-01 00:00:00";
const QUERY = "자작 로스터기 원두 배전 온도";
const RELATED = "자작 로스터기로 원두를 배전할 때 온도를 천천히 올린다";
const UNRELATED = "화성 탐사선이 착륙 직전 궤도를 수정하는 방법";

let db: Database;
let store: SqliteMemoryStore;
let deps: MemoryApiDeps;

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
  deps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store,
    retriever: new HybridRetriever(store, embedder),
    assembler: new ContextAssembler(),
    searchCache: new SearchCache(),
  };
});
afterEach(() => db.close());

/** 접근 시각을 아주 옛 값으로 고정해 두고, 이후 갱신 여부를 눈으로 가릴 수 있게 한다. */
function resetAccess(ids: number[]): void {
  for (const id of ids) {
    db.query("UPDATE knowledge_nodes SET last_accessed_at = ?, access_count = 0 WHERE id = ?").run(OLD_ACCESS, id);
  }
}

function access(id: number): { count: number; at: string } {
  const row = db
    .query("SELECT access_count AS count, last_accessed_at AS at FROM knowledge_nodes WHERE id = ?")
    .get(id) as { count: number; at: string };
  return row;
}

function search(body: Record<string, unknown>, applyResultFloor = false): Promise<Record<string, unknown>> {
  return runSearchPipeline(deps, body as never, new URLSearchParams(), { applyResultFloor });
}

describe("접근 기록 — 돌려준 결과만", () => {
  test("하한으로 떨어진 노드는 그대로, 응답에 실린 노드만 +1", async () => {
    const related = await store.addNode({ content: RELATED });
    const unrelated = await store.addNode({ content: UNRELATED });
    resetAccess([related, unrelated]);

    // 검색기만 부르면 둘 다 후보지만(아래 단언) DB 는 안 바뀐다.
    const candidates = await deps.retriever.retrieve(QUERY, { limit: 10 });
    expect(candidates.map((r) => r.node.id)).toContain(unrelated);
    expect(access(unrelated).count).toBe(0);
    expect(access(related).count).toBe(0);

    const res = await search({ query: QUERY, responseMode: "index", limit: 10 }, true);
    const ids = (res.results as Array<{ id: number }>).map((r) => r.id);
    expect(ids).toContain(related);
    expect(ids).not.toContain(unrelated);

    expect(access(related).count).toBe(1);
    expect(access(related).at).not.toBe(OLD_ACCESS);
    expect(access(unrelated).count).toBe(0);
    expect(access(unrelated).at).toBe(OLD_ACCESS);
  });

  test("full 모드도 응답에 실린 노드만 +1", async () => {
    const related = await store.addNode({ content: RELATED });
    const unrelated = await store.addNode({ content: UNRELATED });
    resetAccess([related, unrelated]);

    const res = await search({ query: QUERY, limit: 10 }, true);
    const ids = (res.results as Array<{ id: number }>).map((r) => r.id);
    expect(ids).toContain(related);
    expect(ids).not.toContain(unrelated);
    expect(access(related).count).toBe(1);
    expect(access(unrelated).count).toBe(0);
  });

  test("결과 0건이면 아무 노드도 고치지 않는다", async () => {
    const unrelated = await store.addNode({ content: UNRELATED });
    resetAccess([unrelated]);
    const res = await search({ query: QUERY, responseMode: "index", limit: 10 }, true);
    expect((res.results as unknown[]).length).toBe(0);
    expect(access(unrelated).count).toBe(0);
  });

  test("같은 질의를 다시 불러 캐시에 적중해도 응답 노드는 다시 +1", async () => {
    const related = await store.addNode({ content: RELATED });
    resetAccess([related]);

    await search({ query: QUERY, responseMode: "index", limit: 10 }, true);
    expect(access(related).count).toBe(1);

    const cacheSizeBefore = deps.searchCache!.size;
    await search({ query: QUERY, responseMode: "index", limit: 10 }, true);
    expect(deps.searchCache!.size).toBe(cacheSizeBefore); // 새 칸이 안 생겼으니 두 번째는 캐시 적중
    expect(access(related).count).toBe(2);
  });

  test("리랭커가 회신 건수로 잘라낸 후보는 접근 기록이 그대로", async () => {
    const first = await store.addNode({ content: RELATED });
    const second = await store.addNode({ content: "로스터기 배전 온도는 원두 종류마다 다르게 맞춘다" });
    resetAccess([first, second]);
    deps.reranker = reranker;

    // 리랭커가 회신 건수(topKOutput 1)로 자르는 것은 full 모드다 — index 는 요청 건수까지 돌려준다(단계 D 설계 7.1).
    const res = await search({ query: QUERY, limit: 10 });
    const ids = (res.results as Array<{ id: number }>).map((r) => r.id);
    expect(ids.length).toBe(1);
    const [kept] = ids;
    const dropped = kept === first ? second : first;
    expect(access(kept!).count).toBe(1);
    expect(access(dropped).count).toBe(0);
    expect(access(dropped).at).toBe(OLD_ACCESS);
  });

  test("추출 문장이 원본으로 접힌 index 응답 뒤 원본과 추출 문장 모두 갱신된다", async () => {
    const parent = await store.addNode({ content: "오늘 작업 메모 전체 기록, 여러 주제가 섞여 있다", sourceType: "auto_capture" });
    const extract = await store.addNode({ content: RELATED, sourceType: "llm_extract" });
    await store.addEdge({
      sourceId: extract, targetId: parent, relation: "merged_into", provenance: "system", sourceNodeId: extract, weight: 1,
    });
    resetAccess([parent, extract]);

    const res = await search({ query: QUERY, responseMode: "index", limit: 10 });
    const ids = (res.results as Array<{ id: number }>).map((r) => r.id);
    expect(ids).toContain(parent); // 추출 문장은 원본 줄로 접혀 나온다
    expect(ids).not.toContain(extract);

    expect(access(parent).count).toBe(1);
    expect(access(parent).at).not.toBe(OLD_ACCESS);
    expect(access(extract).count).toBe(1);
    expect(access(extract).at).not.toBe(OLD_ACCESS);
  });

  test("full 모드도 원본으로 바뀐 추출 문장의 접근 기록을 갱신한다(단계 E 판정 R92 — 자동 휴지통 가치 점수)", async () => {
    const parent = await store.addNode({ content: "오늘 작업 메모 전체 기록, 여러 주제가 섞여 있다", sourceType: "auto_capture" });
    const extract = await store.addNode({ content: RELATED, sourceType: "llm_extract" });
    await store.addEdge({
      sourceId: extract, targetId: parent, relation: "merged_into", provenance: "system", sourceNodeId: extract, weight: 1,
    });
    resetAccess([parent, extract]);

    const res = await search({ query: QUERY, limit: 10 });
    const ids = (res.results as Array<{ id: number }>).map((r) => r.id);
    // full 은 추출 문장을 원본으로 바꿔 싣는다(dedupChildToParent) — 맞은 것은 추출 문장이다.
    expect(ids).toContain(parent);
    expect(ids).not.toContain(extract);

    expect(access(parent).count).toBe(1);
    expect(access(extract).count).toBe(1);
    expect(access(extract).at).not.toBe(OLD_ACCESS);
  });
});
