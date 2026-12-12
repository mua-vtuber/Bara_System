/**
 * eval/ops-like/answer-coverage.test.ts — 답 구절 포함 지표(recallContextAnswerCoverage)의 순수 계산 검사.
 * 모델·DB·서버를 쓰지 않는다. 응답은 지어낸 recall_context 응답 모양이다.
 */

import { describe, expect, test } from "bun:test";
import {
  aggregateAnswerCoverage,
  containsAnswerPhrase,
  normalizePhraseText,
  readMemoryBlock,
  type AnswerCoverageRow,
} from "./answer-coverage.ts";
import { OpsEvalResponseShapeError } from "./response-readers.ts";

describe("공백 정규화와 구절 포함", () => {
  test("줄바꿈·연속 공백을 빈칸 하나로 보고 비교한다", () => {
    expect(normalizePhraseText("  가나\n\n다   라\t마 ")).toBe("가나 다 라 마");
    expect(containsAnswerPhrase("앞 문장.\n  재시도는   37초\n로 정했다.", "재시도는 37초 로 정했다")).toBe(true);
    expect(containsAnswerPhrase("재시도는 37초로 정했다", "재시도는 38초로")).toBe(false);
  });

  test("공백뿐인 구절은 늘 참이 되므로 오류로 멈춘다", () => {
    expect(() => containsAnswerPhrase("아무 글", " \n ")).toThrow("answerPhrase");
  });
});

describe("recall_context 응답 읽기", () => {
  test("memoryBlock 이 글자가 아니면 0 으로 세지 않고 멈춘다", () => {
    expect(readMemoryBlock({ memoryBlock: "[#3] 본문" })).toBe("[#3] 본문");
    expect(() => readMemoryBlock({ memories: [] })).toThrow(OpsEvalResponseShapeError);
  });
});

describe("집계", () => {
  test("지어낸 응답 두 개 중 하나만 구절을 담으면 비율 0.5", () => {
    const responses = [
      { id: "a1", phrase: "방수 패킹은 실리콘 재질로", payload: { memoryBlock: "[#12] 하류 3번 함체의 방수 패킹은 실리콘 재질로 바꾸고" } },
      { id: "a2", phrase: "F07 로 정했고", payload: { memoryBlock: "[#40] 품목 분류 개편 첫 회의. 이름 규칙은 다음 회의에서" } },
    ];
    const rows: AnswerCoverageRow[] = responses.map((r) => ({
      id: r.id, categories: ["tail"], scope: null, covered: containsAnswerPhrase(readMemoryBlock(r.payload), r.phrase),
    }));
    const cov = aggregateAnswerCoverage(rows);
    expect(cov.overall).toEqual({ questions: 2, covered: 1, ratio: 0.5 });
    expect(cov.byCategory.tail!.ratio).toBe(0.5);
  });

  test("범주는 문항이 가진 범주마다 세고, 문항이 없으면 비율은 0 이 아니라 null", () => {
    const cov = aggregateAnswerCoverage([
      { id: "x", categories: ["plain", "date"], scope: null, covered: true },
      { id: "y", categories: ["plain"], scope: "물길", covered: false },
    ]);
    expect(cov.byCategory.plain).toEqual({ questions: 2, covered: 1, ratio: 0.5 });
    expect(cov.byCategory.date).toEqual({ questions: 1, covered: 1, ratio: 1 });
    expect(aggregateAnswerCoverage([]).overall.ratio).toBeNull();
  });
});
