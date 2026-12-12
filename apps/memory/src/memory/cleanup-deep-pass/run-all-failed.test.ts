import { describe, expect, test } from "bun:test";
import { allFailedJudgedStages, isRunAllFailed } from "./run-cycle-runner.ts";
import type { StageCycleRecord } from "./cycle-budget.ts";

function rec(over: Partial<StageCycleRecord>): StageCycleRecord {
  return { stage: "summary", processed: 0, completed: 0, completedNoop: 0, failures: 0, terminal: 0, ...over };
}

describe("isRunAllFailed", () => {
  test("기록이 없으면 실패가 아니다", () => {
    expect(isRunAllFailed([])).toBe(false);
  });
  test("대상이 0 이라 아무것도 안 한 단계만 있으면 실패가 아니다", () => {
    expect(isRunAllFailed([rec({}), rec({ stage: "personLink" })])).toBe(false);
  });
  test("시도한 단계가 전부 실패만 냈으면 실패다", () => {
    expect(isRunAllFailed([rec({ processed: 3, failures: 3 }), rec({ stage: "lensDraft", processed: 2, failures: 1 })])).toBe(true);
  });
  test("처리 수 없이 실패만 센 단계(요약)도 시도한 단계로 본다", () => {
    expect(isRunAllFailed([rec({ processed: 0, failures: 2 })])).toBe(true);
  });
  test("한 단계라도 성공(completed)이 있으면 실패가 아니다", () => {
    expect(isRunAllFailed([rec({ processed: 3, failures: 3 }), rec({ stage: "personLink", processed: 2, completed: 1, failures: 1 })])).toBe(false);
  });
  test("정상 회신인 빈 산출(completedNoop)도 성공이다", () => {
    expect(isRunAllFailed([rec({ processed: 2, completedNoop: 2 }), rec({ stage: "personLink", processed: 1, failures: 1 })])).toBe(false);
  });
  test("실패가 하나도 없으면(시도했지만 건너뜀만) 실패가 아니다", () => {
    expect(isRunAllFailed([rec({ processed: 2 })])).toBe(false);
  });
  test("다른 단계가 대상 0 이어도 시도한 단계가 전부 실패면 실패다", () => {
    expect(isRunAllFailed([rec({ processed: 2, failures: 2 }), rec({ stage: "lensDraft" })])).toBe(true);
  });
});

// 판정 R111 Jx2-2 — 실패가 0 인 단계(404·409 로 이미 처리됨만 있는 단계)는 '전부 실패' 판정과 원인 문장에서 빠진다.
describe("allFailedJudgedStages", () => {
  const alreadyOnly = rec({ stage: "duplicateMerge", processed: 2, alreadyProcessed: 2 });
  test("이미 처리됨만 있는 단계는 판정 대상이 아니다", () => {
    expect(allFailedJudgedStages([rec({ processed: 3, failures: 3 }), alreadyOnly]).map((r) => r.stage)).toEqual(["summary"]);
    expect(allFailedJudgedStages([alreadyOnly])).toEqual([]);
  });
  test("이미 처리됨만 있는 단계는 다른 단계의 전부 실패를 바꾸지도, 홀로 실패를 만들지도 않는다", () => {
    expect(isRunAllFailed([rec({ processed: 3, failures: 3 }), alreadyOnly])).toBe(true);
    expect(isRunAllFailed([alreadyOnly])).toBe(false);
  });
  test("실패가 있거나 성공이 있는 단계는 판정 대상이다", () => {
    const stages = allFailedJudgedStages([
      rec({ processed: 0, failures: 2 }),
      rec({ stage: "personLink", processed: 1, completedNoop: 1 }),
      rec({ stage: "lensDraft" }),
    ]).map((r) => r.stage);
    expect(stages).toEqual(["summary", "personLink"]);
  });
});
