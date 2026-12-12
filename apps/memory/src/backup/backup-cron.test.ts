import { describe, test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir } from "../db/wal-test-helpers.ts";
import { EventRepository } from "../db/store-internal/event-repository.ts";
import { EVENT_TYPES } from "../memory/events/event-contract.ts";
import { EventBus } from "../server-internal/event-bus.ts";
import { getBackupStatus } from "./backup-status.ts";
import {
  msUntilNextRunInZone,
  notifyBackupFailed,
  startBackupCron,
  type BackupCronHandle,
  type BackupCronOptions,
  type BackupRoundFailure,
} from "./backup-cron.ts";
import { BACKUP_HEALTH_FILE, readBackupHealth, writeBackupHealth, initialBackupHealth } from "./backup-health.ts";
import { listValidRounds, listVerifiedRounds } from "./backup-manifest.ts";
import { runBackupRound } from "./backup-runner.ts";
import { makeEnv, depsOf, TEST_ASSET_BYTES, TEST_ASSET_NAME, type BackupTestEnv } from "./backup-test-env.ts";
import { corruptAssetsReason } from "./corrupt-assets.ts";

const H = 3600_000;
describe("msUntilNextRunInZone", () => {
  test("Asia/Seoul 04:00 — 서울 12:00 에서 16시간", () => {
    const nowMs = Date.UTC(2026, 6, 3, 3, 0, 0); // 서울 2026-07-03 12:00
    expect(msUntilNextRunInZone("04:00", "Asia/Seoul", nowMs)).toBe(16 * H);
  });
  test("같은 날 미래 시각이면 당일", () => {
    const nowMs = Date.UTC(2026, 6, 3, 3, 0, 0); // 서울 12:00
    expect(msUntilNextRunInZone("13:30", "Asia/Seoul", nowMs)).toBe(1.5 * H);
  });
  test("UTC zone — 시스템 TZ 무관", () => {
    const nowMs = Date.UTC(2026, 6, 3, 10, 0, 0);
    expect(msUntilNextRunInZone("10:30", "UTC", nowMs)).toBe(0.5 * H);
  });
  test("DST 봄 전환(America/New_York, 없는 02:30) — 0 < delay <= 25h 정직 수렴", () => {
    const nowMs = Date.UTC(2026, 2, 8, 6, 0, 0); // 2026-03-08 01:00 EST, 02:00→03:00 skip 날
    const delay = msUntilNextRunInZone("02:30", "America/New_York", nowMs);
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(25 * H);
  });
  test("잘못된 cronTime 은 loud throw", () => {
    expect(() => msUntilNextRunInZone("24:00", "UTC", 0)).toThrow("invalid cronTime");
  });
});

// ── 단계 G 설계 3.4 — 회차 실행 단위(한 번에 하나, 중단, 보충, 실패 알림). 실제 SQLite·실제 일꾼·실제 파일. ──


/** 정기 예약과 구별되도록 다른 값으로 둔 보충 지연(실제 상수는 backup-constants.ts). */
const CATCH_UP_MS = 123_457;

interface CapturedTimer { fn: () => void; ms: number; cancelled: boolean }

const envs: BackupTestEnv[] = [];
const handles: BackupCronHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.stopAndAbort();
  while (envs.length > 0) {
    const e = envs.pop()!;
    e.db.close();
    cleanupTempDir(e.dir);
  }
});

function setup(overrides: Partial<BackupCronOptions> = {}) {
  const e = makeEnv();
  envs.push(e);
  const timers: CapturedTimer[] = [];
  const failures: BackupRoundFailure[] = [];
  const options: BackupCronOptions = {
    cronTime: "04:00",
    zone: "Asia/Seoul",
    enabled: () => true,
    runDeps: () => depsOf(e),
    retentionDays: 7,
    minKeepCount: 3,
    onRoundFailed: (f) => failures.push(f),
    catchUp: { delayMs: CATCH_UP_MS },
    setTimeout: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (h) => {
      (h as CapturedTimer).cancelled = true;
    },
    ...overrides,
  };
  return { e, timers, failures, options };
}

function start(options: BackupCronOptions): BackupCronHandle {
  const handle = startBackupCron(options);
  handles.push(handle);
  return handle;
}

function roundDirs(backupDir: string): string[] {
  return existsSync(backupDir) ? readdirSync(backupDir).filter((n) => n.startsWith("round-")) : [];
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await Bun.sleep(25);
  }
  throw new Error(`기다린 조건이 10초 안에 오지 않았다: ${label}`);
}

describe("startBackupCron — 한 번에 하나", () => {
  test("겹침 — 회차가 도는 중 tickNow 는 skipped, 앞 회차 폴더는 남아 완성된다", async () => {
    const { e, failures, options } = setup();
    const handle = start(options);
    const first = handle.tickNow();
    const second = await handle.tickNow();
    expect(second).toBe("skipped-busy");
    expect(await first).toBe("done");
    const verified = listVerifiedRounds(e.backupDir);
    expect(verified).toHaveLength(1);
    expect(roundDirs(e.backupDir)).toHaveLength(1);
    const health = readBackupHealth(e.backupDir);
    expect(health.lastSkipped?.reason).toBe("previous-round-running");
    expect(health.consecutiveFailures).toBe(0);
    expect(failures).toEqual([]);
  });

  test("보충과 정기 겹침 — 보충이 도는 중 정기 시각이 오면 회차 1개, 폴더 삭제 없음", async () => {
    const { e, timers, failures, options } = setup();
    start(options);
    const catchUp = timers.filter((t) => t.ms === CATCH_UP_MS);
    const regular = timers.filter((t) => t.ms !== CATCH_UP_MS);
    expect(catchUp).toHaveLength(1);
    expect(regular).toHaveLength(1);
    catchUp[0]!.fn();
    regular[0]!.fn();
    await waitFor(() => listVerifiedRounds(e.backupDir).length === 1, "보충 회차 완료");
    // 정기 쪽은 건너뛰고 다음 예약을 다시 건다.
    await waitFor(() => timers.filter((t) => t.ms !== CATCH_UP_MS).length === 2, "정기 재예약");
    expect(listValidRounds(e.backupDir)).toHaveLength(1);
    expect(roundDirs(e.backupDir)).toHaveLength(1);
    expect(readBackupHealth(e.backupDir).lastSkipped?.reason).toBe("previous-round-running");
    expect(failures).toEqual([]);
  });
});

describe("startBackupCron — 건너뛴 이유", () => {
  test("backup.enabled 가 꺼져 있으면 skipped-disabled 이고 회차·건강 기록을 만들지 않는다. 다시 켜면(살아 있는 값) 돈다", async () => {
    let enabled = false;
    const { e, failures, options } = setup({ enabled: () => enabled });
    const handle = start(options);
    expect(await handle.tickNow()).toBe("skipped-disabled");
    expect(roundDirs(e.backupDir)).toEqual([]);
    expect(existsSync(join(e.backupDir, BACKUP_HEALTH_FILE))).toBe(false);
    enabled = true;
    expect(await handle.tickNow()).toBe("done");
    expect(failures).toEqual([]);
  });

  test("stop 뒤에는 꺼짐 여부와 상관없이 skipped-stopped 다(종료 중이 먼저)", async () => {
    const { options } = setup({ enabled: () => false });
    const handle = start(options);
    handle.stop();
    expect(await handle.tickNow()).toBe("skipped-stopped");
  });
});

describe("startBackupCron — 종료 중단", () => {
  test("도는 중 stopAndAbort → aborted, consecutiveFailures 그대로, onRoundFailed 0회, lastAbortedAt 있음", async () => {
    const { e, failures, options } = setup();
    writeBackupHealth(e.backupDir, { ...initialBackupHealth(), consecutiveFailures: 2 });
    const handle = startBackupCron(options);
    const running = handle.tickNow();
    await handle.stopAndAbort();
    expect(await running).toBe("aborted");
    const health = readBackupHealth(e.backupDir);
    expect(health.consecutiveFailures).toBe(2);
    expect(health.lastAbortedAt).not.toBeNull();
    expect(health.lastFailure).toBeNull();
    expect(failures).toEqual([]);
    expect(roundDirs(e.backupDir)).toEqual([]);
    // 멈춘 뒤에는 새 회차를 돌리지 않는다 — 종료 중이라 건너뛴 것으로 가려 돌려준다.
    expect(await handle.tickNow()).toBe("skipped-stopped");
  });
});

describe("startBackupCron — 놓친 회차 보충", () => {
  test("검증 회차가 없으면(직전 예정보다 오래됨) delayMs 예약이 1회 생긴다", () => {
    const { timers, options } = setup();
    start(options);
    expect(timers.filter((t) => t.ms === CATCH_UP_MS)).toHaveLength(1);
  });

  test("최신 검증 회차가 직전 예정 시각 뒤면 보충 예약이 없다", async () => {
    const { e, timers, options } = setup();
    await runBackupRound(depsOf(e), new AbortController().signal);
    start(options);
    expect(timers.filter((t) => t.ms === CATCH_UP_MS)).toHaveLength(0);
  });

  test("꺼져 있으면 보충 예약이 없다", () => {
    const { timers, options } = setup({ enabled: () => false });
    start(options);
    expect(timers.filter((t) => t.ms === CATCH_UP_MS)).toHaveLength(0);
  });

  test("stop 은 보충 예약도 지운다", () => {
    const { timers, options } = setup();
    const handle = start(options);
    handle.stop();
    expect(timers.every((t) => t.cancelled)).toBe(true);
  });
});

describe("startBackupCron — 실패 알림", () => {
  test("원본 DB 파일이 없으면 onRoundFailed 1회, reason 에 절대 경로 없음, 건강 기록에 실패가 쌓인다", async () => {
    const { e, failures, options } = setup();
    const missing = join(e.dir, "no-such-dir", "missing.sqlite");
    const handle = start({ ...options, runDeps: () => ({ ...depsOf(e), dbPath: missing }) });
    expect(await handle.tickNow()).toBe("failed");
    expect(failures).toHaveLength(1);
    const f = failures[0]!;
    expect(f.consecutiveFailures).toBe(1);
    expect(f.stage).not.toBe("unknown");
    expect(f.reason.length).toBeGreaterThan(0);
    expect(f.reason).not.toContain(e.dir);
    expect(f.reason).not.toContain(e.dir.replaceAll("\\", "/"));
    // 바깥 이유 = 우리 오류의 바깥용 문장 + 오류 코드 + 파일 이름(일꾼 경계를 넘어 이어짐, 판정 R105).
    expect(f.reason).toBe("원본 DB 를 읽기 전용으로 열 수 없다 (코드 SQLITE_CANTOPEN, 파일 missing.sqlite)");
    // 대시보드 상태 줄(lastResult)에도 같은 이유와 멈춘 단계가 실린다.
    expect(getBackupStatus().lastResult).toMatchObject({ ok: false, error: f.reason, stage: f.stage });
    const health = readBackupHealth(e.backupDir);
    expect(health.consecutiveFailures).toBe(1);
    expect(health.lastFailure).toEqual({ at: f.at, reason: f.reason, stage: f.stage });
    expect(health.lastAttemptAt).not.toBeNull();
    expect(roundDirs(e.backupDir)).toEqual([]);
  });

  test("운영 배선(notifyBackupFailed) — 실패 회차가 실제 이벤트 버스에 backup_failed 를 적재하고 payload 가 실패 알림과 같다", async () => {
    const { e, options } = setup();
    const bus = new EventBus(new EventRepository(e.db));
    const missing = join(e.dir, "no-such-dir", "missing.sqlite");
    const handle = start({
      ...options,
      runDeps: () => ({ ...depsOf(e), dbPath: missing }),
      onRoundFailed: notifyBackupFailed(bus),
    });
    expect(await handle.tickNow()).toBe("failed");
    const events = new EventRepository(e.db).listSince(0).filter((ev) => ev.type === EVENT_TYPES.BACKUP_FAILED);
    expect(events).toHaveLength(1);
    const health = readBackupHealth(e.backupDir);
    expect(events[0]!.payload).toEqual({
      at: health.lastFailure!.at,
      reason: health.lastFailure!.reason,
      stage: health.lastFailure!.stage,
      consecutiveFailures: 1,
    });
    expect(JSON.stringify(events[0]!.payload)).not.toContain(e.dir.replace(/\\/g, "\\\\"));
  });
});

describe("startBackupCron — 상한 첨부가 빠진 회차(판정 R113 Jx5-2)", () => {
  test("DB 회차는 done 으로 남고, 빠진 첨부 이름을 실은 backup_failed(단계 assets)·건강 기록·상태 경고가 남는다", async () => {
    const { e, options } = setup();
    writeFileSync(join(e.assetDir, "content", TEST_ASSET_NAME), "z".repeat(TEST_ASSET_BYTES.length));
    const bus = new EventBus(new EventRepository(e.db));
    const handle = start({ ...options, onRoundFailed: notifyBackupFailed(bus) });
    expect(await handle.tickNow()).toBe("done");
    // DB 스냅샷 회차는 검증 완료로 남는다(실행 전 백업이 이 회차를 쓸 수 있다).
    expect(listVerifiedRounds(e.backupDir)).toHaveLength(1);
    const events = new EventRepository(e.db).listSince(0).filter((ev) => ev.type === EVENT_TYPES.BACKUP_FAILED);
    expect(events).toHaveLength(1);
    const payload = events[0]!.payload as unknown as BackupRoundFailure;
    expect(payload.stage).toBe("assets");
    expect(payload.consecutiveFailures).toBe(1);
    expect(payload.reason).toBe(corruptAssetsReason([TEST_ASSET_NAME]));
    expect(payload.reason).toContain(TEST_ASSET_NAME);
    expect(payload.reason).not.toContain(e.dir);
    const health = readBackupHealth(e.backupDir);
    expect(health.consecutiveFailures).toBe(1);
    expect(health.lastFailure).toEqual({ at: payload.at, reason: payload.reason, stage: "assets" });
    // 상태 줄: 회차는 성공이지만 경고를 함께 싣는다(조용한 성공 금지).
    expect(getBackupStatus().lastResult).toMatchObject({ ok: true, warning: payload.reason });

    // 첨부가 고쳐지면 다음 회차는 경고 없이 성공하고 연속 수가 0 으로 돌아간다.
    writeFileSync(join(e.assetDir, "content", TEST_ASSET_NAME), TEST_ASSET_BYTES);
    await Bun.sleep(1100); // 회차 폴더 이름은 초 단위다.
    expect(await handle.tickNow()).toBe("done");
    expect(readBackupHealth(e.backupDir).consecutiveFailures).toBe(0);
    expect(getBackupStatus().lastResult?.warning).toBeUndefined();
    expect(new EventRepository(e.db).listSince(0).filter((ev) => ev.type === EVENT_TYPES.BACKUP_FAILED)).toHaveLength(1);
  });
});

describe("startBackupCron — 상태로 나가는 건강 기록 오류", () => {
  test("깨진 건강 기록 파일(내용에 경로가 든 JSON 조각)을 덮어쓰지 않고, 상태 글에는 원문·경로 없이 지은 이유만 싣는다", async () => {
    const { e, options } = setup();
    mkdirSync(e.backupDir, { recursive: true });
    const broken = `{"note": "${e.dir.replaceAll("\\", "/")}/secret", broken`;
    writeFileSync(join(e.backupDir, BACKUP_HEALTH_FILE), broken);
    const handle = start(options);
    expect(await handle.tickNow()).toBe("done");
    const message = getBackupStatus().healthWriteError;
    expect(message).toBe(
      `백업 건강 기록을 읽지 못해 덮어쓰지 않았다(${BACKUP_HEALTH_FILE} 가 JSON 이 아니다) — 파일을 고치거나 지우면 다음 기록부터 다시 쓴다`,
    );
    expect(readFileSync(join(e.backupDir, BACKUP_HEALTH_FILE), "utf-8")).toBe(broken);
  });
});

describe("startBackupCron — 배선 예외가 종료를 깨지 않는다", () => {
  test("건너뛰기 경로에서 runDeps 가 던져도 tickNow 는 skipped-busy 를 돌려주고, 앞 회차는 그대로 끝난다", async () => {
    const { e, failures, options } = setup();
    let depsBroken = false;
    const handle = start({
      ...options,
      runDeps: () => {
        if (depsBroken) throw new Error("설정 다시 읽기 실패(시험)");
        return depsOf(e);
      },
    });
    const first = handle.tickNow();
    depsBroken = true;
    expect(await handle.tickNow()).toBe("skipped-busy");
    // 건너뛰기 기록을 쓸 백업 폴더를 몰라 쓰지 못한 사실이 상태에 드러난다(앞 회차가 끝나 다음 기록을 쓰기 전까지).
    // 상태로 나가는 글이라 오류 원문 대신 알려진 재료로 지은 이유만 싣는다(원문은 서버 로그에, 판정 R105).
    expect(getBackupStatus().healthWriteError).toBe("건너뛰기 기록을 쓰지 못했다 — 회차 입력을 만들 수 없다: 예상 밖 오류(Error)");
    expect(await first).toBe("done");
    expect(failures).toEqual([]);
  });

  test("도는 회차의 실패 알림 배선이 던져도 stopAndAbort 는 정상으로 끝난다(종료 순서가 끊기지 않음)", async () => {
    const { e, options } = setup();
    // 백업 폴더 자리를 파일이 막아 반쪽 회차 청소부터 실패하게 한다.
    // (시작 때의 보충 판단은 평소 백업 폴더로 하고, 회차부터 막힌 폴더를 쓴다.)
    const blocked = join(e.dir, "blocked-backups");
    writeFileSync(blocked, "not-a-dir");
    let backupDir = e.backupDir;
    const handle = startBackupCron({
      ...options,
      runDeps: () => ({ ...depsOf(e), backupDir }),
      onRoundFailed: () => {
        throw new Error("알림 배선 실패(시험)");
      },
    });
    backupDir = blocked;
    // 회차를 시작한 쪽은 예외를 그대로 받는다(받는 처리를 바로 붙여 처리 안 된 거부로 남지 않게).
    const running = handle.tickNow().then(
      (outcome) => ({ outcome, error: null as unknown }),
      (error: unknown) => ({ outcome: null, error }),
    );
    await expect(handle.stopAndAbort()).resolves.toBeUndefined();
    const result = await running;
    expect(result.outcome).toBeNull();
    expect((result.error as Error).message).toBe("알림 배선 실패(시험)");
  });
});
