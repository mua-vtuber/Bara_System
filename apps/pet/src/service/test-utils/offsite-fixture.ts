import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectionSettings } from "../../shared/contracts.ts";
import { OFFSITE_FORMAT, OFFSITE_SHA256_HEADER } from "../offsite/offsite-client.ts";

// Test-only data fixtures for the server-copy tests: a real SQLite database file, made-up attachments, and a real
// `Bun.serve` that answers the server's copy routes from those bytes. Nothing here implements a Pet interface.

export const OWNER_TOKEN = "fixture-owner-token-0123456789abcdef0123456789";
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export interface FixtureRound {
  name: string; epochMs: number;
  files: { name: string; bytes: Uint8Array }[];
  assets: { id: string; bytes: Uint8Array }[];
  /** Bytes served instead of the listed ones (same length), keyed by file name or attachment id. */
  served?: Record<string, Uint8Array>;
  /** File names or attachment ids answered with 503, as a server that fails partway. */
  failing?: Set<string>;
}

/** A real database file with a few made-up rows, read back as bytes. */
export function databaseBytes(label: string): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "pet-offsite-db-"));
  const path = join(dir, "memory.db");
  const db = new Database(path);
  db.run("PRAGMA journal_mode = DELETE");
  db.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  for (let index = 0; index < 20; index++) db.run("INSERT INTO notes (body) VALUES (?)", [`${label} note ${index}: water the fern on the balcony`]);
  db.close();
  const bytes = new Uint8Array(readFileSync(path));
  rmSync(dir, { recursive: true, force: true });
  return bytes;
}

export function asset(text: string, ext = "png"): { id: string; bytes: Uint8Array } {
  const bytes = new TextEncoder().encode(text);
  return { id: `${sha256(bytes)}.${ext}`, bytes };
}

/** The same bytes with the first one changed. */
export function flipped(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes); copy[0] = copy[0]! ^ 0xff; return copy;
}

let roundSecond = 0;
/** A round named for `epochMs` with a database, a settings file and the given attachments. */
export function makeRound(epochMs: number, assets: { id: string; bytes: Uint8Array }[], label = "round"): FixtureRound {
  const stamp = new Date(epochMs).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const name = `round-${stamp.slice(0, 8)}-${stamp.slice(8, 12)}${String(roundSecond++ % 60).padStart(2, "0")}`;
  return { name, epochMs, assets, files: [
    { name: "memory.db", bytes: databaseBytes(label) },
    { name: "memory-settings.json", bytes: new TextEncoder().encode(JSON.stringify({ backup: { enabled: true } })) },
  ] };
}

export interface FixtureServer {
  baseUrl: string;
  round: FixtureRound | null;
  /** `ok` answers the routes; `old` answers 404 without a code (a server from before them); `no-round` 404 NO_VERIFIED_ROUND. */
  mode: "ok" | "old" | "no-round";
  receivedStatus: number;
  receipts: { round: string; receivedAt: string; client: string }[];
  fileRequests: number;
  health: Record<string, unknown>;
  stop(): void;
}

export function fixtureServer(): FixtureServer {
  const state: FixtureServer = {
    baseUrl: "", round: null, mode: "ok", receivedStatus: 200, receipts: [], fileRequests: 0,
    health: { lastFailure: null, consecutiveFailures: 0, latestVerifiedAt: "2026-12-01T04:00:05.000Z" },
    stop: () => server.stop(true),
  };
  const error = (status: number, code: string, extra: Record<string, unknown> = {}) => Response.json({ code, message: code, ...extra }, { status });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.headers.get("authorization") !== `Bearer ${OWNER_TOKEN}`) return error(403, "OWNER_ONLY");
    const path = new URL(request.url).pathname;
    if (state.mode === "old") return new Response("Not Found", { status: 404 });
    const round = state.round;
    if (path === "/backup/offsite/manifest") {
      if (state.mode === "no-round" || !round) return error(404, "NO_VERIFIED_ROUND", { enabled: false });
      return Response.json({ format: OFFSITE_FORMAT, round: round.name, roundEpochMs: round.epochMs, createdAt: new Date(round.epochMs).toISOString(),
        appVersion: "0.1.19", schemaVersion: 53, files: round.files.map((file) => ({ name: file.name, bytes: file.bytes.length, sha256: sha256(file.bytes) })),
        assets: round.assets.map((entry) => ({ id: entry.id, bytes: entry.bytes.length })), excludes: ["secrets", "tokens", "password-fields"],
        serverHealth: state.health });
    }
    const file = /^\/backup\/offsite\/rounds\/([^/]+)\/files\/([^/]+)$/.exec(path);
    if (file) {
      state.fileRequests++;
      const found = round && decodeURIComponent(file[1]!) === round.name ? round.files.find((entry) => entry.name === decodeURIComponent(file[2]!)) : undefined;
      if (!round || !found) return error(404, "ROUND_GONE");
      if (round.failing?.has(found.name)) return error(503, "OFFSITE_FILE_FAILED");
      return new Response(Buffer.from(round.served?.[found.name] ?? found.bytes), { headers: { [OFFSITE_SHA256_HEADER]: sha256(found.bytes) } });
    }
    const assetMatch = /^\/backup\/offsite\/assets\/([^/]+)$/.exec(path);
    if (assetMatch) {
      state.fileRequests++;
      const found = round?.assets.find((entry) => entry.id === decodeURIComponent(assetMatch[1]!));
      if (!round || !found) return error(404, "ASSET_NOT_FOUND");
      if (round.failing?.has(found.id)) return error(503, "OFFSITE_FILE_FAILED");
      return new Response(Buffer.from(round.served?.[found.id] ?? found.bytes));
    }
    if (path === "/backup/offsite/received" && request.method === "POST") {
      if (state.receivedStatus !== 200) return error(state.receivedStatus, "RECEIPT_WRITE_FAILED");
      state.receipts.push(await request.json() as FixtureServer["receipts"][number]);
      return Response.json({ ok: true });
    }
    return error(404, "NOT_FOUND");
  } });
  state.baseUrl = `http://127.0.0.1:${server.port}`;
  return state;
}

export function remoteConnection(baseUrl: string): ConnectionSettings {
  return { mode: "remote", baseUrl, ssh: { host: "backup-host.example", port: 22, user: "pet", keyPath: "C:\\keys\\pet", serverPort: 3001 } };
}
