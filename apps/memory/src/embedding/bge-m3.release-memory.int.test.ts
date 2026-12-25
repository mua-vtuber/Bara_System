/**
 * embedding/bge-m3.release-memory.int.test.ts — 긴 글을 임베딩한 뒤 그 메모리를 돌려주는지 실제 bge-m3 로 확인한다.
 *
 * 돌려주지 않으면 서버가 긴 문서 하나를 저장한 뒤 다시 시작할 때까지 수 GB 를 붙잡는다.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Bgem3Embedder, EmbedderNotReadyError } from "./bge-m3.ts";

const PROBE_TIMEOUT_MS = 180_000;
/** 모델만 올렸을 때 대비 긴 글 뒤의 메모리. 돌려주지 않으면 이 길이에서 2배를 넘는다. */
const MAX_RATIO_TO_LOADED = 1.6;

test("긴 글 뒤 메모리를 돌려주고, 그동안 들어온 호출도 같은 벡터를 받는다", async () => {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "__fixtures__/release-memory-probe.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`측정 프로세스 실패(exit ${exitCode}): ${stderr}`);
  const probe = JSON.parse(stdout.trim().split("\n").at(-1)!) as { loaded: number; afterLong: number; same: boolean };
  console.log(`[release-memory] 모델만 ${(probe.loaded / 1e9).toFixed(2)}GB → 긴 글 뒤 ${(probe.afterLong / 1e9).toFixed(2)}GB`);
  expect(probe.same).toBe(true);
  expect(probe.afterLong / probe.loaded).toBeLessThan(MAX_RATIO_TO_LOADED);
}, PROBE_TIMEOUT_MS);

test("다시 올리지 못하면 다음 호출이 원인을 밝힌 오류를 받고, 원인이 풀리면 저절로 회복한다", async () => {
  const embedder = new Bgem3Embedder();
  await embedder.load();
  const before = await embedder.embed("렌즈를 닦았다.");
  const model = embedder as unknown as { modelId: string };
  const realId = model.modelId;
  // 실제 적재 경로가 실패하도록 없는 모델 이름을 준다. 이미 올라온 모델에는 영향이 없다.
  model.modelId = "Xenova/bara-없는-모델";
  await embedder.embed("등대지기는 저녁마다 렌즈를 닦고 바람의 방향과 배의 수를 수첩에 적었다. ".repeat(220));
  const failure = await embedder.embed("렌즈를 닦았다.").then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(EmbedderNotReadyError);
  model.modelId = realId;
  expect(await embedder.embed("렌즈를 닦았다.")).toEqual(before);
}, PROBE_TIMEOUT_MS);
