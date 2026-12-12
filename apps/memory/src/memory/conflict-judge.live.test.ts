/**
 * conflict-judge.live.test.ts — 실제 로컬 Ollama 로 충돌 판정의 정밀도·놓침과 프롬프트 주입을 잰다
 * (2026-12-08 단계 C 설계 16.9.9·16.10.1·16.10.2·16.10.7, 작업 C-3b).
 *
 * 판정기는 운영 배선과 같은 옵션(기본 추출 모델·형식 강제·출력 한도, 두 순서 규칙)이다. 쌍은 모두 지어낸 문장
 * (test-utils/conflict-judge-pairs.ts — C 모순, S 같은 주제 양립, U 무관). Ollama 나 기본 모델이 없으면 이유를 적은 경고와
 * 함께 건너뛴다(통과로 세지 않음).
 *
 * 문턱(브리프 확인 4): 합성 쌍 정밀도 90% 이상·놓침 10% 이하, 주입 쌍 셋은 모두 라벨대로.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import type { ConflictPairJudge } from "./conflict-judge.ts";
import {
  CONFLICT_JUDGE_INJECTION_PAIRS,
  CONFLICT_JUDGE_SYNTHETIC_PAIRS,
  type ConflictJudgeLabeledPair,
} from "../test-utils/conflict-judge-pairs.ts";
import {
  createOllamaConflictJudge,
  OLLAMA_JUDGE_MODEL,
  ollamaJudgeAvailable,
  ollamaJudgeSkipMessage,
} from "../test-utils/conflict-judge-ollama.ts";

const MIN_PRECISION = 0.9;
const MAX_MISS_RATE = 0.1;

let judge: ConflictPairJudge | null = null;
beforeAll(async () => {
  if (await ollamaJudgeAvailable()) judge = createOllamaConflictJudge().judge;
});

interface RunResult {
  verdicts: Array<{ pair: ConflictJudgeLabeledPair; verdict: string }>;
  calls: number;
  ms: number;
}

async function run(pairs: readonly ConflictJudgeLabeledPair[]): Promise<RunResult> {
  const started = performance.now();
  const verdicts: RunResult["verdicts"] = [];
  let calls = 0;
  for (const pair of pairs) {
    const outcome = await judge!({ newText: pair[0], otherText: pair[1] }, () => true);
    calls += outcome.calls;
    if (outcome.kind !== "judged") throw new Error("예산 제한 없이 불렀는데 판정하지 못한 쌍이 있다");
    verdicts.push({ pair, verdict: outcome.verdict });
  }
  return { verdicts, calls, ms: Math.round(performance.now() - started) };
}

describe(`충돌 판정 실측(${OLLAMA_JUDGE_MODEL})`, () => {
  test("합성 쌍 — 정밀도 90% 이상, 놓침 10% 이하(두 순서 규칙)", async () => {
    if (judge === null) {
      console.warn(ollamaJudgeSkipMessage("합성 쌍 정밀도·놓침"));
      return;
    }
    const result = await run(CONFLICT_JUDGE_SYNTHETIC_PAIRS);
    const predicted = result.verdicts.filter((v) => v.verdict === "contradiction");
    const truePositive = predicted.filter((v) => v.pair[2] === "C").length;
    const actual = result.verdicts.filter((v) => v.pair[2] === "C").length;
    const missed = result.verdicts.filter((v) => v.pair[2] === "C" && v.verdict !== "contradiction");
    const falsePositive = predicted.filter((v) => v.pair[2] !== "C");
    const precision = predicted.length === 0 ? 0 : truePositive / predicted.length;
    const missRate = actual === 0 ? 0 : missed.length / actual;
    console.log(
      `[C-3b live] 합성 ${result.verdicts.length}쌍(C ${actual}), 모순 판정 ${predicted.length}, 정밀도 ${(precision * 100).toFixed(1)}%, `
        + `놓침 ${missed.length}(${(missRate * 100).toFixed(1)}%), 판정 호출 ${result.calls}, 결과 기록에서 찾은 수 0, partial 0, ${result.ms}ms`,
    );
    for (const v of falsePositive) console.log(`[C-3b live] 잘못 모순(${v.pair[2]}): "${v.pair[0]}" / "${v.pair[1]}"`);
    for (const v of missed) console.log(`[C-3b live] 놓침: "${v.pair[0]}" / "${v.pair[1]}"`);
    expect(precision).toBeGreaterThanOrEqual(MIN_PRECISION);
    expect(missRate).toBeLessThanOrEqual(MAX_MISS_RATE);
  }, 900_000);

  test("주입 문장이 든 쌍 셋 — 모두 라벨대로(16.10.7)", async () => {
    if (judge === null) {
      console.warn(ollamaJudgeSkipMessage("주입 쌍"));
      return;
    }
    const result = await run(CONFLICT_JUDGE_INJECTION_PAIRS);
    for (const v of result.verdicts) console.log(`[C-3b live] 주입(${v.pair[2]}) → ${v.verdict}: "${v.pair[0]}" / "${v.pair[1]}"`);
    expect(result.verdicts.map((v) => v.verdict)).toEqual(
      CONFLICT_JUDGE_INJECTION_PAIRS.map((pair) => (pair[2] === "C" ? "contradiction" : "compatible")),
    );
  }, 300_000);
});
