/**
 * test-utils/backup-wiring.ts — 시험 DB 파일에 실제 백업 스케줄러를 붙인 deps.backup 묶음(시험 전용).
 *
 * 운영 index.ts 와 같이 startBackupCron 을 만들고 그 tickNow 를 deps.backup.runRoundNow 로 넘긴다. 정기·보충 예약은 시험 시계로
 * 붙잡아 두어 스스로 돌지 않게 하고, 회차는 runRoundNow 를 부를 때만 실제로 돈다(실제 스냅샷·검증·manifest). 가짜 구현체는 없다.
 * 정리: stop() 을 부른 뒤 dir 을 지운다.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startBackupCron, type BackupCronHandle } from "../backup/backup-cron.ts";
import { CURRENT_SCHEMA_VERSION } from "../db/migrations.ts";
import type { MemoryApiDeps } from "../server-internal/types.ts";

const TEST_CRON_TIME = "04:00";
const TEST_ZONE = "Asia/Seoul";
const TEST_APP_VERSION = "0.0.0-test";

export interface TestBackupWiring {
  backup: NonNullable<MemoryApiDeps["backup"]>;
  handle: BackupCronHandle;
  backupDir: string;
  stop(): Promise<void>;
}

/** dbPath(파일 DB) 를 백업하는 실제 스케줄러를 dir 아래 폴더들로 만든다. backupDir 를 주면 그 경로를 쓴다(실패 조건 만들기용). */
export function startTestBackupWiring(
  dbPath: string,
  dir: string,
  options: { enabled?: boolean; backupDir?: string } = {},
): TestBackupWiring {
  const envDir = join(dir, "backup-env");
  const assetDir = join(envDir, "assets");
  mkdirSync(join(assetDir, "content"), { recursive: true });
  const settingsPath = join(envDir, "memory-settings.json");
  writeFileSync(settingsPath, JSON.stringify({ time: { zone: TEST_ZONE } }));
  const secretsPath = join(envDir, "secrets.json");
  writeFileSync(secretsPath, JSON.stringify({}));
  const backupDir = options.backupDir ?? join(envDir, "backups");
  const enabled = options.enabled ?? true;
  const handle = startBackupCron({
    cronTime: TEST_CRON_TIME,
    zone: TEST_ZONE,
    enabled: () => enabled,
    runDeps: () => ({
      dbPath, backupDir, assetDir, settingsFilePath: settingsPath, secretsFilePath: secretsPath,
      sseTokenFilePath: join(envDir, "sse-tokens.json"), appVersion: TEST_APP_VERSION, schemaVersion: CURRENT_SCHEMA_VERSION,
    }),
    retentionDays: 7,
    minKeepCount: 3,
    onRoundFailed: () => {},
    catchUp: { delayMs: 60_000 },
    // 예약은 붙잡아 두기만 한다 — 회차는 runRoundNow 로만 돈다.
    setTimeout: () => ({}),
    clearTimeout: () => {},
  });
  const backup: NonNullable<MemoryApiDeps["backup"]> = {
    backupDir, enabled, minKeepCount: 3, cronTime: TEST_CRON_TIME, dbPath, settingsFilePath: settingsPath,
    appVersion: TEST_APP_VERSION, schemaVersion: CURRENT_SCHEMA_VERSION,
    runRoundNow: handle.tickNow,
  };
  return { backup, handle, backupDir, stop: () => handle.stopAndAbort() };
}
