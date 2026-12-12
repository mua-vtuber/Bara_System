/**
 * rerank-windows.ts — 리랭커가 긴 글을 512토큰 창 여러 개로 나눠 보는 계획 (단계 D 설계 5.3).
 *
 * 불변식: 활성 청크가 없는 글(그리고 모든 청크)은 창이 RERANKER_MAX_WINDOWS_PER_CANDIDATE(4) 이하이면
 * 그 전체가 어떤 창에 들어간다. 다시 토크나이즈한 쌍이 한도를 넘어 창을 줄여야 할 때, 글 끝을 품은 마지막 창은
 * 끝이 아니라 시작을 뒤로 밀어 글 맨 뒤 토큰을 지키고, 줄인 탓에 창 사이에 빈틈이 생기면 창을 하나 더 둔다
 * (layoutWindows). 창이 글 전체를 덮으면 원래 글을 그대로 써 다시 토크나이즈 넘침이 없다(fitWindow). 창이 4개를 넘는 글은 고르는 규칙대로 4개만 채점하고 부분 채점으로 드러낸다.
 * 활성 청크가 있는 원본은 첫 창만 채점한다(나머지는 그 청크들이 후보로 맡는다).
 *
 * 청크 여부와 창 크기의 관계는 이 파일의 planRerankWindows 한 곳에서만 정한다. 청크 여부는 본문 길이가
 * 아니라 계보(휴지통에 가지 않은 document_chunk 자식)로 판정해 호출자가 hasActiveChunks 로 넘긴다.
 *
 * 순수 모듈: 토크나이저를 인자로 받는다 — 모델 라이브러리를 import 하지 않는다.
 */

import {
  RERANKER_MIN_WINDOW_SPAN,
  RERANKER_WINDOW_OVERLAP_SPAN_DIVISOR,
  RERANKER_WINDOW_OVERLAP_TOKENS,
} from "./reranker-limits.ts";

/** 창 계획에 필요한 토크나이저 기능. encode 는 특수 토큰 없이, pairLength 는 특수 토큰을 포함한 쌍 전체 길이. */
export interface RerankTokenizer {
  encode(text: string): number[];
  decode(ids: number[]): string;
  pairLength(query: string, doc: string): number;
}

export type RerankWindowSelection = "front" | "even" | "query-overlap";

export const RERANK_WINDOW_SELECTIONS: readonly RerankWindowSelection[] = ["front", "even", "query-overlap"];

/** 창 하나의 토큰 구간 [start, end) — 글을 특수 토큰 없이 인코딩한 토큰 번호. */
export interface RerankTokenRange {
  start: number;
  end: number;
}

export interface RerankWindowPlan {
  nodeId: number;
  /** 채점할 창 글(토크나이저로 되돌린 글), 창 번호 오름차순. 1 <= windows.length <= maxWindows. */
  windows: string[];
  /** 글 전체 창 수(빈틈을 덮으려 더한 창 포함). 활성 청크가 있는 원본은 1(첫 창만 맡는다). */
  totalWindows: number;
  /** windows 각각의 창 번호(0부터). */
  windowIndexes: number[];
  /** windows 각각의 토큰 구간(다시 토크나이즈 규칙으로 줄인 뒤의 값 — 마지막 창은 시작을 민 값). */
  ranges: RerankTokenRange[];
}

/** pairOverhead 를 잴 때 쓰는 고정된 짧은 글 둘(특수 토큰 수를 상수로 두지 않는다). */
const PAIR_OVERHEAD_PROBE = { query: "질의 예시", doc: "document example" } as const;

/** 쌍 하나에 토크나이저가 더하는 특수 토큰 수 = pairLength(a, b) − encode(a) − encode(b). 이 토크나이저는 4. */
export function measurePairOverhead(tok: RerankTokenizer): number {
  return (
    tok.pairLength(PAIR_OVERHEAD_PROBE.query, PAIR_OVERHEAD_PROBE.doc) -
    tok.encode(PAIR_OVERHEAD_PROBE.query).length -
    tok.encode(PAIR_OVERHEAD_PROBE.doc).length
  );
}

/** 다시 토크나이즈해 쌍이 넘칠 때 창을 줄이는 최대 횟수(설계 5.3 표). */
const RETOKENIZE_ATTEMPTS = 3;

/** 질의 예산이 모자라 쌍에 창 자리가 남지 않을 때. */
export class RerankQueryBudgetError extends Error {
  constructor(maxPairTokens: number, span: number) {
    super(
      `리랭커 쌍 한도 reranker.maxPairTokens(${maxPairTokens}) 안에 질의를 줄여도 창 자리가 ${span}토큰뿐 — 최소 ${RERANKER_MIN_WINDOW_SPAN}토큰 필요`,
    );
    this.name = "RerankQueryBudgetError";
  }
}

/** 창 글을 다시 토크나이즈한 쌍이 줄여도 한도를 넘을 때. */
export class RerankWindowOverflowError extends Error {
  constructor(nodeId: number, windowIndex: number, pairTokens: number, maxPairTokens: number) {
    super(
      `노드 ${nodeId} 의 리랭커 창 ${windowIndex} 를 ${RETOKENIZE_ATTEMPTS}번 줄여도 쌍이 ${pairTokens}토큰 — reranker.maxPairTokens(${maxPairTokens}) 초과`,
    );
    this.name = "RerankWindowOverflowError";
  }
}

/** 질의를 쓰면 쌍 하나에 남는 창 자리(토큰). */
function spanFor(queryTokens: number, pairOverhead: number, maxPairTokens: number): number {
  return maxPairTokens - pairOverhead - queryTokens;
}

/**
 * 창 자리가 RERANKER_MIN_WINDOW_SPAN 보다 작으면 질의를 앞 floor((maxPairTokens − pairOverhead) / 2) 토큰으로
 * 잘라 그 검색의 모든 쌍에 쓴다. 그래도 모자라면 RerankQueryBudgetError.
 */
export function rerankQueryForBudget(
  query: string,
  tok: RerankTokenizer,
  pairOverhead: number,
  maxPairTokens: number,
): { query: string; truncated: boolean } {
  const ids = tok.encode(query);
  if (spanFor(ids.length, pairOverhead, maxPairTokens) >= RERANKER_MIN_WINDOW_SPAN) {
    return { query, truncated: false };
  }
  const keep = Math.floor((maxPairTokens - pairOverhead) / 2);
  const cut = tok.decode(ids.slice(0, Math.max(keep, 0)));
  const span = spanFor(tok.encode(cut).length, pairOverhead, maxPairTokens);
  if (span < RERANKER_MIN_WINDOW_SPAN) throw new RerankQueryBudgetError(maxPairTokens, span);
  return { query: cut, truncated: true };
}

/** 창 자리 span 에서의 겹침과 간격. 겹침 = min(64, floor(span / 4)), 간격 = span − 겹침. */
export function rerankWindowStep(span: number): { overlap: number; stride: number } {
  const overlap = Math.min(RERANKER_WINDOW_OVERLAP_TOKENS, Math.floor(span / RERANKER_WINDOW_OVERLAP_SPAN_DIVISOR));
  return { overlap, stride: span - overlap };
}

/** 글 토큰 수 totalTokens 를 창 자리 span 으로 나눈 창들의 토큰 구간. 창 시작 0, 간격, 2×간격 …, 마지막 창이 글 끝을 포함. */
export function rerankWindowRanges(totalTokens: number, span: number): RerankTokenRange[] {
  if (span < RERANKER_MIN_WINDOW_SPAN) {
    throw new Error(`리랭커 창 자리 ${span}토큰 — 최소 ${RERANKER_MIN_WINDOW_SPAN}토큰 필요(rerankQueryForBudget 를 먼저 거쳐야 함)`);
  }
  if (totalTokens <= span) return [{ start: 0, end: totalTokens }];
  const { stride } = rerankWindowStep(span);
  const n = Math.ceil((totalTokens - span) / stride) + 1;
  const ranges: RerankTokenRange[] = [];
  for (let i = 0; i < n; i++) {
    const start = i * stride;
    ranges.push({ start, end: Math.min(start + span, totalTokens) });
  }
  return ranges;
}

/** 질의 낱말: NFC·소문자, 문자·숫자 덩어리 2자 이상, 중복 없음. */
export function queryWords(query: string): string[] {
  const words = query.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((w) => [...w].length >= 2))];
}

/**
 * 창 n 개(번호 0~n−1)에서 k 개를 고른다. n ≤ k 면 전부. 결과는 번호 오름차순.
 * windowText 는 query-overlap 일 때만 부른다.
 */
export function selectRerankWindows(
  n: number,
  k: number,
  selection: RerankWindowSelection,
  query: string,
  windowText: (index: number) => string,
): number[] {
  if (k < 1) throw new Error(`리랭커 창 고를 수 ${k} — 1 이상이어야 함`);
  if (n <= k) return Array.from({ length: n }, (_, i) => i);
  if (selection === "front") return Array.from({ length: k }, (_, i) => i);
  if (selection === "even") {
    if (k === 1) return [0];
    return Array.from({ length: k }, (_, i) => Math.round((i * (n - 1)) / (k - 1)));
  }
  if (k === 1) return [0];
  const words = queryWords(query);
  const scored: { index: number; hits: number }[] = [];
  for (let i = 1; i < n; i++) {
    const text = windowText(i).normalize("NFC").toLowerCase();
    scored.push({ index: i, hits: words.filter((w) => text.includes(w)).length });
  }
  scored.sort((a, b) => b.hits - a.hits || a.index - b.index);
  return [0, ...scored.slice(0, k - 1).map((s) => s.index)].sort((a, b) => a - b);
}

/** 맞춘 창 하나 — 채점할 글과 그 토큰 구간. */
interface FittedWindow {
  text: string;
  range: RerankTokenRange;
}

/** 창이 글 전체 [0, 토큰 수) 를 덮는가. */
function coversWholeText(ids: readonly number[], start: number, end: number): boolean {
  return start === 0 && end === ids.length;
}

/**
 * 창 구간을 글로 되돌리고, 쌍이 한도를 넘으면 넘친 수만큼 줄여 다시 만든다. side 가 "end" 면 끝을 당기고,
 * "start" 면 시작을 뒤로 민다 — 글 끝을 품은 마지막 창은 시작을 밀어 글 맨 뒤 토큰을 지킨다.
 *
 * 창이 글 전체를 덮으면 토큰을 되돌린 글 대신 원래 글 content 를 쓴다. 되돌린 글은 정규화로 바뀐 글자
 * (예: "‥" → "..")를 다시 토크나이즈할 때 토큰이 늘어 쌍이 넘칠 수 있지만, 원래 글의 쌍 길이는
 * encode(content) 토큰 수(≤ 창 자리) 그대로라 넘치지 않는다. 그래서 창이 하나뿐인 글은 시작을 밀지 않고,
 * 밀린 앞 토큰을 덮으려고 거의 같은 구간의 다리 창을 하나 더 만들어 쌍을 2개 쓰는 일이 없다.
 */
function fitWindow(
  content: string,
  ids: number[],
  range: RerankTokenRange,
  query: string,
  tok: RerankTokenizer,
  maxPairTokens: number,
  nodeId: number,
  windowIndex: number,
  side: "end" | "start",
): FittedWindow {
  let { start, end } = range;
  let text = coversWholeText(ids, start, end) ? content : tok.decode(ids.slice(start, end));
  let pair = tok.pairLength(query, text);
  for (let attempt = 0; pair > maxPairTokens; attempt++) {
    if (attempt >= RETOKENIZE_ATTEMPTS) throw new RerankWindowOverflowError(nodeId, windowIndex, pair, maxPairTokens);
    const over = pair - maxPairTokens;
    if (side === "end") end = Math.max(start, end - over);
    else start = Math.min(end, start + over);
    text = tok.decode(ids.slice(start, end));
    pair = tok.pairLength(query, text);
  }
  return { text, range: { start, end } };
}

/** 맞춘 창들이 글의 토큰 [0, total) 을 빈틈없이 덮는지 확인한다. 빈틈이 있으면 노드 번호를 적은 오류. */
function assertCovers(fitted: readonly FittedWindow[], total: number, nodeId: number): void {
  let reach = 0;
  for (const f of fitted) {
    if (f.range.start > reach) {
      throw new Error(`노드 ${nodeId} 의 리랭커 창이 토큰 ${reach}~${f.range.start} 를 덮지 못함 — 창 계획 계약 위반`);
    }
    reach = Math.max(reach, f.range.end);
  }
  if (reach < total) throw new Error(`노드 ${nodeId} 의 리랭커 창이 글 끝 토큰 ${reach}~${total} 를 덮지 못함 — 창 계획 계약 위반`);
}

/**
 * 활성 청크가 없는 글의 창 배치. 창 구간은 rerankWindowRanges 그대로이고, 다시 토크나이즈로 쌍이 넘치면 가운데
 * 창은 끝을 당기고 마지막 창(글 끝 포함)은 시작을 뒤로 민다.
 *   - coverAll(창 수 ≤ 이 후보에 줄 수 있는 창 수 — 어차피 모든 창을 채점한다): 모든 창을 맞춘 뒤 앞에서부터 훑어,
 *     줄인 창 끝과 다음 창 시작 사이에 빈틈이 있으면 그 빈틈을 덮는 창을 하나 더 둔다(앞 창 끝에서 겹침만큼 당긴
 *     자리부터 창 자리 길이). 결과는 글 전체를 덮는다 — assertCovers 로 확인하고, 못 덮으면 오류로 멈춘다.
 *     창을 더하면 창 수가 줄 수 있는 창 수를 넘을 수 있고, 그때는 고르는 규칙대로 부분 채점으로 드러난다.
 *   - 그 밖(부분 채점이 정해진 긴 글): 마지막 창만 시작을 밀어 맞춘다. 덮임은 약속하지 않는다.
 * 미리 맞춘 창은 fitted(창 번호 → 맞춘 창)에 담아 다시 맞추지 않는다.
 */
function layoutWindows(
  content: string,
  ids: number[],
  all: RerankTokenRange[],
  span: number,
  query: string,
  tok: RerankTokenizer,
  maxPairTokens: number,
  nodeId: number,
  coverAll: boolean,
): { ranges: RerankTokenRange[]; fitted: Map<number, FittedWindow> } {
  const total = ids.length;
  const n = all.length;
  const tail = fitWindow(content, ids, all[n - 1]!, query, tok, maxPairTokens, nodeId, n - 1, "start");
  if (!coverAll) {
    return { ranges: [...all.slice(0, n - 1), tail.range], fitted: new Map([[n - 1, tail]]) };
  }
  const fittedInOrder = all
    .slice(0, n - 1)
    .map((range, i) => fitWindow(content, ids, range, query, tok, maxPairTokens, nodeId, i, "end"));
  fittedInOrder.push(tail);
  const { overlap } = rerankWindowStep(span);
  const out: FittedWindow[] = [];
  let reach = 0;
  for (const window of fittedInOrder) {
    if (window.range.start > reach) {
      const bridgeStart = Math.max(0, reach - overlap);
      const bridgeRange = { start: bridgeStart, end: Math.min(total, bridgeStart + span) };
      const bridge = fitWindow(content, ids, bridgeRange, query, tok, maxPairTokens, nodeId, out.length, "end");
      out.push(bridge);
      reach = Math.max(reach, bridge.range.end);
    }
    out.push(window);
    reach = Math.max(reach, window.range.end);
  }
  assertCovers(out, total, nodeId);
  return { ranges: out.map((f) => f.range), fitted: new Map(out.map((f, i) => [i, f])) };
}

/**
 * 한 후보의 창 계획. query 는 rerankQueryForBudget 를 거친 값이어야 한다.
 * maxWindows = 이 후보에 줄 수 있는 창 수(min(후보당 상한, 남은 칸)), 1 이상.
 */
export function planRerankWindows(
  content: string,
  nodeId: number,
  query: string,
  tok: RerankTokenizer,
  pairOverhead: number,
  maxPairTokens: number,
  hasActiveChunks: boolean,
  selection: RerankWindowSelection,
  maxWindows: number,
): RerankWindowPlan {
  if (maxWindows < 1) throw new Error(`노드 ${nodeId} 리랭커 창 상한 ${maxWindows} — 1 이상이어야 함`);
  const ids = tok.encode(content);
  const span = spanFor(tok.encode(query).length, pairOverhead, maxPairTokens);
  const all = rerankWindowRanges(ids.length, span);
  // 활성 청크가 있는 원본은 첫 창만 맡는다(나머지는 청크가 후보로 맡음) — 끝을 당겨 맞춘다.
  const { ranges, fitted } = hasActiveChunks
    ? { ranges: all.slice(0, 1), fitted: new Map<number, FittedWindow>() }
    : layoutWindows(content, ids, all, span, query, tok, maxPairTokens, nodeId, all.length <= maxWindows);
  const indexes = selectRerankWindows(ranges.length, maxWindows, selection, query, (i) =>
    tok.decode(ids.slice(ranges[i]!.start, ranges[i]!.end)),
  );
  const chosen = indexes.map(
    (i) => fitted.get(i) ?? fitWindow(content, ids, ranges[i]!, query, tok, maxPairTokens, nodeId, i, "end"),
  );
  return {
    nodeId,
    windows: chosen.map((f) => f.text),
    totalWindows: ranges.length,
    windowIndexes: indexes,
    ranges: chosen.map((f) => f.range),
  };
}
