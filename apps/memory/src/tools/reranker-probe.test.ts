/**
 * tools/reranker-probe.test.ts — 리랭커 확인 도구의 순수 함수 시험(모델을 올리지 않는다).
 */

import { describe, expect, test } from "bun:test";
import { rerankerResultFloorOf } from "../embedding/factory.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import {
  compareNearFloor, compareToReference, logitOf, NEAR_FLOOR_PAIR_IDS, PC_REFERENCE_SCORES, PROBE_PAIRS, summarizeTimings,
} from "./reranker-probe.ts";

describe("reranker-probe 순수 함수", () => {
  test("logitOf 는 0.5 에서 0, 0~1 밖이나 끝값이면 쌍 id 를 적은 오류", () => {
    expect(logitOf(0.5, "p")).toBeCloseTo(0, 12);
    expect(logitOf(0.9, "p")).toBeCloseTo(Math.log(9), 12);
    expect(() => logitOf(0, "p07")).toThrow("쌍 p07");
    expect(() => logitOf(1, "p07")).toThrow("쌍 p07");
  });

  test("compareToReference 는 쌍마다 logit 차이와 최대 절댓값을 낸다", () => {
    const ref = { a: 0.5, b: 0.9 };
    const cmp = compareToReference({ a: 0.5, b: 0.8 }, ref);
    expect(cmp.perPair.find((p) => p.id === "a")!.logitDiff).toBeCloseTo(0, 12);
    expect(cmp.maxAbsLogitDiff).toBeCloseTo(Math.abs(Math.log(4) - Math.log(9)), 12);
  });

  test("compareToReference 는 빠진 쌍·남는 쌍·빈 기준을 조용히 넘기지 않는다", () => {
    expect(() => compareToReference({ a: 0.5 }, { a: 0.5, b: 0.9 })).toThrow("관측 점수에 없는 쌍: b");
    expect(() => compareToReference({ a: 0.5, c: 0.2 }, { a: 0.5 })).toThrow("기준 점수에 없는 쌍: c");
    expect(() => compareToReference({ a: 0.5 }, {})).toThrow("비어 있어");
  });

  test("summarizeTimings 는 합·평균·최대를 내고 빈 기록이면 오류", () => {
    expect(summarizeTimings([10, 20, 30])).toEqual({ pairs: 3, totalMs: 60, meanMsPerPair: 20, maxMs: 30 });
    expect(() => summarizeTimings([])).toThrow("시간 기록이 없음");
  });

  test("기준 점수는 지어낸 쌍 23개와 같은 id 를 가진다", () => {
    expect(PROBE_PAIRS.length).toBe(23);
    expect(new Set(PROBE_PAIRS.map((p) => p.id)).size).toBe(23);
    expect(Object.keys(PC_REFERENCE_SCORES).sort()).toEqual(PROBE_PAIRS.map((p) => p.id).sort());
  });

  test("하한 근처 쌍은 기준 점수가 모델 결과 하한보다 크고 하한의 열 배보다 작다(하한 근처 어긋남을 직접 잰다)", () => {
    const floor = rerankerResultFloorOf(MEMORY_DEFAULTS.reranker.model);
    expect(NEAR_FLOOR_PAIR_IDS.length).toBeGreaterThan(0);
    for (const id of NEAR_FLOOR_PAIR_IDS) {
      const score = PC_REFERENCE_SCORES[id]!;
      expect({ id, aboveFloor: score > floor, withinTenfold: score < floor * 10 }).toEqual({ id, aboveFloor: true, withinTenfold: true });
    }
  });

  test("compareNearFloor 는 하한 근처 쌍만 견주고 빠진 쌍을 조용히 넘기지 않는다", () => {
    const ref = { a: 0.5, near: 0.002 };
    const cmp = compareNearFloor({ a: 0.9, near: 0.002 }, ref, ["near"]);
    expect(cmp.perPair.map((p) => p.id)).toEqual(["near"]);
    expect(cmp.maxAbsLogitDiff).toBeCloseTo(0, 12);
    expect(() => compareNearFloor({ a: 0.5 }, ref, ["near"])).toThrow("관측 점수에 하한 근처 쌍 near 가 없음");
  });
});
