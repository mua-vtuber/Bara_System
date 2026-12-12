/**
 * context-excerpt.ts — recall_context 의 기억당 상한 안에서 "어디를 남기나"를 정하는 순수 함수들
 * (단계 E 설계 7.3, 판정 R94).
 *
 * 처음 판은 맞은 구성원을 전부 이어 붙인 뒤 앞에서부터 잘라, 답이 글 뒷부분이나 둘째·셋째 청크에 있으면
 * 늘 잘려 나갔다. 이 파일은 (1) 접힌 줄에서 실을 구성원을 점수 순서대로 몇 개만 고르고 (2) 상한을 그
 * 구성원들에게 몫으로 나누고 (3) 글마다 질의어가 몰린 자리 주변을 남긴다. (3) 에서 그 자리 밖에도 질의어가 든
 * 문장이 있으면 점수 높은 문장을 덧붙인다(판정 R108 뒤처리 Hx1, 문장 고르기는 context-excerpt-units.ts).
 *
 * 리랭커 창 점수는 이 경로까지 오지 않는다(reranker.ts scoreWindows 가 최댓값만 남김). 그래서 새 채점 없이
 * 질의어 글자 위치만 쓴다. 질의어 뽑기는 rerank-windows.ts 의 queryWords 를 그대로 쓴다(규칙 한 벌).
 *
 * 길이 단위는 모두 estimateTokens 의 어림 토큰이다. 자르기는 truncateToBudget 을 쓴다.
 */

import { estimateTokens, truncateToBudget } from "./token-counter.ts";
import type { DerivedKind } from "./derived-node.ts";
import { queryWords } from "./rerank-windows.ts";
import {
  mergeSpans,
  rankUnitsForExtras,
  scoreTextUnits,
  splitTextUnits,
  type TextSpan,
} from "./context-excerpt-units.ts";

/** 접힌 줄에 싣는 구성원 수 상한. 2·3 을 견줘 2 를 골랐다(값 고르기 표는 단계 E E3 보고서 "R94 뒤"). */
export const CONTEXT_MATCHED_PARTS_MAX = 2;

/** 고른 질의어 자리 앞에 붙이는 앞 글의 비율(한 글에 준 자리 기준). */
export const EXCERPT_LEAD_SHARE = 0.25;

/**
 * 주 구간 밖에도 질의어가 든 문장이 있을 때 주 구간에 먼저 주는 자리의 비율(한 글에 준 자리 기준). 나머지는 점수 높은
 * 문장을 덧붙이는 데 쓰고, 남으면 주 구간을 다시 넓힌다. 값 고르기는 Hx1 보고서(평가의 답 구절 포함 수).
 */
export const EXCERPT_PRIMARY_SHARE = 0.5;

/** 글의 앞이나 뒤를 잘라 낸 자리에 붙이는 표시. */
export const EXCERPT_ELLIPSIS = "…";

/** 떨어진 두 조각 사이에 끼우는 표시 — 사이에 생략된 글이 있다는 뜻이다. */
export const EXCERPT_GAP = ` ${EXCERPT_ELLIPSIS} `;

/** 한글 낱말 끝 한 글자를 떼어 줄기를 더하는 최소 길이(글자 수). "장소는" → "장소". */
const HANGUL_STEM_MIN_LENGTH = 3;

/** 낱말 끝 글자가 한글 음절인지. */
const HANGUL_SYLLABLE_END = /[가-힯]$/u;

/**
 * 질의에서 본문 찾기에 쓸 낱말 목록. queryWords(NFC·소문자, 문자·숫자 덩어리 2자 이상, 중복 없음)에
 * 한글로 끝나는 3자 이상 낱말은 끝 한 글자를 뗀 줄기도 더한다(조사 붙은 "장소는" 이 본문 "장소" 를 찾게).
 */
export function queryAnchorTerms(query: string): string[] {
  const words = queryWords(query);
  const terms = new Set(words);
  for (const word of words) {
    const chars = [...word];
    if (chars.length >= HANGUL_STEM_MIN_LENGTH && HANGUL_SYLLABLE_END.test(word)) {
      terms.add(chars.slice(0, -1).join(""));
    }
  }
  return [...terms];
}

export type ExcerptCut = "none" | "match" | "front";

export interface ExcerptResult {
  text: string;
  cut: ExcerptCut;
}

/** 소문자 글과, 소문자 글의 위치 → 원래(NFC) 글 위치 표. toLowerCase 가 길이를 바꾸는 글자도 정확히 맞춘다. */
interface LoweredText {
  lower: string;
  /** lower 의 i 번째 UTF-16 칸이 원래 글의 몇 번째 칸에서 왔는가(길이 lower.length + 1, 끝은 원래 글 길이). */
  toSource: number[];
}

function lowerWithMap(text: string): LoweredText {
  let lower = "";
  const toSource: number[] = [];
  let pos = 0;
  for (const ch of text) {
    const low = ch.toLowerCase();
    for (let i = 0; i < low.length; i++) toSource.push(pos);
    lower += low;
    pos += ch.length;
  }
  toSource.push(text.length);
  return { lower, toSource };
}

interface TermHit {
  /** 원래 글에서 시작·끝 위치. */
  start: number;
  end: number;
  term: number;
}

function findTermHits(text: string, terms: readonly string[]): TermHit[] {
  const { lower, toSource } = lowerWithMap(text);
  const hits: TermHit[] = [];
  terms.forEach((raw, term) => {
    const needle = raw.normalize("NFC").toLowerCase();
    if (needle.length === 0) return;
    let from = 0;
    for (;;) {
      const at = lower.indexOf(needle, from);
      if (at < 0) break;
      hits.push({ start: toSource[at]!, end: toSource[at + needle.length]!, term });
      from = at + 1;
    }
  });
  return hits.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** text 뒤쪽에서 budget 안에 드는 가장 긴 끝부분의 시작 위치(이분 탐색). */
function tailStartWithin(text: string, budget: number): number {
  if (budget <= 0) return text.length;
  if (estimateTokens(text) <= budget) return 0;
  let low = 0;
  let high = text.length;
  let best = text.length;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (estimateTokens(text.slice(mid)) <= budget) {
      best = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return best;
}

/** 자리를 끊어도 되는 글자(공백·문장 끝). */
const BREAK_CHAR = /[\s.!?。．！？]/u;

/** 질의어가 하나도 없을 때: 앞에서부터 자르고 뒤에 "…". */
function frontExcerpt(text: string, room: number): ExcerptResult {
  for (let budget = room; budget > 0; budget--) {
    const head = truncateToBudget(text, budget).trimEnd();
    if (head.length === 0) break;
    const candidate = `${head}${EXCERPT_ELLIPSIS}`;
    if (estimateTokens(candidate) <= room) return { text: candidate, cut: "front" };
  }
  return { text: "", cut: "front" };
}

/** 질의어 자리 하나에서 앞으로 forward 만큼 간 구간의 점수: 서로 다른 질의어 수, 나온 수 합, 구간 끝. */
function scoreAnchor(text: string, hits: readonly TermHit[], index: number, forward: number) {
  const start = hits[index]!.start;
  const windowEnd = start + truncateToBudget(text.slice(start), forward).length;
  const distinct = new Set<number>();
  let count = 0;
  let regionEnd = hits[index]!.end;
  for (let i = index; i < hits.length && hits[i]!.start < windowEnd; i++) {
    if (hits[i]!.end > windowEnd) continue;
    distinct.add(hits[i]!.term);
    count += 1;
    regionEnd = Math.max(regionEnd, hits[i]!.end);
  }
  return { distinct: distinct.size, count, regionEnd };
}

/** [start, end) 을 고른 뒤 끊는 자리를 공백·문장 끝에 맞춘다. 고른 질의어 구간 [anchor, regionEnd) 는 자르지 않는다. */
function alignBounds(text: string, start: number, end: number, anchor: number, regionEnd: number): [number, number] {
  let s = start;
  if (s > 0 && !BREAK_CHAR.test(text[s - 1]!)) {
    let k = s;
    while (k < anchor && !BREAK_CHAR.test(text[k - 1] ?? " ")) k++;
    if (k <= anchor) s = k;
  }
  let e = end;
  if (e < text.length && !BREAK_CHAR.test(text[e]!)) {
    let k = e;
    while (k > regionEnd && !BREAK_CHAR.test(text[k - 1]!)) k--;
    if (k > regionEnd) e = k;
  }
  return [s, e];
}

/**
 * 고른 구간들(글 순서, 서로 떨어짐)을 이어 붙인다. 글 처음이 빠졌으면 앞에, 글 끝이 빠졌으면 뒤에 "…",
 * 구간 사이에는 EXCERPT_GAP. 구간이 하나면 옛 표시(앞뒤 "…")와 같다.
 */
function renderSpans(text: string, spans: readonly TextSpan[]): string {
  const first = spans[0]!;
  const last = spans[spans.length - 1]!;
  const body = spans.map((span) => text.slice(span.start, span.end).trim()).join(EXCERPT_GAP);
  return `${first.start > 0 ? EXCERPT_ELLIPSIS : ""}${body}${last.end < text.length ? EXCERPT_ELLIPSIS : ""}`;
}

const fitsIn = (candidate: string, maxEstTokens: number): boolean =>
  candidate.replaceAll(EXCERPT_ELLIPSIS, "").trim().length > 0 && estimateTokens(candidate) <= maxEstTokens;

/**
 * 글 하나를 maxEstTokens 안에 남긴다(표시 "…" 포함).
 * - 자리에 들면 통째로(cut "none").
 * - 질의어가 있으면 먼저 주 구간 하나를 고른다(singleWindow — 서로 다른 질의어가 가장 많이 몰린 자리).
 *   그 구간 밖에 질의어가 든 문장이 없으면 그 구간만 남긴다(cut "match", 옛 동작 그대로).
 * - 구간 밖에도 질의어가 든 문장이 있으면(판정 R108 뒤처리 Hx1 — 글 뒤쪽 결론 문장이 잘려 나가던 문제), 주 구간에
 *   자리의 EXCERPT_PRIMARY_SHARE 만 주고 남은 자리에 문장 점수(context-excerpt-units.ts) 높은 문장부터 덧붙인 뒤,
 *   자리가 남으면 주 구간을 다시 넓힌다. 조각은 글 순서로 잇고 사이에 EXCERPT_GAP 을 끼운다(cut "match").
 * - 질의어가 하나도 없으면 앞에서부터 자른다(cut "front").
 */
export function excerptAroundQuery(rawText: string, terms: readonly string[], maxEstTokens: number): ExcerptResult {
  if (!Number.isInteger(maxEstTokens) || maxEstTokens < 0) {
    throw new Error(`excerptAroundQuery 의 maxEstTokens 는 0 이상 정수여야 함 (받은 값 ${String(maxEstTokens)})`);
  }
  const text = rawText.normalize("NFC");
  if (estimateTokens(text) <= maxEstTokens) return { text, cut: "none" };
  if (maxEstTokens === 0) return { text: "", cut: "front" };
  const hits = findTermHits(text, terms);
  if (hits.length === 0) return frontExcerpt(text, maxEstTokens);

  const whole = singleWindow(text, hits, maxEstTokens);
  if (whole === null) return { text: "", cut: "match" };
  const ranked = rankUnitsForExtras(scoreTextUnits(splitTextUnits(text), hits, terms));
  const outside = ranked.some((unit) => unit.end <= whole.start || unit.start >= whole.end);
  const withExtras = outside ? excerptWithExtras(text, hits, ranked, maxEstTokens) : null;
  return { text: withExtras ?? renderSpans(text, [whole]), cut: "match" };
}

/**
 * 주 구간(자리의 EXCERPT_PRIMARY_SHARE) + 점수 높은 문장들. 덧붙일 문장이 하나도 들지 않으면 null(호출자가 한 구간을 쓴다).
 * 문장은 ranked 차례로 넣어 보고, 이어 붙인 글이 자리를 넘으면 그 문장만 건너뛴다.
 */
function excerptWithExtras(
  text: string,
  hits: readonly TermHit[],
  ranked: readonly TextSpan[],
  maxEstTokens: number,
): string | null {
  const primaryRoom = Math.max(1, Math.floor(maxEstTokens * EXCERPT_PRIMARY_SHARE));
  const primary = singleWindow(text, hits, primaryRoom);
  if (primary === null) return null;
  const extras: TextSpan[] = [];
  const inside = (unit: TextSpan): boolean =>
    [primary, ...extras].some((span) => unit.start >= span.start && unit.end <= span.end);
  for (const unit of ranked) {
    if (inside(unit)) continue;
    const trial = renderSpans(text, mergeSpans(text, [primary, ...extras, unit]));
    if (fitsIn(trial, maxEstTokens)) extras.push(unit);
  }
  if (extras.length === 0) return null;
  let best = renderSpans(text, mergeSpans(text, [primary, ...extras]));
  // 남은 자리만큼 주 구간을 넓혀 본다(넓힌 구간이 덧붙인 문장과 겹치면 합친다). 가장 넓은 자리부터 한 칸씩 줄여
  // 처음 들어맞는 것을 쓴다(넓힐수록 고른 자리가 바뀔 수 있어 이분 탐색은 쓰지 않는다 — 시간 측정은 Hx1 보고서).
  const spare = maxEstTokens - estimateTokens(best);
  for (let room = primaryRoom + spare; room > primaryRoom; room--) {
    const grown = singleWindow(text, hits, room);
    if (grown === null) continue;
    const trial = renderSpans(text, mergeSpans(text, [grown, ...extras]));
    if (fitsIn(trial, maxEstTokens)) {
      best = trial;
      break;
    }
  }
  return best;
}

/**
 * 주 구간 하나(옛 발췌 규칙): 질의어가 나온 자리마다 "그 자리에서 자리의 (1 − EXCERPT_LEAD_SHARE) 만큼 뒤로 간 구간"에 든
 * 서로 다른 질의어 수가 가장 많은 자리를 고른다(같으면 나온 수 합, 그래도 같으면 앞 자리). 그 앞으로 자리의
 * EXCERPT_LEAD_SHARE 까지 앞 글을 붙이고, 글 끝에 닿아 자리가 남으면 앞으로 더 넓힌다. 표시 "…" 를 붙여 maxEstTokens
 * 안에 드는 구간을 돌려주고, 끝내 못 맞추면 null.
 */
function singleWindow(text: string, hits: readonly TermHit[], maxEstTokens: number): TextSpan | null {
  // 표시 "…" 두 개의 몫을 남기려고 자리를 한 칸씩 줄여 가며 맞춘다(estimateTokens 는 더하기가 딱 맞지 않음).
  for (let room = maxEstTokens; room > 0; room--) {
    const forward = Math.max(1, Math.floor(room * (1 - EXCERPT_LEAD_SHARE)));
    let best = 0;
    let bestScore = scoreAnchor(text, hits, 0, forward);
    for (let i = 1; i < hits.length; i++) {
      if (hits[i]!.start === hits[i - 1]!.start) continue;
      const score = scoreAnchor(text, hits, i, forward);
      if (score.distinct > bestScore.distinct || (score.distinct === bestScore.distinct && score.count > bestScore.count)) {
        best = i;
        bestScore = score;
      }
    }
    const anchor = hits[best]!.start;
    const lead = Math.floor(room * EXCERPT_LEAD_SHARE);
    let start = tailStartWithin(text.slice(0, anchor), lead);
    let end = start + truncateToBudget(text.slice(start), room).length;
    if (end >= text.length) {
      end = text.length;
      start = Math.min(start, tailStartWithin(text, room));
    }
    const [s, e] = alignBounds(text, start, end, anchor, Math.min(bestScore.regionEnd, end));
    if (fitsIn(renderSpans(text, [{ start: s, end: e }]), maxEstTokens)) return { start: s, end: e };
  }
  return null;
}

/**
 * 몫 나누기: 구성원 길이(어림 토큰)와 줄 하나의 자리를 받아 구성원마다 쓸 몫을 돌려준다. 앞에서부터
 * "남은 자리 ÷ 남은 구성원 수"(내림)를 몫으로 주고, 구성원 글이 몫보다 짧으면 그 길이만 쓰고 남은 몫은
 * 다음 구성원으로 넘긴다.
 */
export function splitPartsBudget(lengthsEst: readonly number[], room: number): number[] {
  let remaining = Math.max(0, Math.floor(room));
  return lengthsEst.map((length, i) => {
    const share = Math.floor(remaining / (lengthsEst.length - i));
    const used = Math.min(Math.max(0, length), share);
    remaining -= used;
    return used;
  });
}

/** 접힌 줄의 구성원 하나. derivedKind 는 청크 여부를 가리는 데만 쓴다. */
export interface MatchedPart {
  id: number;
  content: string;
  derivedKind: DerivedKind | null;
}

export interface MatchedPartsSelection<T extends MatchedPart> {
  /** 실을 구성원(최종 순서 그대로). 원본 자신이 들 수도 있다(청크가 없을 때). */
  selected: T[];
  /** 줄 머리 뒤 "[맞은 부분 #…]" 에 보일 id — 실린 구성원 중 원본 자신을 뺀 것. */
  shownIds: number[];
  /** 고르지 못한 구성원 수(원본 자신 제외) — "외 N". */
  omitted: number;
}

/**
 * 접힌 줄에서 실을 구성원을 고른다. 구성원 중 청크가 하나라도 있으면 원본 자신은 뺀다(청크가 원본의
 * 조각이라 글이 겹친다). 남은 것 중 앞에서(=점수 높은 순) maxParts 개.
 */
export function selectMatchedParts<T extends MatchedPart>(
  originId: number,
  parts: readonly T[],
  maxParts: number = CONTEXT_MATCHED_PARTS_MAX,
): MatchedPartsSelection<T> {
  if (!Number.isInteger(maxParts) || maxParts < 1) {
    throw new Error(`접힌 줄 구성원 수 상한은 1 이상 정수여야 함 (받은 값 ${String(maxParts)})`);
  }
  const hasChunk = parts.some((part) => part.derivedKind === "chunk");
  const candidates = hasChunk ? parts.filter((part) => part.id !== originId) : [...parts];
  const selected = candidates.slice(0, maxParts);
  const omitted = candidates.slice(maxParts).filter((part) => part.id !== originId).length;
  return { selected, shownIds: selected.map((part) => part.id).filter((id) => id !== originId), omitted };
}
