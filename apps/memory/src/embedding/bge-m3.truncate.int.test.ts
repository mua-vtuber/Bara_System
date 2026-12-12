/**
 * embedding/bge-m3.truncate.int.test.ts — 임베딩 자리의 실제 토큰 검사(단계 F 설계 2.3·2.5-2a, 판정 R71 R-H4).
 *
 * 상한 계수는 근사라서 청크 규칙을 통과하고도 실제 토큰이 8190(8192 − 특수 토큰 2)을 넘는 글이 있을 수 있다.
 * embed·embedBatch 는 글마다 실제 토크나이저로 세어 넘치면 실제 토큰 경계에서 자르고 경고 한 줄을 남긴다.
 * 실제 bge-m3 모델·토크나이저로 검증한다(가짜 클래스 없음). 글은 전부 새로 지어낸 것이다.
 *
 * 계수가 모자라는 글: `㏂`(U+33C2) 한 글자는 NFKC 정규화로 "a.m." 이 되어 실제 4토큰을 쓰지만 상한 계수는
 * 기호 1.0 으로 센다(2026-12-10 F0 실측).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Bgem3Embedder } from "./bge-m3.ts";
import { DEFAULT_EMBEDDER_MODEL, embeddingContentTokenLimitOf } from "./factory.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import { exceedsChunkTokenCap } from "../memory/origin-chunks.ts";
import { embedTokenUpperBound, truncateToEmbedBudget, type EmbedTokenizer } from "../memory/token-counter.ts";

const MODEL_LOAD_TIMEOUT_MS = 120_000;
const LONG_EMBED_TIMEOUT_MS = 180_000;
const LIMIT = embeddingContentTokenLimitOf(DEFAULT_EMBEDDER_MODEL);
const CHUNKING = { tokenCap: MEMORY_DEFAULTS.chunking.tokenCap, minChunkTokens: MEMORY_DEFAULTS.chunking.minChunkTokens };

/** 청크 규칙은 통과하지만 실제 토큰은 8190 을 넘는 글. */
const UNDERESTIMATED = `오전 일정 표기 연습 기록이다. ${Array.from({ length: 40 }, () => "㏂".repeat(60)).join(" ")} 여기까지 적었다.`;
/** 실제 토큰이 한도보다 훨씬 적은 글. */
const SHORT = "등대지기 수첩에는 렌즈를 닦은 날짜만 적혀 있었다.";

let embedder: Bgem3Embedder;
let tokenizer: EmbedTokenizer;
const realTokens = (text: string) => tokenizer.encode(text, { add_special_tokens: false }).length;

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  tokenizer = (embedder as unknown as { pipe: { tokenizer: EmbedTokenizer } }).pipe.tokenizer;
}, MODEL_LOAD_TIMEOUT_MS);

let warnings: string[] = [];
const originalWarn = console.warn;
beforeEach(() => {
  warnings = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
});
afterEach(() => {
  console.warn = originalWarn;
});

describe("계수가 실제보다 작게 나오는 글", () => {
  test("시험 글의 전제: 청크 규칙은 통과, 상한 계수 ≤ 8190, 실제 토큰 > 8190", () => {
    expect(exceedsChunkTokenCap(UNDERESTIMATED, CHUNKING)).toBe(false);
    expect(embedTokenUpperBound(UNDERESTIMATED)).toBeLessThanOrEqual(LIMIT);
    expect(realTokens(UNDERESTIMATED)).toBeGreaterThan(LIMIT);
  });

  test("truncateToEmbedBudget: 실제 토큰 경계에서 8190 안으로 자르고 원인은 chunk_rule_underestimate", async () => {
    const result = await truncateToEmbedBudget(UNDERESTIMATED, tokenizer);
    expect(result.truncated).toBe(true);
    expect(result.cause).toBe("chunk_rule_underestimate");
    expect(result.originalTokens).toBe(realTokens(UNDERESTIMATED));
    expect(result.keptTokens).toBeLessThanOrEqual(LIMIT);
    expect(result.keptTokens).toBe(realTokens(result.text));
    // 앞 토큰들을 그대로 남긴다 — 잘린 글의 토큰은 원래 글 토큰의 앞부분이다.
    const original = tokenizer.encode(UNDERESTIMATED, { add_special_tokens: false });
    expect(tokenizer.encode(result.text, { add_special_tokens: false })).toEqual(original.slice(0, result.keptTokens));
  });

  test(
    "embed: 잘린 글로 임베딩하고 경고 한 줄(원래·자른 뒤 토큰 수, 원인)을 남긴다 — 본문은 로그에 없다",
    async () => {
      const vector = await embedder.embed(UNDERESTIMATED);
      expect(vector.length).toBe(1024);
      expect(warnings.length).toBe(1);
      const line = warnings[0]!;
      const result = await truncateToEmbedBudget(UNDERESTIMATED, tokenizer);
      expect(line).toContain("[bge-m3]");
      expect(line).toContain(`원래 ${result.originalTokens} 토큰`);
      expect(line).toContain(`자른 뒤 ${result.keptTokens} 토큰`);
      expect(line).toContain("원인 chunk_rule_underestimate");
      expect(line).not.toContain("㏂");
      expect(line).not.toContain("오전 일정");
    },
    LONG_EMBED_TIMEOUT_MS,
  );

  test(
    "embedBatch: 넘치는 글만 잘리고 경고도 그 글 하나만",
    async () => {
      const vectors = await embedder.embedBatch([SHORT, UNDERESTIMATED]);
      expect(vectors.length).toBe(2);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain("원인 chunk_rule_underestimate");
    },
    LONG_EMBED_TIMEOUT_MS,
  );
});

describe("한도 안의 글과 청크 규칙 밖의 글", () => {
  test("8190 이하 글은 자르지 않고 경고도 없다", async () => {
    const result = await truncateToEmbedBudget(SHORT, tokenizer);
    expect(result).toEqual({
      text: SHORT, originalTokens: realTokens(SHORT), keptTokens: realTokens(SHORT), truncated: false, cause: null,
    });
    const vector = await embedder.embed(SHORT);
    expect(vector.length).toBe(1024);
    expect(warnings).toEqual([]);
  });

  test("상한 계수로도 넘는 글은 원인 exceeds_chunk_rule 로 잘린다", async () => {
    const long = "등대 기록을 옮겨 적는다 ".repeat(2500);
    expect(embedTokenUpperBound(long)).toBeGreaterThan(LIMIT);
    const result = await truncateToEmbedBudget(long, tokenizer);
    expect(result.truncated).toBe(true);
    expect(result.cause).toBe("exceeds_chunk_rule");
    expect(result.keptTokens).toBeLessThanOrEqual(LIMIT);
    expect(long.startsWith(result.text.trimEnd())).toBe(true);
  });
});
