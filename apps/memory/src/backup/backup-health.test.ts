/**
 * backup-health 시험 — 건강 기록 파일(실제 파일 시스템), 직전 예정 시각(단계 G 설계 3.4). 바깥 실패 이유는 public-reason.test.ts.
 * 누적·초기화는 실제 cron(startBackupCron)과 실제 일꾼 회차로 확인한다. 가짜 구현체 없음.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeWalTempDir } from "../db/wal-test-helpers.ts";
import { startBackupCron, type BackupCronHandle, type BackupRoundFailure } from "./backup-cron.ts";
import {
  BACKUP_HEALTH_FILE,
  BackupHealthReadError,
  initialBackupHealth,
  previousScheduledRunMs,
  readBackupHealth,
  writeBackupHealth,
} from "./backup-health.ts";
import { makeEnv, depsOf, type BackupTestEnv } from "./backup-test-env.ts";

const dirs: string[] = [];
const envs: BackupTestEnv[] = [];
const handles: BackupCronHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.stopAndAbort();
  while (envs.length > 0) {
    const e = envs.pop()!;
    e.db.close();
    cleanupTempDir(e.dir);
  }
  while (dirs.length > 0) cleanupTempDir(dirs.pop()!);
});

function tempDir(): string {
  const { dir } = makeWalTempDir("bara-health-");
  dirs.push(dir);
  return dir;
}

describe("readBackupHealth / writeBackupHealth", () => {
  test("파일이 없으면 처음 상태", () => {
    expect(readBackupHealth(join(tempDir(), "backups"))).toEqual(initialBackupHealth());
  });

  test("쓴 기록을 그대로 읽고, 임시 파일이 남지 않으며, 백업 폴더가 없으면 만든다", () => {
    const backupDir = join(tempDir(), "backups");
    const record = {
      ...initialBackupHealth(),
      lastAttemptAt: "2026-12-11T00:00:00.000Z",
      lastFailure: { at: "2026-12-11T00:00:01.000Z", reason: "disk full", stage: "vacuum" },
      consecutiveFailures: 4,
      lastSkipped: { at: "2026-12-11T00:00:02.000Z", reason: "previous-round-running" as const },
    };
    writeBackupHealth(backupDir, record);
    expect(readBackupHealth(backupDir)).toEqual(record);
    writeBackupHealth(backupDir, { ...record, consecutiveFailures: 0 });
    expect(readBackupHealth(backupDir).consecutiveFailures).toBe(0);
    expect(readdirSync(backupDir)).toEqual([BACKUP_HEALTH_FILE]);
  });

  test("깨진 파일(JSON 아님) → BackupHealthReadError", () => {
    const backupDir = join(tempDir(), "backups");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, BACKUP_HEALTH_FILE), "{ not json");
    expect(() => readBackupHealth(backupDir)).toThrow(BackupHealthReadError);
  });

  test("모양이 다른 파일(판 번호·칸 형식) → BackupHealthReadError", () => {
    const backupDir = join(tempDir(), "backups");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, BACKUP_HEALTH_FILE), JSON.stringify({ ...initialBackupHealth(), version: 2 }));
    expect(() => readBackupHealth(backupDir)).toThrow(BackupHealthReadError);
    writeFileSync(join(backupDir, BACKUP_HEALTH_FILE), JSON.stringify({ ...initialBackupHealth(), consecutiveFailures: -1 }));
    expect(() => readBackupHealth(backupDir)).toThrow(BackupHealthReadError);
  });

  test("쓰기 실패 → 던진다(백업 폴더 자리를 파일이 막음)", () => {
    const blocked = join(tempDir(), "blocked");
    writeFileSync(blocked, "not-a-dir");
    expect(() => writeBackupHealth(blocked, initialBackupHealth())).toThrow();
  });
});

describe("건강 기록 누적·초기화 — 실제 cron 회차", () => {
  test("실패 두 번 → 2, 성공 → 0 이고 lastFailure 는 남는다", async () => {
    const e = makeEnv();
    envs.push(e);
    const failures: BackupRoundFailure[] = [];
    let dbPath = join(e.dir, "missing.sqlite");
    const handle = startBackupCron({
      cronTime: "04:00",
      zone: "Asia/Seoul",
      enabled: () => true,
      runDeps: () => ({ ...depsOf(e), dbPath }),
      retentionDays: 7,
      minKeepCount: 3,
      onRoundFailed: (f) => failures.push(f),
      catchUp: { delayMs: 1 },
      // 타이머는 잡아 두기만 하고 쏘지 않는다 — 회차는 tickNow 로만 돈다.
      setTimeout: () => ({}),
      clearTimeout: () => {},
    });
    handles.push(handle);
    expect(await handle.tickNow()).toBe("failed");
    expect(await handle.tickNow()).toBe("failed");
    expect(readBackupHealth(e.backupDir).consecutiveFailures).toBe(2);
    expect(failures.map((f) => f.consecutiveFailures)).toEqual([1, 2]);
    dbPath = e.file;
    expect(await handle.tickNow()).toBe("done");
    const health = readBackupHealth(e.backupDir);
    expect(health.consecutiveFailures).toBe(0);
    expect(health.lastFailure).toEqual({ at: failures[1]!.at, reason: failures[1]!.reason, stage: failures[1]!.stage });
    expect(failures).toHaveLength(2);
    expect(existsSync(e.backupDir)).toBe(true);
  });
});

describe("previousScheduledRunMs", () => {
  const H = 3600_000;
  test("서울 12:00 이면 같은 날 04:00", () => {
    const nowMs = Date.UTC(2026, 6, 3, 3, 0, 0); // 서울 2026-07-03 12:00
    expect(previousScheduledRunMs("04:00", "Asia/Seoul", nowMs)).toBe(nowMs - 8 * H);
  });
  test("서울 03:00 이면 전날 04:00", () => {
    const nowMs = Date.UTC(2026, 6, 2, 18, 0, 0); // 서울 2026-07-03 03:00
    expect(previousScheduledRunMs("04:00", "Asia/Seoul", nowMs)).toBe(nowMs - 23 * H);
  });
  test("예정 시각과 정확히 같으면 그 시각", () => {
    const nowMs = Date.UTC(2026, 6, 2, 19, 0, 0); // 서울 2026-07-03 04:00
    expect(previousScheduledRunMs("04:00", "Asia/Seoul", nowMs)).toBe(nowMs);
  });
  test("DST 가을 전환 다음 날(America/New_York) — 지금 이전이고 25시간 안", () => {
    const nowMs = Date.UTC(2026, 10, 2, 12, 0, 0); // 2026-11-02 07:00 EST (전날 25시간)
    const prev = previousScheduledRunMs("02:30", "America/New_York", nowMs);
    expect(prev).toBeLessThanOrEqual(nowMs);
    expect(nowMs - prev).toBeLessThan(25 * H);
  });
  test("잘못된 cronTime 은 loud throw", () => {
    expect(() => previousScheduledRunMs("24:00", "UTC", 0)).toThrow("invalid cronTime");
  });
});
