/** 실제 bge-m3 로, 스레드 수를 바꿔도 벡터가 한 비트도 달라지지 않는지 확인한다(기준값·평가 결과가 흔들리지 않는 근거). */
import { afterAll, expect, test } from "bun:test";
import { Bgem3Embedder } from "./bge-m3.ts";
import { ONNX_THREADS_ENV } from "./onnx-session-options.ts";

const TEXTS = ["등대지기는 저녁마다 렌즈를 닦았다.", "바람의 방향과 배의 수를 수첩에 적었다. ".repeat(40)];
const before = process.env[ONNX_THREADS_ENV];

afterAll(() => {
  if (before === undefined) delete process.env[ONNX_THREADS_ENV];
  else process.env[ONNX_THREADS_ENV] = before;
});

async function vectorsWith(threads: string | undefined): Promise<Float32Array[]> {
  if (threads === undefined) delete process.env[ONNX_THREADS_ENV];
  else process.env[ONNX_THREADS_ENV] = threads;
  const embedder = new Bgem3Embedder();
  await embedder.load();
  return embedder.embedBatch(TEXTS);
}

test("스레드 수가 달라도 짧은 글과 긴 글의 벡터가 같다", async () => {
  const base = await vectorsWith(undefined);
  for (const threads of ["1", "4"]) expect(await vectorsWith(threads)).toEqual(base);
}, 120_000);
