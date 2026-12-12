/**
 * 백업 cron — 매일 정해진 시각(settings.time.zone 벽시계 기준)에 백업 한 회차를
 * 실행하는 setTimeout 단일 timer 재예약 흐름. (spec D1-b, P4 T3, 단계 G 설계 3장)
 *
 * trash cron(trash-manager.ts startTrashCron)의 stopped/pendingTimer/scheduleNext
 * 골격을 따르되, 다음 가동 시각 계산이 다르다: 백업 시각은 settings.time.zone 의 벽시계로
 * 해석한다(`msUntilNextRunInZone`, backup-health.ts 에 있고 여기서 다시 내보낸다).
 *
 * 한 회차 = cleanupIncompleteRounds(반쪽 회차 청소) → runBackupRound(한 회차, 중단 신호 하나)
 * → applyRetention(보존 정리). 회차 실행 단위 규칙:
 *   - 한 번에 하나: `runOnce` 안의 진행 중 표시 하나를 정기·보충·`tickNow` 가 함께 쓴다. 이미 돌면 뒤 회차는
 *     건너뛰고(`skipped-busy`) 건강 기록 `lastSkipped` + 로그. 꺼짐(`skipped-disabled`)·종료 중(`skipped-stopped`)도
 *     이유를 가려 돌려준다(기록은 남기지 않는다). 그래서 뒤 회차의 반쪽 회차 청소가 앞 회차 폴더를
 *     지우는 일이 없다.
 *   - 종료로 끊긴 회차(`SnapshotJobAborted`)는 실패가 아니다: `lastAbortedAt` 만 남기고 연속 실패 수·
 *     `onRoundFailed` 는 건드리지 않는다. 다음 시작의 놓친 회차 보충이 다시 돈다.
 *   - 실패: 건강 기록 `lastAttemptAt`·`lastFailure`·`consecutiveFailures+1` → `onRoundFailed`.
 *   - 성공: `consecutiveFailures=0`, `lastFailure` 는 남긴다. "마지막 성공"은 디스크의 최신 검증 회차가 단일 출처.
 *   - 상한 첨부를 빼고 끝난 회차: 결과는 `done`(DB 회차는 남음)이지만 단계 assets 실패로 기록·알린다(reportCorruptAssets).
 *   - 놓친 회차 보충: 시작 때 켜져 있고 최신 검증 회차가 직전 예정 시각보다 오래면 `catchUp.delayMs` 뒤 한 번.
 */
import { EVENT_TYPES } from "../memory/events/event-contract.ts";
import { listVerifiedRounds } from "./backup-manifest.ts";
import {
  applyRetention,
  BackupError,
  cleanupIncompleteRounds,
  runBackupRound,
  type BackupRunDeps,
} from "./backup-runner.ts";
import {
  initialBackupHealth,
  msUntilNextRunInZone,
  previousScheduledRunMs,
  readBackupHealth,
  writeBackupHealth,
  type BackupHealthRecord,
} from "./backup-health.ts";
import {
  recordBackupFailure,
  recordBackupSuccess,
  recordHealthWriteError,
  recordNextRunAt,
} from "./backup-status.ts";
import { SnapshotJobAborted } from "./backup-verify.ts";
import { CORRUPT_ASSETS_STAGE, corruptAssetsOf, corruptAssetsReason } from "./corrupt-assets.ts";
import { publicBackupReason } from "./public-reason.ts";

export { msUntilNextRunInZone };

/**
 * 회차를 돌리지 않고 건너뛴 이유. 실행 전 백업(server-internal/pre-write-backup.ts)이 이유마다 다른 코드·문구로 알린다.
 * skipped-disabled = 설정 backup.enabled 가 꺼짐, skipped-stopped = 서버 종료 중(스케줄러를 멈춤),
 * skipped-busy = 앞 회차가 아직 도는 중.
 */
export type BackupSkippedOutcome = "skipped-disabled" | "skipped-stopped" | "skipped-busy";

/** 회차 하나의 결과. `tickNow` 가 돌려준다. */
export type BackupRunOutcome = "done" | "failed" | "aborted" | BackupSkippedOutcome;

/** 실패 알림 내용 — `backup_failed` 이벤트 payload 와 같은 모양. reason 은 `publicBackupReason` 이 지은 글(오류 원문 없음). */
export interface BackupRoundFailure {
  at: string;
  reason: string;
  stage: string;
  consecutiveFailures: number;
}

/** `backup_failed` 를 내는 쪽(서버의 이벤트 버스). backup/ 이 server-internal 을 가져오지 않도록 모양만 받는다. */
export interface BackupFailedEmitter {
  emit(type: string, payload: Record<string, unknown>): unknown;
}

/**
 * 운영 배선: 회차 실패 알림을 `backup_failed` 이벤트로 낸다(index.ts 의 onRoundFailed). payload 는 실패 알림 그대로
 * (event-contract.ts BACKUP_FAILED 설명과 같은 모양). 적재 실패는 그대로 던진다.
 */
export function notifyBackupFailed(bus: BackupFailedEmitter): (f: BackupRoundFailure) => void {
  return (failure) => {
    bus.emit(EVENT_TYPES.BACKUP_FAILED, { ...failure });
  };
}

export interface BackupCronOptions {
  /** "HH:MM" — zone 벽시계 기준. */
  cronTime: string;
  /** settings.time.zone — 이 zone 의 벽시계로 cronTime 을 해석한다. */
  zone: string;
  /** trash cron 관례 — live getter(살아 있는 설정 backup.enabled). false 면 그 사이클은 skipped-disabled 로 건너뛰고 재예약. */
  enabled: () => boolean;
  /** 사이클마다 조립 — settings 재로딩 후 값이 다음 사이클에 반영되는 live 조립. */
  runDeps: () => BackupRunDeps;
  retentionDays: number;
  /** 검증 회차를 새것부터 이 개수만큼은 나이와 상관없이 남긴다(설정 backup.minKeepCount). */
  minKeepCount: number;
  /** 회차가 실패할 때마다 한 번(종료로 끊긴 회차·건너뛴 회차는 부르지 않음). index.ts 가 `backup_failed` 를 낸다. */
  onRoundFailed: (f: BackupRoundFailure) => void;
  /** 놓친 회차 보충 — 시작 뒤 이만큼 기다렸다가 한 번(`BACKUP_CATCHUP_DELAY_MS`). */
  catchUp: { delayMs: number };
  /** 현재 시각(ms) 제공자. 미주입 시 Date.now. */
  now?: () => number;
  /** setTimeout 대체(테스트 시계 주입용). */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  /** clearTimeout 대체. setTimeout 과 짝. */
  clearTimeout?: (handle: unknown) => void;
}

export interface BackupCronHandle {
  /** 수동 가동 — cron 주기 무시 + 즉시 한 회차. 꺼져 있으면 `skipped-disabled`, 멈췄으면 `skipped-stopped`, 앞 회차가 돌고 있으면 `skipped-busy`. */
  tickNow(): Promise<BackupRunOutcome>;
  /** 진행 중 timer 정리 + 신규 가동 차단 + nextRunAt null. 진행 중 회차는 기다리지 않는다. */
  stop(): void;
  /** timer 를 지우고, 진행 중 회차에 중단을 보내고, 그 회차가 끝날 때까지 기다린다(서버 종료가 부른다). */
  stopAndAbort(): Promise<void>;
}

/**
 * 백업 cron 가동. 잘못된 cronTime 은 첫 scheduleNext 의 msUntilNextRunInZone 이
 * 즉시 throw 해 부팅에서 멈춘다(silent fallback 금지).
 */
export function startBackupCron(options: BackupCronOptions): BackupCronHandle {
  const now = options.now ?? (() => Date.now());
  const schedule = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel =
    options.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let stopped = false;
  let pendingTimer: unknown | null = null;
  let catchUpTimer: unknown | null = null;
  /** 진행 중 회차 — 정기·보충·tickNow 가 함께 쓰는 단 하나의 표시. */
  let current: { controller: AbortController; done: Promise<BackupRunOutcome> } | null = null;

  const isoNow = () => new Date(now()).toISOString();

  /**
   * 건강 기록을 읽고 바꿔 쓴다. 읽기가 실패하면(깨진 파일) 덮어쓰지 않는다 — 원래 파일을 증거로 남기고
   * 이번 가동 중 메모리 기록(`memoryHealth`)에서 이어 센다. 쓰기 실패는 회차 결과를 바꾸지 않고 로그와
   * 상태의 `healthWriteError` 로 드러낸다. 돌려주는 값 = 바꾼 기록.
   */
  let memoryHealth: BackupHealthRecord = initialBackupHealth();
  function updateHealth(backupDir: string, change: (h: BackupHealthRecord) => BackupHealthRecord): BackupHealthRecord {
    let base: BackupHealthRecord;
    let readError: unknown = null;
    try {
      base = readBackupHealth(backupDir);
    } catch (e) {
      readError = e;
      base = memoryHealth;
    }
    const next = change(base);
    memoryHealth = next;
    // 상태(`/backup/status`·doctor)로 나가는 글은 바깥 이유로 짓고, 원문은 서버 로그에만 남긴다(설계 0장 원칙 5).
    if (readError !== null) {
      const tail = "— 파일을 고치거나 지우면 다음 기록부터 다시 쓴다";
      console.error(`[backup-cron] 백업 건강 기록을 읽지 못해 덮어쓰지 않았다 ${tail}:`, readError);
      recordHealthWriteError(`백업 건강 기록을 읽지 못해 덮어쓰지 않았다(${publicBackupReason(readError).reason}) ${tail}`);
      return next;
    }
    try {
      writeBackupHealth(backupDir, next);
      recordHealthWriteError(null);
    } catch (e) {
      console.error("[backup-cron] 백업 건강 기록을 쓰지 못했다:", e);
      recordHealthWriteError(`백업 건강 기록을 쓰지 못했다: ${publicBackupReason(e).reason}`);
    }
    return next;
  }

  /** 실패 하나를 기록하고 알린다. 서버 로그에는 원문 전체(절대 경로 포함), 바깥으로는 알려진 재료로 지은 이유만. */
  function reportFailure(trigger: string, backupDir: string | null, at: string, e: unknown): BackupRunOutcome {
    console.error(`[backup-cron] 회차 실패(${trigger}):`, e);
    const failedAt = isoNow();
    const { reason, stage } = publicBackupReason(e);
    recordBackupFailure(failedAt, reason, stage);
    const change = (h: BackupHealthRecord): BackupHealthRecord => ({
      ...h,
      lastAttemptAt: at,
      lastFailure: { at: failedAt, reason, stage },
      consecutiveFailures: h.consecutiveFailures + 1,
    });
    let next: BackupHealthRecord;
    if (backupDir === null) {
      // 회차 입력(백업 폴더)을 만들지 못해 기록 파일 자리를 모른다 — 이번 가동 중 메모리 기록에서 센다.
      next = change(memoryHealth);
      memoryHealth = next;
      recordHealthWriteError("회차 입력을 만들지 못해 백업 폴더를 알 수 없어 건강 기록을 쓰지 못했다");
    } else {
      next = updateHealth(backupDir, change);
    }
    options.onRoundFailed({ at: failedAt, reason, stage, consecutiveFailures: next.consecutiveFailures });
    return "failed";
  }

  /**
   * 상한 첨부를 빼고 끝난 회차(판정 R113 Jx5-2). DB 스냅샷 회차는 검증 완료로 남아 결과는 `done` 이다(실행 전 백업이 이
   * 회차를 쓸 수 있다). 다만 사본이 다 담기지 않았으므로 실패처럼 알린다: 건강 기록에 단계 assets 실패와 연속 수 +1,
   * `onRoundFailed`(backup_failed 이벤트), 상태 줄의 경고. 첨부가 고쳐진 뒤의 회차가 성공하면 연속 수는 0 으로 돌아간다.
   */
  function reportCorruptAssets(trigger: string, backupDir: string, at: string, roundDir: string, corrupt: string[]): BackupRunOutcome {
    const failedAt = isoNow();
    const reason = corruptAssetsReason(corrupt);
    console.error(`[backup-cron] 회차 완료(${trigger}) — 상한 첨부 ${corrupt.length}개를 사본에서 뺐다: ${roundDir} (${corrupt.join(", ")})`);
    recordBackupSuccess(failedAt, roundDir, reason);
    const next = updateHealth(backupDir, (h) => ({
      ...h,
      lastAttemptAt: at,
      lastFailure: { at: failedAt, reason, stage: CORRUPT_ASSETS_STAGE },
      consecutiveFailures: h.consecutiveFailures + 1,
    }));
    options.onRoundFailed({ at: failedAt, reason, stage: CORRUPT_ASSETS_STAGE, consecutiveFailures: next.consecutiveFailures });
    return "done";
  }

  async function execute(trigger: string, signal: AbortSignal): Promise<BackupRunOutcome> {
    const at = isoNow();
    let deps: BackupRunDeps;
    try {
      deps = options.runDeps();
    } catch (e) {
      return reportFailure(trigger, null, at, new BackupError("setup", `회차 입력을 만들 수 없다: ${(e as Error).message}`, {
        publicMessage: "회차 입력을 만들 수 없다", cause: e,
      }));
    }
    // 상한 첨부를 빼고 끝난 회차 — 알림은 회차 try 밖에서 낸다(알림 배선이 던진 예외를 회차 실패로 다시 세지 않게).
    let corruptRound: { roundDir: string; corrupt: string[] };
    try {
      try {
        cleanupIncompleteRounds(deps.backupDir);
      } catch (e) {
        throw new BackupError("cleanup", `반쪽 회차 청소 실패: ${(e as Error).message}`, { publicMessage: "반쪽 회차 청소 실패", cause: e });
      }
      const { roundDir, manifest } = await runBackupRound(deps, signal);
      try {
        const { removed } = applyRetention(deps.backupDir, options.retentionDays, options.minKeepCount, now());
        if (removed.length > 0) console.log(`[backup-cron] 보존 정리 ${removed.length}개: ${removed.join(", ")}`);
      } catch (e) {
        throw e instanceof BackupError
          ? e
          : new BackupError("retention", `보존 정리 실패: ${(e as Error).message}`, { publicMessage: "보존 정리 실패", cause: e });
      }
      const corrupt = corruptAssetsOf(manifest);
      if (corrupt.length === 0) {
        recordBackupSuccess(isoNow(), roundDir);
        updateHealth(deps.backupDir, (h) => ({ ...h, lastAttemptAt: at, consecutiveFailures: 0 }));
        console.log(`[backup-cron] 회차 완료(${trigger}): ${roundDir}`);
        return "done";
      }
      corruptRound = { roundDir, corrupt };
    } catch (e) {
      if (e instanceof SnapshotJobAborted) {
        // 종료로 끊긴 회차 — 실패로 세지 않는다. 다음 시작의 보충이 다시 돈다.
        console.warn(`[backup-cron] 회차 중단(${trigger}): ${e.message}`);
        updateHealth(deps.backupDir, (h) => ({ ...h, lastAbortedAt: isoNow() }));
        return "aborted";
      }
      return reportFailure(trigger, deps.backupDir, at, e);
    }
    return reportCorruptAssets(trigger, deps.backupDir, at, corruptRound.roundDir, corruptRound.corrupt);
  }

  /** 진행 중 표시를 보고 회차 하나를 돌린다. 정기·보충·tickNow 의 유일한 입구. */
  async function runOnce(trigger: string): Promise<BackupRunOutcome> {
    // 종료 중이 먼저다 — 멈춘 스케줄러는 설정이 켜져 있어도 새 회차를 돌리지 않는다.
    if (stopped) return "skipped-stopped";
    if (!options.enabled()) return "skipped-disabled";
    if (current !== null) {
      console.warn(`[backup-cron] 앞 회차가 아직 돌고 있어 ${trigger} 회차를 건너뛴다`);
      const skipped = (h: BackupHealthRecord): BackupHealthRecord => ({
        ...h,
        lastSkipped: { at: isoNow(), reason: "previous-round-running" },
      });
      let backupDir: string;
      try {
        backupDir = options.runDeps().backupDir;
      } catch (e) {
        // 건너뛰기 기록을 쓸 백업 폴더를 모른다 — 건강 기록 쓰기 실패로 드러내고(로그·상태), 건너뛰기 결과는
        // 그대로 돌려준다. 앞 회차와 종료 순서(stopAndAbort)는 이 실패와 상관없이 이어진다.
        const message = "건너뛰기 기록을 쓰지 못했다 — 회차 입력을 만들 수 없다";
        console.error(`[backup-cron] ${message}:`, e);
        recordHealthWriteError(`${message}: ${publicBackupReason(e).reason}`);
        memoryHealth = skipped(memoryHealth);
        return "skipped-busy";
      }
      updateHealth(backupDir, skipped);
      return "skipped-busy";
    }
    const controller = new AbortController();
    const done = execute(trigger, controller.signal);
    current = { controller, done };
    try {
      return await done;
    } finally {
      current = null;
    }
  }

  function scheduleNext(): void {
    if (stopped) return;
    const delay = msUntilNextRunInZone(options.cronTime, options.zone, now());
    recordNextRunAt(new Date(now() + delay).toISOString());
    pendingTimer = schedule(() => {
      pendingTimer = null;
      // 가동 → 끝나면 다음 시각으로 재예약. 회차 실패는 runOnce 가 결과로 돌려준다. 그 밖의 예외(실패 알림
      // 배선이 던짐 등)는 로그에 남기고 다음 예약은 그대로 잇는다 — 하루 한 번 백업 흐름이 끊기지 않게.
      void runOnce("정기")
        .catch((e: unknown) => console.error("[backup-cron] 정기 회차 처리 중 예외:", e))
        .finally(() => scheduleNext());
    }, delay);
  }

  /** 시작 때 한 번: 최신 검증 회차가 직전 예정 시각보다 오래됐으면 보충 회차를 예약한다. */
  function scheduleCatchUp(): void {
    if (!options.enabled()) return;
    const backupDir = options.runDeps().backupDir;
    const latest = listVerifiedRounds(backupDir).at(-1);
    const previousRun = previousScheduledRunMs(options.cronTime, options.zone, now());
    if (latest !== undefined && latest.manifest.epochMs >= previousRun) return;
    console.log(
      `[backup-cron] 놓친 회차 보충 예약: ${options.catchUp.delayMs}ms 뒤(최신 검증 회차 ${
        latest === undefined ? "없음" : new Date(latest.manifest.epochMs).toISOString()
      }, 직전 예정 ${new Date(previousRun).toISOString()})`,
    );
    catchUpTimer = schedule(() => {
      catchUpTimer = null;
      void runOnce("보충").catch((e: unknown) => console.error("[backup-cron] 보충 회차 처리 중 예외:", e));
    }, options.catchUp.delayMs);
  }

  function clearTimers(): void {
    stopped = true;
    if (pendingTimer !== null) {
      cancel(pendingTimer);
      pendingTimer = null;
    }
    if (catchUpTimer !== null) {
      cancel(catchUpTimer);
      catchUpTimer = null;
    }
    recordNextRunAt(null);
  }

  scheduleNext();
  scheduleCatchUp();

  return {
    tickNow: () => runOnce("수동"),
    stop: clearTimers,
    stopAndAbort: async () => {
      clearTimers();
      const running = current;
      if (running === null) return;
      running.controller.abort();
      try {
        await running.done;
      } catch (e) {
        // 회차 결과 처리 중 예외(실패 알림 배선이 던짐 등)는 회차를 시작한 쪽(tickNow·정기 예약)이 이미 받는다.
        // 종료 순서는 끊지 않고 서버 로그에 남긴다.
        console.error("[backup-cron] 종료 중 기다린 회차가 예외로 끝났다(종료는 이어 간다):", e);
      }
    },
  };
}
