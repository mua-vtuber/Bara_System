import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { CORE_DEFAULT_PORT, type SshConnection } from "../../shared/contracts.ts";
import { BACKUP_MARGIN_BYTES } from "../backup.ts";
import { causeOf } from "../fetch-failure.ts";
import type { FreeSpace } from "../install/disk-space.ts";
import { assetIdHash, COPY_MANIFEST_NAME, downloadTo, OffsiteError, offsiteAssetPath, offsiteFilePath, ROUND_NAME_PATTERN, type OffsiteManifest,
  type OffsiteTarget } from "./offsite-client.ts";

// The server copies this PC keeps (stage G spec 7.3):
//   <backupDir>\server-copies\<serverKey>\round-YYYYMMDD-HHMMSS\   one copy: the round's files and manifest.json
//   <backupDir>\server-copies\<serverKey>\assets-mirror\           the attachments every copy there refers to
// A copy is received into `round-….partial\` and gets its final name only after every file matched its sha256, every
// attachment matched the hash its name carries, the database passed `quick_check` and the copy's manifest was written.
// Old copies are removed only after that, so a failed copy never costs one this PC already had.
export { COPY_MANIFEST_NAME };

export const SERVER_COPIES_DIR = "server-copies";
export const COPY_ASSETS_DIR = "assets-mirror";
export const PARTIAL_SUFFIX = ".partial";
/** A file or attachment still arriving; it gets its own name only once its content matched. */
export const DOWNLOAD_SUFFIX = ".download";
/** The copy's manifest has the server's version-2 round manifest shape plus an `offsite` part. */
export const COPY_MANIFEST_VERSION = 2;
/** The first bytes of every SQLite database file. */
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");

/** A copy's own manifest (`<copy>\manifest.json`): what the server's round held, minus secrets and tokens, plus where
 * and when it came from. `timestamp` is the server's `createdAt`, `epochMs` its round time; `durationMs` is how long
 * this PC took to receive it. */
export interface CopyManifest {
  manifestVersion: typeof COPY_MANIFEST_VERSION; timestamp: string; epochMs: number; appVersion: string; schemaVersion: number;
  files: { name: string; bytes: number; sha256: string }[];
  assets: string[];
  durationMs: number;
  offsite: { sourceRound: string; sourceRoundEpochMs: number; receivedAt: string; excludes: string[] };
}
export interface HeldCopy { folder: string; manifest: CopyManifest }

/** The folder name of one remote server's copies: its SSH host and the port the server listens on there (the remote
 * identity `connectionAudience` uses), never the local tunnel address, which changes between starts. */
export function serverKey(ssh: Pick<SshConnection, "host" | "serverPort">): string {
  const host = ssh.host.trim().toLowerCase().replace(/[^a-z0-9.-]/g, "_").replace(/^\.+/, "_");
  return `${host}-${ssh.serverPort ?? CORE_DEFAULT_PORT}`;
}
export function serverCopiesRoot(backupDir: string): string { return join(backupDir, SERVER_COPIES_DIR); }
export function serverDir(backupDir: string, key: string): string { return join(serverCopiesRoot(backupDir), key); }

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const unreadable = (folder: string) => new OffsiteError("OFFSITE_STATE_UNREADABLE", `copy-manifest:${folder}`);

function readCopyManifest(value: unknown, folder: string): CopyManifest {
  if (!isRecord(value) || value.manifestVersion !== COPY_MANIFEST_VERSION || !isRecord(value.offsite)) throw unreadable(folder);
  const offsite = value.offsite;
  if (offsite.sourceRound !== folder || typeof offsite.receivedAt !== "string" || Number.isNaN(Date.parse(offsite.receivedAt)) ||
      !Number.isSafeInteger(offsite.sourceRoundEpochMs) || !Array.isArray(value.assets) || !value.assets.every((id) => typeof id === "string") ||
      !Array.isArray(value.files)) throw unreadable(folder);
  return value as unknown as CopyManifest;
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function entries(dir: string) {
  try { return await readdir(dir, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

/** The finished copies of one server, newest server round first. A copy folder whose manifest cannot be read is a
 * named failure, never skipped: skipping it would let it count as neither held nor old. */
export async function listCopies(dir: string): Promise<HeldCopy[]> {
  const held: HeldCopy[] = [];
  for (const entry of await entries(dir)) {
    if (!entry.isDirectory() || !ROUND_NAME_PATTERN.test(entry.name)) continue;
    let raw: unknown;
    try { raw = JSON.parse(await readFile(join(dir, entry.name, COPY_MANIFEST_NAME), "utf8")); }
    catch { throw unreadable(entry.name); }
    held.push({ folder: entry.name, manifest: readCopyManifest(raw, entry.name) });
  }
  return held.sort((a, b) => b.manifest.offsite.sourceRoundEpochMs - a.manifest.offsite.sourceRoundEpochMs);
}

/** Removes what a receive cut off by a quit or a crash left under every server's folder: `round-….partial\` folders and
 * attachments still named `….download`. Returns the removed names (folder-relative) for the log. */
export async function removeLeftovers(backupDir: string): Promise<string[]> {
  const removed: string[] = [];
  for (const server of await entries(serverCopiesRoot(backupDir))) {
    if (!server.isDirectory()) continue;
    const dir = join(serverCopiesRoot(backupDir), server.name);
    for (const entry of await entries(dir)) {
      if (entry.isDirectory() && entry.name.endsWith(PARTIAL_SUFFIX)) {
        await rm(join(dir, entry.name), { recursive: true, force: true });
        removed.push(`${server.name}/${entry.name}`);
      }
    }
    for (const entry of await entries(join(dir, COPY_ASSETS_DIR))) {
      if (entry.isFile() && entry.name.endsWith(DOWNLOAD_SUFFIX)) {
        await unlink(join(dir, COPY_ASSETS_DIR, entry.name));
        removed.push(`${server.name}/${COPY_ASSETS_DIR}/${entry.name}`);
      }
    }
  }
  return removed;
}

async function sizeOf(path: string): Promise<number | null> {
  return lstat(path).then((stats) => stats.isFile() ? stats.size : null, () => null);
}

/** Bytes the copy still needs: every round file plus every attachment the mirror does not hold at its size. */
export async function bytesNeeded(dir: string, manifest: OffsiteManifest): Promise<number> {
  let total = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
  for (const asset of manifest.assets) if (await sizeOf(join(dir, COPY_ASSETS_DIR, asset.id)) !== asset.bytes) total += asset.bytes;
  return total;
}

/** Stops with `OFFSITE_DISK_LOW` before anything is written when the drive cannot take the copy and the margin every
 * backup keeps (`BACKUP_MARGIN_BYTES`). A drive that cannot be read is not a reason to block (the local backup's rule). */
export async function assertCopySpace(dir: string, manifest: OffsiteManifest, freeSpace: FreeSpace): Promise<void> {
  const free = await freeSpace(dir);
  if (free === null) return;
  const needed = await bytesNeeded(dir, manifest) + BACKUP_MARGIN_BYTES;
  if (free < needed) throw new OffsiteError("OFFSITE_DISK_LOW", `${gigabytes(needed - free, Math.ceil)}GB / ${gigabytes(free, Math.floor)}GB`);
}
const gigabytes = (bytes: number, round: (value: number) => number) => (round(bytes / 100_000_000) / 10).toFixed(1);

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function isSqlite(path: string): Promise<boolean> {
  const handle = await open(path, "r");
  try {
    const head = Buffer.alloc(SQLITE_HEADER.length);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return bytesRead === head.length && head.equals(SQLITE_HEADER);
  } finally { await handle.close(); }
}

/** `PRAGMA quick_check` on a read-only connection (no `sqlite-vec` needed): "ok" or the named failure. */
export function quickCheck(path: string, name: string): void {
  let db: Database;
  try { db = new Database(path, { readonly: true }); }
  catch (error) { throw new OffsiteError("OFFSITE_DB_CHECK_FAILED", `${name}: ${causeOf(error)}`); }
  try {
    const rows = db.query("PRAGMA quick_check").all() as Record<string, unknown>[];
    const results = rows.map((row) => String(Object.values(row)[0]));
    if (results.length !== 1 || results[0] !== "ok") throw new OffsiteError("OFFSITE_DB_CHECK_FAILED", `${name}: ${results.slice(0, 3).join("; ")}`);
  } catch (error) {
    if (error instanceof OffsiteError) throw error;
    throw new OffsiteError("OFFSITE_DB_CHECK_FAILED", `${name}: ${causeOf(error)}`);
  } finally { db.close(); }
}

/** Writes `value` as JSON to `path` through a temporary file flushed to disk and then renamed into place. */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(value, null, 2), "utf8"); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error));
  }
}

/** One round file into the partial folder. A file a cut-off attempt of the same round already finished stays when its
 * size and sha256 still match (resuming by whole files); anything else is fetched again. */
async function receiveFile(target: OffsiteTarget, round: string, partial: string, file: OffsiteManifest["files"][number], signal: AbortSignal): Promise<void> {
  const destination = join(partial, file.name);
  if (await sizeOf(destination) === file.bytes && await sha256Of(destination) === file.sha256) return;
  const arriving = `${destination}${DOWNLOAD_SUFFIX}`;
  const got = await downloadTo(target, offsiteFilePath(round, file.name), arriving, file.bytes, file.name, signal);
  if (got.bytes !== file.bytes || got.sha256 !== file.sha256 || (got.headerSha256 !== null && got.headerSha256 !== file.sha256)) {
    await unlink(arriving).catch(() => {});
    throw new OffsiteError("OFFSITE_HASH_MISMATCH", `${file.name}`);
  }
  try { await rename(arriving, destination); }
  catch (error) { throw new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error)); }
}

/** One attachment into the mirror, unless the mirror holds it at its size already. Its bytes must hash to the sha256
 * its name carries (the server names attachments by their content). */
async function receiveAsset(target: OffsiteTarget, mirror: string, asset: OffsiteManifest["assets"][number], signal: AbortSignal): Promise<void> {
  const destination = join(mirror, asset.id);
  if (await sizeOf(destination) === asset.bytes) return;
  const arriving = `${destination}${DOWNLOAD_SUFFIX}`;
  const got = await downloadTo(target, offsiteAssetPath(asset.id), arriving, asset.bytes, asset.id, signal);
  if (got.bytes !== asset.bytes || got.sha256 !== assetIdHash(asset.id)) {
    await unlink(arriving).catch(() => {});
    throw new OffsiteError("OFFSITE_HASH_MISMATCH", asset.id);
  }
  try { await rename(arriving, destination); }
  catch (error) { throw new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error)); }
}

/** Content failures: the bytes arrived but are not the round the manifest listed. */
export function isContentFailure(error: unknown): error is OffsiteError {
  return error instanceof OffsiteError && (error.code === "OFFSITE_HASH_MISMATCH" || error.code === "OFFSITE_DB_CHECK_FAILED");
}

/** Receives the round `manifest` names into `dir` and gives it its final name. A content failure removes the partial
 * folder (the copies already held stay as they were) and rethrows; any other failure keeps the files that matched,
 * for the next attempt of the same round to resume from. */
export async function receiveCopy(target: OffsiteTarget, dir: string, manifest: OffsiteManifest, now: () => Date, signal: AbortSignal): Promise<HeldCopy> {
  const started = now().getTime();
  const partial = join(dir, `${manifest.round}${PARTIAL_SUFFIX}`);
  const mirror = join(dir, COPY_ASSETS_DIR);
  try {
    // A partial folder of another round (an earlier attempt that round replaced) is of no use any more.
    for (const entry of await entries(dir))
      if (entry.isDirectory() && entry.name.endsWith(PARTIAL_SUFFIX) && entry.name !== `${manifest.round}${PARTIAL_SUFFIX}`)
        await rm(join(dir, entry.name), { recursive: true, force: true });
    await mkdir(partial, { recursive: true });
    await mkdir(mirror, { recursive: true });
  } catch (error) { throw new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error)); }
  try {
    for (const file of manifest.files) { signal.throwIfAborted(); await receiveFile(target, manifest.round, partial, file, signal); }
    for (const asset of manifest.assets) { signal.throwIfAborted(); await receiveAsset(target, mirror, asset, signal); }
    let databases = 0;
    for (const file of manifest.files) {
      if (!(await isSqlite(join(partial, file.name)))) continue;
      databases++;
      quickCheck(join(partial, file.name), file.name);
    }
    if (databases === 0) throw new OffsiteError("OFFSITE_DB_CHECK_FAILED", "no-database-file");
  } catch (error) {
    if (isContentFailure(error)) await rm(partial, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  const receivedAt = now().toISOString();
  const copy: CopyManifest = {
    manifestVersion: COPY_MANIFEST_VERSION, timestamp: manifest.createdAt, epochMs: manifest.roundEpochMs,
    appVersion: manifest.appVersion, schemaVersion: manifest.schemaVersion, files: manifest.files,
    assets: manifest.assets.map((asset) => asset.id), durationMs: Math.max(0, now().getTime() - started),
    offsite: { sourceRound: manifest.round, sourceRoundEpochMs: manifest.roundEpochMs, receivedAt, excludes: manifest.excludes },
  };
  await writeJsonAtomic(join(partial, COPY_MANIFEST_NAME), copy);
  const final = join(dir, manifest.round);
  if (await exists(final)) throw new OffsiteError("OFFSITE_WRITE_FAILED", `exists:${manifest.round}`);
  try { await rename(partial, final); }
  catch (error) { throw new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error)); }
  return { folder: manifest.round, manifest: copy };
}

/** After a copy is complete: keeps the `keep` newest copies (by server round), removes the rest, then removes every
 * mirror attachment no kept copy refers to. Returns the removed names for the log. */
export async function pruneCopies(dir: string, keep: number): Promise<string[]> {
  const removed: string[] = [];
  const copies = await listCopies(dir);
  try {
    for (const old of copies.slice(keep)) {
      await rm(join(dir, old.folder), { recursive: true, force: true });
      removed.push(old.folder);
    }
    const referenced = new Set(copies.slice(0, keep).flatMap((copy) => copy.manifest.assets));
    for (const entry of await entries(join(dir, COPY_ASSETS_DIR))) {
      if (!entry.isFile() || entry.name.endsWith(DOWNLOAD_SUFFIX) || referenced.has(entry.name)) continue;
      await unlink(join(dir, COPY_ASSETS_DIR, entry.name));
      removed.push(`${COPY_ASSETS_DIR}/${entry.name}`);
    }
  } catch (error) { throw new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error)); }
  return removed;
}
