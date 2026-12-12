/**
 * memory/token-counter.embed-bound.int.test.ts — 임베딩 토큰 상한 계수와 청크 판정(단계 F 설계 2.5-1·2·3·4, 판정 R45·R71).
 *
 * 실제 bge-m3 토크나이저(Xenova/bge-m3, 고정 리비전)를 올려 센다 — 모델 본체는 올리지 않는다. 토크나이저를
 * 흉내 내는 가짜 클래스는 쓰지 않는다. 실제 토큰 수는 특수 토큰(`<s>`·`</s>`)을 뺀 셈이고, 한도는
 * 모델 입력 상한 8192 − 특수 토큰 2 = 8190 이다. 글은 전부 새로 지어낸 것이다.
 */

import "../embedding/hf-env.ts";
import { AutoTokenizer } from "@huggingface/transformers";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  DEFAULT_EMBEDDER_MODEL,
  EMBEDDING_INPUT_MAX_TOKENS,
  EMBEDDING_SPECIAL_TOKEN_COUNT,
  EMBEDDING_TOKEN_UPPER_BOUND,
  embeddingContentTokenLimitOf,
  embeddingInputMaxTokensOf,
  embeddingSpecialTokenCountOf,
  embeddingTokenUpperBoundOf,
  type EmbedderModel,
} from "../embedding/factory.ts";
import { BGE_M3_REVISION } from "../embedding/model-revisions.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import { EMBED_TOKEN_SAMPLE_GENERATORS } from "../test-utils/embed-token-samples.ts";
import { chunkDocument } from "./chunker.ts";
import { exceedsChunkTokenCap } from "./origin-chunks.ts";
import { embedTokenUpperBound, estimateTokens, fitsChunkBudget, truncateToEmbedBudget } from "./token-counter.ts";

const BGE_M3_MODEL_ID = "Xenova/bge-m3";
const TOKENIZER_LOAD_TIMEOUT_MS = 120_000;
const CHUNKING = { tokenCap: MEMORY_DEFAULTS.chunking.tokenCap, minChunkTokens: MEMORY_DEFAULTS.chunking.minChunkTokens };
const LIMIT = embeddingContentTokenLimitOf(DEFAULT_EMBEDDER_MODEL);
const SAMPLE_LENGTHS = [1000, 6000, 12000];

interface TokenizerLike {
  encode(text: string, options: { add_special_tokens: boolean }): number[];
  decode(ids: number[], options: { skip_special_tokens: boolean; clean_up_tokenization_spaces: boolean }): string;
}

let tokenizer: TokenizerLike;
const realTokens = (text: string) => tokenizer.encode(text, { add_special_tokens: false }).length;

beforeAll(async () => {
  tokenizer = await AutoTokenizer.from_pretrained(BGE_M3_MODEL_ID, { revision: BGE_M3_REVISION });
}, TOKENIZER_LOAD_TIMEOUT_MS);

describe("모델 입력 한도", () => {
  test("bge-m3 는 8192(특수 토큰 포함), 특수 토큰은 <s>·</s> 두 개, 본문 한도 8190", () => {
    expect(embeddingInputMaxTokensOf("bge-m3")).toBe(8192);
    expect(embeddingSpecialTokenCountOf("bge-m3")).toBe(2);
    expect(LIMIT).toBe(8190);
    // 실제 토크나이저가 글 하나에 붙이는 특수 토큰 수와 맵 값이 같다.
    const withSpecial = tokenizer.encode("가", { add_special_tokens: true }).length;
    const withoutSpecial = tokenizer.encode("가", { add_special_tokens: false }).length;
    expect(withSpecial - withoutSpecial).toBe(EMBEDDING_SPECIAL_TOKEN_COUNT["bge-m3"]);
  });
});

describe("상한 ≥ 실제 토큰(설계 2.5-1)", () => {
  for (const [kind, generate] of Object.entries(EMBED_TOKEN_SAMPLE_GENERATORS)) {
    test(`${kind}: 1,000·6,000·12,000자 모두 embedTokenUpperBound ≥ 실제`, () => {
      for (const len of SAMPLE_LENGTHS) {
        const text = generate(len, 7000 + len);
        const real = realTokens(text);
        const upper = embedTokenUpperBound(text);
        if (upper < real) throw new Error(`${kind} ${len}자: 상한 ${upper} < 실제 ${real}`);
        expect(upper).toBeGreaterThanOrEqual(real);
      }
    });
  }
});

describe("코드·식별자가 많은 긴 글(설계 2.5-2)", () => {
  test("식별자가 빽빽한 코드 12,000자: 옛 어림 토큰으로는 청크가 안 됐지만 이제 청크로 나뉘고 청크마다 실제 ≤ 8190", () => {
    const code = EMBED_TOKEN_SAMPLE_GENERATORS.ident_heavy!(12000, 31);
    expect(estimateTokens(code)).toBeLessThanOrEqual(CHUNKING.tokenCap); // 옛 판정은 청크 없음
    expect(exceedsChunkTokenCap(code, CHUNKING)).toBe(true);
    const chunks = chunkDocument(code, { strategy: "paragraph", ...CHUNKING });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(realTokens(chunk.text)).toBeLessThanOrEqual(LIMIT);
      expect(fitsChunkBudget(chunk.text, CHUNKING.tokenCap)).toBe(true);
    }
  });

  test("실제로 8190 을 넘는 코드 글(식별자·경로가 많은 15,000자): 청크로 나뉘고 청크마다 실제 ≤ 8190", () => {
    const code = EMBED_TOKEN_SAMPLE_GENERATORS.ident_heavy!(15000, 32);
    expect(realTokens(code)).toBeGreaterThan(LIMIT);
    expect(estimateTokens(code)).toBeLessThanOrEqual(CHUNKING.tokenCap); // 옛 판정은 청크 없이 앞부분만 임베딩
    expect(exceedsChunkTokenCap(code, CHUNKING)).toBe(true);
    for (const chunk of chunkDocument(code, { strategy: "paragraph", ...CHUNKING })) {
      expect(realTokens(chunk.text)).toBeLessThanOrEqual(LIMIT);
    }
  });

  test("JSON 12,000자도 청크마다 실제 ≤ 8190", () => {
    const json = EMBED_TOKEN_SAMPLE_GENERATORS.json!(12000, 33);
    expect(exceedsChunkTokenCap(json, CHUNKING)).toBe(true);
    for (const chunk of chunkDocument(json, { strategy: "paragraph", ...CHUNKING })) {
      expect(realTokens(chunk.text)).toBeLessThanOrEqual(LIMIT);
    }
  });

  test("한도를 넘는 문장이 글 가운데 있어도(맨 끝이 아니어도) 그 문장을 쪼개 청크마다 실제 ≤ 8190", () => {
    // 문장 경계가 있는 짧은 문단 안에 문장 경계 없는 base64 덩어리 한 문장이 끼어 있다. 덤프 뒤에도 문장이 이어진다.
    const dump = EMBED_TOKEN_SAMPLE_GENERATORS.hash_b64!(14000, 35).replace(/\s+/g, "");
    const text = `첨부한 인증서 덤프를 기록한다. ${dump}. 덤프는 여기까지다. 다음 단계는 검토다.`;
    expect(realTokens(dump)).toBeGreaterThan(LIMIT);
    for (const strategy of ["paragraph", "heading_path"] as const) {
      const chunks = chunkDocument(text, { strategy, ...CHUNKING });
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(realTokens(chunk.text)).toBeLessThanOrEqual(LIMIT);
        expect(fitsChunkBudget(chunk.text, CHUNKING.tokenCap)).toBe(true);
      }
      // 앞뒤 문장도 사라지지 않는다.
      const joined = chunks.map((c) => c.text).join(" ");
      expect(joined).toContain("첨부한 인증서 덤프를 기록한다.");
      expect(joined).toContain("다음 단계는 검토다.");
    }
  });

  test("어림 토큰 한도를 넘는 한글 문장이 가운데 있어도 청크마다 어림 토큰 ≤ tokenCap", () => {
    // 마침표 없는 긴 한글 문장(어림 토큰 > 2000) 앞뒤로 짧은 문장이 있다.
    const longSentence = EMBED_TOKEN_SAMPLE_GENERATORS.ko!(2600, 36).replace(/[.!?。\n]/g, " ");
    const text = `회의 기록을 시작한다. ${longSentence}. 회의 기록을 마친다. 다음 회의는 다음 주다.`;
    expect(estimateTokens(longSentence)).toBeGreaterThan(CHUNKING.tokenCap);
    const chunks = chunkDocument(text, { strategy: "paragraph", ...CHUNKING });
    for (const chunk of chunks) {
      expect(estimateTokens(chunk.text)).toBeLessThanOrEqual(CHUNKING.tokenCap);
      expect(realTokens(chunk.text)).toBeLessThanOrEqual(LIMIT);
    }
  });

  test("tokenCap 을 아주 크게 잡아도 강제 나눔 조각이 임베딩 상한 안에 든다", () => {
    const blob = EMBED_TOKEN_SAMPLE_GENERATORS.hash_b64!(40000, 34).replace(/\n/g, "");
    const chunks = chunkDocument(blob, { strategy: "paragraph", tokenCap: 100_000, minChunkTokens: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.text).join("")).toBe(blob);
    for (const chunk of chunks) {
      expect(embedTokenUpperBound(chunk.text)).toBeLessThanOrEqual(LIMIT);
      expect(realTokens(chunk.text)).toBeLessThanOrEqual(LIMIT);
    }
  });
});

describe("한글 청크 경계는 그대로(설계 2.5-3)", () => {
  test("어림 토큰 한도 안의 한글 글은 임베딩 상한도 늘 한도 안이다 — 판정이 어림 토큰과 같다", () => {
    for (const kind of ["ko", "ko_chat", "single_ko", "ko_jamo"] as const) {
      for (const len of [500, 1000, 2000, 4000]) {
        const text = EMBED_TOKEN_SAMPLE_GENERATORS[kind]!(len, 40 + len);
        if (estimateTokens(text) <= CHUNKING.tokenCap) expect(embedTokenUpperBound(text)).toBeLessThanOrEqual(LIMIT);
        expect(exceedsChunkTokenCap(text, CHUNKING)).toBe(estimateTokens(text) > CHUNKING.tokenCap);
      }
    }
  });

  test("고정한 한글 문서의 청크 길이가 고치기 전과 같다(paragraph·heading_path)", () => {
    const G = EMBED_TOKEN_SAMPLE_GENERATORS;
    const paras: string[] = [];
    for (let i = 0; i < 6; i++) paras.push(G.ko!(700 + i * 150, 50 + i));
    paras.push(G.ko!(2600, 99).replace(/[.\n]/g, " "));
    paras.push(G.ko_chat!(900, 7));
    const doc = paras.join("\n\n");
    // 고치기 전 chunker(어림 토큰만 보던 판)로 2026-12-10 에 잰 청크 글자 수.
    const before = [700, 850, 999, 1149, 1300, 1385, 64, 1447, 1153, 900];
    for (const strategy of ["paragraph", "heading_path"] as const) {
      expect(chunkDocument(doc, { strategy, ...CHUNKING }).map((c) => c.text.length)).toEqual(before);
    }
  });
});

describe("맵에 없는 모델(설계 2.5-4)", () => {
  const unknown = "no-such-model" as EmbedderModel;
  test("상한·한도·계수 조회가 모델 이름을 적은 오류를 낸다", () => {
    expect(() => embeddingInputMaxTokensOf(unknown)).toThrow(/no-such-model.*EMBEDDING_INPUT_MAX_TOKENS/);
    expect(() => embeddingSpecialTokenCountOf(unknown)).toThrow(/no-such-model.*EMBEDDING_SPECIAL_TOKEN_COUNT/);
    expect(() => embeddingTokenUpperBoundOf(unknown)).toThrow(/no-such-model.*EMBEDDING_TOKEN_UPPER_BOUND/);
    expect(() => embedTokenUpperBound("글", unknown)).toThrow(/no-such-model/);
    expect(() => fitsChunkBudget("글", 2000, unknown)).toThrow(/no-such-model/);
  });

  test("truncateToEmbedBudget 도 맵에 없는 모델이면 오류", async () => {
    await expect(truncateToEmbedBudget("글", tokenizer, unknown)).rejects.toThrow(/no-such-model/);
  });

  test("세 맵은 같은 모델 목록을 갖는다", () => {
    const models = Object.keys(EMBEDDING_INPUT_MAX_TOKENS).sort();
    expect(Object.keys(EMBEDDING_SPECIAL_TOKEN_COUNT).sort()).toEqual(models);
    expect(Object.keys(EMBEDDING_TOKEN_UPPER_BOUND).sort()).toEqual(models);
  });
});
