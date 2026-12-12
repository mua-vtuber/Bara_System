/**
 * rerank-windows.test.ts — 리랭커 창 계획(단계 D 설계 5.3·5.6). 창 계획 단언은 운영 리랭커의 실제 토크나이저(고정
 * 리비전)로, 배정·독립성 단언(설계 5.6 "막지 않음"·"함께 채점되는 쌍과 무관")은 실제 리랭커 모델로 한다.
 * 글은 모두 새로 지어낸 것이다.
 *
 * 단언 기준은 창 길이가 아니라 실제 (질의, 창) 쌍 전체 토큰 수(특수 토큰 포함) ≤ maxPairTokens 다.
 */

import "../embedding/hf-env.ts";
import { AutoTokenizer } from "@huggingface/transformers";
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { RERANKER_REVISION } from "../embedding/model-revisions.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import { exceedsChunkTokenCap } from "./origin-chunks.ts";
import { Reranker, rerankerConfigFromSettings, rerankTokenizerOf } from "./reranker.ts";
import type { RetrievalResult } from "./retriever.ts";
import type { MemorySettings } from "../settings/memory-settings-types.ts";
import {
  RERANKER_MAX_PAIR_TOKENS_MIN,
  RERANKER_MAX_WINDOWS_PER_CANDIDATE,
  RERANKER_MIN_WINDOW_SPAN,
} from "./reranker-limits.ts";
import {
  measurePairOverhead,
  planRerankWindows,
  RERANK_WINDOW_SELECTIONS,
  rerankQueryForBudget,
  RerankQueryBudgetError,
  rerankWindowRanges,
  rerankWindowStep,
  selectRerankWindows,
  type RerankTokenizer,
  type RerankWindowPlan,
} from "./rerank-windows.ts";

const MAX_PAIR = MEMORY_DEFAULTS.reranker.maxPairTokens;
const CHUNKING = { tokenCap: MEMORY_DEFAULTS.chunking.tokenCap, minChunkTokens: MEMORY_DEFAULTS.chunking.minChunkTokens };
const TOKENIZER_TIMEOUT_MS = 180_000;
/** 토크나이저 계산은 수십 ms 지만, 다른 무거운 작업과 CPU 를 나눠 쓰면 기본 5초를 넘길 때가 있다. */
setDefaultTimeout(60_000);

let tok: RerankTokenizer;
let overhead: number;

beforeAll(async () => {
  const tokenizer = await AutoTokenizer.from_pretrained(MEMORY_DEFAULTS.reranker.model, { revision: RERANKER_REVISION });
  tok = rerankTokenizerOf(tokenizer);
  overhead = measurePairOverhead(tok);
}, TOKENIZER_TIMEOUT_MS);

const KO_SENTENCES = [
  "솔바람 공방은 이번 달 목공 수업을 화요일과 목요일 저녁으로 옮겼다.",
  "수업마다 참가자는 여섯 명까지 받고 재료비는 첫 시간에 한꺼번에 낸다.",
  "작업대 두 개는 사포질 전용으로 바꾸고 먼지 흡입기를 새로 달았다.",
  "지난 수업에서 만든 작은 선반은 도장이 덜 말라 다음 주에 찾아가기로 했다.",
  "공방 열쇠는 관리 담당 윤가람이 보관하고 늦게 끝나는 날에는 문단속을 맡는다.",
  "다음 분기에는 의자 만들기 과정을 열지 두고 참가자 의견을 모으기로 했다.",
];
const MIXED_SENTENCES = [
  "물결 지도 앱의 offline cache 는 지도 조각을 최대 200 MB 까지 보관한다.",
  "When the cache is full, the oldest tiles are evicted first by last access time.",
  "동기화 작업은 Wi-Fi 에 붙었을 때만 돌고 배터리가 20 % 아래면 미룬다.",
  "The sync worker retries three times with a backoff of 15, 45 and 120 seconds.",
];
const CODE_LINES = [
  "function scoreTile(tile: TileRef, now: number): number {",
  "  const age = Math.max(0, now - tile.lastSeenAt) / 3_600_000;",
  "  return tile.hits * 0.8 + 1 / (1 + age) + (tile.pinned ? 5 : 0);",
  "}",
  "const evictOrder = tiles.slice().sort((a, b) => scoreTile(a, now) - scoreTile(b, now));",
];

/** 문장을 돌려 붙여, 청크 판정(exceedsChunkTokenCap — 어림 토큰과 임베딩 상한)이 나뉘기 바로 전까지 늘린 글. */
function justBelowChunkCap(lines: readonly string[], joiner: string): string {
  const build = (count: number): string => Array.from({ length: count }, (_, i) => lines[i % lines.length]!).join(joiner);
  // 넘는 줄 수를 두 배씩 찾은 뒤 반으로 좁혀, 넘지 않는 가장 긴 줄 수를 고른다.
  let low = 0;
  let high = 1;
  while (!exceedsChunkTokenCap(build(high), CHUNKING)) {
    low = high;
    high *= 2;
  }
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (exceedsChunkTokenCap(build(mid), CHUNKING)) high = mid;
    else low = mid;
  }
  return build(low);
}

/** 창 구간들이 글의 모든 토큰을 덮는가. */
function coversAll(ranges: { start: number; end: number }[], total: number): boolean {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let reach = 0;
  for (const r of sorted) {
    if (r.start > reach) return false;
    reach = Math.max(reach, r.end);
  }
  return reach >= total;
}

function expectPairsFit(plan: RerankWindowPlan, query: string, maxPair: number): void {
  for (const w of plan.windows) expect(tok.pairLength(query, w)).toBeLessThanOrEqual(maxPair);
}

const QUERY = "공방 문단속 담당은 누구로 정했지";

describe("특수 토큰 수와 쌍 길이", () => {
  test("pairOverhead 는 토크나이저로 잰 4", () => {
    expect(overhead).toBe(4);
  });

  test("한글 글(추정 2000 바로 아래): 창 2~4개, 모든 쌍 ≤ maxPairTokens, 모든 토큰이 어떤 창에 든다", () => {
    const content = justBelowChunkCap(KO_SENTENCES, " ");
    const plan = planRerankWindows(content, 1, QUERY, tok, overhead, MAX_PAIR, false, "even", RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(plan.totalWindows).toBeGreaterThanOrEqual(2);
    expect(plan.totalWindows).toBeLessThanOrEqual(RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(plan.windows.length).toBe(plan.totalWindows);
    expectPairsFit(plan, QUERY, MAX_PAIR);
    expect(coversAll(plan.ranges, tok.encode(content).length)).toBe(true);
  });

  test("한글+영어 섞인 글(추정 2000 바로 아래): 창 ≤ 4, 모든 쌍 ≤ maxPairTokens, 모든 토큰이 어떤 창에 든다", () => {
    const content = justBelowChunkCap(MIXED_SENTENCES, "\n");
    const plan = planRerankWindows(content, 2, QUERY, tok, overhead, MAX_PAIR, false, "front", RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(plan.totalWindows).toBeGreaterThanOrEqual(2);
    expect(plan.totalWindows).toBeLessThanOrEqual(RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(plan.windows.length).toBe(plan.totalWindows);
    expectPairsFit(plan, QUERY, MAX_PAIR);
    expect(coversAll(plan.ranges, tok.encode(content).length)).toBe(true);
  });

  test("같은 긴 글이 활성 청크 있음 → 첫 창 1개(전체 1), 청크 없음 → 여러 창", () => {
    const content = justBelowChunkCap(KO_SENTENCES, " ");
    const chunked = planRerankWindows(content, 3, QUERY, tok, overhead, MAX_PAIR, true, "even", RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    const unchunked = planRerankWindows(content, 3, QUERY, tok, overhead, MAX_PAIR, false, "even", RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(chunked.windows.length).toBe(1);
    expect(chunked.totalWindows).toBe(1);
    expect(chunked.ranges[0]!.start).toBe(0);
    expect(unchunked.windows.length).toBeGreaterThan(1);
  });
});

describe("창 자리가 작을 때", () => {
  const LONG_QUERY = "솔바람 공방 목공 수업 시간 변경과 재료비 납부 방식, 사포질 작업대, 먼지 흡입기, 선반 도장, 열쇠 보관, 의자 과정 의견까지 전부 다시 알려줘";

  test("maxPairTokens 64 + 긴 질의 → 질의를 잘라 쓰고 창 ≥ 1, 쌍 ≤ 64, 겹침 = min(64, floor(span/4))", () => {
    expect(64 - overhead - tok.encode(LONG_QUERY).length).toBeLessThan(RERANKER_MIN_WINDOW_SPAN);
    const budget = rerankQueryForBudget(LONG_QUERY, tok, overhead, RERANKER_MAX_PAIR_TOKENS_MIN);
    expect(budget.truncated).toBe(true);
    const span = RERANKER_MAX_PAIR_TOKENS_MIN - overhead - tok.encode(budget.query).length;
    expect(span).toBeGreaterThanOrEqual(RERANKER_MIN_WINDOW_SPAN);
    expect(rerankWindowStep(span).overlap).toBe(Math.min(64, Math.floor(span / 4)));
    const content = KO_SENTENCES.join(" ");
    const plan = planRerankWindows(content, 4, budget.query, tok, overhead, RERANKER_MAX_PAIR_TOKENS_MIN, false, "even", RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(plan.windows.length).toBeGreaterThanOrEqual(1);
    expectPairsFit(plan, budget.query, RERANKER_MAX_PAIR_TOKENS_MIN);
  });

  test("짧은 질의는 자르지 않는다", () => {
    expect(rerankQueryForBudget(QUERY, tok, overhead, MAX_PAIR)).toEqual({ query: QUERY, truncated: false });
  });

  test("질의를 잘라도 창 자리가 16 미만이면 maxPairTokens 를 적은 이름 붙은 오류", () => {
    expect(() => rerankQueryForBudget(LONG_QUERY, tok, overhead, 30)).toThrow(RerankQueryBudgetError);
    expect(() => rerankQueryForBudget(LONG_QUERY, tok, overhead, 30)).toThrow("reranker.maxPairTokens(30)");
  });

  test("창 자리가 16 미만이면 창 나누기 자체가 멈춘다(끝없는 반복 없음)", () => {
    expect(() => rerankWindowRanges(100, RERANKER_MIN_WINDOW_SPAN - 1)).toThrow("최소");
  });
});

describe("다시 토크나이즈로 마지막 창이 넘칠 때 글 끝을 지킨다", () => {
  /** 한글·영문·코드를 돌려 붙인 글. 앞에서 자르는 글자 수만 바꿔 경계 사례를 찾는다. */
  const TAIL_BASE = Array.from({ length: 60 }, (_, i) => [
    KO_SENTENCES[0]!, MIXED_SENTENCES[1]!, CODE_LINES[1]!, KO_SENTENCES[1]!, MIXED_SENTENCES[2]!,
  ][i % 5]!).join(" ");

  /** 마지막 창(글 끝 포함)을 토큰 구간 그대로 글로 되돌리면 쌍이 한도를 넘는 글 — 옛 규칙이 꼬리를 잃던 경우. */
  function tailOverflowContent(): { content: string; naiveLast: { start: number; end: number } } {
    const span = MAX_PAIR - overhead - tok.encode(QUERY).length;
    for (let len = 1900; len <= 2100; len++) {
      const content = TAIL_BASE.slice(0, len);
      const total = tok.encode(content).length;
      const naiveLast = rerankWindowRanges(total, span).at(-1)!;
      const ids = tok.encode(content);
      if (tok.pairLength(QUERY, tok.decode(ids.slice(naiveLast.start, naiveLast.end))) > MAX_PAIR) {
        return { content, naiveLast };
      }
    }
    throw new Error("경계 사례(마지막 창이 다시 토크나이즈로 넘치는 글)를 1900~2100자 안에서 찾지 못함");
  }

  test("마지막 창은 시작을 뒤로 밀어 글 맨 뒤 토큰까지 덮고, 모든 쌍 ≤ maxPairTokens", () => {
    const { content, naiveLast } = tailOverflowContent();
    const total = tok.encode(content).length;
    const plan = planRerankWindows(content, 8, QUERY, tok, overhead, MAX_PAIR, false, "even", RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(plan.windows.length).toBe(plan.totalWindows);
    const last = plan.ranges.at(-1)!;
    expect(last.end).toBe(total);
    expect(last.start).toBeGreaterThan(naiveLast.start);
    expectPairsFit(plan, QUERY, MAX_PAIR);
    expect(coversAll(plan.ranges, total)).toBe(true);
  });

  test("창이 하나뿐인 글이 되돌린 글로는 넘쳐도 원래 글로 창 1개(쌍 1개, 부분 채점 아님) — 다리 창 없음", () => {
    // "‥" 는 되돌린 글에서 ".." 이 되어 다시 토크나이즈하면 토큰이 는다. 토큰 수로는 창 하나에 들지만
    // 되돌린 글의 쌍은 한도를 넘는 글을 찾는다(D1x 검증 지적 — 옛 코드는 시작을 민 창 + 거의 같은 다리 창 2개).
    const parts = ["솔바람 공방 수업은 화요일 저녁으로 옮겼다 ‥", "재료비는 첫 시간에 낸다 ‥", "흡입기를 새로 달았다 ‥"];
    const base = Array.from({ length: 80 }, (_, i) => parts[i % parts.length]!).join(" ");
    const span = MAX_PAIR - overhead - tok.encode(QUERY).length;
    let content: string | undefined;
    for (let len = 200; len <= base.length; len++) {
      const candidate = base.slice(0, len);
      const ids = tok.encode(candidate);
      if (ids.length > span) break;
      if (tok.pairLength(QUERY, tok.decode(ids)) > MAX_PAIR) {
        content = candidate;
        break;
      }
    }
    if (content === undefined) throw new Error("되돌린 글로만 넘치는 창 하나짜리 글을 찾지 못함 — 시험 전제가 깨짐");
    const total = tok.encode(content).length;
    const plan = planRerankWindows(content, 10, QUERY, tok, overhead, MAX_PAIR, false, "even", RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(plan.totalWindows).toBe(1);
    expect(plan.windows).toEqual([content]);
    expect(plan.ranges).toEqual([{ start: 0, end: total }]);
    expectPairsFit(plan, QUERY, MAX_PAIR);
    // 남은 쌍이 1개뿐이어도 같은 계획 — 창 0 하나로 글 전체를 채점한다(부분 채점 표시가 붙지 않음).
    const tight = planRerankWindows(content, 10, QUERY, tok, overhead, MAX_PAIR, false, "even", 1);
    expect(tight.windows.length).toBe(tight.totalWindows);
  });

  test("불변식: 여러 길이·쌍 한도에서 창 수 ≤ 상한이면 모든 토큰이 어떤 창에 들고 모든 쌍이 한도 안", () => {
    for (const maxPair of [RERANKER_MAX_PAIR_TOKENS_MIN, 128, MAX_PAIR]) {
      const q = rerankQueryForBudget(QUERY, tok, overhead, maxPair).query;
      const lengths = maxPair === MAX_PAIR ? [1950, 1996, 1997, 2050, 2400] : [120, 300, 450, 640];
      for (const len of lengths) {
        const content = TAIL_BASE.slice(0, len);
        const total = tok.encode(content).length;
        const plan = planRerankWindows(content, 9, q, tok, overhead, maxPair, false, "even", Number.MAX_SAFE_INTEGER);
        expect(plan.windows.length).toBe(plan.totalWindows);
        expectPairsFit(plan, q, maxPair);
        expect(coversAll(plan.ranges, total)).toBe(true);
      }
    }
  });
});

describe("창이 4개를 넘는 글", () => {
  test("코드 글(창 10개 넘음): 세 규칙 모두 정확히 4개, 같은 입력은 같은 결과, even 은 첫·끝 창 포함", () => {
    const content = justBelowChunkCap(CODE_LINES, "\n");
    const q = "scoreTile 에서 pinned 타일 가산점은 얼마야";
    for (const selection of RERANK_WINDOW_SELECTIONS) {
      const a = planRerankWindows(content, 5, q, tok, overhead, MAX_PAIR, false, selection, RERANKER_MAX_WINDOWS_PER_CANDIDATE);
      const b = planRerankWindows(content, 5, q, tok, overhead, MAX_PAIR, false, selection, RERANKER_MAX_WINDOWS_PER_CANDIDATE);
      // 청크 판정이 임베딩 상한도 보게 된 뒤(단계 F 설계 2.3) 청크 없는 코드 글은 창 12개 안팎이 최대다.
      expect(a.totalWindows).toBeGreaterThan(2 * RERANKER_MAX_WINDOWS_PER_CANDIDATE);
      expect(a.windows.length).toBe(RERANKER_MAX_WINDOWS_PER_CANDIDATE);
      expect(b).toEqual(a);
      expectPairsFit(a, q, MAX_PAIR);
      if (selection === "even") {
        expect(a.windowIndexes[0]).toBe(0);
        expect(a.windowIndexes.at(-1)).toBe(a.totalWindows - 1);
      }
    }
  });
});

describe("고를 수 k 일반식", () => {
  test("설계 예: n = 4, k = 3 → front {0,1,2}, even {0,2,3}", () => {
    expect(selectRerankWindows(4, 3, "front", "", () => "")).toEqual([0, 1, 2]);
    expect(selectRerankWindows(4, 3, "even", "", () => "")).toEqual([0, 2, 3]);
  });

  /**
   * 창 6개 글을 만든다. 창마다 가운데(이웃 창과 겹치지 않는 자리)에 질의 낱말을 정해 둔 수만큼 넣는다:
   * 창 1 = 1개, 창 3 = 2개, 창 5 = 1개, 창 2·4 = 0개. 창 번호는 실제 창 나누기 식으로 확인한다.
   */
  const Q6 = "등대 관측 기록";
  const KEYWORD_SENTENCE: Record<number, string> = {
    1: "이 문단에는 등대 이야기가 나온다.",
    3: "이 문단에는 등대 관측 이야기가 나온다.",
    5: "이 문단에도 등대 이야기가 나온다.",
  };
  const FILLER = "바닷가 마을 사람들은 아침마다 그물을 손질하고 오후에는 장터에 생선을 내다 판다.";

  function sixWindowDoc(): string {
    const span = MAX_PAIR - overhead - tok.encode(Q6).length;
    const { stride } = rerankWindowStep(span);
    const parts: string[] = [];
    const placed = new Set<number>();
    const target = span + 4 * stride + Math.floor(stride / 2);
    for (;;) {
      const len = tok.encode(parts.join(" ")).length;
      if (len >= target) break;
      const w = Math.floor(len / stride);
      const inMiddle = len >= w * stride + 64 && len <= w * stride + span - 64 - 20;
      if (KEYWORD_SENTENCE[w] !== undefined && !placed.has(w) && inMiddle) {
        parts.push(KEYWORD_SENTENCE[w]!);
        placed.add(w);
      } else {
        parts.push(FILLER);
      }
    }
    expect([...placed].sort()).toEqual([1, 3, 5]);
    return parts.join(" ");
  }

  test("n = 6 에서 k = 1~4 마다 세 규칙의 고른 창 번호", () => {
    const content = sixWindowDoc();
    const plan = (selection: "front" | "even" | "query-overlap", k: number) =>
      planRerankWindows(content, 6, Q6, tok, overhead, MAX_PAIR, false, selection, k).windowIndexes;
    expect(planRerankWindows(content, 6, Q6, tok, overhead, MAX_PAIR, false, "front", 4).totalWindows).toBe(6);
    for (const s of RERANK_WINDOW_SELECTIONS) expect(plan(s, 1)).toEqual([0]);
    expect(plan("front", 2)).toEqual([0, 1]);
    expect(plan("front", 3)).toEqual([0, 1, 2]);
    expect(plan("front", 4)).toEqual([0, 1, 2, 3]);
    expect(plan("even", 2)).toEqual([0, 5]);
    expect(plan("even", 3)).toEqual([0, 3, 5]);
    expect(plan("even", 4)).toEqual([0, 2, 3, 5]);
    // 창 3 이 낱말 2개로 가장 많고, 1개인 창 1·5 는 번호 작은 1 이 먼저다.
    expect(plan("query-overlap", 2)).toEqual([0, 3]);
    expect(plan("query-overlap", 3)).toEqual([0, 1, 3]);
    expect(plan("query-overlap", 4)).toEqual([0, 1, 3, 5]);
  });

  test("n ≤ k 면 규칙과 무관하게 전부", () => {
    const content = justBelowChunkCap(KO_SENTENCES, " ");
    for (const s of RERANK_WINDOW_SELECTIONS) {
      const p = planRerankWindows(content, 7, QUERY, tok, overhead, MAX_PAIR, false, s, RERANKER_MAX_WINDOWS_PER_CANDIDATE);
      expect(p.windowIndexes).toEqual(Array.from({ length: p.totalWindows }, (_, i) => i));
    }
  });
});

// ── 실제 모델로 배정·독립성 확인 (설계 5.4·5.6, 판정 R47) ─────────────────────

let reranker: Reranker;

beforeAll(async () => {
  reranker = new Reranker(rerankerConfigFromSettings(MEMORY_DEFAULTS.reranker as MemorySettings["reranker"]));
  await reranker.load();
  if (!reranker.available) throw new Error(`리랭커 모델 ${MEMORY_DEFAULTS.reranker.model} 을 올리지 못함 — 이 묶음은 실제 모델이 필요함`);
}, TOKENIZER_TIMEOUT_MS);

function textCandidate(id: number, content: string, score: number): RetrievalResult {
  return {
    node: {
      id, content, memoryType: "fact", sourceType: "user_explicit", author: "tester", platform: "test",
      importance: 0.5, confidence: 0.9, createdAt: "2026-12-01T00:00:00Z", updatedAt: null,
      lastAccessedAt: "2026-12-01T00:00:00Z", accessCount: 0, mentionCount: 0, lastMentionedAt: null,
      metadata: {}, polarity: null, eventAt: null, eventUntil: null, projectId: null,
    },
    score,
    sources: ["vector"],
    components: {
      rrf: score, boostedRrf: score, bm25Cross: 0, recency: 0, importance: 0.5, mentionBoost: 0,
      supersedePenalty: 1.0, precisionStrength: 0, relevance: score, relevanceScaled: 1, cueGraphBoost: 1.0,
    },
  };
}

const NO_CHUNKS: ReadonlySet<number> = new Set<number>();
const SHORT_NOTES = [
  "공방 문단속은 윤가람이 맡고 늦게 끝나는 날에는 마지막 사람이 확인한다.",
  "재료비는 첫 수업에 한꺼번에 내고 영수증은 공방 장부에 붙인다.",
  "사포질 작업대 두 개에는 먼지 흡입기를 새로 달았다.",
  "선반 도장이 덜 말라 찾아가는 날을 다음 주로 미뤘다.",
  "의자 만들기 과정은 다음 분기에 열지 의견을 모은다.",
  "목공 수업은 화요일과 목요일 저녁으로 옮겼다.",
  "공방 열쇠는 관리 담당이 보관한다.",
  "수업마다 참가자는 여섯 명까지 받는다.",
  "작업복은 각자 가져오고 앞치마는 공방에서 빌려준다.",
  "주말에는 공방을 열지 않는다.",
];

describe("배정이 뒤 후보를 막지 않는다", () => {
  test("상한 30, 2위가 코드 글(창 10개 넘음) → 2위 4쌍(부분), 3위 이후도 채점된다", async () => {
    const code = justBelowChunkCap(CODE_LINES, "\n");
    const candidates = [
      textCandidate(1, SHORT_NOTES[0]!, 0.99),
      textCandidate(2, code, 0.98),
      ...SHORT_NOTES.slice(1).map((n, i) => textCandidate(3 + i, n, 0.9 - i * 0.01)),
    ];
    const { results, stats } = await reranker.rerankWithStats(QUERY, candidates, { maxPairs: 30, outputLimit: 20 }, NO_CHUNKS);
    const byId = new Map(results.map((r) => [r.node.id, r] as const));
    expect(byId.get(2)!.components.rerankWindows!.scored).toBe(RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(byId.get(2)!.components.rerankWindows!.total).toBeGreaterThan(2 * RERANKER_MAX_WINDOWS_PER_CANDIDATE);
    expect(byId.get(2)!.rerankPartial).toBe(true);
    for (const c of candidates) expect(typeof byId.get(c.node.id)?.components.rerankerScore).toBe("number");
    expect(stats.pairs).toBe(candidates.length - 1 + RERANKER_MAX_WINDOWS_PER_CANDIDATE);
  });
});

describe("한 쌍의 점수는 함께 채점되는 다른 쌍과 무관하다 (판정 R47)", () => {
  test("같은 쌍 P 를 혼자 / 짧은 글 7개와 / 512 긴 글을 섞고 순서를 바꾼 후보들과 채점해도 점수가 정확히 같다", async () => {
    const p = textCandidate(1, SHORT_NOTES[0]!, 0.5);
    const shorts = SHORT_NOTES.slice(1, 8).map((n, i) => textCandidate(10 + i, n, 0.9 - i * 0.05));
    const long = justBelowChunkCap(KO_SENTENCES, " ");
    const longs = [20, 21, 22].map((id, i) => textCandidate(id, long.slice(i * 40), 0.95 - i * 0.01));
    const limits = { maxPairs: 30, outputLimit: 30 };
    const scoreOf = async (cands: RetrievalResult[]) =>
      (await reranker.rerankWithStats(QUERY, cands, limits, NO_CHUNKS)).results.find((r) => r.node.id === 1)!.components.rerankerScore!;
    const alone = await scoreOf([p]);
    const withShorts = await scoreOf([p, ...shorts]);
    const mixed = await scoreOf([longs[0]!, shorts[3]!, { ...p, score: 0.97 }, longs[2]!, shorts[0]!, longs[1]!]);
    expect(withShorts).toBe(alone);
    expect(mixed).toBe(alone);
  });
});
