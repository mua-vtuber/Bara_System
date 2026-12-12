/**
 * conflict-judge.test.ts — 충돌 판정의 순수 함수와 두 순서 규칙(2026-12-08 단계 C 설계 16.9.9·16.10.2·16.10.5·16.10.6).
 *
 * 두 순서 규칙·잘림·다시 묻기는 시험 파일이 띄운 실제 HTTP 서버(test-utils/conflict-judge-chat-server.ts — Ollama
 * `/api/chat` 모양)를 실제 OllamaClient 로 불러 확인한다. LlmClient 를 흉내 내는 객체는 쓰지 않는다. 문장은 모두 지어낸 글.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { OllamaClient } from "../llm/ollama-client.ts";
import {
  buildConflictJudgeMessages,
  ConflictJudgeBudget,
  ConflictJudgeOutputTruncatedError,
  conflictJudgeAiRecordsState,
  conflictJudgmentPairKey,
  ConflictVerdictParseError,
  createConflictJudge,
  dropSameClaimPairs,
  orderConflictJudgePairs,
  parseConflictVerdict,
  type ConflictScanPair,
} from "./conflict-judge.ts";
import { CONFLICT_JUDGE_PROMPT_VERSION, CONFLICT_JUDGE_SYSTEM_PROMPT } from "./conflict-judge-prompt.ts";
import type { MemoryNode } from "./types.ts";
import {
  startConflictJudgeChatServer,
  verdictReply,
  type ConflictJudgeChatServer,
} from "../test-utils/conflict-judge-chat-server.ts";

const NEW_TEXT = "가상 등대의 점등 시각은 저녁 6시다.";
const OTHER_TEXT = "가상 등대의 점등 시각은 저녁 8시다.";
const MAX_OUTPUT_TOKENS = 4096;

let server: ConflictJudgeChatServer | null = null;
afterEach(() => {
  server?.stop();
  server = null;
});

function judgeAgainst(answer: Parameters<typeof startConflictJudgeChatServer>[0]) {
  server = startConflictJudgeChatServer(answer);
  const llm = new OllamaClient({ baseUrl: server.url, model: "test-judge" });
  const availability = createConflictJudge(llm, {
    disabledReason: null, forceJsonFormat: false, maxOutputTokens: MAX_OUTPUT_TOKENS, provider: "ollama",
  });
  if (availability.judge === null) throw new Error("판정기가 만들어지지 않았다");
  return availability.judge;
}

const always = () => true;

describe("parseConflictVerdict", () => {
  test("verdict 한 칸짜리 JSON 만 받는다(앞뒤 공백은 지운다)", () => {
    expect(parseConflictVerdict('{"verdict":"contradiction"}')).toBe("contradiction");
    expect(parseConflictVerdict('  {"verdict":"compatible"}\n')).toBe("compatible");
  });

  test.each([
    ["설명이 붙은 글", '판정: {"verdict":"compatible"}'],
    ["칸이 더 있음", '{"verdict":"compatible","reason":"다른 일"}'],
    ["다른 값", '{"verdict":"maybe"}'],
    ["배열", '[{"verdict":"compatible"}]'],
    ["JSON 아님", "compatible"],
    ["빈 응답", ""],
  ])("%s 는 ConflictVerdictParseError", (_name, raw) => {
    expect(() => parseConflictVerdict(raw)).toThrow(ConflictVerdictParseError);
  });
});

describe("buildConflictJudgeMessages", () => {
  test("시스템 문구 v2 와, 두 문장을 JSON 문자열 안에만 담은 사용자 메시지", () => {
    const messages = buildConflictJudgeMessages({ newText: NEW_TEXT, otherText: OTHER_TEXT });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: "system", content: CONFLICT_JUDGE_SYSTEM_PROMPT });
    expect(messages[1]!.role).toBe("user");
    expect(JSON.parse(messages[1]!.content)).toEqual({ A: NEW_TEXT, B: OTHER_TEXT });
    expect(CONFLICT_JUDGE_PROMPT_VERSION).toBe(2);
  });
});

describe("결과 기록 키·순서·AI 기록 판정", () => {
  test("conflictJudgmentPairKey 는 순서와 무관하고 공백 접기 뒤 같은 글은 같은 키", () => {
    expect(conflictJudgmentPairKey(NEW_TEXT, OTHER_TEXT)).toBe(conflictJudgmentPairKey(OTHER_TEXT, NEW_TEXT));
    expect(conflictJudgmentPairKey(NEW_TEXT, OTHER_TEXT)).toBe(conflictJudgmentPairKey(`  ${NEW_TEXT}`, OTHER_TEXT.replace(" ", "  ")));
    expect(conflictJudgmentPairKey(NEW_TEXT, OTHER_TEXT)).not.toBe(conflictJudgmentPairKey(NEW_TEXT, "가상 등대는 바닷가에 있다."));
  });

  test("conflictJudgeAiRecordsState — auto 는 외부 공급자이고 재분해가 꺼져 있을 때만 꺼짐", () => {
    expect(conflictJudgeAiRecordsState("auto", "ollama", false)).toEqual({ on: true, reason: null });
    expect(conflictJudgeAiRecordsState("auto", "openai_compatible", false).on).toBe(true);
    expect(conflictJudgeAiRecordsState("auto", "anthropic", false)).toEqual({
      on: false, reason: "llm.extractor.conflictJudgeAiRecords=auto, provider=anthropic",
    });
    expect(conflictJudgeAiRecordsState("auto", "google", true).on).toBe(true);
    expect(conflictJudgeAiRecordsState("on", "openai", false).on).toBe(true);
    expect(conflictJudgeAiRecordsState("off", "ollama", true)).toEqual({
      on: false, reason: "llm.extractor.conflictJudgeAiRecords=off, provider=ollama",
    });
  });

  test("ConflictJudgeBudget — 창마다 채우고, 다 쓴 첫 순간만 한 번 알린다", () => {
    const budget = new ConflictJudgeBudget(2);
    expect(budget.tryTake()).toBe(true);
    expect(budget.exhaustedNotice()).toBe(false);
    expect(budget.tryTake()).toBe(true);
    expect(budget.tryTake()).toBe(false);
    expect(budget.exhaustedNotice()).toBe(true);
    expect(budget.exhaustedNotice()).toBe(false);
    budget.refill();
    expect(budget.remaining).toBe(2);
  });
});

describe("1차 거름 쌍의 판정 순서(16.9.9 시험 15, 16.10.5)", () => {
  const node = (id: number) => ({ id } as MemoryNode);
  const pair = (counterpart: number, similarity: number, newText: string, matchedText: string): ConflictScanPair =>
    ({ node: node(counterpart), similarity, newText, matchedText });

  test("돌림 순서 — 모든 상대의 1등 쌍(유사도 높은 순), 그다음 2등 쌍. 상대마다 상한이 없고 버리는 쌍이 없다", () => {
    const pairs = [
      pair(1, 0.70, "a1", "x"), pair(1, 0.90, "a2", "x"), pair(1, 0.60, "a3", "x"),
      pair(2, 0.80, "b1", "y"),
      pair(3, 0.65, "c1", "z"), pair(3, 0.75, "c2", "z"),
    ];
    const ordered = orderConflictJudgePairs(pairs).map((p) => p.newText);
    expect(ordered).toEqual(["a2", "b1", "c2", "a1", "c1", "a3"]);
  });

  test("두 쪽 주장이 같은 쌍(같은 claimHash)은 판정에 보내지 않는다", () => {
    const same = pair(1, 0.99, "가상 등대는 바닷가에 있다.", "가상  등대는 바닷가에 있다. ");
    const differ = pair(2, 0.80, NEW_TEXT, OTHER_TEXT);
    expect(dropSameClaimPairs([same, differ])).toEqual([differ]);
  });
});

describe("판정기 — 두 순서 규칙(16.10.2, 시험 HTTP 서버)", () => {
  test("첫 답 compatible → 호출 1번, 양립", async () => {
    const judge = judgeAgainst(() => verdictReply("compatible"));
    expect(await judge({ newText: NEW_TEXT, otherText: OTHER_TEXT }, always)).toEqual({ kind: "judged", verdict: "compatible", calls: 1 });
    expect(server!.requests()).toEqual([{ a: NEW_TEXT, b: OTHER_TEXT, temperature: 0 }]);
  });

  test("두 순서 모두 contradiction → 호출 2번, 모순. 두 번째는 A·B 를 바꿔 묻는다", async () => {
    const judge = judgeAgainst(() => verdictReply("contradiction"));
    expect(await judge({ newText: NEW_TEXT, otherText: OTHER_TEXT }, always)).toEqual({ kind: "judged", verdict: "contradiction", calls: 2 });
    expect(server!.requests().map((r) => [r.a, r.b])).toEqual([[NEW_TEXT, OTHER_TEXT], [OTHER_TEXT, NEW_TEXT]]);
  });

  test("첫 contradiction · 둘째 compatible → 양립", async () => {
    const judge = judgeAgainst((_r, index) => verdictReply(index === 0 ? "contradiction" : "compatible"));
    expect(await judge({ newText: NEW_TEXT, otherText: OTHER_TEXT }, always)).toEqual({ kind: "judged", verdict: "compatible", calls: 2 });
  });

  test("둘째 답이 잘리면 그 쌍의 실패(ConflictJudgeOutputTruncatedError) — 첫 답만으로 모순이라 하지 않는다", async () => {
    const judge = judgeAgainst((_r, index) =>
      index === 0 ? verdictReply("contradiction") : { content: '{"verdict":"contra', doneReason: "length" });
    await expect(judge({ newText: NEW_TEXT, otherText: OTHER_TEXT }, always)).rejects.toBeInstanceOf(ConflictJudgeOutputTruncatedError);
  });

  test("깨진 답은 온도 0.3 으로 한 번 다시 묻고, 또 깨지면 ConflictVerdictParseError", async () => {
    const fixed = judgeAgainst((_r, index) => (index === 0 ? { content: "모순입니다" } : verdictReply("compatible")));
    expect(await fixed({ newText: NEW_TEXT, otherText: OTHER_TEXT }, always)).toEqual({ kind: "judged", verdict: "compatible", calls: 2 });
    expect(server!.requests().map((r) => r.temperature)).toEqual([0, 0.3]);
    server!.stop();

    const broken = judgeAgainst(() => ({ content: "모순입니다" }));
    await expect(broken({ newText: NEW_TEXT, otherText: OTHER_TEXT }, always)).rejects.toBeInstanceOf(ConflictVerdictParseError);
    expect(server!.requests()).toHaveLength(2);
  });

  test("두 번째 질문 전에 예산이 다 되면 판정하지 않은 쌍(unjudged)으로 돌려준다", async () => {
    const judge = judgeAgainst(() => verdictReply("contradiction"));
    let left = 1;
    const allow = () => (left-- > 0);
    expect(await judge({ newText: NEW_TEXT, otherText: OTHER_TEXT }, allow)).toEqual({ kind: "unjudged", calls: 1 });
    expect(server!.requests()).toHaveLength(1);
  });

  test("LLM 이 없으면 판정기 없이 사유를 담는다. 사유 없는 꺼짐은 만들지 않는다", () => {
    expect(createConflictJudge(null, {
      disabledReason: "llm.extractor.enabled 가 false", disabledCause: "setting_off", forceJsonFormat: false, maxOutputTokens: MAX_OUTPUT_TOKENS, provider: "none",
    })).toEqual({ judge: null, model: null, reason: "llm.extractor.enabled 가 false", cause: "setting_off", provider: "none" });
    expect(() => createConflictJudge(null, {
      disabledReason: null, forceJsonFormat: false, maxOutputTokens: MAX_OUTPUT_TOKENS, provider: "none",
    })).toThrow("disabledReason");
    // 판정 R111 Jx2-6 — 꺼진 이유의 종류 없이 꺼짐을 만들지 않는다(알림이 엉뚱한 안내를 내지 않게).
    expect(() => createConflictJudge(null, {
      disabledReason: "llm.extractor.enabled 가 false", forceJsonFormat: false, maxOutputTokens: MAX_OUTPUT_TOKENS, provider: "none",
    })).toThrow("disabledCause");
  });
});
