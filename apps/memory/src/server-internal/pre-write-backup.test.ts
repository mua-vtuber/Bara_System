/**
 * pre-write-backup — 실행 전 백업이 건너뛴 이유(꺼짐·종료 중·진행 중)를 가려 제 코드·문구로 알리는지(판정 R111 Jx3-2).
 * 실제 SQLite 파일 DB + 실제 백업 스케줄러(startTestBackupWiring) + 실제 회차. 가짜 구현체 없음.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resetBackupStatus } from "../backup/backup-status.ts";
import { makeEnv, type BackupTestEnv } from "../backup/backup-test-env.ts";
import { cleanupTempDir } from "../db/wal-test-helpers.ts";
import { OPS_REPAIR_ERROR_CODES } from "../memory/ops-repair/items.ts";
import { startTestBackupWiring, type TestBackupWiring } from "../test-utils/backup-wiring.ts";
import { BACKUP_ENABLED_SETTING_KEY, runPreWriteBackup } from "./pre-write-backup.ts";

const envs: BackupTestEnv[] = [];
const wirings: TestBackupWiring[] = [];
afterEach(async () => {
  while (wirings.length > 0) await wirings.pop()!.stop();
  while (envs.length > 0) {
    const e = envs.pop()!;
    e.db.close();
    cleanupTempDir(e.dir);
  }
  resetBackupStatus();
});

function wired(options: { enabled?: boolean } = {}): TestBackupWiring {
  const e = makeEnv();
  envs.push(e);
  const dir = join(e.dir, "wiring");
  mkdirSync(dir, { recursive: true });
  const wiring = startTestBackupWiring(e.file, dir, options);
  wirings.push(wiring);
  return wiring;
}

test("정상: 회차를 돌려 done 이면 그 회차 폴더 이름을 돌려준다", async () => {
  const w = wired();
  const result = await runPreWriteBackup(w.backup);
  expect(result).toMatchObject({ ok: true, round: expect.stringMatching(/^round-/) });
});

test("스케줄러가 꺼짐으로 건너뛰면(설정이 그 사이 꺼짐) 503 BACKUP_DISABLED 와 설정 키 이름", async () => {
  const w = wired({ enabled: false });
  // 라우트가 본 값은 켜짐이었는데 스케줄러가 회차를 돌릴 때는 꺼져 있던 경우.
  const result = await runPreWriteBackup({ ...w.backup, enabled: true });
  expect(result).toMatchObject({ ok: false, status: 503, code: OPS_REPAIR_ERROR_CODES.BACKUP_DISABLED });
  expect((result as { message: string }).message).toContain(BACKUP_ENABLED_SETTING_KEY);
});

test("서버 종료 중(스케줄러 멈춤)이면 503 BACKUP_STOPPING — '다른 회차가 도는 중'이라고 하지 않는다", async () => {
  const w = wired();
  w.handle.stop();
  const result = await runPreWriteBackup(w.backup);
  expect(result).toMatchObject({ ok: false, status: 503, code: OPS_REPAIR_ERROR_CODES.BACKUP_STOPPING });
  expect((result as { message: string }).message).toContain("종료");
  expect((result as { message: string }).message).not.toContain("다른 백업 회차");
});

test("앞 회차가 도는 중이면 409 BACKUP_BUSY", async () => {
  const w = wired();
  // 실행 전 백업이 회차 이름이 빌 때까지 기다리는 동안 앞 회차가 끝날 수 있어, 앞 회차(정기 회차 자리)를 실행 전 백업이
  // 회차를 부르는 바로 그 순간에 시작한다 — 같은 실제 스케줄러에 두 번 부른다.
  const started: Promise<string>[] = [];
  const result = await runPreWriteBackup({
    ...w.backup,
    runRoundNow: () => {
      started.push(w.handle.tickNow());
      return w.handle.tickNow();
    },
  });
  expect(result).toMatchObject({ ok: false, status: 409, code: OPS_REPAIR_ERROR_CODES.BACKUP_BUSY });
  expect(started).toHaveLength(1);
  expect(await started[0]).toBe("done");
});

test("backup.enabled 가 꺼져 있으면 회차를 돌리지 않고 503 BACKUP_DISABLED", async () => {
  const w = wired();
  const result = await runPreWriteBackup({ ...w.backup, enabled: false });
  expect(result).toMatchObject({ ok: false, status: 503, code: OPS_REPAIR_ERROR_CODES.BACKUP_DISABLED });
  expect((result as { message: string }).message).toContain(BACKUP_ENABLED_SETTING_KEY);
});
