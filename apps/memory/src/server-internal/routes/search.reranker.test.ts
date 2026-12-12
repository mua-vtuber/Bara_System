/**
 * server-internal/routes/search.reranker.test.ts — POST /search 리랭커 wiring 검증 (6b T6).
 *
 * R5 wiring 검증 항목 (spec 10.2.3 캐시↔리랭커 순서 / 11.1.1 운영 최종 점수 상위 N):
 *   1. reranker 주입(가용) — 검색 결과가 cross-encoder 적합도 순으로 재정렬되고,
 *      각 결과에 components.rerankerScore 가 붙는다(상위 topK_output 한도).
 *   2. reranker 미주입(deps.reranker=undefined) — 결과·점수가 캐시/RRF 순서 그대로
 *      (재정렬 단계 skip / 회귀 0). 이게 pre-6b 동작과 byte 동일.
 *   3. 캐시 ↔ 리랭커 순서 — 캐시에 보관되는 값은 *리랭커 이전* RRF 결과다. 같은
 *      query 2회 호출 시 리랭커가 매번 다시 도는지(=캐시 뒤 단계인지) 확인한다.
 *
 * 실 SQLite(:memory:) + 실 Bgem3Embedder + 실 Reranker(cross-encoder) + 실
 * SearchCache. mock 없음(프로젝트 CLAUDE.md). 실제 모델 로드는 첫 1회 캐시
 * 다운로드 ~13초라 넉넉한 timeout 를 둔다.
 */

import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { SearchCache } from "../../memory/search-cache.ts";
import { Reranker, type RerankerConfig } from "../../memory/reranker.ts";
import type { MemoryApiDeps } from "../types.ts";
import { buildMemoryApi } from "../../server.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";

/**
 * 검색 점수 비교 시험의 시계(D2). D2 부터 최근성은 실제 시각으로 계산되고 검색은 돌려준 글의 접근 시각을
 * 다시 쓰므로, 행의 접근 시각만 고정해서는 두 번째 검색에서 값이 바뀐다. 그래서 두 검색이 같은 점수여야
 * 하는 시험은 시계를 모든 저장 시각보다 앞선 이 시각에 멈춘다 — 최근성 1, 유효 중요도 감쇠 0 으로
 * 시각 항이 고정되고, 검색이 다시 쓰는 접근 시각도 이 값이다. 시계는 파일 단위 afterEach 가 되돌린다.
 */
const CLOCK_BEFORE_WRITES = new Date("2000-01-01T00:00:00Z");
afterEach(() => {
  setSystemTime();
});

const MODEL_LOAD_TIMEOUT_MS = 180_000;
const E2E_TIMEOUT_MS = 120_000;

/** Task 1 settings default 와 같은 운영 값. host 'local' 한 갈래. */
const REAL_CONFIG: RerankerConfig = {
  model: "onnx-community/bge-reranker-v2-m3-ONNX",
  topKInput: 30,
  topKOutput: 5,
  host: "local",
  maxPairTokens: MEMORY_DEFAULTS.reranker.maxPairTokens,
};

let embedder: Bgem3Embedder;
let realReranker: Reranker;

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  realReranker = new Reranker(REAL_CONFIG);
  await realReranker.load();
}, MODEL_LOAD_TIMEOUT_MS);
afterAll(() => {});

interface Harness {
  app: Hono;
  db: Database;
  store: SqliteMemoryStore;
  searchCache: SearchCache;
  /** reranker.rerank 실제 호출 횟수 — 캐시 뒤 단계인지 판정용. */
  rerankCalls: () => number;
}

interface SearchResultRow {
  id: number;
  content: string;
  score?: number;
  rerankScored?: false;
  rerankPartial?: true;
  positionPreserved?: true;
  sources: string[];
  components: Record<string, number>;
  concepts: { direct: unknown[]; neighbors: unknown[] };
}
interface SearchResponse {
  query: string;
  count: number;
  results: SearchResultRow[];
  scoreBasis: "reranker" | "retrieval";
  processing_info: {
    rerank?: { scoredCandidates: number; pairs: number; partialCandidates: number; unscoredReturned: number };
  };
}

/**
 * deps.reranker 주입 여부를 인자로 받는 harness. 주입 시 실제 Reranker 의
 * rerank 를 감싸 호출 횟수만 센다(반환값·동작은 원본 그대로 — counting spy,
 * 가짜 구현체 아님). reranker=undefined 면 재정렬 단계 자체가 없는 옛 흐름.
 */
function makeHarness(withReranker: boolean | Reranker): Harness {
  const db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  const store = new SqliteMemoryStore(db, embedder);
  const retriever = new HybridRetriever(store, embedder);
  const assembler = new ContextAssembler();
  const searchCache = new SearchCache();

  let calls = 0;
  let reranker: Reranker | undefined;
  if (withReranker !== false) {
    // 서비스는 관측값까지 주는 rerankWithStats 를 부른다(speed-step1 Task 11) — 그 호출을 센다.
    const target = withReranker === true ? realReranker : withReranker;
    const realRerank = target.rerankWithStats.bind(target);
    target.rerankWithStats = ((query, candidates, limits, chunkedOrigins) => {
      calls += 1;
      return realRerank(query, candidates, limits, chunkedOrigins);
    }) as typeof target.rerankWithStats;
    reranker = target;
  }

  const deps: MemoryApiDeps = { cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever, assembler, searchCache };
  if (reranker) deps.reranker = reranker;
  const app = buildMemoryApi(deps);
  return { app, db, store, searchCache, rerankCalls: () => calls };
}

async function postSearch(
  h: Harness,
  payload: Record<string, unknown>,
): Promise<SearchResponse> {
  const res = await h.app.request("/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SearchResponse;
}

async function ingestCorpus(h: Harness): Promise<void> {
  // query "고양이 사료 추천" 에 대해 적합도가 뚜렷이 갈리는 자산을 적재한다.
  // RRF 글자/의미 매칭과 cross-encoder 적합도가 다르게 줄 세울 여지가 있어
  // 재정렬 효과를 관찰할 수 있다.
  await h.store.addNode({ content: "고양이에게 어떤 사료를 먹이면 좋을지 추천을 받았다" });
  await h.store.addNode({ content: "강아지 산책을 매일 아침 30분씩 시킨다" });
  await h.store.addNode({ content: "고양이가 좋아하는 장난감을 새로 샀다" });
  await h.store.addNode({ content: "사료 가격이 최근 많이 올라서 부담된다" });
  await h.store.addNode({ content: "오늘 점심으로 김치찌개를 먹었다" });
}

// ── (2) 회귀 0 — reranker 미주입이면 재정렬 단계 skip ───────────────────────

describe("POST /search — reranker 미주입 = RRF 순서 그대로(회귀 0 / 6b T6)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = makeHarness(false);
    await ingestCorpus(h);
  });
  afterEach(() => {
    h.db.close();
  });

  test(
    "reranker=undefined — 결과가 캐시 없는 직접 retrieve(RRF) 와 동일",
    async () => {
      setSystemTime(CLOCK_BEFORE_WRITES); // D2: 두 검색의 시각 항을 고정한다(위 CLOCK_BEFORE_WRITES 설명)
      // 캐시 없는 직접 retrieve 기준선(같은 자산을 별도 store 에 적재).
      const db2 = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
      const store2 = new SqliteMemoryStore(db2, embedder);
      await store2.addNode({ content: "고양이에게 어떤 사료를 먹이면 좋을지 추천을 받았다" });
      await store2.addNode({ content: "강아지 산책을 매일 아침 30분씩 시킨다" });
      await store2.addNode({ content: "고양이가 좋아하는 장난감을 새로 샀다" });
      await store2.addNode({ content: "사료 가격이 최근 많이 올라서 부담된다" });
      await store2.addNode({ content: "오늘 점심으로 김치찌개를 먹었다" });
      const directRetriever = new HybridRetriever(store2, embedder);
      const direct = await directRetriever.retrieve("고양이 사료 추천", { limit: 10 });

      const viaRoute = await postSearch(h, { query: "고양이 사료 추천", limit: 10 });

      // 재정렬 단계가 없으므로 라우트 결과 = RRF 순서·점수 그대로.
      expect(viaRoute.results.map((r) => r.id)).toEqual(direct.map((r) => r.node.id));
      expect(viaRoute.results.map((r) => r.score)).toEqual(direct.map((r) => r.score));
      // 재정렬 안 했으므로 rerankerScore 칸이 없다.
      for (const r of viaRoute.results) {
        expect(r.components.rerankerScore).toBeUndefined();
      }
      db2.close();
    },
    E2E_TIMEOUT_MS,
  );
});

// ── (1) reranker 가용 — 재정렬 + rerankerScore 부착 ─────────────────────────

describe("POST /search — reranker 가용 = cross-encoder 재정렬(6b T6)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = makeHarness(true);
    await ingestCorpus(h);
  });
  afterEach(() => {
    h.db.close();
  });

  test(
    "reranker 주입 — 결과에 rerankerScore 부착 + 상위 topK_output 한도",
    async () => {
      const body = await postSearch(h, { query: "고양이 사료 추천", limit: 10 });

      // 재정렬됐으므로 모든 결과에 cross-encoder 적합도(rerankerScore)가 붙는다.
      expect(body.results.length).toBeGreaterThan(0);
      // topK_output(5) 한도 — 입력이 5건이라 최대 5.
      expect(body.results.length).toBeLessThanOrEqual(REAL_CONFIG.topKOutput);
      for (const r of body.results) {
        expect(typeof r.components.rerankerScore).toBe("number");
        expect(r.components.rerankerScore).toBeGreaterThanOrEqual(0);
        expect(r.components.rerankerScore).toBeLessThanOrEqual(1);
      }
      // rerankerScore 내림차순 정렬 확인(재정렬 키).
      const scores = body.results.map((r) => r.components.rerankerScore!);
      const sorted = [...scores].sort((a, b) => b - a);
      expect(scores).toEqual(sorted);
      // 적합도 1위는 사료 추천 직접 매칭 자산이어야 한다(cross-encoder 적합도).
      expect(body.results[0]!.content).toContain("사료");

      console.log(
        `[6b T6 E2E] reranker 가용 → 1위 rerankerScore=${body.results[0]!.components.rerankerScore} ` +
          `(${body.results[0]!.content.slice(0, 20)}...)`,
      );
    },
    E2E_TIMEOUT_MS,
  );

  test(
    "[search-timing] 줄에 리랭커 채점 관측값이 남고 seqLen 이 maxPairTokens 이하",
    async () => {
      const logSpy = spyOn(console, "log").mockImplementation(() => {});
      try {
        await postSearch(h, { query: "고양이 사료 추천", limit: 10 });
        const lines = logSpy.mock.calls
          .map((args) => String(args[0]))
          .filter((line) => line.startsWith("[search-timing]"));
        expect(lines.length).toBe(1);
        const line = lines[0]!;
        expect(line).toContain("scored=yes pairs=");
        const seqLen = Number(/seqLen=(\d+)/.exec(line)?.[1]);
        expect(Number.isInteger(seqLen)).toBe(true);
        expect(seqLen).toBeGreaterThan(0);
        expect(seqLen).toBeLessThanOrEqual(MEMORY_DEFAULTS.reranker.maxPairTokens);
      } finally {
        logSpy.mockRestore();
      }
    },
    E2E_TIMEOUT_MS,
  );

  test(
    "캐시 ↔ 리랭커 순서 — 캐시는 리랭커 이전 결과 보관 / 리랭커는 매 호출 가동(캐시 뒤 단계)",
    async () => {
      const first = await postSearch(h, { query: "고양이 사료 추천", limit: 10 });
      expect(h.rerankCalls()).toBe(1);

      // 같은 query 재호출 — RRF 결과는 캐시 hit(retriever 안 돔)이지만, 리랭커는
      // 캐시 뒤 단계라 다시 가동한다(캐시에 든 건 리랭커 이전 결과 / spec 10.2.3).
      const second = await postSearch(h, { query: "고양이 사료 추천", limit: 10 });
      expect(h.rerankCalls()).toBe(2);

      // 같은 입력 → 같은 재정렬 결과(결정적).
      expect(second.results.map((r) => r.id)).toEqual(first.results.map((r) => r.id));
      expect(second.results.map((r) => r.components.rerankerScore)).toEqual(
        first.results.map((r) => r.components.rerankerScore),
      );
    },
    E2E_TIMEOUT_MS,
  );
});

// ── 단계 D 설계 7.5 — index 건수·상한 밖 후보·full 은 채우지 않음·점수 일치 ─────────
// 글은 모두 지어낸 것이다. REST /search(대시보드 경로 — 관련도 판정·리랭커 하한 없음)로 묻는다:
// 이 시험은 건수·순서 규칙만 보고, 하한은 search-relevance-gate.int.test.ts 가 본다.

const LIBRARY_QUERY = "해솔 마을 도서관 이용 안내";
const LIBRARY_DOCS = [
  "해솔 마을 도서관은 매주 월요일에 쉰다.",
  "해솔 마을 도서관의 책 대출 기간은 2주다.",
  "해솔 마을 도서관 2층에는 조용한 열람실이 있다.",
  "해솔 마을 도서관은 평일 저녁 아홉 시에 문을 닫는다.",
  "해솔 마을 도서관 회원증은 신분증을 가져가면 바로 만들어 준다.",
  "해솔 마을 도서관에서는 매달 첫째 토요일에 독서 모임이 열린다.",
  "해솔 마을 도서관 어린이실은 오후 여섯 시까지 연다.",
  "해솔 마을 도서관의 반납함은 정문 옆에 있어 문 닫은 뒤에도 쓸 수 있다.",
  "해솔 마을 도서관에서 한 번에 빌릴 수 있는 책은 다섯 권이다.",
  "해솔 마을 도서관 1층 복사기는 한 장에 백 원이다.",
  "해솔 마을 도서관은 여름방학 동안 주말에도 문을 연다.",
  "해솔 마을 도서관의 희망 도서 신청은 홈페이지 게시판으로 받는다.",
];

async function ingestLibrary(h: Harness, count: number): Promise<void> {
  for (const content of LIBRARY_DOCS.slice(0, count)) await h.store.addNode({ content });
}

/** 같은 응답 안에서 score 가 있는 줄이 내림차순인지(설계 12장 D1c 기준). */
function expectScoredRowsDescending(rows: readonly SearchResultRow[]): void {
  const scores = rows.filter((r) => r.score !== undefined).map((r) => r.score!);
  expect(scores).toEqual([...scores].sort((a, b) => b - a));
}

describe("POST /search — index 는 요청 건수까지, full 은 topK_output 까지(단계 D 설계 7.1·7.2)", () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.db.close();
    h = undefined;
  });

  test(
    "index 건수: 관련 글 12개, index limit 40 → 12줄(5줄로 잘리지 않음), 전부 채점, scoreBasis reranker",
    async () => {
      h = makeHarness(true);
      await ingestLibrary(h, 12);
      const body = await postSearch(h, { query: LIBRARY_QUERY, limit: 40, responseMode: "index" });
      expect(body.results.length).toBe(12);
      expect(body.scoreBasis).toBe("reranker");
      expect(body.processing_info.rerank).toEqual({ scoredCandidates: 12, pairs: 12, partialCandidates: 0, unscoredReturned: 0 });
      for (const r of body.results) expect(typeof r.score).toBe("number");
      expectScoredRowsDescending(body.results);
    },
    E2E_TIMEOUT_MS,
  );

  test(
    "상한 밖: topK_input 4, 관련 글 8개 → 앞 4줄 score 내림차순, 뒤 4줄 rerankScored:false·score 없음, unscoredReturned 4",
    async () => {
      const four = new Reranker({ ...REAL_CONFIG, topKInput: 4 });
      await four.load();
      h = makeHarness(four);
      await ingestLibrary(h, 8);
      const body = await postSearch(h, { query: LIBRARY_QUERY, limit: 40, responseMode: "index" });
      expect(body.results.length).toBe(8);
      const head = body.results.slice(0, 4);
      const tail = body.results.slice(4);
      for (const r of head) {
        expect(typeof r.score).toBe("number");
        expect(r.rerankScored).toBeUndefined();
      }
      expectScoredRowsDescending(head);
      for (const r of tail) {
        expect(r.rerankScored).toBe(false);
        expect(r).not.toHaveProperty("score");
      }
      expect(body.processing_info.rerank).toEqual({ scoredCandidates: 4, pairs: 4, partialCandidates: 0, unscoredReturned: 4 });
    },
    MODEL_LOAD_TIMEOUT_MS,
  );

  test(
    "full 은 5건 / 점수 일치: full limit 10 → 5줄 이하, score = components.rerankerScore, scoreBasis reranker",
    async () => {
      h = makeHarness(true);
      await ingestLibrary(h, 12);
      const body = await postSearch(h, { query: LIBRARY_QUERY, limit: 10 });
      expect(body.results.length).toBeGreaterThan(0);
      expect(body.results.length).toBeLessThanOrEqual(REAL_CONFIG.topKOutput);
      expect(body.scoreBasis).toBe("reranker");
      for (const r of body.results) expect(r.score).toBe(r.components.rerankerScore!);
      expectScoredRowsDescending(body.results);
      // full 은 상한 밖으로 채우지 않으므로 돌려준 상한 밖 줄은 0.
      expect(body.processing_info.rerank?.unscoredReturned).toBe(0);
    },
    E2E_TIMEOUT_MS,
  );

  test(
    "full 은 채우지 않음: topK_input 2, 관련 글 4개 → full 2줄, index 4줄(뒤 2줄은 상한 밖)",
    async () => {
      const two = new Reranker({ ...REAL_CONFIG, topKInput: 2 });
      await two.load();
      h = makeHarness(two);
      await ingestLibrary(h, 4);
      const full = await postSearch(h, { query: LIBRARY_QUERY, limit: 10 });
      expect(full.results.length).toBe(2);
      for (const r of full.results) expect(r.rerankScored).toBeUndefined();
      expect(full.processing_info.rerank).toEqual({ scoredCandidates: 2, pairs: 2, partialCandidates: 0, unscoredReturned: 0 });
      const index = await postSearch(h, { query: LIBRARY_QUERY, limit: 40, responseMode: "index" });
      expect(index.results.length).toBe(4);
      expect(index.results.slice(2).every((r) => r.rerankScored === false)).toBe(true);
      expect(index.processing_info.rerank?.unscoredReturned).toBe(2);
    },
    MODEL_LOAD_TIMEOUT_MS,
  );

  test(
    "리랭커 미주입: index 는 검색기 순서로 limit 까지, scoreBasis retrieval, processing_info.rerank 없음",
    async () => {
      h = makeHarness(false);
      await ingestLibrary(h, 12);
      const body = await postSearch(h, { query: LIBRARY_QUERY, limit: 7, responseMode: "index" });
      expect(body.results.length).toBe(7);
      expect(body.scoreBasis).toBe("retrieval");
      expect(body.processing_info.rerank).toBeUndefined();
      expectScoredRowsDescending(body.results);
    },
    E2E_TIMEOUT_MS,
  );
});

// ── 단계 D 설계 7.4·7.5 / 판정 R55 — 접힌 줄의 점수(실제 리랭커) ─────────────────────
// 추출 문장(llm_extract)과 그 부모 원본(auto_capture)이 둘 다 검색되면 index·full 모두 한 줄로 접힌다.
// 접힌 줄의 score 는 최종 순서에서 맨 먼저 나온 구성원의 리랭커 점수 = 구성원 리랭커 점수의 최댓값이다.
// full 은 dedupChildToParent 가 자식 줄의 칸을 부모 줄로 옮기는 경로, index 는 assembleIndexList 의 접기 경로를 지난다.

const FOLD_QUERY = "물결 공방 도자기 수업 시간";

/** 원본(auto_capture) + 추출(llm_extract) 자식 + merged_into 엣지. 글은 모두 지어낸 것이다. */
async function ingestFoldPair(h: Harness): Promise<{ rawId: number; extractId: number }> {
  const rawId = await h.store.addNode({
    content: "물결 공방 도자기 수업은 토요일 오후 두 시에 시작한다고 들었다. 준비물은 앞치마.",
    sourceType: "auto_capture",
  });
  const extractId = await h.store.addNode({
    content: "물결 공방의 도자기 수업 시간은 토요일 오후 두 시다.",
    sourceType: "llm_extract",
  });
  await h.store.addEdge({
    sourceId: extractId,
    targetId: rawId,
    relation: "merged_into",
    provenance: "user_input",
    sourceNodeId: null,
    weight: 1.0,
  });
  // 접히지 않는 다른 글 하나 — 응답에 줄이 둘 이상 있어도 접힌 줄 점수 규칙이 같음을 본다.
  await h.store.addNode({ content: "물결 공방 근처 빵집은 일요일에 쉰다." });
  return { rawId, extractId };
}

/** 구성원 두 노드의 리랭커 점수를 같은 리랭커로 직접 잰다(쌍마다 따로 추론 — 함께 채점되는 쌍과 무관, 판정 R47). */
async function memberRerankScores(
  h: Harness,
  ids: readonly number[],
): Promise<Map<number, number>> {
  const retrieved = await new HybridRetriever(h.store, embedder).retrieve(FOLD_QUERY, { limit: 10 });
  const run = await realReranker.rerankWithStats(
    FOLD_QUERY,
    retrieved,
    { maxPairs: REAL_CONFIG.topKInput, outputLimit: retrieved.length },
    new Set(),
  );
  const out = new Map<number, number>();
  for (const id of ids) {
    const row = run.results.find((r) => r.node.id === id);
    expect(row).toBeDefined();
    const score = row!.components.rerankerScore;
    expect(typeof score).toBe("number");
    out.set(id, score!);
  }
  return out;
}

describe("POST /search — 접힌 줄 score = 구성원 리랭커 점수의 최댓값(단계 D 설계 7.4, 실제 리랭커)", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness(true);
  });
  afterEach(() => {
    h.db.close();
  });

  test(
    "추출 문장과 부모가 index·full 모두 한 줄로 접히고, 그 줄의 score 가 두 구성원 리랭커 점수 중 큰 값",
    async () => {
      const { rawId, extractId } = await ingestFoldPair(h);
      const members = await memberRerankScores(h, [rawId, extractId]);
      const expected = Math.max(members.get(rawId)!, members.get(extractId)!);

      const full = await postSearch(h, { query: FOLD_QUERY, limit: 10 });
      expect(full.scoreBasis).toBe("reranker");
      expect(full.results.some((r) => r.id === extractId)).toBe(false);
      const fullRows = full.results.filter((r) => r.id === rawId);
      expect(fullRows.length).toBe(1);
      expect(fullRows[0]!.score).toBeCloseTo(expected, 10);
      expectScoredRowsDescending(full.results);

      const index = await postSearch(h, { query: FOLD_QUERY, limit: 10, responseMode: "index" });
      expect(index.scoreBasis).toBe("reranker");
      expect(index.results.some((r) => r.id === extractId)).toBe(false);
      const indexRows = index.results.filter((r) => r.id === rawId);
      expect(indexRows.length).toBe(1);
      expect(indexRows[0]!.score).toBeCloseTo(expected, 10);
      expect(indexRows[0]!.rerankScored).toBeUndefined();
      expectScoredRowsDescending(index.results);
    },
    E2E_TIMEOUT_MS,
  );
});
