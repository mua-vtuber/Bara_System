/**
 * graph-search-score 단위 테스트 — 그래프 검색이 글 히트 점수를 0~1 로 맞추는지(판정 R90).
 * 순수 함수라 숫자 입력만 넣는다.
 */

import { describe, expect, test } from "bun:test";
import { RETRIEVAL_SCORE_MAX } from "../../memory/retrieve-assemble.ts";
import { toGraphTextHitScore } from "./graph-search-score.ts";

describe("toGraphTextHitScore", () => {
  test("검색기 점수의 이론상 최댓값은 1, 0 은 0", () => {
    expect(toGraphTextHitScore(RETRIEVAL_SCORE_MAX)).toBeCloseTo(1, 12);
    expect(toGraphTextHitScore(0)).toBe(0);
  });

  test("순서를 바꾸지 않는다", () => {
    const a = toGraphTextHitScore(1.2);
    const b = toGraphTextHitScore(0.9);
    expect(a).toBeGreaterThan(b);
  });

  test("D2 뒤 1 을 넘는 검색기 1위 점수도 0~1 안으로 들어온다", () => {
    const top = 1 + 0.25; // 나눈 관련도 1 + 가산 항 일부
    expect(toGraphTextHitScore(top)).toBeLessThanOrEqual(1);
  });
});
