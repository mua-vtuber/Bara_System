/**
 * conflict-band.test.ts — 충돌 1차 거름 하한·중복 합치기 하한 단일 출처(2026-12-08 단계 F 설계 4.5, R80).
 * 모델 기준값은 factory 맵(conflictThresholdsOf)에서 읽는다 — 시험에도 숫자 기준값을 따로 적지 않는다.
 */
import { describe, expect, test } from "bun:test";
import { conflictThresholdsOf } from "../embedding/factory.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import { resolveConflictBand, resolveModelSentinel } from "./conflict-band.ts";
import { resolveModelSentinel as reexported } from "../server.ts";

const model = conflictThresholdsOf("bge-m3");

describe("resolveConflictBand", () => {
  test("설정이 미지정(음수)이면 모델값 — checkMin=conflictLow, mergeSim=conflictHigh", () => {
    expect(resolveConflictBand({ conflictCheckMin: -1, conflictSameMax: -1 }, model))
      .toEqual({ checkMin: model.conflictLow, mergeSim: model.conflictHigh });
  });

  test("기본 설정값 그대로면 모델 연동값이 나온다", () => {
    const search = MEMORY_DEFAULTS.search as { conflictCheckMin: number; conflictSameMax: number };
    expect(resolveConflictBand(search, model)).toEqual({
      checkMin: resolveModelSentinel(search.conflictCheckMin, model.conflictLow),
      mergeSim: resolveModelSentinel(search.conflictSameMax, model.conflictHigh),
    });
  });

  test("사용자값(0 이상)은 모델값을 이긴다 — 두 칸이 서로 섞이지 않는다", () => {
    const userCheck = model.conflictLow / 2;
    const userMerge = (model.conflictHigh + 1) / 2;
    expect(resolveConflictBand({ conflictCheckMin: userCheck, conflictSameMax: -1 }, model))
      .toEqual({ checkMin: userCheck, mergeSim: model.conflictHigh });
    expect(resolveConflictBand({ conflictCheckMin: -1, conflictSameMax: userMerge }, model))
      .toEqual({ checkMin: model.conflictLow, mergeSim: userMerge });
    expect(resolveConflictBand({ conflictCheckMin: 0, conflictSameMax: 0 }, model)).toEqual({ checkMin: 0, mergeSim: 0 });
  });

  test("server.ts 의 resolveModelSentinel 은 같은 함수를 다시 내놓은 것", () => {
    expect(reexported).toBe(resolveModelSentinel);
  });
});
