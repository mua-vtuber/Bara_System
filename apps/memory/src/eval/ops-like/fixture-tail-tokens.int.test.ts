/**
 * eval/ops-like/fixture-tail-tokens.int.test.ts — 단계 D 평가 보강 자료(tail·long_mixed)의 확정 검사.
 *
 * 빠른 자료 검사(fixture-integrity.ts)는 글자 수로만 본다. 여기서는 운영 리랭커의 실제 토크나이저
 * (settings.reranker.model, 고정 리비전)를 올려 실제 토큰 수·리랭커 창 수·정답 구절의 토큰 위치를 단언한다
 * (단계 D 설계 2.1·2.2). 모델 본체는 올리지 않는다 — 토크나이저만 쓴다.
 *
 * 창 나누기는 운영 리랭커와 같은 함수(memory/rerank-windows.ts 의 rerankWindowRanges·measurePairOverhead,
 * 단계 D 설계 5.3 표)로 센다 — 창 = maxPairTokens − 특수 토큰 − 질의 토큰, 겹침 = min(64, floor(창/4)).
 * 창 번호는 0부터 센다. "정답 창" = 구절 전체가 들어가는 첫 창.
 */

import "../../embedding/hf-env.ts";
import { AutoTokenizer } from "@huggingface/transformers";
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { RERANKER_REVISION } from "../../embedding/model-revisions.ts";
import { exceedsChunkTokenCap } from "../../memory/origin-chunks.ts";
import { rerankTokenizerOf } from "../../memory/reranker.ts";
import { measurePairOverhead, rerankWindowRanges } from "../../memory/rerank-windows.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import { LONG_MIXED_TOKEN_RULES, TAIL_TOKEN_RULES } from "./constants.ts";
import { longMixedDocKeys } from "./fixture-integrity.ts";
import { loadOpsFixture } from "./fixture-loader.ts";
import type { AnsweredQuestion, OpsDoc } from "./fixture-types.ts";

const FIXTURE_DIR = join(import.meta.dir, "..", "..", "..", "test-fixtures", "ops-like");
const MAX_PAIR_TOKENS = MEMORY_DEFAULTS.reranker.maxPairTokens;
const CHUNKING = { tokenCap: MEMORY_DEFAULTS.chunking.tokenCap, minChunkTokens: MEMORY_DEFAULTS.chunking.minChunkTokens };

interface TokenView {
  encode(text: string): number[];
  pairOverhead: number;
}

let tok: TokenView;

beforeAll(async () => {
  const tokenizer = await AutoTokenizer.from_pretrained(MEMORY_DEFAULTS.reranker.model, { revision: RERANKER_REVISION });
  const windowTok = rerankTokenizerOf(tokenizer);
  tok = { encode: windowTok.encode, pairOverhead: measurePairOverhead(windowTok) };
});

interface WindowPlace {
  totalTokens: number;
  windows: number;
  phraseStart: number;
  phraseWindow: number;
}

/** 글의 실제 토큰 수, 이 질의로 나눈 창 수, 구절 시작 토큰 위치와 정답 창 번호. */
function place(content: string, phrase: string, query: string): WindowPlace {
  const totalTokens = tok.encode(content).length;
  const at = content.indexOf(phrase);
  if (at < 0) throw new Error(`구절 '${phrase}' 가 글에 없음`);
  const phraseStart = tok.encode(content.slice(0, at)).length;
  const phraseLen = tok.encode(phrase).length;
  const span = MAX_PAIR_TOKENS - tok.pairOverhead - tok.encode(query).length;
  const ranges = rerankWindowRanges(totalTokens, span);
  const phraseWindow = ranges.findIndex((r) => phraseStart >= r.start && phraseStart + phraseLen <= r.end);
  return { totalTokens, windows: ranges.length, phraseStart, phraseWindow };
}

const fixture = loadOpsFixture(FIXTURE_DIR);
const docs = new Map<string, OpsDoc>([...fixture.records, ...fixture.memos].map((d) => [d.key, d]));
const docOf = (key: string): OpsDoc => {
  const d = docs.get(key);
  if (!d) throw new Error(`자료에 글 ${key} 가 없음`);
  return d;
};
const tailQuestions = fixture.answered.filter((q) => q.categories.includes("tail"));
const longMixedQuestions = fixture.answered.filter((q) => q.categories.includes("long_mixed"));

/** long_mixed 문항마다 정한 정답 창 자리(설계 2.1: 5번째 창 이후 가운데 / 글 끝 / 앞). 창 번호는 0부터. */
const LONG_MIXED_EXPECTED: Record<string, { window: number | "last"; where: "front" | "middle" | "end" | "inner" }> = {
  lm01: { window: 4, where: "middle" },
  lm02: { window: "last", where: "end" },
  lm03: { window: "last", where: "end" },
  lm04: { window: 2, where: "inner" },
  lm05: { window: 0, where: "front" },
};

describe("tail 글 — 실제 토큰과 구절 위치", () => {
  test("자료에 tail 문항이 있다", () => {
    expect(tailQuestions.length).toBeGreaterThan(0);
  });

  test.each(tailQuestions.map((q) => [q.id, q] as const))("%s", (_id, q: AnsweredQuestion) => {
    const ref = q.tail!;
    const doc = docOf(ref.key);
    const p = place(doc.content, ref.phrase, q.query);
    expect(p.totalTokens).toBeGreaterThanOrEqual(TAIL_TOKEN_RULES.minTokens);
    expect(p.totalTokens).toBeLessThanOrEqual(TAIL_TOKEN_RULES.maxTokens);
    expect(p.phraseStart).toBeGreaterThan(TAIL_TOKEN_RULES.minPhraseStartToken);
    expect(p.windows).toBeGreaterThanOrEqual(2);
    expect(p.phraseWindow).toBeGreaterThanOrEqual(1);
    const ans = place(doc.content, q.answerPhrase!, q.query);
    expect(ans.phraseStart).toBeGreaterThan(TAIL_TOKEN_RULES.minAnswerPhraseStartToken);
  });
});

describe("long_mixed 글 — 실제 토큰, 창 수, 정답 창 번호", () => {
  const keys = [...longMixedDocKeys(fixture)];

  test("글마다 청크 없음(추정 2000 이하)이고 실제 토큰 1,000~4,500, 그중 2건 이상은 1,900 이상·창 5개 이상", () => {
    expect(keys.length).toBeGreaterThanOrEqual(3);
    let longDocs = 0;
    for (const key of keys) {
      const doc = docOf(key);
      expect(exceedsChunkTokenCap(doc.content, CHUNKING)).toBe(false);
      const total = tok.encode(doc.content).length;
      expect(total).toBeGreaterThanOrEqual(LONG_MIXED_TOKEN_RULES.minTokens);
      expect(total).toBeLessThanOrEqual(LONG_MIXED_TOKEN_RULES.maxTokens);
      const windows = Math.max(...longMixedQuestions.filter((q) => q.answers.flat().includes(key))
        .map((q) => place(doc.content, q.answerPhrase!, q.query).windows));
      if (total >= LONG_MIXED_TOKEN_RULES.longDocMinTokens && windows >= LONG_MIXED_TOKEN_RULES.longDocMinWindows) longDocs += 1;
    }
    expect(longDocs).toBeGreaterThanOrEqual(LONG_MIXED_TOKEN_RULES.longDocCount);
  });

  test("모든 long_mixed 문항의 정답 창 자리가 정한 표와 같다", () => {
    expect(longMixedQuestions.map((q) => q.id).sort()).toEqual(Object.keys(LONG_MIXED_EXPECTED).sort());
  });

  test.each(longMixedQuestions.map((q) => [q.id, q] as const))("%s", (id, q: AnsweredQuestion) => {
    const expected = LONG_MIXED_EXPECTED[id]!;
    const doc = docOf(q.answers.flat()[0]!);
    const p = place(doc.content, q.answerPhrase!, q.query);
    expect(p.phraseWindow).toBe(expected.window === "last" ? p.windows - 1 : expected.window);
    if (expected.where === "middle") {
      expect(p.phraseWindow).toBeGreaterThanOrEqual(LONG_MIXED_TOKEN_RULES.middleMinWindowIndex);
      expect(p.phraseWindow).toBeLessThan(p.windows - 1);
    }
    if (expected.where === "end") expect(p.windows).toBeGreaterThanOrEqual(2);
    // 첫 창 밖(뒷부분)을 묻는 문항은 구절 시작 토큰이 512 뒤다.
    if (p.phraseWindow >= 1) expect(p.phraseStart).toBeGreaterThan(TAIL_TOKEN_RULES.minAnswerPhraseStartToken);
  });

  test("가운데(5번째 창 이후)·글 끝·앞 정답이 하나씩 이상 있다", () => {
    const wheres = new Set(longMixedQuestions.map((q) => LONG_MIXED_EXPECTED[q.id]!.where));
    for (const w of ["front", "middle", "end"] as const) expect(wheres.has(w)).toBe(true);
  });
});
