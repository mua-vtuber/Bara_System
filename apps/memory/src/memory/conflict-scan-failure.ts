/**
 * memory/conflict-scan-failure.ts — 저장 뒤 문장 단위 충돌 검사(C-3b)의 실패 분류
 * (2026-12-08 단계 C 설계 16.8.3, 판정 R74 C-M3).
 *
 * 백필의 classifyBackfillFailure 는 LLM 오류만 나누고 나머지를 모두 "기록 하나의 실패"로 센다. 그러면 임베딩 모델이
 * 안 올라온 것처럼 서버 전체의 원인도 기록마다 세어져, 쌓인 기록이 전부 멈춤(terminal_failure)이 될 수 있다.
 * 그래서 이 검사는 전용 분류를 쓴다.
 *
 *   server_wide — 서버 전체의 원인. 기록 표에 쓰지 않고 회차(주기 검사)나 대기열을 멈춘다. 원인이 풀리면 표지가 없는
 *                 대상을 주기 검사가 다시 집는다.
 *     embedder_not_ready      EmbedderNotReadyError(bge-m3 미적재·적재 실패)
 *     embedding_dim_mismatch  EmbeddingDimMismatchError(db/vec-dimension-guard.ts)
 *     database_unavailable    SQLite 오류 코드 SQLITE_BUSY·LOCKED·IOERR·FULL·READONLY·CANTOPEN. bun:sqlite 의
 *                             SQLiteError.code 는 확장 코드(예: SQLITE_IOERR_WRITE, SQLITE_BUSY_SNAPSHOT)라 기본 코드와
 *                             같거나 "기본 코드_" 로 시작하면 그 갈래로 본다.
 *     judge_unavailable       판정 LLM 을 지금 쓸 수 없다(설계 16.9.3, 판정 R83). 백필의 classifyBackfillFailure 를 그대로
 *                             빌려, 그 함수가 uncounted(429·5xx)나 응답이 아예 없는 stop_cycle(연결 거부·끊김, 외부
 *                             취소)로 보는 오류다. 판정기가 없는데 판정을 부른 ConflictJudgeUnavailableError 도 여기다.
 *   counted     — 그 밖. 이 기록 하나의 실패로 센다. 판정 LLM 의 시간 초과·그 밖의 4xx(401·403·404 포함 — 백필은 이것을
 *                 설정 문제로 회차를 멈추지만 판정 R83 은 센 실패로 정했다), 깨진 응답(ConflictVerdictParseError),
 *                 잘린 응답(ConflictJudgeOutputTruncatedError)도 센 실패다(백필이 잘림을 terminal 로 보는 것과 다르다 —
 *                 판정 잘림은 그 쌍의 실패로 센다).
 *
 * 오류 문장은 파싱하지 않는다 — 오류 클래스와 SQLite 코드 칸만 본다. 다른 오류가 cause 로 감싼 경우도 cause 를 따라가
 * 같은 규칙으로 본다(깊이 상한을 둬 순환 cause 에서도 끝난다).
 */

import { EmbedderNotReadyError } from "../embedding/bge-m3.ts";
import { EmbeddingDimMismatchError } from "../db/vec-dimension-guard.ts";
import { classifyBackfillFailure } from "./backfill-attempts/classify.ts";
import { ConflictJudgeOutputTruncatedError, ConflictJudgeUnavailableError, ConflictVerdictParseError } from "./conflict-judge.ts";

export const CONFLICT_SCAN_SERVER_REASONS = [
  "embedder_not_ready", "embedding_dim_mismatch", "database_unavailable", "judge_unavailable",
] as const;
export type ConflictScanServerReason = (typeof CONFLICT_SCAN_SERVER_REASONS)[number];

export type ConflictScanFailureClass =
  | { klass: "server_wide"; reason: ConflictScanServerReason }
  | { klass: "counted" };

/** 서버를 쓸 수 없다고 보는 SQLite 기본 오류 코드(설계 16.8.3 표). */
const DATABASE_UNAVAILABLE_CODES: readonly string[] = [
  "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_IOERR", "SQLITE_FULL", "SQLITE_READONLY", "SQLITE_CANTOPEN",
];

/** cause 를 따라가는 최대 깊이 — 순환 cause 에서도 끝나게 한다. */
const MAX_CAUSE_DEPTH = 5;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 서버 전체 원인으로 검사를 멈췄다 — 로그와 회차 요약에 그대로 남는 이름 붙은 오류. */
export class ConflictScanServerError extends Error {
  override readonly cause: unknown;
  readonly reason: ConflictScanServerReason;

  constructor(reason: ConflictScanServerReason, cause: unknown) {
    super(`conflict scan stopped: ${reason} — ${messageOf(cause)}`);
    this.name = "ConflictScanServerError";
    this.reason = reason;
    this.cause = cause;
  }
}

function sqliteCodeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === "SQLiteError" && typeof record.code === "string" ? record.code : null;
}

function isDatabaseUnavailableCode(code: string): boolean {
  return DATABASE_UNAVAILABLE_CODES.some((base) => code === base || code.startsWith(`${base}_`));
}

/**
 * 판정 LLM 오류가 "지금 판정기를 쓸 수 없음"인가(판정 R83) — 백필 분류의 uncounted(429·5xx)와, 응답이 아예 없는
 * stop_cycle(연결 거부·끊김, 외부 취소). 그 밖의 4xx(401·403·404 포함)·깨진 응답·잘린 응답은 그 기록의 센 실패다.
 */
function isJudgeUnavailable(error: unknown): boolean {
  if (error instanceof ConflictJudgeUnavailableError) return true;
  if (error instanceof ConflictVerdictParseError || error instanceof ConflictJudgeOutputTruncatedError) return false;
  const verdict = classifyBackfillFailure(error);
  if (verdict.klass === "uncounted") return true;
  return verdict.klass === "stop_cycle" && verdict.reason !== "config";
}

function serverReasonOf(error: unknown, depth: number): ConflictScanServerReason | null {
  if (error instanceof ConflictScanServerError) return error.reason;
  if (error instanceof EmbedderNotReadyError) return "embedder_not_ready";
  if (isJudgeUnavailable(error)) return "judge_unavailable";
  if (error instanceof EmbeddingDimMismatchError) return "embedding_dim_mismatch";
  const code = sqliteCodeOf(error);
  if (code !== null && isDatabaseUnavailableCode(code)) return "database_unavailable";
  if (depth < MAX_CAUSE_DEPTH && error instanceof Error && error.cause !== undefined) {
    return serverReasonOf(error.cause, depth + 1);
  }
  return null;
}

export function classifyConflictScanFailure(error: unknown): ConflictScanFailureClass {
  const reason = serverReasonOf(error, 0);
  return reason === null ? { klass: "counted" } : { klass: "server_wide", reason };
}
