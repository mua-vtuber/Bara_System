/**
 * context-excerpt-units.ts — recall_context 발췌가 "주 구간 밖에서 덧붙일 문장"을 고르는 순수 함수들(판정 R108 뒤처리 Hx1).
 *
 * 주 구간(서로 다른 질의어가 가장 많이 몰린 자리, context-excerpt.ts)은 글 첫머리처럼 질의 낱말을 고루 되풀이하는
 * 곳에 걸리기 쉽다. 회의·작업 기록은 결론(정한 값·고른 방법)을 글 뒤쪽 한두 문장에 적는 일이 많아, 한 구간만
 * 남기면 그 결론 문장이 잘려 나갔다(평가 문항 tl01·tl04·lm03 — H2 보고서 6장). 그래서 글을 문장 단위로 나누고,
 * 질의어가 든 문장마다 점수를 매겨 주 구간 밖의 높은 문장을 덧붙인다(검색 결과 요약 조각과 같은 방식).
 *
 * 점수 = 문장에 든 서로 다른 질의어 묶음의 무게 합. 무게 = ln(1 + 문장 수 ÷ 그 묶음이 든 문장 수) — 글 안에서
 * 드문 질의어일수록 크다(글 곳곳에 되풀이되는 주제 낱말보다 특정 문장에만 나오는 낱말을 더 믿는다).
 * 질의어 묶음: queryAnchorTerms 가 낱말과 그 줄기("장소는"·"장소")를 함께 넣으므로, 한 낱말에서 나온 둘을
 * 한 묶음으로 센다(둘 다 맞았다고 두 번 세지 않는다).
 */

/** 글 안의 [start, end) 구간(원래 글의 UTF-16 위치). */
export interface TextSpan {
  start: number;
  end: number;
}

/** 질의어가 맞은 자리 하나 — term 은 질의어 목록의 번호. */
export interface TermHitSpan extends TextSpan {
  term: number;
}

/** 점수를 매긴 문장 하나. */
export interface ScoredUnit extends TextSpan {
  score: number;
}

/** 문장을 끝내는 글자. 뒤에 공백이 오거나 글이 끝날 때만 문장 끝으로 본다("3.5" 같은 숫자는 끊지 않는다). */
const SENTENCE_END = /[.!?。．！？]/u;
const WHITESPACE = /\s/u;

/**
 * 글을 문장 단위로 나눈다. 줄바꿈은 늘 끊는 자리다(목록 한 줄·코드 한 줄·표 한 줄이 한 단위가 된다).
 * 단위 앞뒤 공백은 빼고, 공백뿐인 단위는 버린다.
 */
export function splitTextUnits(text: string): TextSpan[] {
  const units: TextSpan[] = [];
  let start = 0;
  const push = (end: number): void => {
    let s = start;
    let e = end;
    while (s < e && WHITESPACE.test(text[s]!)) s++;
    while (e > s && WHITESPACE.test(text[e - 1]!)) e--;
    if (e > s) units.push({ start: s, end: e });
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n") {
      push(i);
      start = i + 1;
    } else if (SENTENCE_END.test(ch) && (i + 1 === text.length || WHITESPACE.test(text[i + 1]!))) {
      push(i + 1);
      start = i + 1;
    }
  }
  push(text.length);
  return units;
}

/**
 * 질의어 번호 → 묶음 번호. 목록 안에서 그 질의어의 앞부분과 같은 가장 짧은 질의어가 묶음의 대표다
 * ("장소는" 과 "장소" 는 "장소" 묶음). 질의어는 이미 NFC·소문자다(queryAnchorTerms).
 */
export function termGroups(terms: readonly string[]): number[] {
  return terms.map((term, i) => {
    let best = i;
    terms.forEach((other, j) => {
      if (other.length > 0 && other.length < terms[best]!.length && term.startsWith(other)) best = j;
    });
    return best;
  });
}

/**
 * 문장마다 점수를 매긴다(점수 0 인 문장도 돌려준다). hits 는 원래 글 위치로 정렬된 질의어 자리다.
 * 한 자리가 문장 경계에 걸치면 그 자리의 시작이 든 문장에 센다.
 */
export function scoreTextUnits(
  units: readonly TextSpan[],
  hits: readonly TermHitSpan[],
  terms: readonly string[],
): ScoredUnit[] {
  const group = termGroups(terms);
  const groupsPerUnit: Set<number>[] = units.map(() => new Set<number>());
  let u = 0;
  for (const hit of hits) {
    while (u < units.length && units[u]!.end <= hit.start) u++;
    if (u === units.length) break;
    if (hit.start >= units[u]!.start) groupsPerUnit[u]!.add(group[hit.term]!);
  }
  const unitsWithGroup = new Map<number, number>();
  for (const groups of groupsPerUnit) {
    for (const g of groups) unitsWithGroup.set(g, (unitsWithGroup.get(g) ?? 0) + 1);
  }
  const n = units.length;
  return units.map((unit, i) => {
    let score = 0;
    for (const g of groupsPerUnit[i]!) score += Math.log(1 + n / unitsWithGroup.get(g)!);
    return { start: unit.start, end: unit.end, score };
  });
}

/**
 * 덧붙일 차례: 점수 높은 순, 같으면 글 뒤쪽 문장 먼저. 뒤쪽을 먼저 두는 까닭은 기록이 결론을 끝에 적는 일이
 * 많아서다(같은 점수라면 앞쪽 문장은 주 구간이 이미 덮었을 가능성이 크다). 점수 0 인 문장은 뺀다.
 */
export function rankUnitsForExtras(units: readonly ScoredUnit[]): ScoredUnit[] {
  return units.filter((unit) => unit.score > 0).sort((a, b) => b.score - a.score || b.start - a.start);
}

/** 겹치거나 공백만 사이에 둔 구간을 합쳐 글 순서로 돌려준다. */
export function mergeSpans(text: string, spans: readonly TextSpan[]): TextSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextSpan[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && (span.start <= last.end || text.slice(last.end, span.start).trim().length === 0)) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ start: span.start, end: span.end });
    }
  }
  return merged;
}
