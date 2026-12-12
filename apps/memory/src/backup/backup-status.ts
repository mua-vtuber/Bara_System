/**
 * 백업 마지막 결과 — 프로세스 메모리 싱글턴. (spec D1-e, 단계 G 설계 3.3)
 *
 * 디스크가 죽어 백업이 실패해도 상태 라우트는 이 메모리 값으로 회신할 수 있어야 하므로
 * 마지막 결과·다음 실행 시각·건강 기록 쓰기 실패를 모듈 변수에도 둔다. 단계 G 부터 회차 결과는
 * 디스크(`<backupDir>/backup-health.json`, backup-health.ts)에도 남는다 — 재시작 뒤의 연속 실패 수·
 * 마지막 실패는 그 파일이 출처이고, 이 메모리 값은 "이번 가동 중"의 결과다. 프로세스 재시작 시 null 로
 * 초기화되는 것은 "이번 가동 중 백업 이력 없음"이라는 사실 그대로다.
 * 갱신 주체: backup cron 이 회차 성공/실패, 다음 실행 시각, 건강 기록 쓰기 실패를 기록한다.
 */
export interface BackupStatusSnapshot {
  /**
   * 이번 가동의 마지막 회차 결과. `warning` 은 성공한 회차가 남긴 경고(바깥용 글) — 지금은 상해서 사본에서 뺀 첨부
   * (corrupt-assets.ts corruptAssetsReason)뿐이다. 경고가 없으면 칸이 없다.
   */
  lastResult: { ok: boolean; at: string; roundDir?: string; error?: string; stage?: string; warning?: string } | null;
  /** ISO — cron 이 갱신. null = 예약 없음. */
  nextRunAt: string | null;
  /**
   * 건강 기록 파일을 쓰지 못했거나(깨져 있어 덮어쓰지 않은 경우 포함) 마지막으로 남은 이유. null = 마지막
   * 기록이 제대로 쓰였다. 회차 결과와는 따로다 — 회차는 성공했어도 기록만 못 남겼을 수 있다.
   */
  healthWriteError: string | null;
}

let lastResult: BackupStatusSnapshot["lastResult"] = null;
let nextRunAt: string | null = null;
let healthWriteError: string | null = null;

export function getBackupStatus(): BackupStatusSnapshot {
  // 호출자가 스냅샷을 변형해도 싱글턴 원본이 오염되지 않게 복사본을 준다.
  return {
    lastResult: lastResult === null ? null : { ...lastResult },
    nextRunAt,
    healthWriteError,
  };
}

/** `warning` 은 회차는 성공했지만 알려야 할 일(바깥용 글). 없으면 넘기지 않는다. */
export function recordBackupSuccess(at: string, roundDir: string, warning?: string): void {
  lastResult = warning === undefined ? { ok: true, at, roundDir } : { ok: true, at, roundDir, warning };
}

/** `error` 는 바깥용 이유(public-reason.ts), `stage` 는 멈춘 단계 이름. 둘 다 대시보드 상태 줄로 나간다. */
export function recordBackupFailure(at: string, error: string, stage: string): void {
  lastResult = { ok: false, at, error, stage };
}

export function recordNextRunAt(iso: string | null): void {
  nextRunAt = iso;
}

/** 건강 기록을 쓰지 못한 이유(null = 이번 기록은 제대로 쓰였다). */
export function recordHealthWriteError(message: string | null): void {
  healthWriteError = message;
}

/**
 * 테스트 격리 전용 — 싱글턴 상태를 초기 가동 상태(이력 없음)로 되돌린다.
 * 프로덕션 코드는 이 함수를 호출하지 않는다. 여러 테스트 파일이 같은 프로세스에서
 * 이 모듈을 공유하므로, 한 테스트가 남긴 상태가 다른 테스트로 새지 않게 하는 seam.
 */
export function resetBackupStatus(): void {
  lastResult = null;
  nextRunAt = null;
  healthWriteError = null;
}
