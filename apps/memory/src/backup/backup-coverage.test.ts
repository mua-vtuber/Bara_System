/**
 * 서버 백업·다운로드에서 "빠진 표·빠진 설정 없음" 검사(단계 G 설계 9.3). 표 목록은 원본 DB 의 실제 sqlite_master 에서
 * 읽고, 설정은 부팅과 같은 검사(checkLoadedSettings)로 읽는다. 고정 개수를 단언하지 않으므로 이행이 표를 더해도 이 파일을
 * 고칠 필요가 없다. 실제 SQLite·실제 스냅샷 일꾼·실제 ZIP 을 쓴다(가짜 구현 없음).
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Hono } from "hono";
import { CURRENT_SCHEMA_VERSION } from "../db/migrations.ts";
import { cleanupTempDir } from "../db/wal-test-helpers.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import { checkLoadedSettings } from "../settings/memory-settings-check.ts";
import { registerBackupRoutes } from "../server-internal/routes/backup.ts";
import { resetBackupStatus } from "./backup-status.ts";
import { runBackupRound } from "./backup-runner.ts";
import { readDownloadBackup } from "./download-backup.ts";
import { depsOf, makeEnv, type BackupTestEnv } from "./backup-test-env.ts";

const envs: BackupTestEnv[] = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.db.close();
    cleanupTempDir(e.dir);
  }
  resetBackupStatus();
});

/** 기본값과 다른 사용자 값 — 백업 안의 설정 파일이 원본 그대로인지 보는 표지. */
const USER_INDEX_MODE_LIMIT = MEMORY_DEFAULTS.search.indexModeLimit - 5;

function setup(): BackupTestEnv {
  const e = makeEnv();
  envs.push(e);
  writeFileSync(e.settingsPath, JSON.stringify({ time: { zone: "Asia/Seoul" }, search: { indexModeLimit: USER_INDEX_MODE_LIMIT } }));
  return e;
}

/** sqlite_master 의 모든 표(sqlite_ 내부 표 제외, 가상 표·그림자 표 포함). */
function tablesOf(db: Database): string[] {
  return (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name").all() as Array<{ name: string }>)
    .map((r) => r.name);
}

/** 객체의 잎 경로("search.indexModeLimit"). 배열과 원시값이 잎이다. */
function leafPaths(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key));
}

function expectSettingsComplete(raw: Record<string, unknown>, source: string): void {
  const { merged } = checkLoadedSettings(raw, source);
  const present = new Set(leafPaths(merged));
  expect(leafPaths(MEMORY_DEFAULTS).filter((path) => !present.has(path))).toEqual([]);
  expect(merged.search.indexModeLimit).toBe(USER_INDEX_MODE_LIMIT);
}

test("서버 회차: 스냅샷 검증 기록의 표 목록이 원본 sqlite_master 표 전부와 같고, 설정 파일이 부팅 검사로 모든 설정을 낸다", async () => {
  const e = setup();
  const { roundDir, manifest } = await runBackupRound(depsOf(e), new AbortController().signal);
  const sourceTables = tablesOf(e.db);
  expect(sourceTables.length).toBeGreaterThan(0);
  expect(Object.keys(manifest.verification!.tableCounts).sort()).toEqual(sourceTables);

  // 회차 안의 스냅샷 파일 자체도 같은 표를 가진다.
  const snapshot = new Database(join(roundDir, basename(e.file)), { readonly: true });
  try {
    sqliteVec.load(snapshot);
    expect(tablesOf(snapshot)).toEqual(sourceTables);
  } finally {
    snapshot.close();
  }

  const settingsName = basename(e.settingsPath);
  expect(manifest.files.map((f) => f.name)).toContain(settingsName);
  expectSettingsComplete(JSON.parse(readFileSync(join(roundDir, settingsName), "utf8")), "서버 회차의 memory-settings.json");
});

test("다운로드 ZIP: 스냅샷이 원본 sqlite_master 표 전부를 갖고, 설정이 부팅 검사로 모든 설정을 낸다", async () => {
  const e = setup();
  const app = new Hono({ strict: false });
  registerBackupRoutes(app, {
    store: { getRawDb: () => e.db } as never,
    backup: {
      backupDir: e.backupDir, enabled: true, minKeepCount: 3, cronTime: "04:00",
      dbPath: e.file, settingsFilePath: e.settingsPath, appVersion: "0.1.0", schemaVersion: CURRENT_SCHEMA_VERSION,
    },
  } as never);
  const res = await app.request("/backup/download");
  expect(res.status).toBe(200);
  const zipPath = join(e.dir, "downloaded.zip");
  writeFileSync(zipPath, new Uint8Array(await res.arrayBuffer()));
  const { entries, settings } = readDownloadBackup(zipPath);

  const snapshotPath = join(e.dir, "downloaded.sqlite");
  writeFileSync(snapshotPath, entries["bara.sqlite"]!);
  const snapshot = new Database(snapshotPath, { readonly: true });
  try {
    sqliteVec.load(snapshot);
    expect(tablesOf(snapshot)).toEqual(tablesOf(e.db));
  } finally {
    snapshot.close();
  }
  expectSettingsComplete(settings, "다운로드 ZIP 의 memory-settings.json");
});
