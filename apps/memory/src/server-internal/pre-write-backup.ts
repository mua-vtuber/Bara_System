/**
 * server-internal/pre-write-backup.ts — 운영 데이터를 바꾸는 관리 도구가 쓰기 전에 도는 백업 회차(2026-12-08 단계 I, 작업 I1).
 *
 * 운영 데이터 수리(routes/ops-repair.ts)와 파생물 다시 만들기 실행(routes/derived-rebuild.ts, 판정 R106-6)이 같은 규칙을 쓴다:
 * 서버 정기 백업 회차 하나를 즉시 돌려(deps.backup.runRoundNow = backupCron.tickNow) `done` 을 받아야 진행한다. 그 회차는
 * 열어 보고 검증한 회차라(단계 G1) 최소 보관 개수에 들고 복원 도구(G3)로 그대로 되돌릴 수 있다. 백업 없이 실행하는 길은 없다.
 *
 *   배선 없음(:memory: 부팅·직접 마운트 시험) 또는 스케줄러 없음 → 503, backup.enabled 꺼짐 → 503(설정 키 이름).
 *   스케줄러가 건너뜀 — 이유마다 따로 알린다(판정 R111 Jx3-2): skipped-disabled(그 사이 설정이 꺼짐) → 503 BACKUP_DISABLED,
 *   skipped-stopped(서버 종료 중) → 503 BACKUP_STOPPING, skipped-busy(다른 회차가 도는 중) → 409 BACKUP_BUSY.
 *   failed·aborted → 500 과 백업 건강 기록의 바깥용 이유·멈춘 단계.
 * backup.enabled 는 살아 있는 설정값이다(server-backup-deps.ts serverBackupRouteDeps — 스케줄러와 같은 출처).
 * 문구에는 설정 키 이름만 싣고 경로·값은 싣지 않는다(회차는 폴더 이름만).
 */

import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { BackupRunOutcome, BackupSkippedOutcome } from "../backup/backup-cron.ts";
import { listVerifiedRounds, roundDirName } from "../backup/backup-manifest.ts";
import { getConfiguredTimeZone } from "../db/store-internal/helpers.ts";
import { getBackupStatus } from "../backup/backup-status.ts";
import { OPS_REPAIR_ERROR_CODES } from "../memory/ops-repair/items.ts";
import type { OpsRepairBackupResult } from "../memory/ops-repair/run.ts";
import type { MemoryApiDeps } from "./types.ts";

/** 백업을 켜는 설정 키 — 꺼져 있으면 실행을 거부하며 이 이름을 싣는다. */
export const BACKUP_ENABLED_SETTING_KEY = "backup.enabled";

/** 실행 전 백업 회차를 돌리지 못한 이유마다의 응답 — 상태 코드·오류 코드·문구의 단일 출처. */
const SKIPPED_RESULTS: Record<BackupSkippedOutcome, Extract<OpsRepairBackupResult, { ok: false }>> = {
  "skipped-disabled": {
    ok: false, status: 503, code: OPS_REPAIR_ERROR_CODES.BACKUP_DISABLED,
    message: `${BACKUP_ENABLED_SETTING_KEY} 가 꺼져 있어 실행하지 않는다 — 실행 전 백업이 필요하다`,
  },
  "skipped-stopped": {
    ok: false, status: 503, code: OPS_REPAIR_ERROR_CODES.BACKUP_STOPPING,
    message: "서버가 종료 중이라 실행 전 백업 회차를 돌리지 못해 실행하지 않았다 — 서버가 다시 켜진 뒤 실행한다",
  },
  "skipped-busy": {
    ok: false, status: 409, code: OPS_REPAIR_ERROR_CODES.BACKUP_BUSY,
    message: "다른 백업 회차가 도는 중이라 실행 전 백업을 돌리지 못했다 — 잠시 뒤 다시 실행한다",
  },
};

function isSkippedOutcome(outcome: BackupRunOutcome): outcome is BackupSkippedOutcome {
  return Object.hasOwn(SKIPPED_RESULTS, outcome);
}

export async function runPreWriteBackup(backup: MemoryApiDeps["backup"]): Promise<OpsRepairBackupResult> {
  if (backup === undefined || backup.runRoundNow === undefined) {
    return {
      ok: false, status: 503, code: OPS_REPAIR_ERROR_CODES.BACKUP_UNAVAILABLE,
      message: `백업 회차를 돌릴 수 없어 실행하지 않는다 — 파일 DB 로 부팅해 백업 스케줄러가 떠 있어야 한다(${BACKUP_ENABLED_SETTING_KEY})`,
    };
  }
  if (!backup.enabled) return { ...SKIPPED_RESULTS["skipped-disabled"] };
  await waitForFreeRoundName(backup.backupDir);
  const outcome = await backup.runRoundNow();
  if (isSkippedOutcome(outcome)) return { ...SKIPPED_RESULTS[outcome] };
  const last = getBackupStatus().lastResult;
  if (outcome !== "done") {
    const reason = last !== null && !last.ok ? `${last.error ?? "이유 없음"}${last.stage !== undefined ? ` (단계 ${last.stage})` : ""}` : "이유 기록 없음";
    return {
      ok: false, status: 500, code: OPS_REPAIR_ERROR_CODES.BACKUP_FAILED,
      message: `실행 전 백업 회차가 ${outcome === "aborted" ? "중단" : "실패"}해 실행하지 않았다: ${reason}`,
    };
  }
  if (last === null || !last.ok || last.roundDir === undefined) {
    throw new Error("runPreWriteBackup: 백업 회차가 done 인데 마지막 결과에 회차 폴더가 없다");
  }
  const round = basename(last.roundDir);
  if (!listVerifiedRounds(backup.backupDir).some((entry) => basename(entry.dir) === round)) {
    throw new Error(`runPreWriteBackup: 백업 회차 ${round} 가 검증 회차 목록에 없다`);
  }
  return { ok: true, round };
}

const ROUND_NAME_STEP_MS = 1000;
/** 이름이 빌 때까지 기다리는 최대 횟수 — 넘으면 그대로 회차를 돌려 백업이 이름 붙은 오류로 실패하게 둔다. */
const ROUND_NAME_MAX_WAITS = 3;

/**
 * 회차 폴더 이름은 초 단위라, 앞 실행의 회차와 같은 초에 새 회차를 돌리면 백업이 "회차 폴더가 이미 존재" 로 실패한다.
 * 지금 이름의 폴더가 이미 있으면 다음 초가 될 때까지 기다린다 — 실패를 숨기는 것이 아니라 이름이 겹치지 않게 차례를 맞춘다.
 * 깨어난 뒤 이름을 다시 본다: Windows 에서는 잠든 시간(단조 시계)이 다 지나도 Date.now 가 아직 앞 초를 가리킬 때가 있어
 * (작업 Ix1 에서 시험이 같은 초 이름으로 실패한 원인), 한 번만 자고 넘어가면 같은 이름으로 회차를 돌린다.
 */
async function waitForFreeRoundName(backupDir: string): Promise<void> {
  const zone = getConfiguredTimeZone();
  for (let attempt = 0; attempt < ROUND_NAME_MAX_WAITS; attempt += 1) {
    const now = Date.now();
    if (!existsSync(join(backupDir, roundDirName(now, zone)))) return;
    await Bun.sleep(ROUND_NAME_STEP_MS - (now % ROUND_NAME_STEP_MS) + 1);
  }
}
