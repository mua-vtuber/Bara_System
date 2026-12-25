/**
 * embedding/bge-m3.long-text.int.test.ts — 긴 글을 구간으로 나눠 추론하는지(2026-12-25, 긴 글 저장 시간 초과).
 *
 * 시간은 PC 상태에 따라 달라 단언하지 않는다. 대신 시간을 정하는 값, 곧 모델에 한 번에 들어간 토큰 수를 실제 bge-m3 모델
 * 호출에서 센다(모델을 바꾸지 않고 넘기는 글만 기록한다). 글은 모두 지어낸 것이다.
 */
import { beforeAll, expect, test } from "bun:test";
import type { EmbedTokenizer } from "../memory/token-counter.ts";
import { Bgem3Embedder } from "./bge-m3.ts";
import { poolWindowVectors } from "./embed-windows.ts";
import {
  DEFAULT_EMBEDDER_MODEL,
  embeddingContentTokenLimitOf,
  embeddingInferenceWindowTokensOf,
} from "./factory.ts";

const TIMEOUT_MS = 120_000;
const WINDOW = embeddingInferenceWindowTokensOf(DEFAULT_EMBEDDER_MODEL);
const LONG = Array.from({ length: 160 }, (_, i) => `${i}번째 기록: 등대지기는 렌즈를 닦고 바람의 방향을 적었다.`).join(" ");

let embedder: Bgem3Embedder;
let tokenizer: EmbedTokenizer;
let inferred: string[] = [];
const tokensOf = (text: string) => tokenizer.encode(text, { add_special_tokens: false }).length;

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  const holder = embedder as unknown as { pipe: ((text: string, options: object) => Promise<unknown>) & { tokenizer: EmbedTokenizer } };
  const real = holder.pipe;
  tokenizer = real.tokenizer;
  holder.pipe = Object.assign(
    (text: string, options: object) => { inferred.push(text); return real(text, options); },
    { tokenizer },
  );
}, TIMEOUT_MS);

test("구간 길이를 넘는 글은 구간마다 따로 추론하고 벡터는 구간 벡터의 가중 평균이다", async () => {
  inferred = [];
  expect(tokensOf(LONG)).toBeGreaterThan(WINDOW * 2);
  const vector = await embedder.embed(LONG);
  const windows = [...inferred];
  expect(windows.length).toBe(Math.ceil(tokensOf(LONG) / WINDOW));
  for (const window of windows) expect(tokensOf(window)).toBeLessThanOrEqual(WINDOW + 1); // 되돌린 글은 경계에서 한 토큰 달라질 수 있다
  expect(windows.join("").replaceAll(" ", "")).toBe(LONG.replaceAll(" ", ""));

  const parts: Float32Array[] = [];
  for (const window of windows) parts.push(await embedder.embed(window));
  const expected = poolWindowVectors(parts, windows.map(tokensOf));
  const cosine = vector.reduce((acc, x, i) => acc + x * expected[i]!, 0);
  expect(cosine).toBeCloseTo(1, 3);
}, TIMEOUT_MS);

test("구간 길이 안의 글은 나누지 않고 받은 글 그대로 한 번 추론한다", async () => {
  inferred = [];
  const short = "등대지기의 수첩에는  날짜만\n적혀 있었다.";
  await embedder.embed(short);
  expect(inferred).toEqual([short]);
}, TIMEOUT_MS);

test("긴 글을 임베딩하는 동안에도 이벤트 루프가 돌아 다른 일이 처리된다", async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  await embedder.embed(LONG);
  clearInterval(timer);
  // 한 번에 추론하면 끝날 때까지 한 번도 돌지 못해 0 이다. 구간 사이마다 정확히 도는 횟수는 타이머 사정이라 세지 않는다.
  expect(ticks).toBeGreaterThan(0);
}, TIMEOUT_MS);

test("구간 길이는 모델 입력 한도보다 짧다", () => {
  expect(WINDOW).toBeLessThan(embeddingContentTokenLimitOf(DEFAULT_EMBEDDER_MODEL));
});
