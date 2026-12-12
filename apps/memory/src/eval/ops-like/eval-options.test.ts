/**
 * eval/ops-like/eval-options.test.ts — 단계 H2 평가 선택지의 순수 시험(모델·DB 없음).
 *
 * 1) 설정 덮어쓰기는 평가 서버 설정 사본에만 걸리고 운영 기본값(MEMORY_DEFAULTS)을 바꾸지 않는다.
 * 2) 없는 칸·형이 다른 값은 칸 경로를 적은 오류로 멈춘다(조용히 무시하지 않는다).
 * 3) 임베딩 입력 실험의 글: 옛 규칙(legacy)은 본문 그대로, 지금 규칙(current)은 운영 저장 경로의 nodeEmbeddingText(태그 파서의
 *    cleanContent). 갈래마다 규칙: recomputedFull 은 모두 옛 규칙, recomputedStripped 는 모두 지금 규칙, recomputedMixed 는
 *    두 규칙의 글이 다른 기억을 번갈아(단계 H3).
 * scripts/test-suite.ts 의 PURE_EVAL_TESTS 에 등록되어 가벼운 묶음에서 돈다.
 */

import { describe, expect, test } from "bun:test";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import { parseTags } from "../../memory/tag-extractor.ts";
import { embeddingTextOf, inputRuleOf } from "./embedding-input.ts";
import { nodeEmbeddingText } from "../../memory/node-embedding-text.ts";
import { evalSettings } from "./eval-server.ts";
import { applySettingsOverride, OpsEvalSettingsOverrideError } from "./settings-override.ts";

describe("설정 덮어쓰기", () => {
  test("평가 설정 사본만 바꾸고 운영 기본값은 그대로 둔다", () => {
    const before = structuredClone(MEMORY_DEFAULTS);
    const settings = evalSettings("평가폴더", {
      search: { resultFloor: { absolute: 0.46, rerankerAbsolute: 0.001 } },
      reranker: { topK_input: 20 },
    });
    expect(settings.search.resultFloor.absolute).toBe(0.46);
    expect(settings.search.resultFloor.rerankerAbsolute).toBe(0.001);
    expect(settings.reranker.topK_input).toBe(20);
    // 덮어쓰지 않은 옆 칸은 기본값 그대로다.
    expect(settings.search.resultFloor.enabled).toBe(MEMORY_DEFAULTS.search.resultFloor.enabled);
    expect(settings.reranker.topK_output).toBe(MEMORY_DEFAULTS.reranker.topK_output);
    expect(MEMORY_DEFAULTS).toEqual(before);
  });

  test("덮어쓰기를 주지 않으면 운영 기본값 사본과 같다(데이터 폴더만 다름)", () => {
    const settings = evalSettings("평가폴더");
    expect(settings.search).toEqual(MEMORY_DEFAULTS.search as unknown as typeof settings.search);
    expect(settings.reranker).toEqual(MEMORY_DEFAULTS.reranker as unknown as typeof settings.reranker);
  });

  test("없는 칸 이름은 그 칸 경로를 적은 오류로 멈춘다", () => {
    const target = structuredClone(MEMORY_DEFAULTS) as unknown as Record<string, unknown>;
    expect(() => applySettingsOverride(target, { search: { resultFloor: { rerankerAbsolut: 0.001 } } })).toThrow(
      "settings.search.resultFloor.rerankerAbsolut: 설정에 없는 칸",
    );
    expect(() => applySettingsOverride(target, { searh: {} })).toThrow(OpsEvalSettingsOverrideError);
  });

  test("형이 다른 값은 멈춘다(숫자 칸에 글자, 객체 칸에 숫자)", () => {
    const target = structuredClone(MEMORY_DEFAULTS) as unknown as Record<string, unknown>;
    expect(() => applySettingsOverride(target, { reranker: { topK_input: "20" } })).toThrow(
      "settings.reranker.topK_input: 지금 값의 형은 number 인데 string 값을 줌",
    );
    expect(() => applySettingsOverride(target, { reranker: 20 })).toThrow("settings.reranker: 객체 칸인데 number 값을 줌");
  });
});

describe("임베딩 입력 실험의 글", () => {
  const content = "#프로젝트:코딩, #코딩:시험상자, #AI기록, 결정: 기록 파일은 날짜별로 나눈다.\n둘째 줄은 그대로 둔다.";

  test("옛 규칙은 본문 그대로다", () => {
    expect(embeddingTextOf(content, "legacy")).toBe(content);
  });

  test("지금 규칙은 운영 저장 경로와 같은 함수이고 태그 파서가 태그를 뺀 본문이다", () => {
    const stripped = embeddingTextOf(content, "current");
    expect(stripped).toBe(nodeEmbeddingText(content));
    expect(stripped).toBe(parseTags(content).cleanContent);
    expect(stripped).not.toContain("#");
    expect(stripped).toContain("결정: 기록 파일은 날짜별로 나눈다.");
    expect(stripped).toContain("둘째 줄은 그대로 둔다.");
  });

  test("태그가 없는 메모는 두 갈래 글이 같다", () => {
    const memo = "내일 저녁 7시 반 요가 수업";
    expect(embeddingTextOf(memo, "current")).toBe(embeddingTextOf(memo, "legacy"));
  });

  test("갈래마다 규칙 — 섞인 갈래는 글이 다른 기억을 번갈아 옛 규칙·지금 규칙으로 둔다", () => {
    expect([0, 1, 2].map((i) => inputRuleOf("recomputedFull", i))).toEqual(["legacy", "legacy", "legacy"]);
    expect([0, 1, 2].map((i) => inputRuleOf("recomputedStripped", i))).toEqual(["current", "current", "current"]);
    expect([0, 1, 2, 3].map((i) => inputRuleOf("recomputedMixed", i))).toEqual(["legacy", "current", "legacy", "current"]);
  });
});
