/**
 * context-excerpt-units.test.ts — 발췌에 덧붙일 문장 나누기·점수·차례(판정 R108 뒤처리 Hx1). 순수 함수만.
 * 글은 모두 지어낸 것이다.
 */

import { describe, expect, test } from "bun:test";
import {
  mergeSpans,
  rankUnitsForExtras,
  scoreTextUnits,
  splitTextUnits,
  termGroups,
  type TermHitSpan,
} from "./context-excerpt-units.ts";

const textOf = (text: string, spans: readonly { start: number; end: number }[]) => spans.map((s) => text.slice(s.start, s.end));

/** 글에서 질의어 자리를 찾는다(시험용 — 소문자·NFC 가정이 필요 없는 한글·숫자 글만 쓴다). */
function hitsIn(text: string, terms: readonly string[]): TermHitSpan[] {
  const hits: TermHitSpan[] = [];
  terms.forEach((term, i) => {
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) hits.push({ start: at, end: at + term.length, term: i });
  });
  return hits.sort((a, b) => a.start - b.start || a.end - b.end);
}

describe("splitTextUnits", () => {
  test("문장 끝(뒤에 공백)과 줄바꿈에서 나누고 앞뒤 공백·빈 줄은 버린다", () => {
    const text = "첫 문장이다. 둘째 문장인가?  셋째!\n\n  목록 한 줄\n코드 한 줄";
    expect(textOf(text, splitTextUnits(text))).toEqual(["첫 문장이다.", "둘째 문장인가?", "셋째!", "목록 한 줄", "코드 한 줄"]);
  });

  test("숫자 안의 점(3.5)이나 파일 이름의 점은 끊지 않는다", () => {
    const text = "값을 3.5 로 바꿨고 config.ts 에 적었다. 끝.";
    expect(textOf(text, splitTextUnits(text))).toEqual(["값을 3.5 로 바꿨고 config.ts 에 적었다.", "끝."]);
  });

  test("빈 글·공백뿐인 글은 단위가 없다", () => {
    expect(splitTextUnits("")).toEqual([]);
    expect(splitTextUnits(" \n \n")).toEqual([]);
  });
});

describe("termGroups", () => {
  test("낱말과 그 줄기는 한 묶음(가장 짧은 앞부분이 대표)", () => {
    expect(termGroups(["장소는", "회의", "장소", "회의에서"])).toEqual([2, 1, 2, 1]);
  });

  test("앞부분이 겹치지 않으면 각자 묶음", () => {
    expect(termGroups(["렌즈", "증류수"])).toEqual([0, 1]);
  });
});

describe("scoreTextUnits", () => {
  test("글 안에서 드문 질의어가 든 문장이 자주 나오는 질의어만 든 문장보다 점수가 높다", () => {
    const text = "렌즈 상자. 렌즈 받침. 렌즈 덮개. 증류수 통.";
    const terms = ["렌즈", "증류수"];
    const scored = scoreTextUnits(splitTextUnits(text), hitsIn(text, terms), terms);
    expect(scored).toHaveLength(4);
    expect(scored[3]!.score).toBeGreaterThan(scored[0]!.score);
    expect(scored[0]!.score).toBeCloseTo(scored[1]!.score, 12);
  });

  test("낱말과 줄기가 같은 자리에 함께 맞아도 한 번만 센다", () => {
    const text = "장소는 정해졌다. 장소 말고 시간.";
    const both = ["장소는", "장소"];
    const scored = scoreTextUnits(splitTextUnits(text), hitsIn(text, both), both);
    expect(scored[0]!.score).toBeCloseTo(scored[1]!.score, 12);
  });

  test("질의어가 없는 문장은 0 점", () => {
    const text = "아무 상관 없는 글. 렌즈 이야기.";
    const terms = ["렌즈"];
    const scored = scoreTextUnits(splitTextUnits(text), hitsIn(text, terms), terms);
    expect(scored[0]!.score).toBe(0);
    expect(scored[1]!.score).toBeGreaterThan(0);
  });
});

describe("rankUnitsForExtras", () => {
  test("점수 높은 순, 같으면 글 뒤쪽 먼저, 0 점은 뺀다", () => {
    const ranked = rankUnitsForExtras([
      { start: 0, end: 5, score: 1 },
      { start: 10, end: 15, score: 0 },
      { start: 20, end: 25, score: 2 },
      { start: 30, end: 35, score: 1 },
    ]);
    expect(ranked.map((u) => u.start)).toEqual([20, 30, 0]);
  });
});

describe("mergeSpans", () => {
  test("겹치거나 공백만 사이에 둔 구간은 합치고, 글이 끼면 따로 둔다(글 순서)", () => {
    const text = "가나다 라마바 사아자 차카타";
    expect(mergeSpans(text, [{ start: 8, end: 11 }, { start: 0, end: 3 }, { start: 4, end: 7 }])).toEqual([{ start: 0, end: 11 }]);
    expect(mergeSpans(text, [{ start: 12, end: 15 }, { start: 0, end: 3 }])).toEqual([{ start: 0, end: 3 }, { start: 12, end: 15 }]);
  });
});
