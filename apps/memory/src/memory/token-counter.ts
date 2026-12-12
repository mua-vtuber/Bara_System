/**
 * CJK-aware token estimation without external tokenizer dependencies.
 *
 * Provides a lightweight heuristic for estimating token counts across mixed
 * CJK/Latin text, tuned for Ollama models (roughly BPE-style tokenization).
 *
 * Port of backend/app/services/memory/token_counter.py.
 *
 * 임베딩 모델 쪽(단계 F 설계 2.3, 판정 R45·R71): estimateTokens 는 LLM 예산용 어림 값이라 임베딩 모델의 실제
 * 토큰 수와 글 종류에 따라 크게 어긋난다(한글은 약 2.5배 크게, 코드는 약 7배 작게). 그래서 청크 판정은
 * fitsChunkBudget 이 어림 토큰 한도와 embedTokenUpperBound(글자 종류별 상한 계수, embedding/token-limits.ts 맵 —
 * factory.ts 가 다시 내보냄)를 함께 보고, 임베딩 자리는 truncateToEmbedBudget 이 실제 토크나이저로 세어 마지막으로 보장한다.
 */

// embedding/factory.ts 가 아니라 바닥 모듈 둘에서 가져온다 — factory.ts 는 bge-m3.ts 를, bge-m3.ts 는 이 파일을
// 불러오므로 factory.ts 를 부르면 서로 불러오는 고리가 생긴다(factory.ts 는 이 둘을 다시 내보낸다).
import { DEFAULT_EMBEDDER_MODEL, type EmbedderModel } from "../embedding/model-id.ts";
import { embeddingContentTokenLimitOf, embeddingTokenUpperBoundOf } from "../embedding/token-limits.ts";

/**
 * CJK Unicode ranges (Unified Ideographs + common extensions).
 *
 * Identical to the source module's `_CJK_RE` pattern. The `g` flag enables
 * `.match()` to return all occurrences (parity with Python `findall`).
 * The `u` flag enables proper Unicode interpretation of the escape ranges.
 */
const CJK_RE =
  /[⺀-⻿　-〿぀-ゟ゠-ヿ㐀-䶿一-鿿豈-﫿가-힯]/gu;

/** Average tokens per CJK character (~2 for BPE tokenizers). */
const CJK_TOKENS_PER_CHAR = 2.0;

/** Average tokens per Latin word (~0.75 due to common word merges). */
const LATIN_TOKENS_PER_WORD = 0.75;

/**
 * Estimate the token count for mixed CJK/Latin text.
 *
 * Fast heuristic — not exact, but close enough for budget allocation
 * without requiring tiktoken or sentencepiece.
 *
 * @param text Input text (may contain CJK, Latin, or mixed content).
 * @returns Estimated token count (always >= 0; >= 1 if non-empty).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;

  // Use a fresh regex execution by matching with the global flag.
  const cjkMatches = text.match(CJK_RE);
  const cjkChars = cjkMatches ? cjkMatches.length : 0;

  const nonCjk = text.replace(CJK_RE, "");
  // Python str.split() (no args) splits on whitespace and discards empties.
  // JS split returns empty strings at boundaries, so we filter them.
  const latinWords = nonCjk
    .split(/\s+/)
    .filter((w) => w.length > 0).length;

  const tokens =
    cjkChars * CJK_TOKENS_PER_CHAR + latinWords * LATIN_TOKENS_PER_WORD;

  // Python: max(1, int(tokens + 0.5)) -- round half up, but never below 1
  // for non-empty input (since cjkChars+latinWords would be at least 1).
  return Math.max(1, Math.round(tokens));
}

/**
 * Truncate text to fit within a token budget.
 *
 * Uses binary search to find the longest prefix that fits. The cost is
 * O(log n) * O(tokenize) per call, which is acceptable for our scale
 * (memory snippets, not entire books).
 *
 * @param text Input text.
 * @param budget Maximum number of tokens allowed.
 * @returns Truncated text (or original if it already fits).
 */
export function truncateToBudget(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (estimateTokens(text) <= budget) return text;

  let low = 0;
  let high = text.length;
  let result = "";

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = text.slice(0, mid);
    if (estimateTokens(candidate) <= budget) {
      result = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// 임베딩 모델의 실제 토큰 수 상한(단계 F 설계 2.3)
// ---------------------------------------------------------------------------

/** 글자 종류 — 상한 계수표(EmbedTokenUpperBoundCoefficients)의 칸과 짝. 공백은 셈에서 뺀다. */
type CharClass = "space" | "hangul" | "jamo" | "otherCjk" | "lower" | "upper" | "digit" | "symbol" | "astral";

/** JavaScript 정규식 `\s` 와 같은 공백 문자 집합(코드 포인트). */
function isWhitespace(cp: number): boolean {
  return (
    (cp >= 0x09 && cp <= 0x0d) || cp === 0x20 || cp === 0xa0 || cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) || cp === 0x2028 || cp === 0x2029 || cp === 0x202f ||
    cp === 0x205f || cp === 0x3000 || cp === 0xfeff
  );
}

function charClassOf(cp: number): CharClass {
  if (isWhitespace(cp)) return "space";
  if (cp >= 0xac00 && cp <= 0xd7af) return "hangul";
  if ((cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x3130 && cp <= 0x318f)) return "jamo";
  if (
    (cp >= 0x2e80 && cp <= 0x2fff) || (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  ) return "otherCjk";
  if (cp >= 0x61 && cp <= 0x7a) return "lower";
  if (cp >= 0x41 && cp <= 0x5a) return "upper";
  if (cp >= 0x30 && cp <= 0x39) return "digit";
  if (cp > 0xffff) return "astral";
  return "symbol";
}

function isAlnumClass(cls: CharClass | null): boolean {
  return cls === "lower" || cls === "upper" || cls === "digit";
}

/**
 * 임베딩 모델의 실제 토큰 수(특수 토큰 제외)의 상한 어림 — 글자 종류별 계수 합(올림).
 *
 * 계수는 모델에 딸린 값이라 embedding/token-limits.ts 의 EMBEDDING_TOKEN_UPPER_BOUND 에 있고(factory.ts 가
 * 다시 내보냄), 맵에 없는 모델은 이름 붙은 오류를 낸다. 동기 함수라 모델 적재 전에도, 저장 경로의 동기 판정 안에서도 쓸 수 있다.
 * 근사라서 계수가 모자란 글(NFKC 로 여러 글자로 풀리는 호환 문자 등)이 있을 수 있다 — 마지막 보장은
 * truncateToEmbedBudget 이 맡는다.
 */
export function embedTokenUpperBound(text: string, model: EmbedderModel = DEFAULT_EMBEDDER_MODEL): number {
  const k = embeddingTokenUpperBoundOf(model);
  if (!text) return 0;
  let sum = 0;
  let prev: CharClass | null = null;
  let runLength = 0;
  for (const ch of text) {
    const cls = charClassOf(ch.codePointAt(0)!);
    switch (cls) {
      case "space": break;
      case "hangul": sum += k.hangul; break;
      case "jamo": sum += k.jamo; break;
      case "otherCjk": sum += k.otherCjk; break;
      case "lower": case "upper": sum += k.latin; break;
      case "digit": sum += k.digit; break;
      case "astral": sum += k.astral; break;
      case "symbol": sum += k.symbol; break;
    }
    // 영숫자 덩어리 안의 바뀜: 소문자→대문자, 글자↔숫자. 대문자→소문자(낱말 첫 글자 다음)는 세지 않는다.
    if (isAlnumClass(cls) && isAlnumClass(prev) && cls !== prev && !(prev === "upper" && cls === "lower")) {
      sum += k.alnumShift;
    }
    if (cls === "space") {
      if (runLength === 1) sum += k.singleCharWord;
      runLength = 0;
    } else {
      runLength++;
    }
    prev = cls;
  }
  if (runLength === 1) sum += k.singleCharWord;
  return Math.ceil(sum);
}

/**
 * 청크 하나(또는 청크로 나누지 않을 글 전체)가 들어가는가 — 청크 여부 판정과 청크 나누기가 함께 보는 한 곳.
 *
 * 두 조건을 모두 만족해야 한다: 어림 토큰(estimateTokens) ≤ tokenCap, 그리고 임베딩 상한 어림
 * (embedTokenUpperBound) ≤ 모델 입력 상한 − 특수 토큰 수(bge-m3 8190). 따로 두면 다시 어긋난다.
 */
export function fitsChunkBudget(
  text: string,
  tokenCap: number,
  model: EmbedderModel = DEFAULT_EMBEDDER_MODEL,
): boolean {
  return estimateTokens(text) <= tokenCap && embedTokenUpperBound(text, model) <= embeddingContentTokenLimitOf(model);
}

/**
 * 임베딩 자리의 실제 토큰 세기에 쓰는 토크나이저 모양 — 임베딩 모델 파이프라인에 이미 올라온 토크나이저
 * (@huggingface/transformers PreTrainedTokenizer)가 그대로 맞는다.
 */
export interface EmbedTokenizer {
  encode(text: string, options: { add_special_tokens: boolean }): number[];
  decode(
    tokenIds: number[],
    options: { skip_special_tokens: boolean; clean_up_tokenization_spaces: boolean },
  ): string;
}

/**
 * 잘린 원인. `chunk_rule_underestimate` = 상한 계수로는 들어간다고 봤는데(청크 규칙 통과) 실제로는 넘음.
 * `exceeds_chunk_rule` = 상한 계수로도 넘는 글(청크 규칙을 거치지 않는 입력 — 청크로 나뉜 긴 원본 전체 글,
 * F0 이전에 청크 없이 저장된 글, 긴 검색어 등).
 */
export type EmbedTruncationCause = "chunk_rule_underestimate" | "exceeds_chunk_rule";

export interface EmbedBudgetResult {
  /** 임베딩에 넣을 글. 자르지 않았으면 원래 글 그대로. */
  text: string;
  /** 원래 글의 실제 토큰 수(특수 토큰 제외). */
  originalTokens: number;
  /** text 의 실제 토큰 수(특수 토큰 제외). */
  keptTokens: number;
  truncated: boolean;
  /** 잘랐을 때만 원인, 아니면 null. */
  cause: EmbedTruncationCause | null;
}

/**
 * 임베딩 입력을 실제 토크나이저로 세어, 모델 입력 상한 − 특수 토큰 수(bge-m3 8190)를 넘으면 실제 토큰 경계에서
 * 자른다(앞 토큰들을 글로 되돌린 뒤 다시 세어 한도 안인지 확인). 라이브러리 안의 말없는 자르기에 기대지
 * 않으려고 임베딩 바로 앞에서 부른다. 로그는 부르는 쪽(embedding/bge-m3.ts)이 결과를 보고 남긴다.
 */
export async function truncateToEmbedBudget(
  text: string,
  tokenizer: EmbedTokenizer,
  model: EmbedderModel = DEFAULT_EMBEDDER_MODEL,
): Promise<EmbedBudgetResult> {
  const limit = embeddingContentTokenLimitOf(model);
  const ids = tokenizer.encode(text, { add_special_tokens: false });
  if (ids.length <= limit) {
    return { text, originalTokens: ids.length, keptTokens: ids.length, truncated: false, cause: null };
  }
  const cause: EmbedTruncationCause =
    embedTokenUpperBound(text, model) <= limit ? "chunk_rule_underestimate" : "exceeds_chunk_rule";
  let take = limit;
  for (;;) {
    const candidate = tokenizer.decode(ids.slice(0, take), {
      skip_special_tokens: true,
      clean_up_tokenization_spaces: false,
    });
    const kept = tokenizer.encode(candidate, { add_special_tokens: false }).length;
    if (kept <= limit) {
      return { text: candidate, originalTokens: ids.length, keptTokens: kept, truncated: true, cause };
    }
    // 되돌린 글을 다시 세면 경계에서 토큰이 달라질 수 있다 — 넘친 만큼 앞 토큰을 더 줄인다.
    take -= kept - limit;
    if (take <= 0) {
      throw new Error(
        `truncateToEmbedBudget: 원래 ${ids.length} 토큰인 글을 한도 ${limit} 토큰 안으로 자르지 못함(모델 ${model})`,
      );
    }
  }
}
