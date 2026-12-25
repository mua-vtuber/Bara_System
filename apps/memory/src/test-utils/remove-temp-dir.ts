/**
 * test-utils/remove-temp-dir.ts — 테스트가 만든 임시 폴더를 지우는 한 곳(production 경로는 import 하지 않는다).
 *
 * bun:sqlite 의 `db.close()` 는 finalize 하지 않은 문장(prepare/query 결과)이 남아 있으면 파일을 바로 놓지 않고,
 * 그 문장이 가비지 컬렉션으로 사라질 때 놓는다. Windows 는 열린 파일을 못 지우므로 그 전의 rmSync 는 EBUSY 로 실패하고,
 * 시간을 두고 다시 해도 풀리지 않는다. 그래서 실패하면 기다리지 않고 가비지 컬렉션을 돌린 뒤 다시 지운다.
 */
import { rmSync } from "node:fs";

/** 가비지 컬렉션 뒤 다시 지워 보는 횟수. 한 번에 안 놓인 핸들이 다음 번에 풀리는 경우를 위한 여유다. */
const RETRIES_AFTER_GC = 3;

/** 폴더를 지운다. 끝내 못 지우면 던지지 않고 무엇이 왜 남았는지 경고한다(검증은 이미 끝난 뒤라 결과를 바꾸지 않는다). */
export function removeTempDir(dir: string): void {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRIES_AFTER_GC; attempt++) {
    if (attempt > 0) Bun.gc(true);
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      lastError = e;
    }
  }
  console.warn(`[remove-temp-dir] 임시 폴더를 지우지 못해 남았다: ${dir} — ${(lastError as Error).message}`);
}
