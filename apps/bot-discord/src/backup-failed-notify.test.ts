/**
 * backup-failed-notify.test.ts — 백업 실패 DM 문구와 payload 검증 (G1c).
 *
 * 디스코드 게이트웨이는 실제로 못 띄우므로 DM 대상은 "보낸 글을 모아 두는 평범한 객체"
 * 한 개로 대신한다(인터페이스를 흉내 내는 클래스가 아니라 send 만 가진 값).
 */

import { describe, expect, test } from "bun:test";
import type { User } from "discord.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVENT_TYPES } from "../../memory/src/memory/events/event-contract.ts";
import {
  BACKUP_FAILED_EVENT_TYPE,
  BackupFailedPayloadError,
  formatBackupFailedDm,
  parseBackupFailedPayload,
  sendBackupFailedNotification,
} from "./backup-failed-notify.ts";

const VALID = {
  at: "2026-12-10T03:00:00.000Z",
  reason: "원본 데이터 파일을 열 수 없습니다 (memory.db)",
  stage: "snapshot",
  consecutiveFailures: 2,
};

function makeOwner(opts: { failSend?: boolean } = {}): { user: User; sent: string[] } {
  const sent: string[] = [];
  const user = {
    send: async (msg: string) => {
      if (opts.failSend) throw new Error("Cannot send messages to this user");
      sent.push(msg);
    },
  } as unknown as User;
  return { user, sent };
}

describe("서버 계약 공유", () => {
  test("이벤트 이름은 서버 EVENT_TYPES 의 값이고 payload 형을 따로 적지 않는다", () => {
    expect(BACKUP_FAILED_EVENT_TYPE).toBe(EVENT_TYPES.BACKUP_FAILED);
    const source = readFileSync(join(import.meta.dir, "backup-failed-notify.ts"), "utf-8");
    expect(source).toContain("EVENT_TYPES.BACKUP_FAILED");
    expect(source).toContain("BackupRoundFailure");
    expect(source).not.toMatch(/=\s*"backup_failed"/);
    expect(source).not.toMatch(/interface BackupFailedPayload/);
  });
});

describe("formatBackupFailedDm", () => {
  test("단계, 원인, 연속 횟수, 시각이 문구에 들어간다", () => {
    const text = formatBackupFailedDm(VALID);
    expect(text).toContain("snapshot");
    expect(text).toContain(VALID.reason);
    expect(text).toContain("2회");
    expect(text).toContain(VALID.at);
  });
});

describe("parseBackupFailedPayload", () => {
  test("JSON 문자열도 파싱된 객체도 받는다", () => {
    expect(parseBackupFailedPayload(JSON.stringify(VALID))).toEqual(VALID);
    expect(parseBackupFailedPayload(VALID)).toEqual(VALID);
  });

  test("칸이 빠지거나 형이 틀리면 BackupFailedPayloadError", () => {
    const bad: unknown[] = [
      "not json",
      null,
      [],
      { ...VALID, at: undefined },
      { ...VALID, reason: "" },
      { ...VALID, stage: 3 },
      { ...VALID, consecutiveFailures: 0 },
      { ...VALID, consecutiveFailures: 1.5 },
      { ...VALID, consecutiveFailures: "2" },
    ];
    for (const b of bad) {
      expect(() => parseBackupFailedPayload(b)).toThrow(BackupFailedPayloadError);
    }
  });
});

describe("sendBackupFailedNotification", () => {
  test("올바른 payload 면 DM 한 통, 오류 없음", async () => {
    const { user, sent } = makeOwner();
    const errors: Error[] = [];
    await sendBackupFailedNotification(
      { ownerUser: user, onError: (e) => errors.push(e) },
      VALID,
    );
    expect(sent.length).toBe(1);
    expect(sent[0]).toBe(formatBackupFailedDm(VALID));
    expect(errors.length).toBe(0);
  });

  test("모양이 틀리면 DM 없이 이름 붙은 오류가 한 번 나온다", async () => {
    const { user, sent } = makeOwner();
    const errors: Error[] = [];
    await sendBackupFailedNotification(
      { ownerUser: user, onError: (e) => errors.push(e) },
      { ...VALID, consecutiveFailures: -1 },
    );
    expect(sent.length).toBe(0);
    expect(errors.length).toBe(1);
    expect(errors[0]!.name).toBe("BackupFailedPayloadError");
    expect(errors[0]!.message).toContain("consecutiveFailures");
  });

  test("DM 전송이 실패하면 그 오류가 onError 로 나온다", async () => {
    const { user } = makeOwner({ failSend: true });
    const errors: Error[] = [];
    await sendBackupFailedNotification(
      { ownerUser: user, onError: (e) => errors.push(e) },
      VALID,
    );
    expect(errors.length).toBe(1);
    expect(errors[0]!.message).toContain("Cannot send messages");
  });
});
