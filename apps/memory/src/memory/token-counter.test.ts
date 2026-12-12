/**
 * Tests for CJK-aware token estimation.
 *
 * Verifies parity with backend/app/services/memory/token_counter.py:
 * - 2 tokens per CJK char (Korean/Chinese/Japanese kana)
 * - 0.75 tokens per Latin word
 * - mixed text sums both
 * - binary-search truncation respects budget
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EMBEDDING_TOKEN_UPPER_BOUND, embeddingContentTokenLimitOf } from "../embedding/factory.ts";
import { embedTokenUpperBound, estimateTokens, fitsChunkBudget, truncateToBudget } from "./token-counter.ts";

describe("estimateTokens", () => {
  test("empty string → 0", () => {
    expect(estimateTokens("")).toBe(0);
  });

  test("single Korean char → 2", () => {
    expect(estimateTokens("안")).toBe(2);
  });

  test("Korean word → 2 * char count, rounded", () => {
    // "안녕하세요" = 5 chars × 2 = 10 tokens
    expect(estimateTokens("안녕하세요")).toBe(10);
  });

  test("Chinese chars counted as CJK", () => {
    // "你好" = 2 chars × 2 = 4 tokens
    expect(estimateTokens("你好")).toBe(4);
  });

  test("Hiragana counted as CJK", () => {
    // "こんにちは" = 5 chars × 2 = 10 tokens
    expect(estimateTokens("こんにちは")).toBe(10);
  });

  test("Katakana counted as CJK", () => {
    // "カタカナ" = 4 chars × 2 = 8 tokens
    expect(estimateTokens("カタカナ")).toBe(8);
  });

  test("single Latin word → ceil(0.75) = 1", () => {
    // 1 * 0.75 = 0.75 → round → 1
    expect(estimateTokens("hello")).toBe(1);
  });

  test("Latin sentence → words * 0.75 rounded", () => {
    // 4 words × 0.75 = 3 tokens
    expect(estimateTokens("hello world from bun")).toBe(3);
  });

  test("mixed CJK + Latin sums both", () => {
    // "Bun is 좋아" → 3 Latin words + 2 CJK chars
    //   = 3 * 0.75 + 2 * 2 = 2.25 + 4 = 6.25 → round → 6
    expect(estimateTokens("Bun is 좋아")).toBe(6);
  });

  test("non-empty input always >= 1", () => {
    // Whitespace only is 0 words & 0 CJK → tokens=0 → max(1, 0) = 1
    expect(estimateTokens("   ")).toBeGreaterThanOrEqual(1);
  });

  test("punctuation does not crash", () => {
    expect(estimateTokens("...!?")).toBeGreaterThanOrEqual(1);
    expect(estimateTokens("안녕!")).toBeGreaterThanOrEqual(2);
  });
});

describe("truncateToBudget", () => {
  test("budget 0 → empty string", () => {
    expect(truncateToBudget("hello world", 0)).toBe("");
    expect(truncateToBudget("안녕하세요", 0)).toBe("");
  });

  test("budget >= total tokens → unchanged text", () => {
    const text = "hello world";
    expect(truncateToBudget(text, 1000)).toBe(text);
  });

  test("truncated result fits within budget", () => {
    const text = "안녕하세요. 반갑습니다. 오늘은 좋은 날이에요.";
    const budget = 10;
    const truncated = truncateToBudget(text, budget);
    expect(estimateTokens(truncated)).toBeLessThanOrEqual(budget);
  });

  test("truncated result is a prefix of original", () => {
    const text = "this is a long sentence that needs to be cut";
    const truncated = truncateToBudget(text, 3);
    expect(text.startsWith(truncated)).toBe(true);
  });

  test("binary search finds maximal fit", () => {
    // Construct text where we know exact prefix lengths.
    // "안" = 2 tokens, "안녕" = 4 tokens, "안녕하" = 6 tokens.
    expect(estimateTokens("안")).toBe(2);
    expect(estimateTokens("안녕")).toBe(4);
    expect(estimateTokens("안녕하")).toBe(6);

    const text = "안녕하세요";
    // Budget 4 → "안녕" is the longest fit.
    expect(truncateToBudget(text, 4)).toBe("안녕");
    // Budget 5 → still "안녕" (next prefix "안녕하" = 6 > 5).
    expect(truncateToBudget(text, 5)).toBe("안녕");
    // Budget 6 → "안녕하".
    expect(truncateToBudget(text, 6)).toBe("안녕하");
  });

  test("empty text returns empty regardless of budget", () => {
    expect(truncateToBudget("", 100)).toBe("");
  });
});

// 단계 F 설계 2.3 — 임베딩 토큰 상한 어림(계수는 embedding/factory.ts 맵). 실제 토크나이저와의 비교는
// token-counter.embed-bound.int.test.ts 가 한다. 여기서는 셈 규칙만 본다.
describe("embedTokenUpperBound", () => {
  const k = EMBEDDING_TOKEN_UPPER_BOUND["bge-m3"];

  test("빈 글 → 0, 공백만 → 0", () => {
    expect(embedTokenUpperBound("")).toBe(0);
    expect(embedTokenUpperBound("  \n\t ")).toBe(0);
  });

  test("글자 종류별 계수 합을 올림한다", () => {
    expect(embedTokenUpperBound("가나다")).toBe(Math.ceil(3 * k.hangul));
    expect(embedTokenUpperBound("abc")).toBe(Math.ceil(3 * k.latin));
    expect(embedTokenUpperBound("ㅋㅋ")).toBe(Math.ceil(2 * k.jamo));
    expect(embedTokenUpperBound("山水")).toBe(Math.ceil(2 * k.otherCjk));
    expect(embedTokenUpperBound(".,;")).toBe(Math.ceil(3 * k.symbol));
    expect(embedTokenUpperBound(String.fromCodePoint(0x1f600, 0x1f680))).toBe(Math.ceil(2 * k.astral));
  });

  test("한 글자 낱말은 낱말 머리 몫을 더한다", () => {
    expect(embedTokenUpperBound("a b")).toBe(Math.ceil(2 * k.latin + 2 * k.singleCharWord));
    expect(embedTokenUpperBound("ab cd")).toBe(Math.ceil(4 * k.latin));
  });

  test("영숫자 덩어리 안의 소문자→대문자·글자↔숫자 바뀜을 센다(대문자→소문자는 세지 않는다)", () => {
    expect(embedTokenUpperBound("Hello")).toBe(Math.ceil(5 * k.latin));
    expect(embedTokenUpperBound("aB")).toBe(Math.ceil(2 * k.latin + k.alnumShift));
    expect(embedTokenUpperBound("a1b")).toBe(Math.ceil(2 * k.latin + k.digit + 2 * k.alnumShift));
  });
});

describe("fitsChunkBudget", () => {
  const limit = embeddingContentTokenLimitOf("bge-m3");

  test("어림 토큰과 임베딩 상한이 둘 다 한도 안이어야 들어간다", () => {
    expect(fitsChunkBudget("짧은 글", 2000)).toBe(true);
    // 어림 토큰이 넘는 경우(한글 1,001자 = 어림 2002).
    expect(fitsChunkBudget("가".repeat(1001), 2000)).toBe(false);
    // 어림 토큰은 1(공백 없는 한 낱말)이지만 임베딩 상한이 넘는 경우.
    const blob = "x1".repeat(5000);
    expect(estimateTokens(blob)).toBe(1);
    expect(embedTokenUpperBound(blob)).toBeGreaterThan(limit);
    expect(fitsChunkBudget(blob, 2000)).toBe(false);
  });
});

describe("모듈끼리 서로 불러오는 고리 없음", () => {
  // factory.ts → bge-m3.ts → token-counter.ts 로 이어지므로, token-counter.ts 와 그것이 부르는 바닥 모듈이
  // factory.ts 를 부르면 고리가 생긴다(파일 맨 위에서 상대 값을 쓰는 순간 초기화 순서 때문에 깨진다).
  const FACTORY_FREE = ["./token-counter.ts", "../embedding/token-limits.ts", "../embedding/model-id.ts"];
  const IMPORT_FROM_RE = /^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gm;
  const FORBIDDEN_RE = /(?:^|\/)(?:factory|bge-m3)(?:\.ts)?$/;
  const specifiersOf = (src: string) => [...src.matchAll(IMPORT_FROM_RE)].map((m) => m[1]!);

  test("불러오기 줄을 읽는 규칙이 여러 줄 불러오기와 factory 불러오기를 잡는다", () => {
    const sample = 'import {\n  a,\n  b,\n} from "../embedding/factory.ts";\nexport { c } from "./bge-m3";\n';
    expect(specifiersOf(sample).filter((s) => FORBIDDEN_RE.test(s))).toEqual(["../embedding/factory.ts", "./bge-m3"]);
  });

  test("token-counter.ts·token-limits.ts·model-id.ts 는 embedding/factory 도 bge-m3 도 부르지 않는다", () => {
    for (const rel of FACTORY_FREE) {
      const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
      for (const spec of specifiersOf(src)) {
        expect(spec, `${rel} 이 ${spec} 를 부른다`).not.toMatch(FORBIDDEN_RE);
      }
    }
    // token-counter.ts 는 바닥 모듈 둘을 실제로 부른다(읽는 규칙이 빈손이 아님을 확인).
    const counterSrc = readFileSync(fileURLToPath(new URL("./token-counter.ts", import.meta.url)), "utf8");
    expect(specifiersOf(counterSrc)).toEqual(["../embedding/model-id.ts", "../embedding/token-limits.ts"]);
  });
});
