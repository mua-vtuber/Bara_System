/**
 * 다른 서버에서 온 사본(다운로드 ZIP·펫 사본)을 펫 방식 관리 폴더로 복원(단계 G 설계 8.3~8.5).
 * 실제 SQLite, 실제 다운로드 경로(/backup/download), 실제 일꾼 회차(runBackupRound), 실제 파일 시스템, 실제 CLI 프로세스.
 * 펫 사본 폴더는 G2b 가 만드는 모양(회차 모양 + manifest offsite 칸 + 형제 assets-mirror)을 자료로 만든다.
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { decideAssetFolderPairing, readAssetFolderState } from "../assets/asset-folder-pairing.ts";
import { AssetStore } from "../assets/asset-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../db/migrations.ts";
import { AssetFolderPairingRepository } from "../db/store-internal/asset-folder-pairing-repository.ts";
import { cleanupTempDir, makeWalTempDir } from "../db/wal-test-helpers.ts";
import { registerBackupRoutes } from "../server-internal/routes/backup.ts";
import { managedLayout } from "../settings/managed-layout.ts";
import { PASSWORD_FIELD_PATHS } from "../settings/memory-schema.ts";
import { getMemorySettings } from "../settings/memory-settings.ts";
import { BACKUP_MANIFEST_VERSION } from "./backup-manifest.ts";
import { runBackupRound } from "./backup-runner.ts";
import { depsOf, makeEnv, TEST_ASSET_NAME } from "./backup-test-env.ts";
import { executeManagedPortableRestore } from "./restore-managed-portable-kinds.ts";
import { executeRestore, PetCopyNeedsManagedRestoreError, planRestore, readManagedRestoreSettings, RestoreError } from "./restore.ts";
import { sanitizeDownloadSettings } from "./restore-validation.ts";

const dirs: string[] = [];
afterEach(() => { while (dirs.length > 0) cleanupTempDir(dirs.pop()!); });
const MEMORY_APP = resolve(import.meta.dir, "..", "..");
const SOURCE_ID = "11111111-2222-4333-8444-555555555555";
const TARGET_ID = "99999999-8888-4777-8666-555555555555";
const CREATED_AT = "2026-12-01 09:00:00";
const TARGET_KEY_PATH = "llm.extractor.anthropicApiKey";
const TARGET_ATTACHMENT = `${"d".repeat(64)}.pdf`;
/** 다른 서버(예: 원격 서버)의 설정 — 이 PC 에는 없는 경로와 포트, 비밀 값 하나. */
const SOURCE_SETTINGS = {
  time: { zone: "Asia/Seoul" },
  db: { path: "/srv/other-server/db/bara.sqlite", host: "0.0.0.0", port: 3001 },
  assets: { dir: "/srv/other-server/assets" },
  backup: { dir: "/srv/other-server/backups" },
  llm: { extractor: { anthropicApiKey: "source-secret-fixture" } },
};

/** 다른 서버: 글 한 줄, 짝 번호 SOURCE_ID, 첨부 하나(asset_files 행 + content/ 파일). */
function sourceServer() {
  const env = makeEnv();
  dirs.push(env.dir);
  writeFileSync(env.settingsPath, JSON.stringify(SOURCE_SETTINGS));
  new AssetFolderPairingRepository(env.db).insertPairingIfAbsentSync(SOURCE_ID, CREATED_AT);
  env.db.prepare("INSERT INTO asset_files (sha256, asset_type, asset_path, byte_size, first_imported_at) VALUES (?, ?, ?, ?, ?)")
    .run("a".repeat(64), "image", `/srv/other-server/assets/content/${TEST_ASSET_NAME}`, 9, CREATED_AT);
  return env;
}

/** 한 번 켜진 관리 폴더: 짝 표시 TARGET_ID 와 첨부 하나, 비밀 파일에 키 하나, 토큰 파일, 기존 DB. */
function targetServer(port: number) {
  const { dir } = makeWalTempDir("bara-portable-target-");
  dirs.push(dir);
  const layout = managedLayout(join(dir, "data"));
  for (const folder of [join(layout.root, "config"), join(layout.root, "db"), join(layout.assetDir, "content"), join(layout.root, "tokens"), layout.backupDir])
    mkdirSync(folder, { recursive: true });
  writeFileSync(layout.settingsPath, JSON.stringify({ db: { path: layout.dbPath, host: "127.0.0.1", port }, assets: { dir: layout.assetDir }, backup: { dir: layout.backupDir } }));
  writeFileSync(layout.secretsPath, JSON.stringify({ version: 1, secrets: { [TARGET_KEY_PATH]: "target-key-fixture" } }));
  writeFileSync(layout.tokenPath, JSON.stringify({ target: true }));
  writeFileSync(join(layout.assetDir, "bara-asset-pairing.json"), JSON.stringify({ format: 1, pairingId: TARGET_ID, createdAt: CREATED_AT }));
  writeFileSync(join(layout.assetDir, "content", TARGET_ATTACHMENT), "target-attachment");
  const live = new Database(":memory:");
  live.run("CREATE TABLE target_state (content TEXT)");
  live.run("INSERT INTO target_state VALUES ('이 PC 서버의 옛 기억')");
  writeFileSync(layout.dbPath, live.serialize());
  live.close();
  return { layout, settings: readManagedRestoreSettings(layout) };
}

async function downloadZip(env: ReturnType<typeof sourceServer>): Promise<string> {
  const app = new Hono();
  registerBackupRoutes(app, {
    store: { getRawDb: () => env.db },
    backup: { backupDir: env.backupDir, dbPath: env.file, settingsFilePath: env.settingsPath, appVersion: "0.1.0", schemaVersion: CURRENT_SCHEMA_VERSION },
  } as never);
  const res = await app.request("/backup/download");
  expect(res.status).toBe(200);
  const path = join(env.dir, "download.zip");
  writeFileSync(path, new Uint8Array(await res.arrayBuffer()));
  return path;
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** G2b 의 펫 사본 모양: `<server-copies>/<serverKey>/round-…/`(DB + 비밀 뺀 설정 + manifest 2판 + offsite) + 형제 assets-mirror. */
async function petCopy(env: ReturnType<typeof sourceServer>): Promise<{ copyDir: string; mirrorDir: string }> {
  const { roundDir, manifest } = await runBackupRound(depsOf(env), new AbortController().signal);
  const serverDir = join(env.dir, "server-copies", "other-host-3001");
  const copyDir = join(serverDir, roundDir.split(/[\\/]/).pop()!);
  const mirrorDir = join(serverDir, "assets-mirror");
  mkdirSync(copyDir, { recursive: true });
  mkdirSync(mirrorDir, { recursive: true });
  const snapshot = readFileSync(join(roundDir, "bara.sqlite"));
  const settings = sanitizeDownloadSettings(readFileSync(join(roundDir, "memory-settings.json")));
  writeFileSync(join(copyDir, "other.sqlite"), snapshot);
  writeFileSync(join(copyDir, "memory-settings.json"), settings);
  for (const name of manifest.assets) copyFileSync(join(env.backupDir, "assets-mirror", name), join(mirrorDir, name));
  writeFileSync(join(copyDir, "manifest.json"), JSON.stringify({
    manifestVersion: BACKUP_MANIFEST_VERSION, timestamp: manifest.timestamp, epochMs: manifest.epochMs, appVersion: manifest.appVersion,
    schemaVersion: manifest.schemaVersion, durationMs: 1, assets: manifest.assets,
    files: [{ name: "other.sqlite", bytes: snapshot.length, sha256: sha256(snapshot) }, { name: "memory-settings.json", bytes: settings.length, sha256: sha256(settings) }],
    offsite: { sourceRound: "round-20261201-040000", sourceRoundEpochMs: manifest.epochMs, receivedAt: "2026-12-02T00:00:00.000Z", excludes: ["secrets", "tokens"] },
  }));
  return { copyDir, mirrorDir };
}

function memories(path: string): string[] {
  const db = Database.deserialize(readFileSync(path), { readonly: true });
  try { return (db.query("SELECT content FROM knowledge_nodes ORDER BY id").all() as Array<{ content: string }>).map((row) => row.content); }
  finally { db.close(); }
}

/** 복원한 설정이 이 관리 폴더 값을 가리키고, 같은 파일로 부팅 설정 읽기가 통과하며 대상 비밀 파일의 키를 얹는다. */
function expectManagedSettings(t: ReturnType<typeof targetServer>, port: number): void {
  const restored = JSON.parse(readFileSync(t.layout.settingsPath, "utf8"));
  expect(restored.db).toEqual({ path: t.layout.dbPath, host: "127.0.0.1", port });
  expect(restored.assets.dir).toBe(t.layout.assetDir);
  expect(restored.backup.dir).toBe(t.layout.backupDir);
  expect(restored.time.zone).toBe("Asia/Seoul");
  expect(JSON.stringify(restored)).not.toContain("source-secret-fixture");
  expect(getMemorySettings(t.layout.settingsPath, t.layout.secretsPath).llm.extractor.anthropicApiKey).toBe("target-key-fixture");
}

test("다운로드 ZIP → 관리 폴더: DB·설정만 바꾸고, 경로는 대상 값, 비밀·토큰 파일은 그대로, 다시 넣을 값 목록과 빠진 첨부 수", async () => {
  const source = sourceServer();
  const zip = await downloadZip(source);
  source.db.close();
  const t = targetServer(39_311);
  const secretsBefore = readFileSync(t.layout.secretsPath);
  const tokenBefore = readFileSync(t.layout.tokenPath);
  const out = executeManagedPortableRestore(zip, planRestore(zip), join(source.dir, "unused-mirror"), t.layout, t.settings);
  expect(memories(t.layout.dbPath)).toEqual(["백업 검증 글"]);
  expect(readFileSync(t.layout.secretsPath).equals(secretsBefore)).toBe(true);
  expect(readFileSync(t.layout.tokenPath).equals(tokenBefore)).toBe(true);
  expect(out.secretsToReenter).toEqual(PASSWORD_FIELD_PATHS.filter((path) => path !== TARGET_KEY_PATH));
  expect(out.missingAssets).toBe(1);
  expect(readdirSync(out.beforeRestoreDir!).sort()).toEqual(["assets", "bara.sqlite", "memory-settings.json"]);
  expect(readFileSync(join(out.movedAssetsDir!, "content", TARGET_ATTACHMENT), "utf8")).toBe("target-attachment");
  expectManagedSettings(t, 39_311);
});

test("한 번 켜진 관리 폴더(다른 짝 번호) + 다른 서버의 펫 사본 → 기존 첨부는 before-restore-*/assets 에 그대로, 복원 성공, 짝 표시 = 스냅샷", async () => {
  const source = sourceServer();
  const { copyDir, mirrorDir } = await petCopy(source);
  source.db.close();
  expect(planRestore(copyDir).sourceFormat).toBe("pet-copy");
  const t = targetServer(39_312);
  const oldMarker = readFileSync(join(t.layout.assetDir, "bara-asset-pairing.json"), "utf8");
  const out = executeManagedPortableRestore(copyDir, planRestore(copyDir), mirrorDir, t.layout, t.settings);
  // 옛 첨부 폴더는 지우지 않고 통째로 옮겼다.
  expect(out.movedAssetsDir).toBe(join(out.beforeRestoreDir!, "assets"));
  expect(readFileSync(join(out.movedAssetsDir!, "bara-asset-pairing.json"), "utf8")).toBe(oldMarker);
  expect(readFileSync(join(out.movedAssetsDir!, "content", TARGET_ATTACHMENT), "utf8")).toBe("target-attachment");
  const preserved = Database.deserialize(readFileSync(join(out.beforeRestoreDir!, "bara.sqlite")), { readonly: true });
  try { expect(preserved.query("SELECT content FROM target_state").get()).toEqual({ content: "이 PC 서버의 옛 기억" }); }
  finally { preserved.close(); }
  // 사본의 DB·첨부가 관리 배치로 들어왔고, 첫 시작의 짝 판정이 그대로 진행한다.
  expect(memories(t.layout.dbPath)).toEqual(["백업 검증 글"]);
  expect(out.assets).toBe(1);
  expect(out.missingAssets).toBe(0);
  expect(readFileSync(join(t.layout.assetDir, "content", TEST_ASSET_NAME), "utf8")).toBe("png-bytes");
  const folder = readAssetFolderState(new AssetStore(t.layout.assetDir));
  expect(folder).toEqual({ kind: "marked", pairingId: SOURCE_ID });
  expect(decideAssetFolderPairing({ pairingId: SOURCE_ID }, folder)).toEqual({ action: "proceed" });
  expectManagedSettings(t, 39_312);
});

test("같은 서버 짝(대상 첨부 폴더 표시 = 스냅샷 짝 번호)이면 첨부 폴더를 그대로 두고 복원한다", async () => {
  const source = sourceServer();
  const { copyDir, mirrorDir } = await petCopy(source);
  source.db.close();
  const t = targetServer(39_313);
  writeFileSync(join(t.layout.assetDir, "bara-asset-pairing.json"), JSON.stringify({ format: 1, pairingId: SOURCE_ID, createdAt: CREATED_AT }));
  const inode = statSync(join(t.layout.assetDir, "content", TARGET_ATTACHMENT)).ino;
  const out = executeManagedPortableRestore(copyDir, planRestore(copyDir), mirrorDir, t.layout, t.settings);
  expect(out.movedAssetsDir).toBeUndefined();
  expect(statSync(join(t.layout.assetDir, "content", TARGET_ATTACHMENT)).ino).toBe(inode);
  expect(readdirSync(out.beforeRestoreDir!)).not.toContain("assets");
});

test("펫 사본의 manifest 2판 sha256 이 파일과 다르면 아무것도 바꾸기 전에 거절한다", async () => {
  const source = sourceServer();
  const { copyDir, mirrorDir } = await petCopy(source);
  source.db.close();
  const settingsPath = join(copyDir, "memory-settings.json");
  const bytes = readFileSync(settingsPath);
  bytes[bytes.length - 1] = bytes[bytes.length - 1] === 0x7d ? 0x20 : 0x7d; // 크기는 같고 내용만 다르게
  writeFileSync(settingsPath, bytes);
  const t = targetServer(39_314);
  const before = readFileSync(t.layout.dbPath);
  expect(() => executeManagedPortableRestore(copyDir, planRestore(copyDir), mirrorDir, t.layout, t.settings)).toThrow(RestoreError);
  expect(() => planRestore(copyDir)).toThrow("memory-settings.json 의 sha256 이 manifest 와 다르다");
  expect(readFileSync(t.layout.dbPath).equals(before)).toBe(true);
  expect(readdirSync(t.layout.root).filter((name) => name.startsWith("before-restore-"))).toEqual([]);
});

test("펫 사본에 비밀·토큰 파일이 들어 있거나 설정 파일이 없으면 거절한다", async () => {
  const source = sourceServer();
  const { copyDir, mirrorDir } = await petCopy(source);
  source.db.close();
  const t = targetServer(39_315);
  const manifestPath = join(copyDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const secrets = new TextEncoder().encode("{}");
  writeFileSync(join(copyDir, "secrets.json"), secrets);
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, files: [...manifest.files, { name: "secrets.json", bytes: secrets.length, sha256: sha256(secrets) }] }));
  expect(() => executeManagedPortableRestore(copyDir, planRestore(copyDir), mirrorDir, t.layout, t.settings)).toThrow("secrets.json");
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, files: manifest.files.filter((file: { name: string }) => file.name !== "memory-settings.json") }));
  expect(() => executeManagedPortableRestore(copyDir, planRestore(copyDir), mirrorDir, t.layout, t.settings)).toThrow("설정 파일(memory-settings.json)이 없어");
  expect(existsSync(join(t.layout.assetDir, "content", TARGET_ATTACHMENT))).toBe(true);
});

async function runCli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !["MEMORY_SETTINGS_PATH", "BARA_SECRETS_PATH", "MEMORY_DB_PATH", "BARA_ASSET_DIR", "SSE_TOKEN_PATH"].includes(key))) as Record<string, string>;
  const child = Bun.spawn([process.execPath, "scripts/restore-backup.ts", ...args], { cwd: MEMORY_APP, env, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

test("CLI: 다운로드 ZIP 을 --managed-data 로 복원하고(예전엔 거절) 옮긴 첨부 자리와 다시 넣을 값을 알린다. 서버가 응답 중이면 거절", async () => {
  const source = sourceServer();
  const zip = await downloadZip(source);
  source.db.close();
  const t = targetServer(39_316);
  const server = Bun.serve({ port: 39_316, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  try {
    const live = await runCli([zip, "--managed-data", t.layout.root, "--yes"]);
    expect(live.code).toBe(1);
    expect(live.err).toContain("서버가 살아있다");
  } finally { server.stop(true); }
  const run = await runCli([zip, "--managed-data", t.layout.root, "--yes"]);
  expect({ code: run.code, err: run.code === 0 ? "" : run.err }).toEqual({ code: 0, err: "" });
  expect(run.out).toContain("다시 넣어야 할 값");
  expect(run.out).toContain("ZIP 에 없어 복원되지 않은 첨부 1개");
  expect(run.out).toContain("지우지 않고 통째로 옮겨 두었다");
  expect(run.out).toContain("OLLAMA_NUM_CTX");
  expect(memories(t.layout.dbPath)).toEqual(["백업 검증 글"]);
});

test("펫 사본을 한 폴더 방식(문자열 대상)으로 넣으면 PetCopyNeedsManagedRestoreError 로 거절하고 대상 폴더를 건드리지 않는다", async () => {
  const source = sourceServer();
  const { copyDir, mirrorDir } = await petCopy(source);
  source.db.close();
  const { dir: flatDir } = makeWalTempDir("bara-flat-petcopy-");
  dirs.push(flatDir);
  writeFileSync(join(flatDir, "memory-settings.json"), JSON.stringify({ db: { port: 3101 } }));
  let caught: unknown;
  try { executeRestore(copyDir, mirrorDir, flatDir); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(PetCopyNeedsManagedRestoreError);
  expect(caught).toBeInstanceOf(RestoreError);
  expect((caught as Error).name).toBe("PetCopyNeedsManagedRestoreError");
  expect((caught as Error).message).toContain("--managed-data");
  expect(readdirSync(flatDir)).toEqual(["memory-settings.json"]);
  expect(JSON.parse(readFileSync(join(flatDir, "memory-settings.json"), "utf8"))).toEqual({ db: { port: 3101 } });
});

test("CLI: 펫 사본을 --data-dir 로 넣으면 아무것도 바꾸지 않고 --managed-data 를 쓰라고 거절한다", async () => {
  const source = sourceServer();
  const { copyDir } = await petCopy(source);
  source.db.close();
  const { dir: flatDir } = makeWalTempDir("bara-flat-petcopy-cli-");
  dirs.push(flatDir);
  const run = await runCli([copyDir, "--data-dir", flatDir, "--port", "39317", "--yes"]);
  expect(run.code).toBe(1);
  expect(run.err).toContain("--managed-data");
  expect(readdirSync(flatDir)).toEqual([]);
});
