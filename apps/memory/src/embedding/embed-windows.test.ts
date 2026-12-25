/** embedding/embed-windows.test.ts — 긴 글 구간 나누기와 구간 벡터 합치기(모델 없이 도는 순수 계산). */
import { describe, expect, test } from "bun:test";
import { embedWindowRanges, poolWindowVectors } from "./embed-windows.ts";

describe("embedWindowRanges", () => {
  test("구간 길이 이하인 글은 한 구간이다(빈 글 포함)", () => {
    expect(embedWindowRanges(0, 10)).toEqual([[0, 0]]);
    expect(embedWindowRanges(10, 10)).toEqual([[0, 10]]);
  });

  test("한 토큰만 넘쳐도 한 토큰짜리 자투리 대신 고른 두 구간이 된다", () => {
    expect(embedWindowRanges(11, 10)).toEqual([[0, 5], [5, 11]]);
  });

  test("모든 구간이 한도 안이고 빈틈·겹침 없이 전체를 덮는다", () => {
    for (const total of [1, 1023, 1025, 4097, 8190]) {
      const ranges = embedWindowRanges(total, 1024);
      expect(ranges[0]![0]).toBe(0);
      expect(ranges.at(-1)![1]).toBe(total);
      ranges.forEach(([start, end], i) => {
        expect(end - start).toBeLessThanOrEqual(1024);
        expect(end).toBeGreaterThan(start);
        if (i > 0) expect(start).toBe(ranges[i - 1]![1]);
      });
    }
  });

  test("구간 길이가 1 이상의 정수가 아니면 오류", () => {
    expect(() => embedWindowRanges(10, 0)).toThrow("windowTokens");
    expect(() => embedWindowRanges(10, Number.NaN)).toThrow("windowTokens");
  });
});

describe("poolWindowVectors", () => {
  test("토큰 수로 가중 평균하고 길이를 1 로 맞춘다", () => {
    const pooled = poolWindowVectors([Float32Array.of(1, 0), Float32Array.of(0, 1)], [3, 4]);
    expect(pooled[0]).toBeCloseTo(0.6, 6);
    expect(pooled[1]).toBeCloseTo(0.8, 6);
  });

  test("벡터가 없거나 가중치 수가 다르거나 합이 0 이면 오류", () => {
    expect(() => poolWindowVectors([], [])).toThrow("맞지 않는다");
    expect(() => poolWindowVectors([Float32Array.of(1, 0)], [1, 2])).toThrow("맞지 않는다");
    expect(() => poolWindowVectors([Float32Array.of(1, 0), Float32Array.of(-1, 0)], [1, 1])).toThrow("합이 0");
  });
});
