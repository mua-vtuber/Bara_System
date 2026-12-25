import { availableParallelism, freemem } from "node:os";

/**
 * 테스트 묶음(프로세스 하나) 여러 개를 동시에 돌리는 실행 틀.
 *
 * 동시에 도는 묶음의 출력이 섞이면 어느 파일이 실패했는지 읽을 수 없으므로, 묶음 출력은 모아 두었다가
 * 그 묶음이 끝났을 때 한 덩어리로 내보낸다.
 */

export interface BatchOutcome {
  exitCode: number;
  output: string;
}

export interface PoolOptions {
  /** 동시에 돌릴 묶음 수(1 이상). */
  parallel: number;
  /** true 면 실패한 묶음이 있어도 남은 묶음을 끝까지 돌린다. false 면 새 묶음을 더 시작하지 않는다. */
  keepGoing: boolean;
}

export interface PoolResult {
  /** 실패한 묶음 번호(0부터, 오름차순). */
  failed: number[];
  /** 앞선 실패 때문에 시작하지 않은 묶음 수. */
  notStarted: number;
  /** 첫 실패 묶음(번호가 가장 작은 것)의 종료 코드. 모두 통과면 0. */
  exitCode: number;
}

export async function runBatchPool(
  batchCount: number,
  options: PoolOptions,
  run: (index: number) => Promise<BatchOutcome>,
  report: (index: number, outcome: BatchOutcome) => void,
): Promise<PoolResult> {
  if (!Number.isInteger(options.parallel) || options.parallel < 1) {
    throw new Error(`동시에 돌릴 묶음 수는 1 이상 정수여야 함 (받은 값 ${String(options.parallel)})`);
  }
  const failures = new Map<number, number>();
  let next = 0;

  async function worker(): Promise<void> {
    while (next < batchCount && (options.keepGoing || failures.size === 0)) {
      const index = next++;
      const outcome = await run(index);
      if (outcome.exitCode !== 0) failures.set(index, outcome.exitCode);
      report(index, outcome);
    }
  }

  await Promise.all(Array.from({ length: Math.min(options.parallel, batchCount) }, worker));

  const failed = [...failures.keys()].sort((a, b) => a - b);
  return {
    failed,
    notStarted: batchCount - next,
    exitCode: failed.length === 0 ? 0 : failures.get(failed[0]!)!,
  };
}

export interface ParallelBudget {
  /** 묶음 하나가 쓰는 것으로 잡는 메모리(바이트). */
  bytesPerBatch: number;
  /** 묶음 하나에 주는 논리 코어 수. */
  coresPerBatch: number;
  /** 아무리 여유가 있어도 넘지 않는 상한. */
  max: number;
}

/**
 * 지금 비어 있는 메모리와 코어 수로 동시에 돌릴 묶음 수를 정한다. 여유가 없으면 1(차례로)이다.
 * 메모리는 절반만 쓴다 — 사용자가 함께 쓰는 프로그램과 다른 작업 몫을 남긴다.
 */
export function parallelFromResources(
  budget: ParallelBudget,
  resources: { freeBytes: number; cores: number } = { freeBytes: freemem(), cores: availableParallelism() },
): number {
  const byMemory = Math.floor(resources.freeBytes / 2 / budget.bytesPerBatch);
  const byCores = Math.floor(resources.cores / budget.coresPerBatch);
  return Math.max(1, Math.min(byMemory, byCores, budget.max));
}
