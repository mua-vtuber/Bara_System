/**
 * test-utils/backup-round-fixture.ts — 백업 회차 폴더를 자료로 만든다(시험 전용 fixture).
 *
 * 검증된 2판 회차와 검증 기록 없는 1판 회차를 실제 `writeManifest` 로 써서 `listVerifiedRounds`·`listValidRounds` 가
 * 읽는 모양 그대로 둔다. 인터페이스를 가짜로 구현하지 않고 파일만 만든다.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { roundDirName, writeManifest, type BackupManifest } from "../backup/backup-manifest.ts";
import { formatInZone, getConfiguredTimeZone } from "../db/store-internal/helpers.ts";

function baseManifest(epochMs: number): BackupManifest {
  return {
    timestamp: formatInZone(new Date(epochMs), getConfiguredTimeZone()),
    epochMs,
    appVersion: "0.0.0-test",
    schemaVersion: 1,
    files: [{ name: "memory.sqlite", bytes: 1, sha256: "a".repeat(64) }],
    assets: [],
    durationMs: 1,
  };
}

function roundDirOf(backupDir: string, epochMs: number): string {
  const dir = join(backupDir, roundDirName(epochMs, getConfiguredTimeZone()));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * `epochMs` 시각의 검증된 회차(2판 + 검증 기록 + 파일 sha256)를 만들고 회차 폴더 경로를 돌려준다.
 * `extra` 는 manifest 칸을 덧씌운다(예: 상해 빠진 첨부 목록 corruptAssets).
 */
export function writeVerifiedRoundFixture(backupDir: string, epochMs: number, extra: Partial<BackupManifest> = {}): string {
  const dir = roundDirOf(backupDir, epochMs);
  writeManifest(dir, {
    ...baseManifest(epochMs),
    ...extra,
    manifestVersion: 2,
    verification: {
      quickCheck: "ok",
      schemaVersion: 1,
      tableCounts: {},
      comparedTables: {},
      verifiedAt: new Date(epochMs).toISOString(),
    },
  });
  return dir;
}

/** `epochMs` 시각의 옛 회차(1판 — 검증 기록 없음)를 만들고 회차 폴더 경로를 돌려준다. */
export function writeUnverifiedRoundFixture(backupDir: string, epochMs: number): string {
  const dir = roundDirOf(backupDir, epochMs);
  writeManifest(dir, baseManifest(epochMs));
  return dir;
}
