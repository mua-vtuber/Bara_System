/**
 * wal-test-helpers.ts — WAL 동시성 e2e 테스트가 공유하는 파일 DB temp dir 관리 헬퍼.
 *
 * spec: docs/decisions/2026-07-02-wal-concurrency-spec.md
 * plan: docs/decisions/2026-07-02-wal-concurrency-plan.md (T1·T3·T4·T5)
 *
 * 이 파일은 테스트 지원 유틸(mock 아님 — 실제 파일시스템만 다룬다). 프로덕션 코드
 * 경로가 import 하지 않는다(테스트 전용).
 *
 * 정리 정책: test-utils/remove-temp-dir.ts 를 따른다(Windows 에서 파일이 잠기는 원인과 푸는 방법이 거기 있다).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * temp dir 을 만들고 그 안의 파일 경로를 돌려준다. 호출자가 반환 경로 배열에 dir 을
 * 담아 두고 afterEach 에서 cleanupTempDir 로 지운다.
 */
export function makeWalTempDir(prefix: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, file: join(dir, "bara.sqlite") };
}

export { removeTempDir as cleanupTempDir } from "../test-utils/remove-temp-dir.ts";
