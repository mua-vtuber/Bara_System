/**
 * backup-health.ts — 백업 회차 건강 기록(백업 폴더의 파일)과 바깥에 내보내는 실패 이유, 예정 시각 계산
 * (단계 G 설계 3.2·3.3).
 *
 * 예전에는 마지막 결과가 프로세스 메모리에만 있어 서버가 다시 켜지면 "며칠째 실패 중"을 알 수 없었다.
 * 이제 회차마다 `<backupDir>/backup-health.json` 에 마지막 시도·마지막 실패·연속 실패 수·종료로 끊긴
 * 시각·건너뛴 시각을 남긴다. "마지막 성공"은 따로 적지 않는다 — 디스크의 최신 검증 회차가 단일 출처다.
 *
 * 바깥으로 나가는 실패 이유(이벤트·DM·doctor·펫 화면)는 오류 원문이 아니라 알려진 재료(단계·오류 코드·파일
 * 이름·우리 오류의 바깥용 문장)로 짓는다(`publicBackupReason`, public-reason.ts, 설계 0장 원칙 5). 서버 로그에는
 * 원문 전체를 남긴다.
 *
 * 예정 시각 계산(`msUntilNextRunInZone`, `previousScheduledRunMs`)도 여기 둔다. 정기 예약
 * (backup-cron.ts)과 놓친 회차 판단이 같은 계산 하나를 쓰고, backup-cron.ts 와 서로 가져오는 고리를
 * 만들지 않기 위해서다(backup-cron.ts 는 `msUntilNextRunInZone` 을 다시 내보낸다).
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { PublicFailureError, type PublicFailureDetail } from "./public-reason.ts";

export const BACKUP_HEALTH_FILE = "backup-health.json";

export interface BackupHealthRecord {
  version: 1;
  /** 마지막으로 회차를 끝까지 시도한 시각(ISO, 성공·실패 모두). 종료로 끊긴 회차와 건너뛴 회차는 바꾸지 않는다. */
  lastAttemptAt: string | null;
  /** 마지막 실패. 성공해도 지우지 않는다. reason 은 `publicBackupReason` 이 지은 글(오류 원문 없음). */
  lastFailure: { at: string; reason: string; stage: string } | null;
  /** 이어진 실패 횟수. 성공하면 0. 종료로 끊긴 회차는 세지 않는다. */
  consecutiveFailures: number;
  /** 서버 종료로 끊긴 회차의 시각(ISO) — 실패로 세지 않는다. */
  lastAbortedAt: string | null;
  /** 앞 회차가 아직 돌고 있어 건너뛴 시각과 이유. */
  lastSkipped: { at: string; reason: "previous-round-running" } | null;
}

/**
 * 건강 기록 파일이 있는데 읽을 수 없거나 모양이 맞지 않다. 기동은 막지 않고 상태·doctor 에 드러낸다.
 * `message` 는 서버 로그용 원문, `detail` 은 바깥용 재료(public-reason.ts).
 */
export class BackupHealthReadError extends PublicFailureError {
  constructor(message: string, detail: PublicFailureDetail) {
    super(message, detail);
    this.name = "BackupHealthReadError";
  }
}

/** 기록 파일이 없을 때의 처음 상태. */
export function initialBackupHealth(): BackupHealthRecord {
  return {
    version: 1,
    lastAttemptAt: null,
    lastFailure: null,
    consecutiveFailures: 0,
    lastAbortedAt: null,
    lastSkipped: null,
  };
}

function isNullableString(v: unknown): v is string | null {
  return v === null || typeof v === "string";
}

function isBackupHealthRecord(v: unknown): v is BackupHealthRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  if (r["version"] !== 1) return false;
  if (!isNullableString(r["lastAttemptAt"]) || !isNullableString(r["lastAbortedAt"])) return false;
  const c = r["consecutiveFailures"];
  if (typeof c !== "number" || !Number.isInteger(c) || c < 0) return false;
  const f = r["lastFailure"];
  if (f !== null) {
    if (typeof f !== "object" || f === undefined) return false;
    const ff = f as Record<string, unknown>;
    if (typeof ff["at"] !== "string" || typeof ff["reason"] !== "string" || typeof ff["stage"] !== "string") return false;
  }
  const s = r["lastSkipped"];
  if (s !== null) {
    if (typeof s !== "object" || s === undefined) return false;
    const ss = s as Record<string, unknown>;
    if (typeof ss["at"] !== "string" || ss["reason"] !== "previous-round-running") return false;
  }
  return true;
}

/**
 * 건강 기록을 읽는다. 파일이 없으면 처음 상태, 있는데 읽기·해석·모양 검사에 실패하면
 * `BackupHealthReadError`(무엇이 왜 안 되는지 적음). 깨진 파일을 처음 상태로 바꿔 돌려주지 않는다.
 */
export function readBackupHealth(backupDir: string): BackupHealthRecord {
  const path = join(backupDir, BACKUP_HEALTH_FILE);
  if (!existsSync(path)) return initialBackupHealth();
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (e) {
    throw new BackupHealthReadError(`${BACKUP_HEALTH_FILE} 를 읽을 수 없다: ${(e as Error).message}`, {
      publicMessage: `${BACKUP_HEALTH_FILE} 를 읽을 수 없다`, path, cause: e,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    // JSON 해석 오류의 원문은 파일 내용 조각을 담을 수 있어 바깥 문장에 넣지 않는다.
    throw new BackupHealthReadError(`${BACKUP_HEALTH_FILE} 가 JSON 이 아니다: ${(e as Error).message}`, {
      publicMessage: `${BACKUP_HEALTH_FILE} 가 JSON 이 아니다`, cause: e,
    });
  }
  if (!isBackupHealthRecord(parsed)) {
    const text = `${BACKUP_HEALTH_FILE} 의 모양이 백업 건강 기록 1판과 다르다`;
    throw new BackupHealthReadError(text, { publicMessage: text });
  }
  return parsed;
}

/**
 * 파일 하나를 디스크까지 내린다. Windows 는 읽기 전용 손잡이의 fsync 를 거절해(EPERM, Bun 1.3.6 실측)
 * 읽기·쓰기("r+")로 연다.
 */
export function fsyncFile(path: string): void {
  const fd = openSync(path, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 폴더의 이름 목록(새 파일·이름 바꾸기)을 디스크까지 내린다. Windows 에서는 하지 않는다 — 폴더 손잡이의
 * fsync 를 허락하지 않고(EPERM, Bun 1.3.6 실측) 이름 목록은 NTFS 메타데이터 기록이 지킨다
 * (backup-manifest.ts `writeManifest` 와 같은 판단). 운영(Linux)에서는 실패가 그대로 오류로 올라간다.
 */
export function fsyncDir(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 건강 기록을 원자적으로 쓴다: 임시 파일에 쓰기 → fsync → 이름 바꾸기 → 폴더 fsync. 백업 폴더가 아직
 * 없으면 만든다. 실패는 그대로 던진다(호출자가 로그와 상태의 `healthWriteError` 로 드러낸다).
 */
export function writeBackupHealth(backupDir: string, r: BackupHealthRecord): void {
  // 절대 경로로 바꿔 쓴다: Bun 1.3.6 / Windows 는 `..` 가 든 상대 경로의 recursive mkdir 이 EEXIST 를 던진다(backup-runner.ts mirrorAssets).
  const dir = resolve(backupDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const finalPath = join(dir, BACKUP_HEALTH_FILE);
  const tmpPath = `${finalPath}.tmp-${process.pid}`;
  try {
    const fd = openSync(tmpPath, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(r, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, finalPath);
  } catch (e) {
    rmSync(tmpPath, { force: true });
    throw e;
  }
  fsyncDir(dir);
}

// ── 예정 시각 계산(설정 시간대 벽시계 기준) ─────────────────────────────

/** zone 벽시계 부품 — "YYYY-MM-DD HH:MM:SS" (sv-SE) 파싱. */
function wallClockParts(ms: number, zone: string) {
  const s = new Date(ms).toLocaleString("sv-SE", { timeZone: zone, hour12: false });
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (!m) throw new Error(`wallClockParts: 예상 밖 포맷 "${s}" (zone=${zone})`);
  return { y: +m[1]!, mo: +m[2]!, d: +m[3]!, h: +m[4]!, mi: +m[5]!, s: +m[6]! };
}

/** zone 벽시계 (y,mo,d,h,mi) 의 UTC epoch — 오프셋 2회 보정(DST 경계 수렴). */
function epochOfWallClock(y: number, mo: number, d: number, h: number, mi: number, zone: string): number {
  const want = Date.UTC(y, mo - 1, d, h, mi, 0, 0);
  let guess = want;
  for (let i = 0; i < 2; i++) {
    const p = wallClockParts(guess, zone);
    guess += want - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  }
  return guess;
}

/**
 * cronTime("HH:MM")이 zone 벽시계로 다음에 도래하는 시각까지 남은 ms(지금보다 엄격히 뒤). 순수 함수 —
 * 시스템 TZ 와 무관하게 zone 인자만 따른다. 잘못된 cronTime 은 loud throw.
 */
export function msUntilNextRunInZone(cronTime: string, zone: string, nowMs: number): number {
  const [hhRaw, mmRaw] = cronTime.split(":");
  const hh = Number(hhRaw); const mm = Number(mmRaw);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new Error(`startBackupCron: invalid cronTime "${cronTime}" — "HH:MM" (00:00~23:59)`);
  }
  const today = wallClockParts(nowMs, zone);
  let target = epochOfWallClock(today.y, today.mo, today.d, hh, mm, zone);
  if (target <= nowMs) {
    const t = new Date(Date.UTC(today.y, today.mo - 1, today.d + 1)); // 월말 롤오버는 Date.UTC 처리
    target = epochOfWallClock(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), hh, mm, zone);
  }
  return target - nowMs;
}

/** 하루가 가장 긴 날(DST 가을 전환 25시간)보다 넉넉한 되돌아보기 폭. 이 안에 예정 시각이 적어도 하나 있다. */
const LOOKBACK_MS = 26 * 60 * 60 * 1000;

/**
 * 지금(포함) 이전의 가장 최근 예정 시각(epoch ms). `msUntilNextRunInZone` 하나로 계산한다:
 * 26시간 전 시점에서 다음 예정 시각을 찾고, 그다음 예정 시각이 지금을 넘지 않는 동안 앞으로 나아간다.
 */
export function previousScheduledRunMs(cronTime: string, zone: string, nowMs: number): number {
  const nextAfter = (t: number) => t + msUntilNextRunInZone(cronTime, zone, t);
  let previous = nextAfter(nowMs - LOOKBACK_MS);
  if (previous > nowMs) {
    throw new Error(`previousScheduledRunMs: ${LOOKBACK_MS}ms 안에 예정 시각 "${cronTime}"(${zone})이 없다`);
  }
  for (let next = nextAfter(previous); next <= nowMs; next = nextAfter(previous)) previous = next;
  return previous;
}
