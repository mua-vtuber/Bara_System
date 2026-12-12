/**
 * memory/backfill-attempts/contract.ts — 백필 실패 기록 관리 API 의 경로·요청·응답 형식 (2026-10-14 spec 5장).
 * 서버 라우트(server-internal/routes/backfill-attempts.ts)와 대시보드 패널이 같은 값을 쓰는 단일 출처다.
 * 대시보드 번들이 읽으므로 bun:sqlite·노드 전용 모듈을 import 하지 않는다.
 */
export {
  BACKFILL_ATTEMPT_KINDS,
  isBackfillAttemptKind,
  type BackfillAttemptKind,
  type BackfillAttemptStatus,
} from "../../db/store-internal/backfill-attempts-sql.ts";
import type { BackfillAttemptKind, BackfillAttemptStatus } from "../../db/store-internal/backfill-attempts-sql.ts";

export const BACKFILL_ATTEMPTS_STATUS_PATH = "/api/backfill-attempts/status";
export const BACKFILL_ATTEMPTS_RETRY_PATH = "/api/backfill-attempts/retry";

/** 상태 목록 한 줄. preview 는 노드 본문 앞부분, 시각은 설정 시간대 문자열("YYYY-MM-DD HH:MM:SS"). */
export interface BackfillAttemptStatusItem {
  targetKey: string;
  nodeId: number;
  preview: string;
  attemptCount: number;
  lastError: string;
  lastAttemptAt: string;
  status: BackfillAttemptStatus;
  /** 멈춤이면 null. */
  nextRetryAt: string | null;
}

/**
 * 저장 뒤 충돌 검사의 판정 상태(2026-12-08 단계 C 설계 16.9.5·16.10.5) — kind=conflict_scan 응답에만 실린다. 패널 머리가
 * 판정기 꺼짐 사유, 이어서 판정할 기록 수, AI 기록 판정 꺼짐으로 보내지 않은 쌍이 있는 기록 수, 재시작 안내를 보인다.
 */
export interface ConflictScanStatus {
  judgeEnabled: boolean;
  /** 판정 클라이언트 이름. 꺼져 있으면 null. */
  judgeModel: string | null;
  /** 꺼진 사유. 켜져 있으면 null. */
  reason: string | null;
  /** 표지가 partial 인 현재 원본 수(다음 회차에 이어서 판정). */
  partialTargets: number;
  /** 표지가 ai_blocked 인 현재 원본 수. */
  aiBlockedTargets: number;
  aiRecordsJudging: "on" | "off";
  /** AI 기록 판정이 꺼진 사유(설정 값·공급자). 켜져 있으면 null. */
  aiRecordsReason: string | null;
  /** 판정 예산 — 주기 검사 간격 하나에 실제 호출 수. */
  budgetPerWindow: number;
  /** 판정 AI 설정(추출 공급자·모델)을 바꾸면 재시작해야 반영된다는 안내를 보인다(판정기는 서버 시작 때 만든다). */
  restartNote: true;
}

/** GET 상태 응답. items 는 멈춤 먼저, 각 무리 안은 마지막 시도 최신 순, 최대 개수를 넘으면 truncated=true. */
export interface BackfillAttemptsStatusResponse {
  kind: BackfillAttemptKind;
  waitingRetry: number;
  stopped: number;
  items: BackfillAttemptStatusItem[];
  truncated: boolean;
  /** kind=conflict_scan 일 때만 있다. */
  scanStatus?: ConflictScanStatus;
}

/** POST 다시 시도 본문 — 고른 대상 또는 그 종류 전체. 줄을 지울 뿐 즉시 실행하지 않는다. */
export type BackfillRetryRequest =
  | { kind: BackfillAttemptKind; targetKeys: string[] }
  | { kind: BackfillAttemptKind; all: true };

export interface BackfillRetryResponse {
  cleared: number;
}
