/**
 * backup-manifest 시험 — 실제 파일 시스템으로 manifest 2판·원자적 쓰기·회차 이름·검증 회차 목록·
 * 내려받기 임시 폴더 정리를 검증한다(단계 G 설계 2.5). 가짜 구현체 없음.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOWNLOAD_TEMP_DIR } from "./backup-constants.ts";
import {
  BACKUP_MANIFEST_VERSION,
  MANIFEST_NAME,
  ROUND_DIR_PATTERN,
  cleanupDownloadTemp,
  isVerifiedManifest,
  listValidRounds,
  listVerifiedRounds,
  readManifest,
  roundDirName,
  writeManifest,
  type BackupManifest,
} from "./backup-manifest.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function newBackupDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bara-manifest-"));
  dirs.push(dir);
  return dir;
}

const SHA = "b".repeat(64);

function v1Manifest(epochMs: number, timestamp: string): BackupManifest {
  return {
    timestamp,
    epochMs,
    appVersion: "0.1.0",
    schemaVersion: 53,
    files: [{ name: "bara.sqlite", bytes: 10 }],
    assets: [],
    durationMs: 5,
  };
}

function v2Manifest(epochMs: number, timestamp: string): BackupManifest {
  return {
    ...v1Manifest(epochMs, timestamp),
    manifestVersion: BACKUP_MANIFEST_VERSION,
    files: [{ name: "bara.sqlite", bytes: 10, sha256: SHA }],
    verification: {
      quickCheck: "ok",
      schemaVersion: 53,
      tableCounts: { knowledge_nodes: 1 },
      comparedTables: { knowledge_nodes: { before: 1, snapshot: 1, after: 1 } },
      verifiedAt: "2026-12-08T03:00:00.000Z",
    },
  };
}

function writeRound(backupDir: string, name: string, m: BackupManifest): string {
  const dir = join(backupDir, name);
  mkdirSync(dir, { recursive: true });
  writeManifest(dir, m);
  return dir;
}

describe("roundDirName · ROUND_DIR_PATTERN", () => {
  test("시간대 벽시계 기준 round-YYYYMMDD-HHMMSS — 서울 시각으로 날짜가 넘어간다", () => {
    // 2026-12-08T15:30:05Z = 서울 2026-12-09 00:30:05
    const name = roundDirName(Date.UTC(2026, 11, 8, 15, 30, 5), "Asia/Seoul");
    expect(name).toBe("round-20261209-003005");
    expect(ROUND_DIR_PATTERN.test(name)).toBe(true);
    expect(roundDirName(Date.UTC(2026, 11, 8, 15, 30, 5), "UTC")).toBe("round-20261208-153005");
  });

  test("다른 폴더 이름은 모양에 맞지 않는다", () => {
    for (const bad of ["pre-migration", "assets-mirror", DOWNLOAD_TEMP_DIR, "round-2026-12-08", "round-20261208-1530"]) {
      expect(ROUND_DIR_PATTERN.test(bad)).toBe(false);
    }
  });
});

describe("writeManifest — 원자적 쓰기", () => {
  test("쓴 뒤 임시 파일이 남지 않고 다시 읽으면 같은 내용", () => {
    const backupDir = newBackupDir();
    const dir = writeRound(backupDir, "round-20261208-030000", v2Manifest(1000, "2026-12-08 03:00:00"));
    expect(readdirSync(dir)).toEqual([MANIFEST_NAME]);
    expect(readManifest(dir)).toEqual(v2Manifest(1000, "2026-12-08 03:00:00"));
  });

  test("같은 폴더에 다시 쓰면 덮어쓰고 임시 파일은 남지 않는다", () => {
    const backupDir = newBackupDir();
    const dir = writeRound(backupDir, "round-20261208-030000", v1Manifest(1000, "2026-12-08 03:00:00"));
    writeManifest(dir, v2Manifest(1000, "2026-12-08 03:00:00"));
    expect(readdirSync(dir)).toEqual([MANIFEST_NAME]);
    expect(readManifest(dir)?.manifestVersion).toBe(BACKUP_MANIFEST_VERSION);
  });

  test("폴더가 없으면 던지고 임시 파일을 남기지 않는다", () => {
    const backupDir = newBackupDir();
    expect(() => writeManifest(join(backupDir, "round-missing"), v2Manifest(1, "x"))).toThrow();
    expect(readdirSync(backupDir)).toEqual([]);
  });
});

describe("listVerifiedRounds", () => {
  test("옛 manifest(2판 칸 없음)는 listValidRounds 에 있고 listVerifiedRounds 에 없다", () => {
    const backupDir = newBackupDir();
    writeRound(backupDir, "round-20261201-030000", v1Manifest(1000, "2026-12-01 03:00:00"));
    expect(listValidRounds(backupDir).length).toBe(1);
    expect(listVerifiedRounds(backupDir)).toEqual([]);
  });

  test("검증 회차만, epochMs 오름차순(timestamp 글자 순서와 달라도)", () => {
    const backupDir = newBackupDir();
    // timestamp 글자 순서와 epochMs 순서를 일부러 엇갈리게 둔다(시간대가 바뀐 경우).
    writeRound(backupDir, "round-20261203-030000", v2Manifest(3000, "2026-12-01 03:00:00"));
    writeRound(backupDir, "round-20261201-030000", v2Manifest(1000, "2026-12-03 03:00:00"));
    writeRound(backupDir, "round-20261202-030000", v2Manifest(2000, "2026-12-02 03:00:00"));
    writeRound(backupDir, "round-20261204-030000", v1Manifest(4000, "2026-12-04 03:00:00"));
    // 이름 모양이 다른 폴더는 2판 manifest 가 있어도 회차가 아니다.
    writeRound(backupDir, "round-extra", v2Manifest(5000, "2026-12-05 03:00:00"));
    const verified = listVerifiedRounds(backupDir);
    expect(verified.map((r) => r.manifest.epochMs)).toEqual([1000, 2000, 3000]);
  });

  test("백업 폴더가 없으면 회차 0개", () => {
    expect(listVerifiedRounds(join(newBackupDir(), "none"))).toEqual([]);
  });
});

describe("isVerifiedManifest", () => {
  test("2판 + 검증 기록 + 모든 파일 sha256 이면 참", () => {
    expect(isVerifiedManifest(v2Manifest(1, "x"))).toBe(true);
  });

  test("하나라도 빠지면 거짓", () => {
    const base = v2Manifest(1, "x");
    expect(isVerifiedManifest({ ...base, manifestVersion: undefined })).toBe(false);
    expect(isVerifiedManifest({ ...base, verification: undefined })).toBe(false);
    expect(isVerifiedManifest({ ...base, files: [] })).toBe(false);
    expect(isVerifiedManifest({ ...base, files: [...base.files, { name: "memory-settings.json", bytes: 2 }] })).toBe(false);
    expect(isVerifiedManifest({ ...base, files: [{ name: "bara.sqlite", bytes: 10, sha256: "xyz" }] })).toBe(false);
    expect(isVerifiedManifest({ ...base, verification: { ...base.verification!, schemaVersion: 52 } })).toBe(false);
  });
});

describe("cleanupDownloadTemp", () => {
  test("download-tmp 안의 남은 폴더·파일을 지우고 경로를 돌려준다. 회차 폴더는 그대로", () => {
    const backupDir = newBackupDir();
    const round = writeRound(backupDir, "round-20261208-030000", v2Manifest(1, "x"));
    const tempRoot = join(backupDir, DOWNLOAD_TEMP_DIR);
    mkdirSync(join(tempRoot, "dl-abc"), { recursive: true });
    writeFileSync(join(tempRoot, "dl-abc", "bara-download.zip"), "zip");
    writeFileSync(join(tempRoot, "stray.tmp"), "x");
    const removed = cleanupDownloadTemp(backupDir);
    expect(removed.sort()).toEqual([join(tempRoot, "dl-abc"), join(tempRoot, "stray.tmp")].sort());
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(existsSync(round)).toBe(true);
  });

  test("임시 폴더가 없으면 지운 것 없음", () => {
    expect(cleanupDownloadTemp(newBackupDir())).toEqual([]);
  });
});
