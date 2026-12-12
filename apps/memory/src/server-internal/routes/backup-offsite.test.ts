/**
 * backup-offsite 라우트 시험(단계 G 설계 6.3) — 실제 SQLite 파일 + 실제 일꾼 회차 + 실제 auth-gate.
 * 가짜 구현 없음. 회차는 runBackupRound 로 만든다(비밀값·토큰 파일까지 회차 폴더에 들어간 상태).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Hono } from "hono";
import { SseTokenStore } from "../../federation/sse-tokens.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import { cleanupTempDir } from "../../db/wal-test-helpers.ts";
import { runBackupRound } from "../../backup/backup-runner.ts";
import { BACKUP_HEALTH_FILE } from "../../backup/backup-health.ts";
import { depsOf, makeEnv, TEST_ASSET_NAME, type BackupTestEnv } from "../../backup/backup-test-env.ts";
import { OFFSITE_RECEIPTS_FILE, OffsiteReceiptReadError, readOffsiteReceipt } from "../../backup/offsite-receipts.ts";
import { createAuthGate, DASHBOARD_ADAPTER_ID } from "../auth-gate.ts";
import type { MemoryApiDeps } from "../types.ts";
import { OFFSITE_FORMAT, OFFSITE_SHA256_HEADER, registerBackupOffsiteRoutes, type OffsiteManifest } from "./backup-offsite.ts";

/** 지어낸 비밀값 — 서버 밖 사본 어디에도 나오면 안 된다. */
const FAKE_SECRET = "offsite-test-fake-key-7Q2";
const NO_ABORT = new AbortController().signal;

interface Ctx {
  env: BackupTestEnv;
  app: Hono;
  deps: Pick<MemoryApiDeps, "backup">;
  tokens: { dashboard: string; otherFull: string; standard: string };
}

const ctxs: Ctx[] = [];
afterEach(() => {
  while (ctxs.length > 0) {
    const c = ctxs.pop()!;
    c.env.db.close();
    cleanupTempDir(c.env.dir);
  }
});

function setup(opts: { enabled?: boolean; wired?: boolean } = {}): Ctx {
  const env = makeEnv();
  // 설정 파일에 비밀 칸을 넣고, 토큰 파일도 만들어 회차 폴더에 들어가게 한다.
  writeFileSync(env.settingsPath, JSON.stringify({ time: { zone: "Asia/Seoul" }, llm: { extractor: { anthropicApiKey: FAKE_SECRET } } }));
  writeFileSync(env.secretsPath, JSON.stringify({ "llm.extractor.anthropicApiKey": FAKE_SECRET }));
  const sseTokens = new SseTokenStore(join(env.dir, "sse-tokens.json"));
  const tokens = {
    dashboard: sseTokens.issueToken(DASHBOARD_ADAPTER_ID, undefined, undefined, "full"),
    otherFull: sseTokens.issueToken("some-bot", undefined, undefined, "full"),
    standard: sseTokens.issueToken("claude-code", undefined, undefined, "mcp-standard"),
  };
  const deps: Pick<MemoryApiDeps, "backup"> = {
    backup: opts.wired === false ? undefined : {
      backupDir: env.backupDir, enabled: opts.enabled ?? true, minKeepCount: 3, cronTime: "04:00",
      dbPath: env.file, settingsFilePath: env.settingsPath, appVersion: "0.1.0", schemaVersion: depsOf(env).schemaVersion,
    },
  };
  const outer = new Hono({ strict: false });
  outer.use("*", createAuthGate({
    sseTokens,
    remoteAddrOf: () => "127.0.0.1",
    getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  const inner = new Hono({ strict: false });
  registerBackupOffsiteRoutes(inner, deps);
  outer.route("/", inner);
  const ctx = { env, app: outer, deps, tokens };
  ctxs.push(ctx);
  return ctx;
}

async function makeRound(ctx: Ctx): Promise<string> {
  const r = await runBackupRound({ ...depsOf(ctx.env), sseTokenFilePath: join(ctx.env.dir, "sse-tokens.json") }, NO_ABORT);
  return basename(r.roundDir);
}

const get = (ctx: Ctx, path: string, token = ctx.tokens.dashboard) =>
  ctx.app.request(path, { headers: { authorization: `Bearer ${token}` } });
const post = (ctx: Ctx, body: string, token = ctx.tokens.dashboard) =>
  ctx.app.request("/backup/offsite/received", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });

/** 모든 오류 응답은 JSON {code, message} 다. 서버 절대 경로가 글에 나오지 않는다. */
async function expectError(res: Response, status: number, code: string, ctx?: Ctx): Promise<Record<string, unknown>> {
  expect(res.status).toBe(status);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body.code).toBe(code);
  expect(typeof body.message).toBe("string");
  if (ctx !== undefined) expect(JSON.stringify(body)).not.toContain(ctx.env.dir.replace(/\\/g, "\\\\"));
  return body;
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

describe("권한과 배선", () => {
  test("full 이지만 대시보드가 아닌 토큰은 네 경로 모두 403 OWNER_ONLY", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    const t = ctx.tokens.otherFull;
    await expectError(await get(ctx, "/backup/offsite/manifest", t), 403, "OWNER_ONLY");
    await expectError(await get(ctx, `/backup/offsite/rounds/${round}/files/${basename(ctx.env.file)}`, t), 403, "OWNER_ONLY");
    await expectError(await get(ctx, `/backup/offsite/assets/${TEST_ASSET_NAME}`, t), 403, "OWNER_ONLY");
    await expectError(await post(ctx, JSON.stringify({ round, receivedAt: new Date().toISOString(), client: "pet" }), t), 403, "OWNER_ONLY");
  });

  test("제한 권한 토큰은 auth-gate 가 먼저 막는다(범위 표에 없는 경로)", async () => {
    const ctx = setup();
    const res = await get(ctx, "/backup/offsite/manifest", ctx.tokens.standard);
    expect(res.status).toBe(403);
  });

  test("백업 미배선이면 503 BACKUP_NOT_WIRED", async () => {
    const ctx = setup({ wired: false });
    await expectError(await get(ctx, "/backup/offsite/manifest"), 503, "BACKUP_NOT_WIRED");
  });
});

describe("GET /backup/offsite/manifest", () => {
  test("검증 회차가 없으면 404 NO_VERIFIED_ROUND + backup.enabled 값", async () => {
    const on = setup({ enabled: true });
    expect((await expectError(await get(on, "/backup/offsite/manifest"), 404, "NO_VERIFIED_ROUND")).enabled).toBe(true);
    const off = setup({ enabled: false });
    expect((await expectError(await get(off, "/backup/offsite/manifest"), 404, "NO_VERIFIED_ROUND")).enabled).toBe(false);
  });

  test("DB 스냅샷과 정화한 설정 파일만, 첨부 목록, 서버 건강을 싣는다", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    const res = await get(ctx, "/backup/offsite/manifest");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(FAKE_SECRET);
    const m = JSON.parse(text) as OffsiteManifest;
    expect(m.format).toBe(OFFSITE_FORMAT);
    expect(m.round).toBe(round);
    expect(m.files.map((f) => f.name).sort()).toEqual([basename(ctx.env.file), "memory-settings.json"].sort());
    expect(m.assets).toEqual([{ id: TEST_ASSET_NAME, bytes: "png-bytes".length }]);
    expect(m.excludes).toEqual(["secrets", "tokens", "password-fields"]);
    expect(m.createdAt).toBe(new Date(m.roundEpochMs).toISOString());
    expect(m.serverHealth).toEqual({ lastFailure: null, consecutiveFailures: 0, latestVerifiedAt: expect.any(String) });
    expect(m.skippedAssetCount).toBe(0);
  });

  test("거울 폴더의 형식 밖 이름(운영체제가 만든 파일·쓰다 끊긴 조각)은 400 이 아니라 목록에서 빼고 그 수를 알린다", async () => {
    const ctx = setup();
    const content = join(ctx.env.assetDir, "content");
    // 첨부 폴더에 운영체제가 만든 파일과 쓰다 끊긴 임시 조각이 섞여 있어 회차 거울에도 복사된 상황.
    writeFileSync(join(content, "desktop.ini"), "[.ShellClassInfo]");
    writeFileSync(join(content, `${"b".repeat(64)}.png.tmp-4242-1765400000000`), "half-written");
    await makeRound(ctx);
    const res = await get(ctx, "/backup/offsite/manifest");
    expect(res.status).toBe(200);
    const m = (await res.json()) as OffsiteManifest;
    expect(m.assets).toEqual([{ id: TEST_ASSET_NAME, bytes: "png-bytes".length }]);
    expect(m.skippedAssetCount).toBe(2);
  });

  test("건강 기록이 깨졌으면 serverHealth.error 에 절대 경로 없이 이유를 싣는다", async () => {
    const ctx = setup();
    await makeRound(ctx);
    writeFileSync(join(ctx.env.backupDir, BACKUP_HEALTH_FILE), "{ not json");
    const m = (await (await get(ctx, "/backup/offsite/manifest")).json()) as OffsiteManifest;
    expect("error" in m.serverHealth).toBe(true);
    expect(JSON.stringify(m.serverHealth)).not.toContain(ctx.env.dir.replace(/\\/g, "\\\\"));
  });
});

describe("GET /backup/offsite/rounds/:round/files/:name", () => {
  test("받은 바이트의 sha256 = manifest 값 = 헤더 값, 설정에 비밀 값 없음", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    const m = (await (await get(ctx, "/backup/offsite/manifest")).json()) as OffsiteManifest;
    for (const f of m.files) {
      const res = await get(ctx, `/backup/offsite/rounds/${round}/files/${f.name}`);
      expect(res.status).toBe(200);
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.byteLength).toBe(f.bytes);
      expect(sha256(bytes)).toBe(f.sha256);
      expect(res.headers.get(OFFSITE_SHA256_HEADER)).toBe(f.sha256);
      if (f.name === "memory-settings.json") {
        const text = new TextDecoder().decode(bytes);
        expect(text).not.toContain(FAKE_SECRET);
        expect(text).toContain("Asia/Seoul");
      }
    }
  });

  test("실제 Bun.serve 로 DB 스냅샷을 흘려 받아도 크기·해시가 맞는다", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    const m = (await (await get(ctx, "/backup/offsite/manifest")).json()) as OffsiteManifest;
    const db = m.files.find((f) => f.name === basename(ctx.env.file))!;
    const server = Bun.serve({ port: 0, fetch: (req) => ctx.app.fetch(req) });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/backup/offsite/rounds/${round}/files/${db.name}`, {
        headers: { authorization: `Bearer ${ctx.tokens.dashboard}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBe(String(db.bytes));
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(sha256(bytes)).toBe(db.sha256);
    } finally {
      server.stop(true);
    }
  });

  test("비밀값·토큰 파일은 회차에 있어도 404 FILE_NOT_OFFERED", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    const roundFiles = readFileSync(join(ctx.env.backupDir, round, "manifest.json"), "utf-8");
    expect(roundFiles).toContain("secrets.json");
    expect(roundFiles).toContain("sse-tokens.json");
    for (const name of ["secrets.json", "sse-tokens.json", "manifest.json", "nothing.bin"]) {
      await expectError(await get(ctx, `/backup/offsite/rounds/${round}/files/${name}`), 404, "FILE_NOT_OFFERED");
    }
  });

  test("경로 조작은 400", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    const cases: [string, string][] = [
      [`/backup/offsite/rounds/${round}/files/..%2Fsecrets.json`, "BAD_NAME"],
      [`/backup/offsite/rounds/${round}/files/..%5Csecrets.json`, "BAD_NAME"],
      [`/backup/offsite/rounds/${round}/files/C%3A%5Cwindows`, "BAD_NAME"],
      [`/backup/offsite/rounds/${round}/files/secrets.json%00.sqlite`, "BAD_NAME"],
      [`/backup/offsite/rounds/..%2F..%2Fx/files/${basename(ctx.env.file)}`, "BAD_ROUND"],
      [`/backup/offsite/rounds/${round}%2F..%2F${round}/files/secrets.json`, "BAD_ROUND"],
      [`/backup/offsite/rounds/assets-mirror/files/${TEST_ASSET_NAME}`, "BAD_ROUND"],
      [`/backup/offsite/rounds/pre-migration/files/x`, "BAD_ROUND"],
    ];
    for (const [path, code] of cases) {
      await expectError(await get(ctx, path), 400, code, ctx);
    }
  });

  test("URL 이 점 조각으로 접히는 요청(%2E%2E)은 이 경로에 닿지 않고 파일도 나가지 않는다", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    // URL 해석이 `%2E%2E` 를 `..` 로 보고 경로를 접어 다른 주소가 된다 — 라우트가 맞지 않아 404 이고 본문에 파일이 없다.
    for (const path of [`/backup/offsite/rounds/${round}/files/%2E%2E`, "/backup/offsite/assets/%2E%2E"]) {
      const res = await get(ctx, path);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(FAKE_SECRET);
    }
  });

  test("지워진 회차와 없는 회차는 404 ROUND_GONE", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    rmSync(join(ctx.env.backupDir, round), { recursive: true, force: true });
    await expectError(await get(ctx, `/backup/offsite/rounds/${round}/files/${basename(ctx.env.file)}`), 404, "ROUND_GONE");
    await expectError(await get(ctx, `/backup/offsite/rounds/round-19990101-000000/files/x.sqlite`), 404, "ROUND_GONE");
  });

  test("검증 기록 없는 회차는 404 ROUND_GONE", async () => {
    const ctx = setup();
    const dir = join(ctx.env.backupDir, "round-20000101-000000");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ timestamp: "2000-01-01 00:00:00", epochMs: 1, appVersion: "0", schemaVersion: 1, files: [], assets: [], durationMs: 0 }));
    await expectError(await get(ctx, `/backup/offsite/rounds/round-20000101-000000/files/x`), 404, "ROUND_GONE");
  });

  test("회차의 설정 사본이 manifest 해시와 다르면 500 ROUND_FILE_CORRUPT", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    writeFileSync(join(ctx.env.backupDir, round, "memory-settings.json"), JSON.stringify({ time: { zone: "UTC" } }));
    await expectError(await get(ctx, `/backup/offsite/rounds/${round}/files/memory-settings.json`), 500, "ROUND_FILE_CORRUPT");
  });
});

describe("GET /backup/offsite/assets/:id", () => {
  test("거울 첨부를 그대로 내준다", async () => {
    const ctx = setup();
    await makeRound(ctx);
    const res = await get(ctx, `/backup/offsite/assets/${TEST_ASSET_NAME}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("png-bytes");
  });

  test("id 형식 밖은 400 BAD_ASSET_ID", async () => {
    const ctx = setup();
    await makeRound(ctx);
    const hash = "a".repeat(64);
    for (const id of [
      "..%2F..%2Fsecrets.json",
      `${hash}`,
      `${hash}.`,
      `${"A".repeat(64)}.png`,
      `${"a".repeat(63)}.png`,
      `${hash}.png.tmp-1-2`,
      `${hash}.p%5Cng`,
      `${hash}.png%2F..`,
      `${hash}.png%00`,
    ]) {
      await expectError(await get(ctx, `/backup/offsite/assets/${id}`), 400, "BAD_ASSET_ID", ctx);
    }
  });

  test("거울에 없는 첨부는 404 ASSET_NOT_FOUND", async () => {
    const ctx = setup();
    await makeRound(ctx);
    await expectError(await get(ctx, `/backup/offsite/assets/${"b".repeat(64)}.png`), 404, "ASSET_NOT_FOUND");
  });
});

describe("POST /backup/offsite/received", () => {
  test("받음 보고 뒤 readOffsiteReceipt 가 같은 값을 돌려준다", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    expect(readOffsiteReceipt(ctx.env.backupDir)).toBeNull();
    const receivedAt = "2026-12-11T03:04:05.000Z";
    const res = await post(ctx, JSON.stringify({ round, receivedAt, client: "bara-pet 0.1.20" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const r = readOffsiteReceipt(ctx.env.backupDir);
    expect(r).toEqual({ version: 1, round, receivedAt, client: "bara-pet 0.1.20", recordedAt: expect.any(String) });
  });

  test("잘못된 본문은 400, 없는 회차는 404 ROUND_GONE", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    const at = new Date().toISOString();
    await expectError(await post(ctx, "not json"), 400, "BAD_BODY");
    await expectError(await post(ctx, JSON.stringify([1])), 400, "BAD_BODY");
    await expectError(await post(ctx, JSON.stringify({ round: "../x", receivedAt: at, client: "pet" })), 400, "BAD_ROUND");
    await expectError(await post(ctx, JSON.stringify({ round, receivedAt: "어제", client: "pet" })), 400, "BAD_BODY");
    await expectError(await post(ctx, JSON.stringify({ round, receivedAt: at, client: "" })), 400, "BAD_BODY");
    await expectError(await post(ctx, JSON.stringify({ round: "round-19990101-000000", receivedAt: at, client: "pet" })), 404, "ROUND_GONE");
    expect(readOffsiteReceipt(ctx.env.backupDir)).toBeNull();
  });

  test("영수증을 쓸 수 없으면 500 RECEIPT_WRITE_FAILED", async () => {
    const ctx = setup();
    const round = await makeRound(ctx);
    mkdirSync(join(ctx.env.backupDir, OFFSITE_RECEIPTS_FILE, "blocker"), { recursive: true });
    await expectError(await post(ctx, JSON.stringify({ round, receivedAt: new Date().toISOString(), client: "pet" })), 500, "RECEIPT_WRITE_FAILED", ctx);
  });
});

describe("readOffsiteReceipt", () => {
  test("깨진 영수증은 이름 붙은 오류", async () => {
    const ctx = setup();
    mkdirSync(ctx.env.backupDir, { recursive: true });
    writeFileSync(join(ctx.env.backupDir, OFFSITE_RECEIPTS_FILE), "{broken");
    expect(() => readOffsiteReceipt(ctx.env.backupDir)).toThrow(OffsiteReceiptReadError);
    writeFileSync(join(ctx.env.backupDir, OFFSITE_RECEIPTS_FILE), JSON.stringify({ version: 2 }));
    expect(() => readOffsiteReceipt(ctx.env.backupDir)).toThrow(OffsiteReceiptReadError);
  });
});
