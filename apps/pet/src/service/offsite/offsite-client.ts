import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { ConnectionSettings, OffsiteErrorCode } from "../../shared/contracts.ts";
import { ServiceError } from "../errors.ts";
import { causeOf } from "../fetch-failure.ts";

// The server's copy routes for a remote Pet (apps/memory server-internal/routes/backup-offsite.ts, stage G spec 6.1),
// read through the owner token. The Pet does not import server code: the paths, the format tag and the manifest shape
// below are the routes' published contract. Every failure is an `OffsiteError` whose code names the cause; `detail`
// carries names and causes only (a server code, a file name, a cause sentence), never a sentence for the screen.

export const OFFSITE_FORMAT = "bara-offsite-v1";
export const OFFSITE_SHA256_HEADER = "x-bara-sha256";
export const OFFSITE_MANIFEST_PATH = "/backup/offsite/manifest";
export const OFFSITE_RECEIVED_PATH = "/backup/offsite/received";
/** The server's code for "no verified round yet"; every other error answer of these routes carries its own code too. */
export const OFFSITE_NO_VERIFIED_ROUND_CODE = "NO_VERIFIED_ROUND";
/** The `client` the Pet names itself in the receipt it posts. */
export const OFFSITE_CLIENT_NAME = "bara-pet";
/** Time limit of a JSON request (the manifest, the receipt). */
export const OFFSITE_JSON_TIMEOUT_MS = 15_000;
/** Time limit of one file or attachment. The database of a store 100 times today's size is about 330 MB; over a slow
 * SSH tunnel (1 MB/s) that takes about 6 minutes, so this bounds only a download that hangs. */
export const OFFSITE_FILE_TIMEOUT_MS = 30 * 60_000;
/** The manifest lists every attachment (about 100 bytes each); 64 MiB covers some 600,000 of them. */
export const OFFSITE_MANIFEST_MAX_BYTES = 64 * 1024 * 1024;

/** The name of a copy's own manifest file; a round file of that name would overwrite it, so the server never lists one. */
export const COPY_MANIFEST_NAME = "manifest.json";
/** Server round folder names (`round-YYYYMMDD-HHMMSS`, apps/memory backup-manifest.ts `ROUND_DIR_PATTERN`). */
export const ROUND_NAME_PATTERN = /^round-\d{8}-\d{6}$/;
/** A round file this PC writes under its own name: letters, digits, `.`, `_`, `-`, never a path. */
export const COPY_FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** An attachment id: the sha256 of its bytes and an extension (apps/memory asset-store.ts `content/{sha256}.{ext}`),
 * with an extension any Windows folder can hold. */
export const ASSET_ID_PATTERN = /^([0-9a-f]{64})\.[A-Za-z0-9_-]{1,32}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export class OffsiteError extends Error {
  constructor(readonly code: OffsiteErrorCode, readonly detail: string) {
    super(`${code} ${detail}`);
    this.name = "OffsiteError";
  }
}

/** The server's newest verified round as `GET /backup/offsite/manifest` lists it. */
export interface OffsiteManifest {
  format: typeof OFFSITE_FORMAT; round: string; roundEpochMs: number; createdAt: string; appVersion: string; schemaVersion: number;
  files: { name: string; bytes: number; sha256: string }[];
  assets: { id: string; bytes: number }[];
  excludes: string[];
  serverHealth: { lastFailure: { at: string; reason: string; stage: string } | null; consecutiveFailures: number; latestVerifiedAt: string }
    | { error: string };
}

/** Where and with what a copy is fetched: the saved connection, its owner token, and the check that the connection is
 * still the saved one and its listener the tunnel this service verified (`MemoryClient.assertSendable`), asked right
 * before every request so the owner token never reaches another program. */
export interface OffsiteTarget {
  connection: ConnectionSettings;
  ownerToken: string;
  assertSendable(connection: ConnectionSettings): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const invalid = (field: string) => new OffsiteError("OFFSITE_SERVER_ERROR", `manifest-invalid:${field}`);

function readHealth(value: unknown): OffsiteManifest["serverHealth"] {
  if (!isRecord(value)) throw invalid("serverHealth");
  if (typeof value.error === "string") return { error: value.error };
  const failure = value.lastFailure;
  if (failure !== null && !(isRecord(failure) && typeof failure.at === "string" && typeof failure.reason === "string" && typeof failure.stage === "string"))
    throw invalid("serverHealth.lastFailure");
  if (!isCount(value.consecutiveFailures) || typeof value.latestVerifiedAt !== "string") throw invalid("serverHealth");
  return { lastFailure: failure === null ? null : { at: failure.at as string, reason: failure.reason as string, stage: failure.stage as string },
    consecutiveFailures: value.consecutiveFailures, latestVerifiedAt: value.latestVerifiedAt };
}

/** The manifest as this Pet can use it: every name it will write to disk checked, no name twice. */
export function readOffsiteManifest(value: unknown): OffsiteManifest {
  if (!isRecord(value) || value.format !== OFFSITE_FORMAT) throw invalid("format");
  const { round, roundEpochMs, createdAt, appVersion, schemaVersion, files, assets, excludes } = value;
  if (typeof round !== "string" || !ROUND_NAME_PATTERN.test(round)) throw invalid("round");
  if (!isCount(roundEpochMs) || typeof createdAt !== "string" || typeof appVersion !== "string" || !isCount(schemaVersion)) throw invalid("round-fields");
  if (!Array.isArray(files) || files.length === 0 || !Array.isArray(assets) || !Array.isArray(excludes) || !excludes.every((entry) => typeof entry === "string"))
    throw invalid("lists");
  const names = new Set<string>();
  const checkedFiles = files.map((file) => {
    if (!isRecord(file) || typeof file.name !== "string" || !COPY_FILE_NAME_PATTERN.test(file.name) || file.name.toLowerCase() === COPY_MANIFEST_NAME || names.has(file.name.toLowerCase()) ||
        !isCount(file.bytes) || typeof file.sha256 !== "string" || !SHA256_PATTERN.test(file.sha256)) throw invalid("files");
    names.add(file.name.toLowerCase());
    return { name: file.name, bytes: file.bytes, sha256: file.sha256 };
  });
  const ids = new Set<string>();
  const checkedAssets = assets.map((asset) => {
    if (!isRecord(asset) || typeof asset.id !== "string" || !ASSET_ID_PATTERN.test(asset.id) || ids.has(asset.id.toLowerCase()) || !isCount(asset.bytes))
      throw invalid("assets");
    ids.add(asset.id.toLowerCase());
    return { id: asset.id, bytes: asset.bytes };
  });
  return { format: OFFSITE_FORMAT, round, roundEpochMs, createdAt, appVersion, schemaVersion, files: checkedFiles, assets: checkedAssets,
    excludes: excludes as string[], serverHealth: readHealth(value.serverHealth) };
}

/** The sha256 an attachment id names (its bytes' own hash). */
export function assetIdHash(id: string): string {
  const match = ASSET_ID_PATTERN.exec(id);
  if (!match) throw new OffsiteError("OFFSITE_SERVER_ERROR", `asset-id-invalid:${id}`);
  return match[1]!;
}

function urlOf(target: OffsiteTarget, path: string): URL {
  const base = target.connection.baseUrl;
  const url = new URL(path, `${base}/`);
  if (url.origin !== base) throw new OffsiteError("OFFSITE_NETWORK", `address-invalid:${path}`);
  return url;
}

/** Sends one request after the route check. A cancel (`signal`, the service quitting) passes through unchanged. */
async function send(target: OffsiteTarget, method: string, path: string, body: unknown, signal: AbortSignal, timeoutMs: number): Promise<Response> {
  try { await target.assertSendable(target.connection); }
  catch (error) { throw new OffsiteError("OFFSITE_NETWORK", error instanceof ServiceError ? `${error.code}: ${error.publicMessage}` : causeOf(error)); }
  const url = urlOf(target, path);
  try {
    return await fetch(url, { method, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      headers: { authorization: `Bearer ${target.ownerToken}`, accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  } catch (error) {
    signal.throwIfAborted();
    throw new OffsiteError("OFFSITE_NETWORK", causeOf(error));
  }
}

/** The `code` an error answer of the copy routes names, or null when its body is not JSON with a `code`. */
async function errorBody(response: Response): Promise<{ code: string | null; body: Record<string, unknown> | null }> {
  const text = await response.text().catch(() => "");
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) return { code: typeof parsed.code === "string" ? parsed.code : null, body: parsed };
  } catch { /* not JSON: no code */ }
  return { code: null, body: null };
}

async function serverError(response: Response): Promise<OffsiteError> {
  const { code } = await errorBody(response);
  return new OffsiteError("OFFSITE_SERVER_ERROR", `HTTP ${response.status} ${code ?? "-"}`);
}

async function boundedText(response: Response, signal: AbortSignal): Promise<string> {
  const length = Number(response.headers.get("content-length"));
  if (length > OFFSITE_MANIFEST_MAX_BYTES) throw new OffsiteError("OFFSITE_SERVER_ERROR", "manifest-too-large");
  let text: string;
  try { text = await response.text(); }
  catch (error) { signal.throwIfAborted(); throw new OffsiteError("OFFSITE_NETWORK", causeOf(error)); }
  if (text.length > OFFSITE_MANIFEST_MAX_BYTES) throw new OffsiteError("OFFSITE_SERVER_ERROR", "manifest-too-large");
  return text;
}

/** `GET /backup/offsite/manifest`. A 404 without a JSON `code` is a server from before these routes (every error of
 * the new routes names its code); `NO_VERIFIED_ROUND` carries whether the server's backup is switched on. */
export async function fetchOffsiteManifest(target: OffsiteTarget, signal: AbortSignal): Promise<OffsiteManifest> {
  const response = await send(target, "GET", OFFSITE_MANIFEST_PATH, undefined, signal, OFFSITE_JSON_TIMEOUT_MS);
  if (!response.ok) {
    const { code, body } = await errorBody(response);
    if (response.status === 404 && code === null) throw new OffsiteError("OFFSITE_SERVER_TOO_OLD", `HTTP ${response.status}`);
    if (response.status === 404 && code === OFFSITE_NO_VERIFIED_ROUND_CODE)
      throw new OffsiteError("OFFSITE_NO_VERIFIED_ROUND", `enabled=${body?.enabled === true ? "true" : body?.enabled === false ? "false" : "unknown"}`);
    throw new OffsiteError("OFFSITE_SERVER_ERROR", `HTTP ${response.status} ${code ?? "-"}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(await boundedText(response, signal)); }
  catch (error) { if (error instanceof OffsiteError) throw error; signal.throwIfAborted(); throw invalid("json"); }
  return readOffsiteManifest(parsed);
}

export function offsiteFilePath(round: string, name: string): string {
  return `/backup/offsite/rounds/${encodeURIComponent(round)}/files/${encodeURIComponent(name)}`;
}
export function offsiteAssetPath(id: string): string {
  return `/backup/offsite/assets/${encodeURIComponent(id)}`;
}

/** What a download wrote: its size, the sha256 of the bytes as they arrived, and the sha256 the server's header named. */
export interface Downloaded { bytes: number; sha256: string; headerSha256: string | null }

/** Streams one file of the copy routes into `destination` (created or truncated), hashing as it writes, and flushes it
 * to disk. More bytes than `maxBytes` stop the download: the content is not what the manifest listed
 * (`OFFSITE_HASH_MISMATCH`). A failure to write is `OFFSITE_WRITE_FAILED`; a broken answer `OFFSITE_NETWORK`. */
export async function downloadTo(target: OffsiteTarget, path: string, destination: string, maxBytes: number, label: string,
  signal: AbortSignal): Promise<Downloaded> {
  const response = await send(target, "GET", path, undefined, signal, OFFSITE_FILE_TIMEOUT_MS);
  if (!response.ok) throw await serverError(response);
  if (!response.body) throw new OffsiteError("OFFSITE_SERVER_ERROR", `empty-body:${label}`);
  const header = response.headers.get(OFFSITE_SHA256_HEADER);
  const hash = createHash("sha256");
  let bytes = 0;
  let handle;
  try { handle = await open(destination, "w"); }
  catch (error) { throw new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error)); }
  const reader = response.body.getReader();
  try {
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try { chunk = await reader.read(); }
      catch (error) { signal.throwIfAborted(); throw new OffsiteError("OFFSITE_NETWORK", causeOf(error)); }
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new OffsiteError("OFFSITE_HASH_MISMATCH", `${label}: size>${maxBytes}`);
      hash.update(chunk.value);
      try { await handle.write(chunk.value); }
      catch (error) { throw new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error)); }
    }
    try { await handle.sync(); }
    catch (error) { throw new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error)); }
  } finally {
    await reader.cancel().catch(() => {});
    await handle.close().catch(() => {});
  }
  return { bytes, sha256: hash.digest("hex"), headerSha256: header && SHA256_PATTERN.test(header) ? header : null };
}

/** `POST /backup/offsite/received`: tells the server this round now has a copy outside it. */
export async function reportReceived(target: OffsiteTarget, round: string, receivedAt: string, signal: AbortSignal): Promise<void> {
  const response = await send(target, "POST", OFFSITE_RECEIVED_PATH, { round, receivedAt, client: OFFSITE_CLIENT_NAME }, signal, OFFSITE_JSON_TIMEOUT_MS);
  if (!response.ok) throw await serverError(response);
  await response.body?.cancel().catch(() => {});
}
