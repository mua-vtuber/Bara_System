/**
 * server-internal/routes/backup-offsite.ts — 서버 밖 사본 경로(단계 G 설계 6장).
 *
 * 원격 펫이 서버의 최신 검증 회차를 파일 단위로 받아 PC 에 두 번째 사본을 만든다. 네 경로:
 *   GET  /backup/offsite/manifest                    — 최신 검증 회차 목록(파일·첨부·서버 백업 건강)
 *   GET  /backup/offsite/rounds/:round/files/:name   — 회차 파일 하나(DB 스냅샷 또는 정화한 설정 파일)
 *   GET  /backup/offsite/assets/:id                  — 첨부 거울 파일 하나(`{sha256}.{확장자}`)
 *   POST /backup/offsite/received                    — 다 받았다는 보고(영수증 기록)
 *
 * 권한: 대시보드 주인 토큰(adapterId "dashboard")만. 서버 밖 사본은 DB 전체라 "full 이지만 다른 어댑터"도
 * 막아야 해서 범위 표(SCOPED_HTTP_ROUTES)가 아니라 주인 확인으로 정한다(server-restart.ts 와 같은 관례).
 * 표에는 넣지 않는다 — 제한 권한 토큰은 auth-gate 가 먼저 막는다.
 *
 * 비밀: 회차 폴더에는 비밀값 파일·토큰 파일도 있지만, 내놓는 파일은 허용 목록(DB 스냅샷 이름 + 설정 파일
 * 이름) 두 개뿐이다. 설정 파일은 `sanitizeDownloadSettings` 를 거친 바이트만 나가고, manifest 의 sha256 도
 * 그 바이트의 값이다. 큰 파일(DB·첨부)은 디스크에서 흘려 보낸다.
 *
 * 오류 응답은 모두 JSON `{code, message}` 다 — 펫은 `code` 없는 404 만 옛 서버로 본다(설계 7.3).
 * 바깥으로 나가는 글에는 서버 절대 경로를 넣지 않는다(설계 0장 원칙 5).
 */

import type { Context, Hono } from "hono";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { ASSET_TMP_SUFFIX_PATTERN, assertSafeExt } from "../../assets/asset-store.ts";
import { readBackupHealth } from "../../backup/backup-health.ts";
import { publicBackupReason } from "../../backup/public-reason.ts";
import {
  isVerifiedManifest,
  listVerifiedRounds,
  readManifest,
  ROUND_DIR_PATTERN,
  type BackupManifest,
} from "../../backup/backup-manifest.ts";
import { ASSETS_MIRROR_DIR } from "../../backup/backup-runner.ts";
import type { BackupHealthRecord } from "../../backup/backup-health.ts";
import {
  OFFSITE_CLIENT_MAX_CHARS,
  writeOffsiteReceipt,
} from "../../backup/offsite-receipts.ts";
import { assertBackupFilename, sanitizeDownloadSettings } from "../../backup/restore-validation.ts";
import { DASHBOARD_ADAPTER_ID, MCP_ADAPTER_ID_VAR } from "../auth-gate.ts";
import { SHA256_HEX_RE } from "../http-helpers.ts";
import type { MemoryApiDeps } from "../types.ts";

export const OFFSITE_FORMAT = "bara-offsite-v1";
export const OFFSITE_SHA256_HEADER = "x-bara-sha256";

export const OFFSITE_MANIFEST_PATH = "/backup/offsite/manifest";
export const OFFSITE_FILE_PATH = "/backup/offsite/rounds/:round/files/:name";
export const OFFSITE_ASSET_PATH = "/backup/offsite/assets/:id";
export const OFFSITE_RECEIVED_PATH = "/backup/offsite/received";

const OFFSITE_EXCLUDES = ["secrets", "tokens", "password-fields"] as const;

export interface OffsiteManifest {
  format: typeof OFFSITE_FORMAT;
  round: string;
  roundEpochMs: number;
  createdAt: string;
  appVersion: string;
  schemaVersion: number;
  /** DB 스냅샷 + 정화한 설정 파일만. 설정 파일의 bytes·sha256 은 정화한 바이트의 값. */
  files: { name: string; bytes: number; sha256: string }[];
  /** id = 거울 파일 이름(내용 해시 + 확장자). */
  assets: { id: string; bytes: number }[];
  /** 회차 거울에 있으나 첨부 이름 형식이 아니어서 `assets` 에서 뺀 파일 수(임시 조각·운영체제 파일 등). */
  skippedAssetCount: number;
  excludes: ["secrets", "tokens", "password-fields"];
  serverHealth:
    | { lastFailure: BackupHealthRecord["lastFailure"]; consecutiveFailures: number; latestVerifiedAt: string }
    | { error: string };
}

/** 오류 응답의 code. 펫(G2b)이 이 값으로 갈래를 나눈다. */
export type OffsiteErrorCode =
  | "OWNER_ONLY"
  | "BACKUP_NOT_WIRED"
  | "NO_VERIFIED_ROUND"
  | "BAD_ROUND"
  | "BAD_NAME"
  | "ROUND_GONE"
  | "FILE_NOT_OFFERED"
  | "BAD_ASSET_ID"
  | "ASSET_NOT_FOUND"
  | "BAD_BODY"
  | "ROUND_FILE_CORRUPT"
  | "OFFSITE_MANIFEST_FAILED"
  | "OFFSITE_FILE_FAILED"
  | "RECEIPT_WRITE_FAILED";

type OffsiteStatus = 400 | 403 | 404 | 500 | 503;

/** 이 경로에서 응답으로 바꿀 오류. 그 밖의 오류는 각 경로가 500 코드로 감싼다. */
class OffsiteRouteError extends Error {
  constructor(
    readonly status: OffsiteStatus,
    readonly code: OffsiteErrorCode,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "OffsiteRouteError";
  }
}

function fail(c: Context, e: OffsiteRouteError) {
  return c.json({ code: e.code, message: e.message, ...e.extra }, e.status);
}

/** 서버 기록에는 오류 원문 전체를 남기고, 바깥으로는 알려진 재료(코드·파일 이름·우리 오류의 바깥 문장)로 지은 이유만 보낸다. */
function internalFailure(c: Context, code: OffsiteErrorCode, what: string, e: unknown) {
  console.error(`[backup-offsite] ${what}:`, e);
  return c.json({ code, message: `${what}: ${publicBackupReason(e).reason}` }, 500);
}

type BackupDeps = NonNullable<MemoryApiDeps["backup"]>;

function requireOwnerAndBackup(c: Context, deps: Pick<MemoryApiDeps, "backup">): BackupDeps {
  if (c.get(MCP_ADAPTER_ID_VAR) !== DASHBOARD_ADAPTER_ID) {
    throw new OffsiteRouteError(403, "OWNER_ONLY", "서버 밖 사본은 주인(대시보드) 토큰만 받을 수 있다");
  }
  const backup = deps.backup;
  if (backup === undefined) {
    throw new OffsiteRouteError(503, "BACKUP_NOT_WIRED", "백업이 연결되지 않은 서버라 서버 밖 사본을 내줄 수 없다");
  }
  return backup;
}

/** `child` 가 `parent` 폴더 안(같은 경로 제외)인가. */
function isInside(parent: string, child: string): boolean {
  const root = resolve(parent);
  return resolve(child).startsWith(root + sep);
}

/** `:round` 검사 → 검증된 회차의 폴더와 manifest. 형식 밖 400, 없거나 검증 안 된 회차 404. */
function openVerifiedRound(backupDir: string, round: string): { dir: string; manifest: BackupManifest } {
  if (!ROUND_DIR_PATTERN.test(round)) {
    throw new OffsiteRouteError(400, "BAD_ROUND", "회차 이름이 round-YYYYMMDD-HHMMSS 모양이 아니다");
  }
  const dir = join(backupDir, round);
  if (!isInside(backupDir, dir)) {
    throw new OffsiteRouteError(400, "BAD_ROUND", "회차 경로가 백업 폴더 밖이다");
  }
  if (!existsSync(dir)) {
    throw new OffsiteRouteError(404, "ROUND_GONE", `회차 ${round} 가 서버에 없다(보관 기간이 지나 지워졌을 수 있다)`);
  }
  const manifest = readManifest(dir);
  if (manifest === null || !isVerifiedManifest(manifest)) {
    throw new OffsiteRouteError(404, "ROUND_GONE", `회차 ${round} 는 검증된 회차가 아니다`);
  }
  return { dir, manifest };
}

/** 내놓는 파일 이름 두 개. 회차 폴더의 비밀값·토큰 파일은 이 목록에 없어 어떤 이름으로도 나가지 않는다. */
function offeredNames(backup: BackupDeps): { snapshot: string; settings: string } {
  return { snapshot: basename(backup.dbPath), settings: basename(backup.settingsFilePath) };
}

/**
 * 회차의 설정 파일 사본을 읽어 manifest 의 sha256 과 맞는지 본 뒤 정화한 바이트를 돌려준다.
 * 회차에 적힌 값과 다르면 디스크의 사본이 바뀐 것이라 `ROUND_FILE_CORRUPT`.
 */
function sanitizedSettingsBytes(dir: string, entry: BackupManifest["files"][number]): Uint8Array {
  const raw = readFileSync(join(dir, entry.name));
  const sha = new Bun.CryptoHasher("sha256").update(raw).digest("hex");
  if (sha !== entry.sha256) {
    throw new OffsiteRouteError(500, "ROUND_FILE_CORRUPT", `회차의 ${entry.name} 내용이 manifest 의 sha256 과 다르다`);
  }
  return sanitizeDownloadSettings(raw);
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/**
 * 첨부 id(`{64자 소문자 hex}.{확장자}`)가 어긋나는 까닭. 맞으면 null. 확장자 규칙은 asset-store.ts `assertSafeExt`.
 * 요청의 id 검사(assertAssetId, 400)와 manifest 의 거울 이름 거르기(요청 탓이 아님)가 같은 판정을 쓴다.
 */
function assetIdProblem(id: string): string | null {
  const dot = id.indexOf(".");
  const hash = dot === -1 ? "" : id.slice(0, dot);
  const ext = dot === -1 ? "" : id.slice(dot + 1);
  // 저장 이름은 확장자에 점이 없다(asset-store.ts extOfAssetPath·ingest originalExt 가 마지막 점 뒤만 쓴다).
  const shapeOk = SHA256_HEX_RE.test(hash) && ext.length > 0 && !ext.includes(".");
  if (!shapeOk) return "첨부 id 가 {64자 소문자 hex}.{확장자} 모양이 아니다";
  try {
    assertSafeExt(ext);
    assertBackupFilename(id);
  } catch {
    return "첨부 id 의 확장자가 안전하지 않다";
  }
  return null;
}

/** 요청에 실린 첨부 id 를 검사한다. 어긋나면 400 BAD_ASSET_ID. */
function assertAssetId(id: string): void {
  const problem = assetIdProblem(id);
  if (problem !== null) throw new OffsiteRouteError(400, "BAD_ASSET_ID", problem);
}

function buildManifest(backup: BackupDeps): OffsiteManifest {
  const latest = listVerifiedRounds(backup.backupDir).at(-1);
  if (latest === undefined) {
    throw new OffsiteRouteError(
      404,
      "NO_VERIFIED_ROUND",
      backup.enabled
        ? "서버에 검증된 백업 회차가 아직 없다"
        : "서버 백업이 꺼져 있고(backup.enabled=false) 검증된 백업 회차가 없다",
      { enabled: backup.enabled },
    );
  }
  const { dir, manifest } = latest;
  const names = offeredNames(backup);
  const files: OffsiteManifest["files"] = [];
  for (const entry of manifest.files) {
    if (entry.name === names.snapshot) {
      files.push({ name: entry.name, bytes: entry.bytes, sha256: entry.sha256! });
    } else if (entry.name === names.settings) {
      const bytes = sanitizedSettingsBytes(dir, entry);
      files.push({ name: entry.name, bytes: bytes.byteLength, sha256: sha256Hex(bytes) });
    }
  }
  if (!files.some((f) => f.name === names.snapshot)) {
    throw new OffsiteRouteError(
      500,
      "OFFSITE_MANIFEST_FAILED",
      `최신 검증 회차 ${basename(dir)} 에 DB 스냅샷 ${names.snapshot} 가 없다`,
    );
  }

  const mirrorDir = join(backup.backupDir, ASSETS_MIRROR_DIR);
  const assets: OffsiteManifest["assets"] = [];
  const skipped: string[] = [];
  for (const id of manifest.assets) {
    // 거울은 첨부 폴더의 모든 파일을 복사하므로(backup-runner.ts mirrorAssets) 첨부가 아닌 이름도 섞인다:
    // 쓰다 끊긴 임시 조각(asset-store.ts assetTmpSuffix), 운영체제가 만든 파일(desktop.ini 등). 요청 탓이
    // 아니므로 400 으로 사본 전체를 막지 않고, 인식되는 첨부만 내놓고 뺀 수를 skippedAssetCount 로 알린다.
    if (ASSET_TMP_SUFFIX_PATTERN.test(id) || assetIdProblem(id) !== null) {
      skipped.push(id);
      continue;
    }
    const path = join(mirrorDir, id);
    if (!existsSync(path)) {
      throw new OffsiteRouteError(500, "OFFSITE_MANIFEST_FAILED", `회차 ${basename(dir)} 가 적은 첨부 ${id} 가 거울 폴더에 없다`);
    }
    assets.push({ id, bytes: statSync(path).size });
  }
  if (skipped.length > 0) {
    // 서버 기록에는 이름까지 남긴다(바깥 응답에는 수만).
    console.warn(`[backup-offsite] 회차 ${basename(dir)} 거울의 첨부 아닌 파일 ${skipped.length}개를 사본 목록에서 뺐다: ${skipped.join(", ")}`);
  }

  let serverHealth: OffsiteManifest["serverHealth"];
  try {
    const health = readBackupHealth(backup.backupDir);
    serverHealth = {
      lastFailure: health.lastFailure,
      consecutiveFailures: health.consecutiveFailures,
      latestVerifiedAt: manifest.verification!.verifiedAt,
    };
  } catch (e) {
    console.error("[backup-offsite] 백업 건강 기록을 읽지 못했다:", e);
    serverHealth = { error: publicBackupReason(e).reason };
  }

  return {
    format: OFFSITE_FORMAT,
    round: basename(dir),
    roundEpochMs: manifest.epochMs,
    createdAt: new Date(manifest.epochMs).toISOString(),
    appVersion: manifest.appVersion,
    schemaVersion: manifest.schemaVersion,
    files,
    assets,
    skippedAssetCount: skipped.length,
    excludes: [...OFFSITE_EXCLUDES],
    serverHealth,
  };
}

function fileResponse(path: string, bytes: number, sha256: string | null, contentType: string): Response {
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Content-Length": String(bytes),
    "Cache-Control": "no-store",
  };
  if (sha256 !== null) headers[OFFSITE_SHA256_HEADER] = sha256;
  // Bun.file 본문은 디스크에서 조각 단위로 흘러 나간다(파일 전체를 메모리에 올리지 않음).
  return new Response(Bun.file(path), { status: 200, headers });
}

function serveRoundFile(backup: BackupDeps, round: string, name: string): Response {
  const { dir, manifest } = openVerifiedRound(backup.backupDir, round);
  try {
    assertBackupFilename(name);
  } catch {
    throw new OffsiteRouteError(400, "BAD_NAME", "파일 이름이 안전하지 않다");
  }
  const path = join(dir, name);
  if (!isInside(dir, path)) {
    throw new OffsiteRouteError(400, "BAD_NAME", "파일 경로가 회차 폴더 밖이다");
  }
  const names = offeredNames(backup);
  const entry = manifest.files.find((f) => f.name === name);
  if (entry === undefined || (name !== names.snapshot && name !== names.settings)) {
    throw new OffsiteRouteError(404, "FILE_NOT_OFFERED", `${name} 는 서버 밖 사본으로 내주는 파일이 아니다`);
  }
  if (name === names.settings) {
    const bytes = sanitizedSettingsBytes(dir, entry);
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "no-store",
        [OFFSITE_SHA256_HEADER]: sha256Hex(bytes),
      },
    });
  }
  if (!existsSync(path)) {
    throw new OffsiteRouteError(404, "ROUND_GONE", `회차 ${round} 의 ${name} 가 지워졌다`);
  }
  const size = statSync(path).size;
  if (size !== entry.bytes) {
    throw new OffsiteRouteError(500, "ROUND_FILE_CORRUPT", `회차의 ${name} 크기가 manifest 와 다르다(${size} != ${entry.bytes})`);
  }
  return fileResponse(path, size, entry.sha256!, "application/octet-stream");
}

function serveAsset(backup: BackupDeps, id: string): Response {
  assertAssetId(id);
  const mirrorDir = join(backup.backupDir, ASSETS_MIRROR_DIR);
  const path = join(mirrorDir, id);
  if (!isInside(mirrorDir, path)) {
    throw new OffsiteRouteError(400, "BAD_ASSET_ID", "첨부 경로가 거울 폴더 밖이다");
  }
  if (!existsSync(path)) {
    throw new OffsiteRouteError(404, "ASSET_NOT_FOUND", `첨부 ${id} 가 거울 폴더에 없다`);
  }
  return fileResponse(path, statSync(path).size, null, "application/octet-stream");
}

/** 받음 보고 본문을 검사한다. */
function parseReceivedBody(body: unknown): { round: string; receivedAt: string; client: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new OffsiteRouteError(400, "BAD_BODY", "본문은 {round, receivedAt, client} JSON 객체여야 한다");
  }
  const b = body as Record<string, unknown>;
  const { round, receivedAt, client } = b;
  if (typeof round !== "string") {
    throw new OffsiteRouteError(400, "BAD_ROUND", "round 는 문자열이어야 한다");
  }
  if (typeof receivedAt !== "string" || Number.isNaN(Date.parse(receivedAt))) {
    throw new OffsiteRouteError(400, "BAD_BODY", "receivedAt 은 날짜로 읽히는 ISO 문자열이어야 한다");
  }
  if (typeof client !== "string" || client.trim().length === 0 || client.length > OFFSITE_CLIENT_MAX_CHARS) {
    throw new OffsiteRouteError(400, "BAD_BODY", `client 는 1~${OFFSITE_CLIENT_MAX_CHARS}자 문자열이어야 한다`);
  }
  return { round, receivedAt, client };
}

/**
 * 서버 밖 사본 네 경로를 등록한다. deps.backup 은 나중에 채워지는 선택 의존이라 호출 시점에 읽는다
 * (backup.ts 와 같은 관례). 미주입이면 503 `BACKUP_NOT_WIRED`.
 */
export function registerBackupOffsiteRoutes(app: Hono, deps: Pick<MemoryApiDeps, "backup">): void {
  app.get(OFFSITE_MANIFEST_PATH, (c) => {
    try {
      const backup = requireOwnerAndBackup(c, deps);
      return c.json(buildManifest(backup));
    } catch (e) {
      if (e instanceof OffsiteRouteError) return fail(c, e);
      return internalFailure(c, "OFFSITE_MANIFEST_FAILED", "서버 밖 사본 목록을 만들 수 없다", e);
    }
  });

  app.get(OFFSITE_FILE_PATH, (c) => {
    try {
      const backup = requireOwnerAndBackup(c, deps);
      return serveRoundFile(backup, c.req.param("round"), c.req.param("name"));
    } catch (e) {
      if (e instanceof OffsiteRouteError) return fail(c, e);
      return internalFailure(c, "OFFSITE_FILE_FAILED", "회차 파일을 내줄 수 없다", e);
    }
  });

  app.get(OFFSITE_ASSET_PATH, (c) => {
    try {
      const backup = requireOwnerAndBackup(c, deps);
      return serveAsset(backup, c.req.param("id"));
    } catch (e) {
      if (e instanceof OffsiteRouteError) return fail(c, e);
      return internalFailure(c, "OFFSITE_FILE_FAILED", "첨부 파일을 내줄 수 없다", e);
    }
  });

  app.post(OFFSITE_RECEIVED_PATH, async (c) => {
    try {
      const backup = requireOwnerAndBackup(c, deps);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        throw new OffsiteRouteError(400, "BAD_BODY", "본문이 JSON 이 아니다");
      }
      const { round, receivedAt, client } = parseReceivedBody(body);
      openVerifiedRound(backup.backupDir, round);
      try {
        writeOffsiteReceipt(backup.backupDir, {
          version: 1,
          round,
          receivedAt,
          client,
          recordedAt: new Date().toISOString(),
        });
      } catch (e) {
        return internalFailure(c, "RECEIPT_WRITE_FAILED", "받음 영수증을 쓸 수 없다", e);
      }
      return c.json({ ok: true });
    } catch (e) {
      if (e instanceof OffsiteRouteError) return fail(c, e);
      return internalFailure(c, "RECEIPT_WRITE_FAILED", "받음 보고를 처리할 수 없다", e);
    }
  });
}
