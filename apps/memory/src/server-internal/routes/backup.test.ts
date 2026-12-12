import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { unzipSync, strFromU8 } from "fflate";
import { Hono } from "hono";
import { CURRENT_SCHEMA_VERSION, openMemoryDatabase } from "../../db/migrations.ts";
import { makeWalTempDir, cleanupTempDir } from "../../db/wal-test-helpers.ts";
import { isPublicPath } from "../auth-gate-public-paths.ts";
import { recordBackupSuccess, resetBackupStatus } from "../../backup/backup-status.ts";
import { readDownloadBackup } from "../../backup/download-backup.ts";
import { DOWNLOAD_TEMP_DIR } from "../../backup/backup-constants.ts";
import { BACKUP_HEALTH_FILE, initialBackupHealth, writeBackupHealth } from "../../backup/backup-health.ts";
import { runBackupRound } from "../../backup/backup-runner.ts";
import { writeManifest } from "../../backup/backup-manifest.ts";
import { corruptAssetsReason } from "../../backup/corrupt-assets.ts";
import { registerBackupRoutes } from "./backup.ts";

const tempDirs: string[] = [];
afterEach(() => { while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!); });

// backup-status 는 프로세스 공유 싱글턴 — 다른 테스트 파일이 먼저 로드되며 남긴 상태가
// 여기 "이력 없음" 기대를 깨지 않게, 각 테스트 시작 전에 초기 가동 상태로 되돌린다.
beforeEach(resetBackupStatus);

test("공개 경로 아님 — 외곽 auth 게이트 보호 대상 (D2 401 근거)", () => {
  expect(isPublicPath("/backup/status")).toBe(false);
  expect(isPublicPath("/backup/download")).toBe(false);
});

function makeApp() {
  const { dir, file } = makeWalTempDir("bara-route-");
  tempDirs.push(dir);
  const db = openMemoryDatabase(file);
  db.prepare("INSERT INTO knowledge_nodes (content, memory_type, created_at) VALUES (?, ?, ?)")
    .run("다운로드 검증 글", "fact", "2026-07-03 12:00:00");
  const settingsPath = join(dir, "memory-settings.json");
  writeFileSync(settingsPath, JSON.stringify({ time: { zone: "Asia/Seoul" } }));
  const backupDir = join(dir, "backups");
  mkdirSync(backupDir, { recursive: true });
  const app = new Hono({ strict: false });
  registerBackupRoutes(app, {
    store: { getRawDb: () => db } as never,
    backup: {
      backupDir, enabled: true, minKeepCount: 3, cronTime: "04:00",
      dbPath: file, settingsFilePath: settingsPath, appVersion: "0.1.0", schemaVersion: CURRENT_SCHEMA_VERSION,
    },
  } as never);
  return { app, db, dir, file, backupDir, settingsPath };
}

/** 내려받기 임시 폴더(`<backupDir>/download-tmp`) 안에 남은 것. */
function leftoverDownloads(backupDir: string): string[] {
  const root = join(backupDir, DOWNLOAD_TEMP_DIR);
  return existsSync(root) ? readdirSync(root) : [];
}

test("GET /backup/status — 이력 없음 정직 표기", async () => {
  const { app } = makeApp();
  const res = await app.request("/backup/status");
  expect(res.status).toBe(200);
  const body = await res.json() as Record<string, unknown>;
  expect(body.lastResult).toBeNull();
  expect(body.rounds).toEqual([]);
  expect(body.enabled).toBe(true);
  expect(body.minKeepCount).toBe(3);
  expect(body.health).toEqual(initialBackupHealth());
  expect(body.healthWriteError).toBeNull();
  expect(body.latestVerified).toBeNull();
});

test("GET /backup/status — 검증 회차·옛 회차 구분, 최신 검증 회차, 건강 기록", async () => {
  const { app, dir, file, backupDir, settingsPath } = makeApp();
  // 1판(검증 기록 없음) 옛 회차 하나.
  const oldDir = join(backupDir, "round-20200101-040000");
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, "bara.sqlite"), "v1");
  writeManifest(oldDir, {
    timestamp: "2020-01-01 04:00:00", epochMs: Date.UTC(2019, 11, 31, 19), appVersion: "0.1.0",
    schemaVersion: CURRENT_SCHEMA_VERSION, files: [{ name: "bara.sqlite", bytes: 2 }], assets: [], durationMs: 1,
  });
  const { roundDir, manifest } = await runBackupRound({
    dbPath: file, backupDir, settingsFilePath: settingsPath, secretsFilePath: join(dir, "secrets.json"),
    sseTokenFilePath: join(dir, "sse-tokens.json"), appVersion: "0.1.0", schemaVersion: CURRENT_SCHEMA_VERSION,
  }, new AbortController().signal);
  writeBackupHealth(backupDir, { ...initialBackupHealth(), consecutiveFailures: 1, lastFailure: { at: "2026-12-10T19:00:00.000Z", reason: "x", stage: "vacuum" } });
  const body = await (await app.request("/backup/status")).json() as {
    rounds: { dir: string; verified: boolean }[];
    latestVerified: { round: string; at: string } | null;
    health: { consecutiveFailures: number };
  };
  expect(body.rounds.map((r) => [r.dir, r.verified])).toEqual([
    ["round-20200101-040000", false],
    [basename(roundDir), true],
  ]);
  expect(body.latestVerified).toEqual({ round: basename(roundDir), at: new Date(manifest.epochMs).toISOString() });
  expect(body.health.consecutiveFailures).toBe(1);
});

test("GET /backup/status — 건강 기록이 깨져 있으면 health 에 오류 문구(절대 경로 없음), 응답은 200", async () => {
  const { app, backupDir, dir } = makeApp();
  writeFileSync(join(backupDir, BACKUP_HEALTH_FILE), "{ broken");
  const res = await app.request("/backup/status");
  expect(res.status).toBe(200);
  const body = await res.json() as { health: { error?: string } };
  expect(body.health.error).toContain(BACKUP_HEALTH_FILE);
  expect(body.health.error).not.toContain(dir);
});

test("GET /backup/download — zip 회신 + secrets 부재 + DB 스냅샷 유효", async () => {
  const { app } = makeApp();
  const res = await app.request("/backup/download");
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/zip");
  const entries = unzipSync(new Uint8Array(await res.arrayBuffer()));
  const names = Object.keys(entries);
  expect(names).toContain("bara.sqlite");
  expect(names).toContain("memory-settings.json");
  expect(names).toContain("manifest.json");
  expect(names).not.toContain("secrets.json");
  expect(strFromU8(entries["memory-settings.json"]!)).toContain("Asia/Seoul");
  expect(entries["bara.sqlite"]!.length).toBeGreaterThan(0);
});

test("GET /backup/download — 응답 ZIP 이 readDownloadBackup 을 통과하고, 다 받은 뒤 임시 폴더가 없다", async () => {
  const { app, dir, backupDir } = makeApp();
  const res = await app.request("/backup/download");
  expect(res.status).toBe(200);
  const bytes = new Uint8Array(await res.arrayBuffer());
  expect(res.headers.get("Content-Length")).toBe(String(bytes.length));
  const zipPath = join(dir, "downloaded.zip");
  writeFileSync(zipPath, bytes);
  const { entries, settings } = readDownloadBackup(zipPath);
  expect(Object.keys(entries).sort()).toEqual(["bara.sqlite", "manifest.json", "memory-settings.json"]);
  expect(settings).toBeDefined();
  expect(leftoverDownloads(backupDir)).toEqual([]);
});

test("GET /backup/download — 받는 쪽이 중간에 끊어도 임시 폴더를 지운다", async () => {
  const { app, backupDir } = makeApp();
  const res = await app.request("/backup/download");
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);
  await reader.cancel("client gone");
  expect(leftoverDownloads(backupDir)).toEqual([]);
});

test("GET /backup/download — 요청이 이미 끊겼으면 스냅샷을 멈추고 임시 폴더를 남기지 않는다", async () => {
  const { app, backupDir } = makeApp();
  const ac = new AbortController();
  ac.abort();
  const res = await app.request(new Request("http://localhost/backup/download", { signal: ac.signal }));
  expect(res.status).toBe(503);
  expect(((await res.json()) as { error: string }).error).toContain("끊겨");
  expect(leftoverDownloads(backupDir)).toEqual([]);
});

test("GET /backup/download — 설정 파일을 읽지 못해 실패해도 응답에 오류 원문·절대 경로가 없고 코드·파일 이름만 있다", async () => {
  const { app, dir, settingsPath, backupDir } = makeApp();
  rmSync(settingsPath);
  const res = await app.request("/backup/download");
  expect(res.status).toBe(500);
  const { error } = await res.json() as { error: string };
  expect(error).toContain("코드 ENOENT");
  expect(error).toContain("memory-settings.json");
  expect(error).not.toContain(dir);
  expect(error).not.toContain("no such file");
  expect(leftoverDownloads(backupDir)).toEqual([]);
});

test("GET /backup/download — 원본 DB 를 열지 못해 실패하면 단계와 바깥용 이유만 싣고 경로는 싣지 않는다", async () => {
  const { dir, backupDir, settingsPath } = makeApp();
  const missing = join(dir, "no such dir", "missing.sqlite");
  const app = new Hono({ strict: false });
  registerBackupRoutes(app, {
    store: {},
    backup: { backupDir, enabled: true, minKeepCount: 3, cronTime: "04:00", dbPath: missing, settingsFilePath: settingsPath, appVersion: "0.1.0", schemaVersion: CURRENT_SCHEMA_VERSION },
  } as never);
  const res = await app.request("/backup/download");
  expect(res.status).toBe(500);
  const { error } = await res.json() as { error: string };
  expect(error).toContain("[단계 ");
  expect(error).toContain("missing.sqlite");
  expect(error).not.toContain(dir);
  expect(error).not.toContain("no such dir");
});

test("GET /backup/download — 파일 DB 가 아니면 400 이고 dbPath 값을 응답에 싣지 않는다", async () => {
  const app = new Hono({ strict: false });
  registerBackupRoutes(app, {
    store: {},
    backup: { backupDir: "x", enabled: true, minKeepCount: 3, cronTime: "04:00", dbPath: ":memory:", settingsFilePath: "s", appVersion: "0.1.0", schemaVersion: 1 },
  } as never);
  const res = await app.request("/backup/download");
  expect(res.status).toBe(400);
  const { error } = await res.json() as { error: string };
  expect(error).not.toContain(":memory:");
});

test("deps.backup 미주입 — 503 정직 실패", async () => {
  const app = new Hono({ strict: false });
  registerBackupRoutes(app, { store: {} } as never);
  expect((await app.request("/backup/status")).status).toBe(503);
  expect((await app.request("/backup/download")).status).toBe(503);
});

test("GET /backup/status — 마지막 성공의 roundDir 는 회차 폴더 이름만 싣는다(절대 경로 없음)", async () => {
  const { app, backupDir, dir } = makeApp();
  recordBackupSuccess("2026-12-12T00:00:00.000Z", join(backupDir, "round-20261212-090000"));
  const body = await (await app.request("/backup/status")).json() as { lastResult: { ok: boolean; roundDir?: string } };
  expect(body.lastResult).toMatchObject({ ok: true, roundDir: "round-20261212-090000" });
  expect(JSON.stringify(body.lastResult)).not.toContain(dir);
});

test("GET /backup/download — 내려받기 임시 폴더를 만들지 못하면(백업 폴더 자리가 파일) JSON 500 이고 경로·원문이 없다", async () => {
  const { app, backupDir, dir } = makeApp();
  rmSync(backupDir, { recursive: true, force: true });
  writeFileSync(backupDir, "백업 폴더 자리를 막는 파일");
  const res = await app.request("/backup/download");
  expect(res.status).toBe(500);
  const { error } = await res.json() as { error: string };
  expect(error).toContain("스냅샷 다운로드 실패");
  expect(error).not.toContain(dir);
});

test("GET /backup/status — 최신 검증 회차에서 상해 빠진 첨부가 있으면 그 수·파일 이름을 경고로 싣는다(판정 R113 Jx5-2)", async () => {
  const { app, dir, file, backupDir, settingsPath } = makeApp();
  const assetDir = join(dir, "assets");
  mkdirSync(join(assetDir, "content"), { recursive: true });
  // 이름은 어떤 내용의 sha256 이지만 실제 내용은 다르다(상한 첨부).
  const corruptName = `${new Bun.CryptoHasher("sha256").update("원래 첨부").digest("hex")}.png`;
  writeFileSync(join(assetDir, "content", corruptName), "상한 첨부");
  const { roundDir } = await runBackupRound({
    dbPath: file, backupDir, assetDir, settingsFilePath: settingsPath, secretsFilePath: join(dir, "secrets.json"),
    sseTokenFilePath: join(dir, "sse-tokens.json"), appVersion: "0.1.0", schemaVersion: CURRENT_SCHEMA_VERSION,
  }, new AbortController().signal);
  const body = await (await app.request("/backup/status")).json() as {
    rounds: { dir: string; corruptAssets: number }[];
    corruptAssets: { round: string; count: number; names: string[]; message: string } | null;
  };
  expect(body.rounds.map((r) => [r.dir, r.corruptAssets])).toEqual([[basename(roundDir), 1]]);
  expect(body.corruptAssets).toEqual({
    round: basename(roundDir), count: 1, names: [corruptName], message: corruptAssetsReason([corruptName]),
  });
  expect(body.corruptAssets!.message).toContain("첨부 1개가 상해 사본에서 빠졌다");
  expect(JSON.stringify(body)).not.toContain(dir.replaceAll("\\", "\\\\"));
});

test("GET /backup/status — 빠진 첨부가 없으면 corruptAssets 는 null", async () => {
  const { app, dir, file, backupDir, settingsPath } = makeApp();
  await runBackupRound({
    dbPath: file, backupDir, settingsFilePath: settingsPath, secretsFilePath: join(dir, "secrets.json"),
    sseTokenFilePath: join(dir, "sse-tokens.json"), appVersion: "0.1.0", schemaVersion: CURRENT_SCHEMA_VERSION,
  }, new AbortController().signal);
  const body = await (await app.request("/backup/status")).json() as { corruptAssets: unknown };
  expect(body.corruptAssets).toBeNull();
});
