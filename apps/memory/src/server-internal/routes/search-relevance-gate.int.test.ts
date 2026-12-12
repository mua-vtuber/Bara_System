/**
 * search-relevance-gate.int.test.ts — 모든 후보가 리랭커 앞에서 관련도 판정을 받는다(단계 D 설계 6.6, 작업 D1b).
 *
 * 실 SQLite(:memory:) + 실 Bgem3Embedder + 실 HybridRetriever + 실 Reranker. mock 객체 0.
 * 글은 모두 지어낸 것이다. 커밋 해시 9c2fe1a07 은 평가 자료(D0)가 지어낸 해시를 그대로 쓴다.
 *
 * ## 코퍼스 실측 (2026-12-09 본 PC / bge-m3 q8 / 리랭커 bge-reranker-v2-m3 q8, scratchpad D1b/probe-gate.ts)
 *
 * 벡터 통로는 상위 20개(DEFAULT_VECTOR_K)만 돌려준다. 고양이 사료 글 23개가 질의와 cosine 0.59~0.79 라
 * 벡터 통로 20칸을 다 차지하고, "배당금 재투자 이유…" 글은 질의의 낱말 "이유" 때문에 글자 통로로만 들어온다.
 *
 *   "고양이 사료 브랜드 바꾼 이유" → 배당금 글: 벡터 통로 밖(vectorRawCosine 없음), 질의 cosine 0.3741,
 *                                  리랭커 0.00002. 옛 하한은 cosine 을 모른다며 통과시켰다.
 *   "9c2fe1a07 무슨 커밋이었지"   → 커밋 메모 cosine 0.5676·리랭커 0.976(예외 없이도 통과),
 *                                  회의록(해시가 끝에 한 번) cosine 0.3976·리랭커 0.072(식별자 예외로만 남음).
 *   "PostgreSQL 복제본 몇 대"     → PostgreSQL 백업 글 cosine 0.5604, 식별자 낱말 없음(예외 0).
 *
 * 수정 전 코드에서 "글자 통로로만 온 무관 글" 시험이 실패함을 확인했다(D1b 보고서 "먼저 확인할 것 1").
 */

import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { Reranker } from "../../memory/reranker.ts";
import { buildMemoryApi } from "../../server.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { resultFloorParamsOf, DEFAULT_EMBEDDER_MODEL } from "../../embedding/factory.ts";
import { runSearchPipeline } from "./search-service.ts";
import { resolveRerankerResultFloor, type RerankerFloorSetting } from "./search-result-floor.ts";
import type { MemoryApiDeps, ProcessingInfo } from "../types.ts";

const MODEL_LOAD_TIMEOUT_MS = 180_000;
const SEARCH_TIMEOUT_MS = 120_000;
/** 리랭커가 채점한 후보를 다 돌려받아 판정 효과만 보이게 한다(운영 5건 절단은 D1c 몫). */
const WIDE_TOP_K_OUTPUT = 30;

const CAT_FOOD_NOTES = [
  "고양이가 새 사료를 잘 먹지 않아서 다른 맛으로 바꿔 봤다",
  "고양이 사료에 곡물이 많이 들어 있으면 털이 푸석해진다고 들었다",
  "고양이 습식 사료를 하루 두 번 나눠 주기로 했다",
  "고양이가 사료를 토해서 동물병원에 다녀왔다",
  "고양이 사료 그릇을 도자기로 바꿨더니 턱드름이 줄었다",
  "고양이 건식 사료를 자동 급식기에 넣어 두었다",
  "고양이 체중이 늘어서 저칼로리 사료로 바꿨다",
  "고양이 사료를 대용량으로 사니 금방 눅눅해졌다",
  "고양이 간식을 줄이고 사료 양을 맞추기로 했다",
  "고양이가 연어 맛 사료를 제일 좋아한다",
  "고양이 사료 유통기한을 확인하는 습관을 들였다",
  "고양이에게 물을 더 먹이려고 습식 사료를 섞었다",
  "고양이 사료를 바꿀 때는 일주일에 걸쳐 섞어 주라고 한다",
  "고양이 신장에 좋은 처방 사료를 수의사가 권했다",
  "고양이 사료 샘플을 여러 개 받아서 비교해 봤다",
  "고양이가 사료 대신 화분 흙을 파헤쳤다",
  "고양이 사료 봉투를 지퍼백으로 옮겨 담았다",
  "고양이 사료에 들어간 단백질 함량을 비교했다",
  "고양이가 밤마다 사료 그릇 앞에서 운다",
  "고양이 사료를 정기 배송으로 신청했다",
  "고양이 알레르기 때문에 단일 단백질 사료를 골랐다",
  "고양이 사료 가격이 올라서 다른 곳에서 주문했다",
  "고양이가 사료를 먹고 나서 물을 많이 마신다",
];
/** 질의의 낱말 "이유" 만 같고 주제가 다른 글 — 글자 통로로만 들어온다. */
const LEXICAL_ONLY_UNRELATED = "배당금 재투자 이유를 세무사에게 물어봤다";
const COMMIT_MEMO = "커밋 9c2fe1a07 은 알림 묶음 간격을 15분으로 늘린 변경이다";
const MEETING_NOTES_WITH_HASH =
  "주간 회의록: 점심 메뉴 투표 결과는 비빔밥, 주차장 바닥 공사는 다음 달 둘째 주, 사무실 화분 물주기 당번은 요일별로 나눴고 " +
  "탕비실 커피 원두를 바꾸기로 했다. 회의실 예약 규칙도 다시 공지했고 다음 주에는 신입 환영 점심이 있다. 참고 9c2fe1a07";
const POSTGRES_NOTE = "PostgreSQL 백업 스크립트를 매일 새벽에 돌리도록 바꿨다";

const CAT_QUERY = "고양이 사료 브랜드 바꾼 이유";
const HASH_QUERY = "9c2fe1a07 무슨 커밋이었지";
const PROPER_NOUN_QUERY = "PostgreSQL 복제본 몇 대";

let embedder: Bgem3Embedder;
let reranker: Reranker;

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  reranker = new Reranker({
    model: MEMORY_DEFAULTS.reranker.model,
    topKInput: MEMORY_DEFAULTS.reranker.topK_input,
    topKOutput: WIDE_TOP_K_OUTPUT,
    host: "local",
    maxPairTokens: MEMORY_DEFAULTS.reranker.maxPairTokens,
  });
  await reranker.load();
}, MODEL_LOAD_TIMEOUT_MS);
afterAll(() => {});

interface Harness {
  app: Hono;
  db: Database;
  deps: MemoryApiDeps;
  ids: Map<string, number>;
}

interface SearchRow {
  id: number;
  components: Record<string, number>;
}
interface SearchResponse {
  results: SearchRow[];
  processing_info: ProcessingInfo;
}

async function makeHarness(rerankerFloor: RerankerFloorSetting): Promise<Harness> {
  const db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  const store = new SqliteMemoryStore(db, embedder);
  const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  const deps: MemoryApiDeps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store,
    retriever: new HybridRetriever(store, embedder),
    assembler: new ContextAssembler(),
    getSettings: () => settings,
    reranker,
    rerankerFloor,
  };
  const ids = new Map<string, number>();
  for (const content of [...CAT_FOOD_NOTES, LEXICAL_ONLY_UNRELATED, COMMIT_MEMO, MEETING_NOTES_WITH_HASH, POSTGRES_NOTE]) {
    ids.set(content, await store.addNode({ content }));
  }
  return { app: buildMemoryApi(deps), db, deps, ids };
}

async function searchAi(h: Harness, query: string): Promise<SearchResponse> {
  const body = await runSearchPipeline(h.deps, { query, limit: 40 }, new URLSearchParams(), { applyResultFloor: true });
  return body as unknown as SearchResponse;
}

async function searchDashboard(h: Harness, query: string): Promise<SearchResponse> {
  const res = await h.app.request("/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, limit: 40 }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SearchResponse;
}

const COSINE_FLOOR = (() => {
  const params = resultFloorParamsOf(DEFAULT_EMBEDDER_MODEL);
  if (params.mode !== "absolute") throw new Error("이 시험은 absolute cosine 하한을 전제한다");
  return params.floor;
})();

describe("글자 통로로만 온 무관 글 — 리랭커 앞 관련도 판정에서 빠진다", () => {
  let h: Harness;
  // 리랭커 하한을 0 으로 두어(사용자 지정) 리랭커 하한이 아니라 관련도 판정이 뺐음을 가린다.
  beforeEach(async () => {
    h = await makeHarness({ value: 0, source: "user-setting" });
  }, SEARCH_TIMEOUT_MS);
  afterEach(() => h.db.close());

  test("AI 경로 결과에 없고, cosine 하한 탈락으로 센다", async () => {
    const target = h.ids.get(LEXICAL_ONLY_UNRELATED)!;
    const dashboard = await searchDashboard(h, CAT_QUERY);
    const row = dashboard.results.find((r) => r.id === target);
    // 전제: 벡터 통로 밖에서 들어왔고(vectorRawCosine 없음), 질의 cosine 은 하한 아래다.
    expect(row).toBeDefined();
    expect(row!.components.vectorRawCosine).toBeUndefined();
    expect(row!.components.relevanceCosine).toBeLessThan(COSINE_FLOOR);

    const ai = await searchAi(h, CAT_QUERY);
    expect(ai.results.map((r) => r.id)).not.toContain(target);
    expect(ai.processing_info.relevanceGate!.droppedBelowFloor).toBeGreaterThanOrEqual(1);
    expect(ai.processing_info.rerankerFloorDropped).toBe(0);
    expect(ai.processing_info.rerankerFloor).toEqual({ value: 0, source: "user-setting" });
  }, SEARCH_TIMEOUT_MS);

  test("AI 경로에 남은 결과는 모두 질의 cosine 이 하한 이상이다(하한을 건너뛴 결과 0건)", async () => {
    const ai = await searchAi(h, CAT_QUERY);
    expect(ai.results.length).toBeGreaterThan(0);
    for (const r of ai.results) expect(r.components.relevanceCosine).toBeGreaterThanOrEqual(COSINE_FLOOR);
  }, SEARCH_TIMEOUT_MS);

  test("대시보드 경로(applyResultFloor 거짓)는 판정하지 않아 무관 글이 남는다", async () => {
    const dashboard = await searchDashboard(h, CAT_QUERY);
    expect(dashboard.results.map((r) => r.id)).toContain(h.ids.get(LEXICAL_ONLY_UNRELATED)!);
    expect(dashboard.processing_info.relevanceGate).toBeUndefined();
    expect(dashboard.processing_info.rerankerFloor).toBeUndefined();
  }, SEARCH_TIMEOUT_MS);
});

describe("식별자 예외 — 운영 리랭커 하한 그대로", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness(resolveRerankerResultFloor(structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings));
  }, SEARCH_TIMEOUT_MS);
  afterEach(() => h.db.close());

  test("커밋 해시 질의 — 해시 든 메모가 남고, cosine 이 낮은 회의록은 예외로만 남는다", async () => {
    const ai = await searchAi(h, HASH_QUERY);
    const ids = ai.results.map((r) => r.id);
    expect(ids).toContain(h.ids.get(COMMIT_MEMO)!);
    const notes = ai.results.find((r) => r.id === h.ids.get(MEETING_NOTES_WITH_HASH)!);
    expect(notes).toBeDefined();
    expect(notes!.components.relevanceCosine).toBeLessThan(COSINE_FLOOR);
    expect(ai.processing_info.relevanceGate!.lexicalExemptions).toBeGreaterThanOrEqual(1);
    // 해시가 없는 무관 글은 예외를 받지 못한다.
    expect(ids).not.toContain(h.ids.get(LEXICAL_ONLY_UNRELATED)!);
  }, SEARCH_TIMEOUT_MS);

  test("고유명사 질의 — 식별자 낱말이 없어 예외 0", async () => {
    const ai = await searchAi(h, PROPER_NOUN_QUERY);
    expect(ai.processing_info.relevanceGate!.lexicalExemptions).toBe(0);
  }, SEARCH_TIMEOUT_MS);
});
