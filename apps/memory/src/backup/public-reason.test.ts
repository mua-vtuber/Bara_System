/**
 * public-reason 시험 — 바깥으로 내보내는 백업 실패 이유를 알려진 재료(바깥용 문장·오류 코드·파일 이름)로만 짓는지
 * (판정 R105 뒤처리 Gx5). 오류 원문은 어떤 모양이든 바깥 이유에 들어가지 않아야 한다. 실제 파일 시스템 오류를
 * 실제 임시 폴더에서 일으켜 확인한다. 가짜 구현체 없음.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackupHealthReadError, BACKUP_HEALTH_FILE, readBackupHealth } from "./backup-health.ts";
import { BackupError } from "./backup-runner.ts";
import { SnapshotJobError } from "./backup-verify.ts";
import { OFFSITE_RECEIPTS_FILE, OffsiteReceiptReadError, readOffsiteReceipt } from "./offsite-receipts.ts";
import { fileNameOf, publicBackupReason, UNEXPECTED_FAILURE_TEXT } from "./public-reason.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** 공백·작은따옴표가 든 폴더 이름 안의 임시 폴더(지어낸 이름). */
function trickyDir(): string {
  const root = mkdtempSync(join(tmpdir(), "bara-gx5-"));
  dirs.push(root);
  const dir = join(root, "O'Neil secret dir", "deep folder");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 실제 파일 시스템 오류 하나(없는 파일 읽기). */
function realEnoent(dir: string, name: string): Error {
  try {
    readFileSync(join(dir, name));
  } catch (e) {
    return e as Error;
  }
  throw new Error("없는 파일 읽기가 실패하지 않았다");
}

const LEAK_WORDS = ["O'Neil", "secret", "deep folder", "bara-gx5-", "Users", "home", "bob", "Brien", "nas", "srv"];

function expectNoLeak(reason: string): void {
  for (const word of LEAK_WORDS) expect(reason).not.toContain(word);
}

describe("publicBackupReason — 우리 오류가 아닌 오류의 원문은 나가지 않는다", () => {
  // 앞선 글 지우개(정규식)가 새던 모양들(Gx1·Gx4 검증 기록)과 흔한 모양을 모두 넣는다.
  const RAW_MESSAGES = [
    "GET http://nas/a,/home/bob/secret/b.db 실패",
    "GET http://nas/a(/home/bob/secret/b.db) 실패",
    "open C://Users/bob/secret/b.db 실패",
    "ENOENT: no such file or directory, open 'C:\\Users\\O'Brien\\secret dir\\bara.sqlite'",
    "열 수 없다(C:\\Users\\John Smith\\AppData\\Local\\Bara Pet\\data\\bara.sqlite): disk full",
    "open /home/jane doe/.local/share/bara pet/backups/round-20261211-040000 failed",
    'rename "/srv/bara data/backups/health file.json" 실패',
    "복사 실패: \\\\home nas\\shared folder\\backups\\round-20261211-040000 에 쓸 수 없다",
    "file:///home/bob/secret/b.db 열기 실패",
  ];

  for (const message of RAW_MESSAGES) {
    test(`원문 "${message.slice(0, 40)}…" 은 바깥 이유에 없다`, () => {
      const { reason, stage } = publicBackupReason(new Error(message));
      expect(reason).toBe(`${UNEXPECTED_FAILURE_TEXT}(Error)`);
      expect(stage).toBe("unknown");
      expectNoLeak(reason);
    });
  }

  test("실제 파일 시스템 오류는 오류 코드와 파일 이름만 남는다(공백·작은따옴표 든 폴더)", () => {
    const dir = trickyDir();
    const err = realEnoent(dir, "missing health.json");
    // 원문에는 폴더 구조가 다 들어 있다 — 서버 로그에는 그대로 남는다.
    expect(err.message).toContain("secret dir");
    const { reason } = publicBackupReason(err);
    expect(reason).toBe(`${UNEXPECTED_FAILURE_TEXT}(Error) (코드 ENOENT, 파일 missing health.json)`);
    expectNoLeak(reason);
  });

  test("오류가 아닌 값은 글로 바꾸지 않고 '예상 밖 오류'만, 단계 칸이 있으면 단계를 쓴다", () => {
    expect(publicBackupReason("C:\\Users\\bob\\secret\\b.db 실패")).toEqual({ reason: UNEXPECTED_FAILURE_TEXT, stage: "unknown" });
    expect(publicBackupReason({ stage: "copy", message: "/home/bob/secret" })).toEqual({ reason: UNEXPECTED_FAILURE_TEXT, stage: "copy" });
    expect(publicBackupReason(null)).toEqual({ reason: UNEXPECTED_FAILURE_TEXT, stage: "unknown" });
  });

  test("모양이 맞지 않는 코드·오류 이름은 버린다(원문이 그쪽 칸으로 새지 않게)", () => {
    const err = Object.assign(new Error("x"), { code: "open /home/bob/secret", path: 42 });
    err.name = "Bad Name /home/bob";
    expect(publicBackupReason(err).reason).toBe(UNEXPECTED_FAILURE_TEXT);
  });

  test("원인 사슬이 고리를 이뤄도 멈춘다", () => {
    const a = new Error("a") as Error & { cause?: unknown };
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(publicBackupReason(a).reason).toBe(`${UNEXPECTED_FAILURE_TEXT}(Error)`);
  });
});

describe("publicBackupReason — 우리 오류는 바깥용 문장을 스스로 지닌다", () => {
  test("BackupError: 문장 + 원인 오류의 코드·파일 이름, 단계는 따로", () => {
    const dir = trickyDir();
    const cause = realEnoent(dir, "settings.json");
    const err = new BackupError("copy", `설정 복사 실패: ${cause.message}`, { publicMessage: "설정 복사 실패", cause });
    expect(err.message).toContain("secret dir");
    expect(err.cause).toBe(cause);
    const { reason, stage } = publicBackupReason(err);
    expect(stage).toBe("copy");
    expect(reason).toBe("설정 복사 실패 (코드 ENOENT, 파일 settings.json)");
    expectNoLeak(reason);
  });

  test("던지는 자리가 넘긴 경로는 원인 오류의 경로보다 앞서고, 이름만 나간다", () => {
    const dir = trickyDir();
    const err = new BackupError("setup", "회차 폴더가 이미 존재", {
      publicMessage: "회차 폴더가 이미 존재",
      path: join(dir, "round-20261212-040000"),
      cause: realEnoent(dir, "other.json"),
    });
    expect(publicBackupReason(err).reason).toBe("회차 폴더가 이미 존재 (코드 ENOENT, 파일 round-20261212-040000)");
  });

  test("겹겹이 감싼 우리 오류(BackupError ← SnapshotJobError ← fs 오류)도 안쪽 재료가 올라온다", () => {
    const dir = trickyDir();
    const inner = new SnapshotJobError("hash", "sha256 실패", {
      publicMessage: "스냅샷 sha256 계산 실패",
      path: join(dir, "bara.sqlite"),
      cause: realEnoent(dir, "bara.sqlite"),
    });
    const outer = new BackupError(inner.stage, `백업 회차 실패: ${inner.message}`, { publicMessage: inner.publicMessage, cause: inner });
    const { reason, stage } = publicBackupReason(outer);
    expect(stage).toBe("hash");
    expect(reason).toBe("스냅샷 sha256 계산 실패 (코드 ENOENT, 파일 bara.sqlite)");
  });

  test("일꾼이 보낸 코드처럼 직접 준 코드는 원인 오류의 코드보다 앞선다", () => {
    const err = new SnapshotJobError("vacuum", "VACUUM INTO 실패", {
      publicMessage: "VACUUM INTO 실패", code: "SQLITE_FULL", path: "bara.sqlite", cause: Object.assign(new Error("x"), { code: "EIO" }),
    });
    expect(publicBackupReason(err).reason).toBe("VACUUM INTO 실패 (코드 SQLITE_FULL, 파일 bara.sqlite)");
  });

  test("건강 기록 읽기 오류: JSON 해석 원문(파일 내용 조각)이 나가지 않는다", () => {
    const dir = trickyDir();
    writeFileSync(join(dir, BACKUP_HEALTH_FILE), '{"path": "/home/bob/secret/b.db", broken');
    let caught: unknown;
    try {
      readBackupHealth(dir);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BackupHealthReadError);
    const { reason } = publicBackupReason(caught);
    expect(reason).toBe(`${BACKUP_HEALTH_FILE} 가 JSON 이 아니다`);
    expectNoLeak(reason);
  });

  test("서버 밖 사본 영수증 읽기 오류도 같은 방식", () => {
    const dir = trickyDir();
    writeFileSync(join(dir, OFFSITE_RECEIPTS_FILE), "C:\\Users\\bob\\secret not json");
    let caught: unknown;
    try {
      readOffsiteReceipt(dir);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(OffsiteReceiptReadError);
    expect(publicBackupReason(caught).reason).toBe(`${OFFSITE_RECEIPTS_FILE} 가 JSON 이 아니다`);
  });
});

describe("fileNameOf", () => {
  test("Windows·POSIX 구분 기호와 끝 구분 기호, 제어 문자", () => {
    expect(fileNameOf("C:\\Users\\O'Neil\\a b\\bara.sqlite")).toBe("bara.sqlite");
    expect(fileNameOf("/home/x/backups/round-1/")).toBe("round-1");
    expect(fileNameOf("bara.sqlite")).toBe("bara.sqlite");
    expect(fileNameOf("/")).toBeUndefined();
    expect(fileNameOf("/tmp/a\nb.db")).toBe("a?b.db");
  });
});
