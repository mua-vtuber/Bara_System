/**
 * backup-failed-notify.ts — 서버 백업 실패 이벤트를 주인에게 DM 으로 알린다.
 *
 * 권위: docs/decisions/2026-12-08-memory-defect-fixes-stage-g-spec.md 4장(G1c)
 *
 * 흐름:
 *   서버가 정기 백업 회차에서 실패하면 SSE 로 backup_failed 를 내보낸다
 *   (payload { at, reason, stage, consecutiveFailures }). 봇이 그 이벤트를 받으면
 *   sendBackupFailedNotification 이 주인 DM 한 통을 보낸다.
 *
 * 규칙:
 *   - payload 모양이 틀리면 DM 을 보내지 않고 BackupFailedPayloadError 를 onError 로
 *     드러낸다(조용히 버리지 않는다).
 *   - DM 전송 실패는 제안 알림(proposal-notify.ts)과 같이 onError 로 드러낸다.
 *   - reason 은 서버가 이미 절대 경로를 뺀 값이라 봇이 다시 가공하지 않는다.
 */

import type { User } from "discord.js";
import type { BackupRoundFailure } from "../../memory/src/backup/backup-cron.ts";
import { EVENT_TYPES } from "../../memory/src/memory/events/event-contract.ts";

/** SSE 로 오는 backup_failed 이벤트 이름. 서버의 EVENT_TYPES.BACKUP_FAILED 를 그대로 쓴다(두 벌로 적지 않는다). */
export const BACKUP_FAILED_EVENT_TYPE = EVENT_TYPES.BACKUP_FAILED;

/** 서버가 보내는 backup_failed payload. 서버의 BackupRoundFailure 와 같은 형이다(두 벌로 적지 않는다). */
export type BackupFailedPayload = BackupRoundFailure;

/** backup_failed payload 의 모양이 틀렸을 때 던지는(onError 로 넘기는) 오류. */
export class BackupFailedPayloadError extends Error {
  constructor(detail: string) {
    super(`backup_failed payload 모양이 틀립니다: ${detail}`);
    this.name = "BackupFailedPayloadError";
  }
}

/** 알림에 필요한 의존 — sendProposalNotification 이 받는 인자 객체와 같은 칸이다. */
export interface BackupFailedNotifyDeps {
  ownerUser: User;
  onError?: (err: Error) => void;
  log?: (msg: string) => void;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v.trim().length === 0) {
    throw new BackupFailedPayloadError(`${key} 칸이 비어 있지 않은 문자열이 아닙니다`);
  }
  return v;
}

/**
 * payload 를 검증해 돌려준다. SSE data 원문(JSON 문자열)과 이미 파싱된 값을 모두 받는다.
 * 모양이 틀리면 BackupFailedPayloadError 를 던진다.
 */
export function parseBackupFailedPayload(payload: unknown): BackupFailedPayload {
  let value: unknown = payload;
  if (typeof payload === "string") {
    try {
      value = JSON.parse(payload);
    } catch (err) {
      throw new BackupFailedPayloadError(
        `JSON 으로 읽을 수 없습니다 (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BackupFailedPayloadError("객체가 아닙니다");
  }
  const obj = value as Record<string, unknown>;
  const consecutiveFailures = obj["consecutiveFailures"];
  if (
    typeof consecutiveFailures !== "number" ||
    !Number.isInteger(consecutiveFailures) ||
    consecutiveFailures < 1
  ) {
    throw new BackupFailedPayloadError("consecutiveFailures 칸이 1 이상의 정수가 아닙니다");
  }
  return {
    at: requireString(obj, "at"),
    reason: requireString(obj, "reason"),
    stage: requireString(obj, "stage"),
    consecutiveFailures,
  };
}

/** 검증된 payload 를 주인이 읽을 DM 문구로 풀어쓴다(단계·원인·연속 횟수·시각). */
export function formatBackupFailedDm(payload: BackupFailedPayload): string {
  return [
    "서버 백업이 실패했습니다.",
    `실패한 단계: ${payload.stage}`,
    `원인: ${payload.reason}`,
    `연속 실패: ${payload.consecutiveFailures}회`,
    `시각: ${payload.at}`,
  ].join("\n");
}

/**
 * backup_failed 를 받은 뒤 주인에게 DM 한 통을 보낸다.
 * - payload 모양이 틀리면 DM 없이 BackupFailedPayloadError 를 onError 로 넘긴다.
 * - DM 전송 실패도 onError 로 넘긴다(조용히 삼키지 않는다).
 */
export async function sendBackupFailedNotification(
  deps: BackupFailedNotifyDeps,
  payload: unknown,
): Promise<void> {
  const onError = deps.onError ?? (() => {});
  const log = deps.log ?? (() => {});

  let parsed: BackupFailedPayload;
  try {
    parsed = parseBackupFailedPayload(payload);
  } catch (err) {
    onError(err instanceof Error ? err : new Error(String(err)));
    return;
  }

  try {
    await deps.ownerUser.send(formatBackupFailedDm(parsed));
  } catch (err) {
    onError(err instanceof Error ? err : new Error(String(err)));
    return;
  }
  log(`백업 실패 알림 DM 전송 (연속 ${parsed.consecutiveFailures}회, 단계 ${parsed.stage})`);
}
