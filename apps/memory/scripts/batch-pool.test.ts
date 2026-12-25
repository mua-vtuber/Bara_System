import { describe, expect, test } from "bun:test";
import { parallelFromResources, runBatchPool, type BatchOutcome } from "./batch-pool.ts";

const ok: BatchOutcome = { exitCode: 0, output: "" };

describe("runBatchPool", () => {
  test("정한 수만큼만 동시에 돌고 모든 묶음을 한 번씩 돌린다", async () => {
    let running = 0;
    let peak = 0;
    const ran: number[] = [];
    const result = await runBatchPool(10, { parallel: 3, keepGoing: false }, async (i) => {
      peak = Math.max(peak, ++running);
      await Bun.sleep(5);
      running--;
      ran.push(i);
      return ok;
    }, () => {});
    expect(peak).toBe(3);
    expect(ran.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(result).toEqual({ failed: [], notStarted: 0, exitCode: 0 });
  });

  test("실패하면 새 묶음을 시작하지 않고, 시작하지 않은 수를 알린다", async () => {
    const result = await runBatchPool(5, { parallel: 1, keepGoing: false },
      async (i) => (i === 1 ? { exitCode: 7, output: "" } : ok), () => {});
    expect(result).toEqual({ failed: [1], notStarted: 3, exitCode: 7 });
  });

  test("keepGoing 이면 끝까지 돌고 실패를 모두 모은다", async () => {
    const reported: number[] = [];
    const result = await runBatchPool(5, { parallel: 2, keepGoing: true },
      async (i) => (i === 1 || i === 3 ? { exitCode: i, output: "" } : ok), (i) => reported.push(i));
    expect(reported.length).toBe(5);
    expect(result).toEqual({ failed: [1, 3], notStarted: 0, exitCode: 1 });
  });

  test("동시 수가 1 미만이면 멈춘다", async () => {
    await expect(runBatchPool(1, { parallel: 0, keepGoing: false }, async () => ok, () => {})).rejects.toThrow("1 이상");
  });
});

describe("parallelFromResources", () => {
  const GB = 1024 ** 3;
  const budget = { bytesPerBatch: 4 * GB, coresPerBatch: 4, max: 6 };

  test("메모리·코어·상한 가운데 가장 작은 값을 쓴다", () => {
    expect(parallelFromResources(budget, { freeBytes: 24 * GB, cores: 32 })).toBe(3);
    expect(parallelFromResources(budget, { freeBytes: 200 * GB, cores: 8 })).toBe(2);
    expect(parallelFromResources(budget, { freeBytes: 200 * GB, cores: 64 })).toBe(6);
  });

  test("여유가 없으면 차례로 돈다", () => {
    expect(parallelFromResources(budget, { freeBytes: 1 * GB, cores: 2 })).toBe(1);
  });
});
