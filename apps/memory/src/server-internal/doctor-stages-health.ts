/**
 * server-internal/doctor-stages-health.ts — doctor 의 정리·백업·디스크 판정과 상태 건수 (단계 G 설계 10장, G4).
 *
 * 예전 판정의 구멍(결점 4-4·D-g):
 *   - 정리: 실행이 한 번도 없어도 정상이라, 일정이 꺼졌든 켜졌는데 안 돌든 구분이 안 됐다.
 *   - 백업: 꺼진 백업도 회차 0개면 비정상, "마지막 백업 24시간" 문턱이라 다음 회차 직전에 깜빡 비정상이 됐고,
 *     검증 여부·연속 실패를 몰랐다.
 *   - 디스크: 루트 예약분까지 센 여유(bfree)를 보여 실제 쓸 수 있는 양보다 많게 보였다.
 * 이 파일은 그 판정을 순수에 가까운 함수로 모은다. 시각은 인자로 받아(nowMs) 시험이 시계를 고정할 수 있다.
 * 모든 유예·연속 실패 문턱은 아래 상수 한 곳이다.
 *
 * 바깥으로 나가는 글(doctor 응답)에는 서버 절대 경로를 넣지 않는다(설계 0장 원칙 5) — 폴더는 이름으로만 부른다.
 */

import { accessSync, constants, existsSync, statSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "bun:sqlite";
import type { DoctorNotice, DoctorStageResult, DoctorStateCounts } from "./doctor.ts";
import type { MemoryApiDeps } from "./types.ts";
import { listValidRounds, listVerifiedRounds } from "../backup/backup-manifest.ts";
import { BackupHealthReadError, readBackupHealth } from "../backup/backup-health.ts";
import { publicBackupReason } from "../backup/public-reason.ts";
import { corruptAssetsOf, corruptAssetsReason } from "../backup/corrupt-assets.ts";
import { OffsiteReceiptReadError, readOffsiteReceipt } from "../backup/offsite-receipts.ts";
import { CleanupRunsLedger, FULL_RUN_OPTIONS_SQL } from "../memory/cleanup-deep-pass/cleanup-runs-ledger.ts";
import { cleanupEligibleProposalSql } from "../memory/cleanup-deep-pass/proposal-eligibility.ts";
import { CleanupProposalsRepository } from "../db/store-internal/cleanup-proposals-repository.ts";
import { countOldRuleDerivatives } from "../memory/derived-rebuild/plan.ts";
import { originNodeSql } from "../memory/derived-node.ts";
import { inputKindSql } from "../memory/input-kind.ts";
import { listOpenConflictPage } from "../memory/open-conflict-page.ts";
import { formatInZone } from "../db/store-internal/helpers.ts";
import { countDerivedProjectMismatch } from "./save-input-project.ts";
import { CONFLICT_JUDGE_OFF_CODE, describeConflictJudgeOff, type ConflictJudgeOffNotice } from "../memory/conflict-judge-off.ts";

// ── 상수(이 파일이 단일 출처) ─────────────────────────────────────────────

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** 정리 일정이 켜졌는데 마지막 전체 실행 뒤 `ceil(intervalDays)`일에 더해 이만큼 지나도 안 돌면 비정상. */
export const CLEANUP_GRACE_MS = 6 * HOUR_MS;
/** 정리 전체 실행이 이만큼 연속 실패하면 비정상. */
export const CLEANUP_FAILED_STREAK = 2;
/** `running` 인 채 이보다 오래된 정리 실행은 멈춘 것으로 본다(정상 회차는 분 단위로 끝난다). */
export const CLEANUP_STALLED_THRESHOLD_MS = HOUR_MS;
/** 백업 주기(하루 1회). 최신 검증 회차가 이 주기 + `BACKUP_GRACE_MS` 보다 오래면 비정상. */
export const BACKUP_EXPECTED_INTERVAL_MS = DAY_MS;
/** 다음 회차 직전·회차가 도는 시간 때문에 생기는 깜빡임을 막는 유예. */
export const BACKUP_GRACE_MS = 2 * HOUR_MS;
/** 원격 펫이 서버 밖 사본을 받는 주기(7일). 영수증이 이 주기 + `OFFSITE_GRACE_MS` 보다 오래면 알림. */
export const OFFSITE_EXPECTED_INTERVAL_MS = 7 * DAY_MS;
export const OFFSITE_GRACE_MS = 24 * HOUR_MS;
/** 데이터·백업 폴더 여유 공간 문턱(바이트). 실제 쓸 수 있는 양(`bavail`) 기준. */
export const DISK_FREE_THRESHOLD_BYTES = 500 * 1024 * 1024;

/** 알림 코드. 대시보드·AI 가 코드로 거를 수 있다. */
export const DOCTOR_NOTICE_CODES = {
  CLEANUP_OFF: "CLEANUP_OFF",
  BACKUP_OFF: "BACKUP_OFF",
  /** 최신 검증 백업 회차에서 상한 첨부가 사본에 들지 못함(판정 R113 Jx5-2) — 문장은 corrupt-assets.ts 가 단일 출처. */
  BACKUP_ASSETS_MISSING: "BACKUP_ASSETS_MISSING",
  OFFSITE_STALE: "OFFSITE_STALE",
  OFFSITE_RECEIPT_UNREADABLE: "OFFSITE_RECEIPT_UNREADABLE",
  REPAIR_NEEDED: "REPAIR_NEEDED",
  /** 판정 AI(저장 뒤 충돌 판정기)가 꺼져 충돌 정리·중복 합치기 후보를 만들지 못함(R110) — conflict-judge-off.ts 가 단일 출처. */
  CONFLICT_JUDGE_OFF: CONFLICT_JUDGE_OFF_CODE,
} as const;

/**
 * 단계 detail 의 문제 이름. 조치 문구(doctor.ts fixMessageFor)가 detail 에서 이 이름을 찾아 어떤 문제인지 가른다.
 * 한 단계에 문제가 여럿이면 detail 에 " / " 로 이어 붙이고, 조치는 이 목록 앞쪽 문제를 따른다.
 */
export const DOCTOR_PROBLEMS = {
  CLEANUP_STALLED: "정체된 run",
  CLEANUP_FAILED_STREAK: "정리 전체 실행 연속 실패",
  CLEANUP_OVERDUE: "정기 정리가 예정보다 오래 안 돎",
  BACKUP_NO_VERIFIED: "검증된 백업 회차 없음",
  BACKUP_FAILING: "백업 연속 실패",
  BACKUP_HEALTH_FILE: "백업 건강 기록 오류",
  BACKUP_STALE: "검증된 마지막 백업이 오래됨",
  DISK_NOT_WRITABLE: "쓰기 불가",
  DISK_LOW: "미만",
} as const;

// ── 시각 ──────────────────────────────────────────────────────────────────

/** 이 프로세스가 시작된 시각(epoch ms) — 정리 실행 기록이 아직 없을 때 "얼마나 기다렸나"의 기준. */
export function processStartedAtMs(nowMs: number): number {
  return nowMs - process.uptime() * 1000;
}

/**
 * "YYYY-MM-DD HH:MM:SS" 형태로 저장된 시각(nowInZone 이 쓰는 설정 시간대 기준 문자열)이 nowMs 로부터
 * 몇 ms 지났는지 계산한다.
 *
 * cleanup_runs.started_at 은 nowInZone()/nowKst() 로 설정 시간대(기본 Asia/Seoul) 문자열로 저장된다. 이 문자열을
 * `Date.parse(s + "Z")` 로 UTC 파싱하면 KST 운영에서 항상 9시간 어긋나고, 존 표기 없이 파싱하면 프로세스가 도는 OS
 * 시간대를 따라 또 어긋난다. 그래서 "지금 UTC epoch" 과 "지금을 설정 시간대로 찍은 같은 형식 문자열"의 차이(오프셋)를
 * 재서 저장된 문자열에 적용한다(저장에 쓰는 nowInZone 과 대칭인 계산).
 *
 * 옛 레거시 행(시간대 설정 도입 전 localtime 으로 적힌 모호한 문자열)은 완전히 복구되지 않을 수 있다 — 현재 설정
 * 시간대가 저장 시간대와 같다는 전제로 최선을 다할 뿐이다. 해석할 수 없는 문자열은 무한대(오래됨)로 돌려준다.
 */
export function ageMsSinceZoneString(stored: string, nowMs: number): number {
  const nowInZoneAsUtcMs = Date.parse(formatInZone(new Date(nowMs)).replace(" ", "T") + "Z");
  const storedAsUtcMs = Date.parse(stored.replace(" ", "T") + "Z");
  if (!Number.isFinite(nowInZoneAsUtcMs) || !Number.isFinite(storedAsUtcMs)) {
    return Number.POSITIVE_INFINITY;
  }
  // 오프셋 = (설정 시간대 문자열을 UTC 로 잘못 읽은 값) - (진짜 UTC 지금). 설정 시간대가 UTC 보다 앞선 만큼이다.
  const offsetMs = nowInZoneAsUtcMs - nowMs;
  return nowMs - (storedAsUtcMs - offsetMs);
}

function hours(ms: number): number {
  return Math.round(ms / HOUR_MS);
}

// ── 정리 단계 ─────────────────────────────────────────────────────────────

/**
 * 가장 최근 전체 실행부터 이어서 `failed` 인 수와, 그 가운데 가장 최근 실패의 원인.
 * 진행 중(running) 실행은 세지 않고, 취소·완료가 나오면 거기서 멈춘다. 일부 단계나 일부 기억만 돈 실행(입력 직후 정리 등)과
 * 추정 실행은 정기 정리의 건강과 무관해 뺀다.
 */
export function countConsecutiveFailedCleanupRuns(db: Database): { count: number; lastReason: string | null } {
  const rows = db
    .query(
      `SELECT status, aggregates_json FROM cleanup_runs
        WHERE status IN ('completed', 'cancelled', 'failed') AND ${FULL_RUN_OPTIONS_SQL}
        ORDER BY started_at DESC, rowid DESC`,
    )
    // iterate() 를 도중에 멈추면 캐시된 문장이 되감기지 않아 다음 호출이 어긋난다(시험으로 확인) — 전부 읽는다.
    .all() as Array<{ status: string; aggregates_json: string }>;
  let count = 0;
  let lastReason: string | null = null;
  for (const row of rows) {
    if (row.status !== "failed") break;
    if (count === 0) lastReason = failureReasonOf(row.aggregates_json);
    count += 1;
  }
  return { count, lastReason };
}

function failureReasonOf(aggregatesJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(aggregatesJson);
  } catch {
    return "원인 기록을 읽지 못함(aggregates_json 이 JSON 이 아님)";
  }
  const reason = (parsed as { stopReason?: unknown } | null)?.stopReason;
  return typeof reason === "string" && reason.length > 0 ? reason : "원인 기록 없음";
}

function tableExists(db: Database, table: string): boolean {
  try {
    db.query(`SELECT 1 FROM ${table} LIMIT 1`).get();
    return true;
  } catch {
    return false;
  }
}

/**
 * 정리 단계 판정. 문제는 (1) 1시간 넘게 running 인 실행 (2) 전체 실행 연속 실패 (3) 켜졌는데 예정보다 오래 안 돎 순이며,
 * 일정이 꺼져 있으면 (2)(3)은 보지 않고 알림 CLEANUP_OFF 만 더한다(꺼진 것은 사용자 선택이다).
 */
export function evaluateCleanupStage(
  db: Database,
  schedule: ReturnType<MemoryApiDeps["cleanupSchedule"]>,
  nowMs: number,
  serverStartedAtMs: number,
  notices: DoctorNotice[],
): DoctorStageResult {
  if (!tableExists(db, "cleanup_runs")) {
    return { name: "cleanup", healthy: true, detail: "cleanup_runs 테이블 없음(구 스키마) — 점검 대상 아님" };
  }
  const problems: string[] = [];
  const stalled = db
    .query(`SELECT run_id, started_at FROM cleanup_runs WHERE status = 'running' ORDER BY started_at ASC LIMIT 1`)
    .get() as { run_id: string; started_at: string } | null;
  let runPart = "진행 중인 run 없음";
  if (stalled) {
    const ageMs = ageMsSinceZoneString(stalled.started_at, nowMs);
    if (ageMs > CLEANUP_STALLED_THRESHOLD_MS) {
      problems.push(`run_id=${stalled.run_id} 가 ${Math.round(ageMs / 60000)}분째 running 상태 — ${DOCTOR_PROBLEMS.CLEANUP_STALLED}으로 추정`);
    } else {
      runPart = `run_id=${stalled.run_id} 진행 중(정상 범위)`;
    }
  }

  let schedulePart: string;
  if (schedule.state === "off") {
    schedulePart = `정기 정리 일정 꺼짐 — ${schedule.reason ?? "이유 기록 없음"}`;
    notices.push({
      code: DOCTOR_NOTICE_CODES.CLEANUP_OFF,
      message: `정기 정리가 돌지 않습니다 — ${schedule.reason ?? "이유 기록 없음"}`,
    });
  } else {
    schedulePart = `정기 정리 일정 켜짐(${schedule.intervalDays}일 주기)`;
    const streak = countConsecutiveFailedCleanupRuns(db);
    if (streak.count >= CLEANUP_FAILED_STREAK) {
      problems.push(`${DOCTOR_PROBLEMS.CLEANUP_FAILED_STREAK} ${streak.count}회 — 마지막 원인: ${streak.lastReason ?? "원인 기록 없음"}`);
    }
    // 기준 시각은 원장의 lastFullRunStartedAt — completed 와 cancelled 를 센다. 사용자가 일부러 멈춘 전체 실행도 "돈 것"으로 친다
    // (원장이 다음 자정에 바로 다시 돌리지 않는 것과 같은 기준이라 미가동 판정이 정기 예약과 어긋나지 않는다. 설계 10.3 의 완료 회차를
    // 이렇게 읽는다 — 취소된 회차도 미가동 시계를 되돌린다).
    const lastFull = new CleanupRunsLedger(db).lastFullRunStartedAt();
    const waitedMs = lastFull === null ? nowMs - serverStartedAtMs : ageMsSinceZoneString(lastFull, nowMs);
    const allowedMs = Math.ceil(schedule.intervalDays) * DAY_MS + CLEANUP_GRACE_MS;
    if (waitedMs > allowedMs) {
      const since = lastFull === null ? "서버를 켠 뒤 전체 실행이 한 번도 없음" : `마지막 전체 실행 ${lastFull}`;
      problems.push(
        `${DOCTOR_PROBLEMS.CLEANUP_OVERDUE} — ${since}, ${hours(waitedMs)}시간째(허용 ${hours(allowedMs)}시간)`,
      );
    }
  }
  if (problems.length > 0) return { name: "cleanup", healthy: false, detail: problems.join(" / ") };
  return { name: "cleanup", healthy: true, detail: `${runPart} · ${schedulePart}` };
}

// ── 백업 단계 ─────────────────────────────────────────────────────────────

type BackupWiring = NonNullable<MemoryApiDeps["backup"]>;

/**
 * 백업 단계 판정. 꺼진 백업은 정상 + 알림(BACKUP_OFF). 켜졌으면 문제는 (1) 검증된 회차 없음 (2) 최신 검증 회차가 하루 + 유예보다
 * 오래됨 (3) 연속 실패 1 이상 (4) 건강 기록 읽기·쓰기 오류 순이다. 서버 밖 사본은 막지 않는 알림(OFFSITE_STALE)이다.
 * 최신 검증 회차에서 상해 빠진 첨부가 있으면 막지 않는 알림(BACKUP_ASSETS_MISSING)을 더한다.
 *
 * @param healthWriteError 이번 가동에서 건강 기록 파일을 쓰지 못한 이유(backup-status 의 메모리 값). 없으면 null.
 */
export function evaluateBackupStage(
  backup: BackupWiring,
  nowMs: number,
  healthWriteError: string | null,
  notices: DoctorNotice[],
): DoctorStageResult {
  if (!backup.enabled) {
    notices.push({
      code: DOCTOR_NOTICE_CODES.BACKUP_OFF,
      message: "백업이 꺼져 있습니다(backup.enabled=false) — 서버가 스스로 만드는 정기 백업이 돌지 않습니다",
    });
    return { name: "backup", healthy: true, detail: "백업 꺼짐(backup.enabled=false) — 점검 대상 아님" };
  }

  const problems: string[] = [];
  const verified = listVerifiedRounds(backup.backupDir);
  const latest = verified.at(-1);
  if (latest === undefined) {
    const unverified = listValidRounds(backup.backupDir).length;
    problems.push(`${DOCTOR_PROBLEMS.BACKUP_NO_VERIFIED} — 열어 확인된 회차가 하나도 없음(검증 기록 없는 옛 회차 ${unverified}개)`);
  } else {
    // 최신 검증 회차가 상한 첨부를 빼고 남은 회차면 막지 않는 경고로 알린다(조용한 성공 금지). 연속 실패 수는 건강 기록이 센다.
    const corrupt = corruptAssetsOf(latest.manifest);
    if (corrupt.length > 0) {
      notices.push({
        code: DOCTOR_NOTICE_CODES.BACKUP_ASSETS_MISSING,
        message: `최신 검증 백업(${latest.manifest.timestamp})에서 ${corruptAssetsReason(corrupt)}`,
      });
    }
    // manifest.timestamp(설정 시간대 글)는 파싱하지 않는다 — epochMs(UTC epoch ms) 산술 비교로 시간대 가정을 없앤다.
    const ageMs = nowMs - latest.manifest.epochMs;
    const allowedMs = BACKUP_EXPECTED_INTERVAL_MS + BACKUP_GRACE_MS;
    if (ageMs > allowedMs) {
      problems.push(
        `${DOCTOR_PROBLEMS.BACKUP_STALE} — ${hours(ageMs)}시간 전(${latest.manifest.timestamp}), 허용 ${hours(allowedMs)}시간`,
      );
    }
  }

  try {
    const health = readBackupHealth(backup.backupDir);
    if (health.consecutiveFailures >= 1) {
      const last = health.lastFailure;
      problems.push(
        `${DOCTOR_PROBLEMS.BACKUP_FAILING} ${health.consecutiveFailures}회` +
          (last === null ? "" : ` — 마지막 실패 ${last.at} 단계 ${last.stage}: ${last.reason}`),
      );
    }
  } catch (e) {
    if (!(e instanceof BackupHealthReadError)) throw e;
    problems.push(`${DOCTOR_PROBLEMS.BACKUP_HEALTH_FILE} — ${publicBackupReason(e).reason}`);
  }
  if (healthWriteError !== null) {
    // healthWriteError 는 backup-cron 이 바깥 이유(public-reason.ts)로 지어 둔 글이다(원문은 서버 로그에).
    problems.push(`${DOCTOR_PROBLEMS.BACKUP_HEALTH_FILE} — 건강 기록 쓰기 실패: ${healthWriteError}`);
  }

  notifyOffsite(backup.backupDir, nowMs, notices);

  if (problems.length > 0) return { name: "backup", healthy: false, detail: problems.join(" / ") };
  return {
    name: "backup",
    healthy: true,
    detail: `마지막 검증 백업 ${latest!.manifest.timestamp} (검증 회차 ${verified.length}개)`,
  };
}

/** 서버 밖 사본 영수증을 보고 막지 않는 알림을 더한다. 영수증이 없거나 7일 + 유예를 넘었으면 OFFSITE_STALE. */
function notifyOffsite(backupDir: string, nowMs: number, notices: DoctorNotice[]): void {
  let receipt: ReturnType<typeof readOffsiteReceipt>;
  try {
    receipt = readOffsiteReceipt(backupDir);
  } catch (e) {
    if (!(e instanceof OffsiteReceiptReadError)) throw e;
    notices.push({ code: DOCTOR_NOTICE_CODES.OFFSITE_RECEIPT_UNREADABLE, message: publicBackupReason(e).reason });
    return;
  }
  if (receipt === null) {
    notices.push({
      code: DOCTOR_NOTICE_CODES.OFFSITE_STALE,
      message: "서버 밖 사본을 받았다는 기록이 없습니다 — 원격 연결 펫이 사본을 받아 둬야 서버 디스크를 잃어도 복구할 수 있습니다",
    });
    return;
  }
  const recordedMs = Date.parse(receipt.recordedAt);
  const ageMs = Number.isFinite(recordedMs) ? nowMs - recordedMs : Number.POSITIVE_INFINITY;
  if (ageMs > OFFSITE_EXPECTED_INTERVAL_MS + OFFSITE_GRACE_MS) {
    notices.push({
      code: DOCTOR_NOTICE_CODES.OFFSITE_STALE,
      message: Number.isFinite(ageMs)
        ? `마지막으로 서버 밖 사본을 받은 지 ${Math.floor(ageMs / DAY_MS)}일이 지났습니다(받는 주기 ${OFFSITE_EXPECTED_INTERVAL_MS / DAY_MS}일)`
        : "서버 밖 사본 영수증의 받은 시각을 읽을 수 없습니다",
    });
  }
}

// ── 디스크 단계 ───────────────────────────────────────────────────────────

/** statfs 결과에서 일반 사용자가 실제로 쓸 수 있는 바이트 — 루트 예약분을 뺀 `bavail`(`bfree` 가 아님). */
export function availableBytes(fs: { bavail: number; bsize: number }): number {
  return fs.bavail * fs.bsize;
}

/** 폴더가 아직 없으면(백업 폴더는 첫 회차가 만든다) 가장 가까운 존재하는 위쪽 폴더. */
function nearestExistingDir(dir: string): string {
  let current = dir;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

interface DiskTarget { label: string; dir: string }

/**
 * 디스크 단계 판정 — 데이터 폴더가 쓰기 가능하고, 데이터·백업 폴더의 실제 쓸 수 있는 여유가 문턱 이상인가. 두 폴더가 같은
 * 장치(device)면 한 번만 잰다. 백업 폴더가 아직 없으면 가장 가까운 존재하는 위쪽 폴더의 장치를 본다.
 */
export function evaluateDiskStage(backup: BackupWiring | undefined): DoctorStageResult {
  if (backup === undefined || backup.dbPath === ":memory:" || backup.dbPath === "") {
    return { name: "disk", healthy: true, detail: "파일 DB 아님(:memory:) — 점검 대상 아님" };
  }
  const dataDir = dirname(backup.dbPath);
  try {
    accessSync(dataDir, constants.W_OK);
  } catch (e) {
    console.error(`[doctor] 데이터 폴더 ${DOCTOR_PROBLEMS.DISK_NOT_WRITABLE}:`, e);
    return {
      name: "disk",
      healthy: false,
      detail: `데이터 폴더 ${DOCTOR_PROBLEMS.DISK_NOT_WRITABLE} — cause=${publicBackupReason(e).reason}`,
    };
  }
  const targets: DiskTarget[] = [{ label: "데이터 폴더", dir: dataDir }];
  const backupProbeDir = nearestExistingDir(backup.backupDir);
  if (statSync(backupProbeDir).dev !== statSync(dataDir).dev) {
    targets.push({ label: "백업 폴더", dir: backupProbeDir });
  }
  const measured: Array<{ label: string; free: number }> = [];
  for (const target of targets) {
    try {
      measured.push({ label: target.label, free: availableBytes(statfsSync(target.dir)) });
    } catch (e) {
      console.error(`[doctor] 여유 공간 확인 실패(statfs) — ${target.label}:`, e);
      return {
        name: "disk",
        healthy: false,
        detail: `여유 공간 확인 실패(statfs) — ${target.label}, cause=${publicBackupReason(e).reason}`,
      };
    }
  }
  const low = measured.filter((m) => m.free < DISK_FREE_THRESHOLD_BYTES);
  if (low.length > 0) {
    const thresholdMb = Math.round(DISK_FREE_THRESHOLD_BYTES / (1024 * 1024));
    return {
      name: "disk",
      healthy: false,
      detail: low.map((m) => `${m.label} 여유 공간 ${(m.free / 1e6).toFixed(1)}MB — ${thresholdMb}MB ${DOCTOR_PROBLEMS.DISK_LOW}`).join(" / "),
    };
  }
  const text = measured.map((m) => `${m.label} 여유 ${(m.free / 1e9).toFixed(2)}GB`).join(" · ");
  return { name: "disk", healthy: true, detail: measured.length === 1 ? `여유 공간 ${(measured[0]!.free / 1e9).toFixed(2)}GB` : text };
}

// ── 상태 건수 ─────────────────────────────────────────────────────────────

/** 상태 건수 조회가 실패했을 때 그 건수의 이름과 원인(경고 한 줄을 만들 재료). */
export interface StateCountFailure { name: keyof DoctorStateCounts; message: string }

/**
 * 종류 기록(inputKind)이 없는 원본 수 — 옛 데이터는 단계 I 수리 도구가 채운다. 원본·종류 조각은 B3 의 단일 출처
 * (originNodeSql·inputKindSql)를 쓴다.
 */
export function countOriginsWithoutInputKind(db: Database): number {
  const row = db
    .query(`SELECT COUNT(*) AS n FROM knowledge_nodes kn WHERE ${originNodeSql("kn")} AND ${inputKindSql("kn")} IS NULL`)
    .get() as { n: number };
  return row.n;
}

/** 정리 대상이 아니라서 화면에서 숨겨진 대기 제안 수(`status='pending'` 이면서 정리 대상 거름을 통과하지 못한 것). */
export function countHiddenPendingProposals(db: Database): number {
  const row = db
    .query(`SELECT COUNT(*) AS n FROM cleanup_proposals cp WHERE cp.status = 'pending' AND NOT ${cleanupEligibleProposalSql("cp")}`)
    .get() as { n: number };
  return row.n;
}

/**
 * 상태 건수 일곱 개(판정에 넣지 않고 세기만 한다). 건수마다 따로 조회해, 하나가 실패하면 그 건수만 null 로 두고 실패 목록에
 * 원인을 싣는다 — 0 으로 숨기지 않는다.
 */
export function collectStateCounts(db: Database): { counts: DoctorStateCounts; failures: StateCountFailure[] } {
  const failures: StateCountFailure[] = [];
  const count = (name: keyof DoctorStateCounts, read: () => number): number | null => {
    try {
      return read();
    } catch (e) {
      failures.push({ name, message: e instanceof Error ? e.message : String(e) });
      return null;
    }
  };
  const counts: DoctorStateCounts = {
    oldRuleDerivatives: count("oldRuleDerivatives", () => countOldRuleDerivatives(db)),
    openConflicts: count("openConflicts", () => listOpenConflictPage(db, { limit: 1, excerpt: (content) => content }).total),
    pendingProposals: count("pendingProposals", () => new CleanupProposalsRepository(db).countPending()),
    hiddenPendingProposals: count("hiddenPendingProposals", () => countHiddenPendingProposals(db)),
    consecutiveFailedCleanupRuns: count("consecutiveFailedCleanupRuns", () => countConsecutiveFailedCleanupRuns(db).count),
    originsWithoutInputKind: count("originsWithoutInputKind", () => countOriginsWithoutInputKind(db)),
    derivedProjectMismatch: count("derivedProjectMismatch", () => countDerivedProjectMismatch(db)),
  };
  return { counts, failures };
}

/**
 * 판정 AI 가 꺼져 있으면 알림 CONFLICT_JUDGE_OFF(꺼진 이유의 종류·사유·판정 대기 기억 수, 설정 꺼짐이면 설정 키 — R110·R111), 켜져 있으면 null. 대기열이
 * 배선되지 않은 조립(시험·평가)은 판정기 상태를 알 수 없어 null 이다(운영 조립 server.ts 는 늘 배선한다). 대기 기억을 세려면
 * extractor.aiRecords.decompose 를 읽어야 해서 getSettings 가 없으면 그 이름을 말하며 던진다(호출부가 경고로 옮긴다).
 */
export function conflictJudgeOffNotice(deps: MemoryApiDeps): ConflictJudgeOffNotice | null {
  if (deps.conflictScan === undefined) return null;
  const state = deps.conflictScan.judgeState();
  if (state.enabled) return null;
  if (deps.getSettings === undefined) {
    throw new Error("getSettings 미주입 — extractor.aiRecords.decompose 를 읽지 못해 충돌 판정 대기 기억을 셀 수 없음");
  }
  return describeConflictJudgeOff(deps.store.getRawDb(), {
    scope: "doctor", state, aiRecordsDecompose: deps.getSettings().extractor.aiRecords.decompose,
  });
}

/** 단계 I 수리 도구를 돌려야 한다는 신호(알림 REPAIR_NEEDED). 두 건수가 모두 0 이거나 null 이면 알림이 없다. */
export function repairNeededNotice(counts: DoctorStateCounts): DoctorNotice | null {
  const missingKind = counts.originsWithoutInputKind ?? 0;
  const mismatched = counts.derivedProjectMismatch ?? 0;
  if (missingKind < 1 && mismatched < 1) return null;
  return {
    code: DOCTOR_NOTICE_CODES.REPAIR_NEEDED,
    message:
      `수리가 필요한 기억이 있습니다 — 저장 종류 기록이 없는 원본 ${missingKind}건, ` +
      `원본과 프로젝트가 다른 파생물 ${mismatched}건. 수리 도구를 실행하면 맞춰집니다`,
  };
}
