/**
 * embedding/bge-m3.batch-memory.int.test.ts — 긴 글과 짧은 글을 함께 넘긴 embedBatch 의 최대 메모리(2026-12-23 장애).
 *
 * 모델 안의 어텐션 표는 글 수 × 길이² 로 커진다. 한 묶음으로 추론하면 짧은 글도 가장 긴 글 길이로 늘어나, 12쪽 PDF
 * (원문 7,610토큰 + 조각 9개)가 표 하나에 약 37GB 를 요구해 저장이 실패했다. 실제 bge-m3 모델로 검증한다.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

const PROBE_TIMEOUT_MS = 120_000;
/** 긴 글 하나가 늘린 메모리 대비, 짧은 글을 함께 넘겼을 때 더 늘어도 되는 비율. 한 묶음 추론이면 약 5배가 된다. */
const MAX_EXTRA_RATIO = 0.5;

test(
  "긴 글에 짧은 글을 함께 넘겨도 최대 메모리는 긴 글 하나를 임베딩할 때 수준이다",
  async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "__fixtures__/embed-batch-memory-probe.ts")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) throw new Error(`측정 프로세스 실패(exit ${exitCode}): ${stderr}`);
    const { loaded, longAlone, longWithShorts } = JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, number>;

    const longCost = longAlone! - loaded!;
    expect(longCost).toBeGreaterThan(0);
    expect((longWithShorts! - longAlone!) / longCost).toBeLessThan(MAX_EXTRA_RATIO);
  },
  PROBE_TIMEOUT_MS,
);
