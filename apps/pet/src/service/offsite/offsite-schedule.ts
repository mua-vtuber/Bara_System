import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ConnectionSettings, OffsiteCopyStatus, OffsiteErrorCode, RuntimePaths } from "../../shared/contracts.ts";
import { OFFSITE_INTERVAL_MS, OFFSITE_KEEP_COUNT } from "../../shared/offsite-policy.ts";
import { causeOf } from "../fetch-failure.ts";
import type { FreeSpace } from "../install/disk-space.ts";
import { SelfUpdateLog } from "../self-update/log.ts";
import { fetchOffsiteManifest, OffsiteError, reportReceived, type OffsiteManifest, type OffsiteTarget } from "./offsite-client.ts";
import { assertCopySpace, isContentFailure, listCopies, pruneCopies, receiveCopy, removeLeftovers, serverDir, serverKey,
  writeJsonAtomic, type HeldCopy } from "./offsite-store.ts";

// A remote Pet's copy of its server's backups (stage G spec 7, ruling R72 H4). At the service's start and every
// `OFFSITE_CHECK_EVERY_MS` it reads the server's manifest (light JSON), which keeps the server's backup failure and its
// newest verified time on screen. A copy is received only when `OFFSITE_INTERVAL_MS` passed since the newest copy here
// AND the server's newest round is not one this PC already holds, so a server whose backup stopped never leaves two
// copies of the same round. A round whose content fails (a hash or the database check) is tried again at most
// `OFFSITE_CONTENT_RETRY_MAX` times, `OFFSITE_CONTENT_RETRY_INTERVAL_MS` apart, and then not again until the server has
// a new round. The values below are the one place each of them is set.

export { OFFSITE_INTERVAL_MS, OFFSITE_KEEP_COUNT };
/** How often the server's manifest is read while the service runs. */
export const OFFSITE_CHECK_EVERY_MS = 60 * 60_000;
/** Attempts of one round after its first content failure. */
export const OFFSITE_CONTENT_RETRY_MAX = 2;
/** Time between those attempts. */
export const OFFSITE_CONTENT_RETRY_INTERVAL_MS = 6 * 60 * 60_000;
/** The copy's state in the Pet's data folder: per server, its content failures and a receipt not yet delivered. */
export const OFFSITE_STATE_FILE = "offsite-state.json";
/** The copy's log in the Pet's data folder: every failure, every finished copy and every leftover removed. */
export const OFFSITE_LOG_FILE = "offsite.log";
const STATE_VERSION = 1;

interface ContentFailure { round: string; failures: number; lastAt: string; code: OffsiteErrorCode; detail: string }
interface ServerRecord { contentFailure: ContentFailure | null; pendingReceipt: { round: string; receivedAt: string } | null }
interface StateFile { version: typeof STATE_VERSION; servers: Record<string, ServerRecord> }

const EMPTY_RECORD: ServerRecord = { contentFailure: null, pendingReceipt: null };
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const stateUnreadable = (detail: string) => new OffsiteError("OFFSITE_STATE_UNREADABLE", detail);
const settingsUnreadable = (cause: unknown) => new OffsiteError("OFFSITE_SETTINGS_UNREADABLE", causeOf(cause));

function readServerRecord(value: unknown, key: string): ServerRecord {
  if (!isRecord(value)) throw stateUnreadable(`${OFFSITE_STATE_FILE}:${key}`);
  const { contentFailure, pendingReceipt } = value;
  if (contentFailure !== null && !(isRecord(contentFailure) && typeof contentFailure.round === "string" && Number.isSafeInteger(contentFailure.failures) &&
      typeof contentFailure.lastAt === "string" && !Number.isNaN(Date.parse(contentFailure.lastAt)) && typeof contentFailure.code === "string" &&
      typeof contentFailure.detail === "string")) throw stateUnreadable(`${OFFSITE_STATE_FILE}:${key}.contentFailure`);
  if (pendingReceipt !== null && !(isRecord(pendingReceipt) && typeof pendingReceipt.round === "string" && typeof pendingReceipt.receivedAt === "string"))
    throw stateUnreadable(`${OFFSITE_STATE_FILE}:${key}.pendingReceipt`);
  return { contentFailure: contentFailure as ContentFailure | null, pendingReceipt: pendingReceipt as ServerRecord["pendingReceipt"] };
}

/** The state file as written; a missing file is the first state, an unreadable one a named failure (never reset). */
export async function readOffsiteState(dataDir: string): Promise<StateFile> {
  let text: string;
  try { text = await readFile(join(dataDir, OFFSITE_STATE_FILE), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: STATE_VERSION, servers: {} };
    throw stateUnreadable(`${OFFSITE_STATE_FILE}: ${causeOf(error)}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw stateUnreadable(`${OFFSITE_STATE_FILE}: json`); }
  if (!isRecord(parsed) || parsed.version !== STATE_VERSION || !isRecord(parsed.servers)) throw stateUnreadable(`${OFFSITE_STATE_FILE}: shape`);
  const servers: Record<string, ServerRecord> = {};
  for (const [key, value] of Object.entries(parsed.servers)) servers[key] = readServerRecord(value, key);
  return { version: STATE_VERSION, servers };
}

export interface OffsiteDeps {
  paths: Pick<RuntimePaths, "dataDir" | "backupDir">;
  /** The saved connection and its owner token (`ConfigStore.snapshot`). */
  credentials(): Promise<{ connection: ConnectionSettings; ownerToken: string | null }>;
  /** `MemoryClient.assertSendable`: asked right before every request that carries the owner token. */
  assertSendable(connection: ConnectionSettings): Promise<void>;
  freeSpace: FreeSpace;
  now(): Date;
}

const NOT_APPLICABLE: OffsiteCopyStatus = { state: "not-applicable", lastReceivedAt: null, lastRound: null, nextDueAt: null, lastError: null,
  serverBackupFailure: null, serverLatestVerifiedAt: null };

export class OffsiteSchedule {
  private current: OffsiteCopyStatus = NOT_APPLICABLE;
  /** The server key `current`'s server fields belong to. */
  private currentKey: string | null = null;
  private running: Promise<OffsiteCopyStatus> | null = null;
  private started: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private readonly abort = new AbortController();
  private readonly log: SelfUpdateLog;

  constructor(private readonly deps: OffsiteDeps) {
    this.log = new SelfUpdateLog(join(deps.paths.dataDir, OFFSITE_LOG_FILE), deps.now);
  }

  /** `backup.status`'s `offsite`. */
  status(): OffsiteCopyStatus { return this.current; }

  /** Once per service start: removes what a cut-off receive left behind, checks once, then every
   * `OFFSITE_CHECK_EVERY_MS`. Resolves after the first check; never rejects (each check keeps its failure in the status). */
  start(): Promise<void> {
    this.started ??= (async () => {
      const backupDir = this.deps.paths.backupDir;
      if (backupDir) {
        try { for (const name of await removeLeftovers(backupDir)) await this.log.write("OFFSITE_LEFTOVER_REMOVED", name); }
        catch (error) { await this.log.write("OFFSITE_WRITE_FAILED", `leftover cleanup: ${causeOf(error)}`); }
      }
      await this.check();
      this.schedule();
    })();
    return this.started;
  }

  private schedule(): void {
    if (this.closed) return;
    this.timer = setTimeout(() => { void this.check().then(() => this.schedule()); }, OFFSITE_CHECK_EVERY_MS);
  }

  /** One check; a check already running is joined. */
  check(): Promise<OffsiteCopyStatus> {
    if (this.closed) return Promise.resolve(this.current);
    this.running ??= this.checkOnce().finally(() => { this.running = null; });
    return this.running;
  }

  /** Quitting: no further check starts and a copy being received stops; its partial folder is removed at the next start. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.abort.abort();
    await this.running?.catch(() => {});
  }

  private set(key: string | null, status: OffsiteCopyStatus): OffsiteCopyStatus {
    this.currentKey = key; this.current = status;
    return status;
  }

  private async fail(key: string, base: OffsiteCopyStatus, error: OffsiteError, at: string): Promise<OffsiteCopyStatus> {
    await this.log.write(error.code, `${key} ${error.detail}`);
    return this.set(key, { ...base, state: "failed", lastError: { code: error.code, at, detail: error.detail } });
  }

  private async checkOnce(): Promise<OffsiteCopyStatus> {
    const signal = this.abort.signal;
    const at = this.deps.now().toISOString();
    let credentials: { connection: ConnectionSettings; ownerToken: string | null };
    try { credentials = await this.deps.credentials(); }
    catch (error) {
      const failure = settingsUnreadable(error);
      return this.fail(this.currentKey ?? "-", { ...this.current, state: "failed" }, failure, at);
    }
    const { connection, ownerToken } = credentials;
    if (connection.mode !== "remote" || !connection.ssh) return this.set(null, NOT_APPLICABLE);
    const key = serverKey(connection.ssh);
    // Server facts read for this server before stay on screen while a later check of it fails.
    const known = this.currentKey === key ? this.current : NOT_APPLICABLE;
    let base: OffsiteCopyStatus = { state: "idle", lastReceivedAt: known.lastReceivedAt, lastRound: known.lastRound, nextDueAt: known.nextDueAt,
      lastError: null, serverBackupFailure: known.serverBackupFailure, serverLatestVerifiedAt: known.serverLatestVerifiedAt };
    try {
      if (!ownerToken) throw new OffsiteError("OFFSITE_NO_OWNER_TOKEN", key);
      const target: OffsiteTarget = { connection, ownerToken, assertSendable: (checked) => this.deps.assertSendable(checked) };
      const state = await readOffsiteState(this.deps.paths.dataDir);
      let record: ServerRecord = state.servers[key] ?? EMPTY_RECORD;
      const manifest = await fetchOffsiteManifest(target, signal);
      base = { ...base, ...serverFacts(manifest, at) };
      let receiptError: OffsiteError | null = null;
      if (record.pendingReceipt) {
        try {
          await reportReceived(target, record.pendingReceipt.round, record.pendingReceipt.receivedAt, signal);
          record = await this.saveRecord(key, { ...record, pendingReceipt: null });
        } catch (error) { if (signal.aborted) throw error; receiptError = asOffsiteError(error); }
      }
      const backupDir = this.deps.paths.backupDir;
      if (!backupDir) throw new OffsiteError("OFFSITE_BACKUP_FOLDER_UNAVAILABLE", key);
      const dir = serverDir(backupDir, key);
      const copies = await listCopies(dir);
      base = { ...base, ...heldFacts(copies) };
      const finish = async (status: OffsiteCopyStatus) =>
        receiptError ? this.fail(key, { ...status, lastError: null }, receiptError, at) : this.set(key, status);
      const newest = copies.reduce<number | null>((latest, copy) => Math.max(latest ?? 0, Date.parse(copy.manifest.offsite.receivedAt)), null);
      const now = this.deps.now().getTime();
      if (newest !== null && now < newest + OFFSITE_INTERVAL_MS) return finish({ ...base, state: "idle" });
      if (copies.some((copy) => copy.manifest.offsite.sourceRound === manifest.round)) return finish({ ...base, state: "no-new-round" });
      let failure = record.contentFailure;
      if (failure && failure.round !== manifest.round) { record = await this.saveRecord(key, { ...record, contentFailure: null }); failure = null; }
      if (failure && failure.failures > OFFSITE_CONTENT_RETRY_MAX) {
        return this.set(key, { ...base, state: "failed", nextDueAt: null,
          lastError: { code: "OFFSITE_CONTENT_RETRY_EXHAUSTED", at: failure.lastAt, detail: `${failure.round} ${failure.code} ${failure.detail}` } });
      }
      if (failure && now < Date.parse(failure.lastAt) + OFFSITE_CONTENT_RETRY_INTERVAL_MS) {
        return this.set(key, { ...base, state: "failed", nextDueAt: new Date(Date.parse(failure.lastAt) + OFFSITE_CONTENT_RETRY_INTERVAL_MS).toISOString(),
          lastError: { code: failure.code, at: failure.lastAt, detail: failure.detail } });
      }
      await assertCopySpace(dir, manifest, this.deps.freeSpace);
      this.set(key, { ...base, state: "running" });
      let copy: HeldCopy;
      try { copy = await receiveCopy(target, dir, manifest, this.deps.now, signal); }
      catch (error) {
        if (!isContentFailure(error)) throw error;
        const failures = (failure?.failures ?? 0) + 1;
        const lastAt = this.deps.now().toISOString();
        await this.saveRecord(key, { ...record, contentFailure: { round: manifest.round, failures, lastAt, code: error.code, detail: error.detail } });
        if (failures > OFFSITE_CONTENT_RETRY_MAX)
          return this.fail(key, { ...base, nextDueAt: null }, new OffsiteError("OFFSITE_CONTENT_RETRY_EXHAUSTED", `${manifest.round} ${error.code} ${error.detail}`), lastAt);
        return this.fail(key, { ...base, nextDueAt: new Date(Date.parse(lastAt) + OFFSITE_CONTENT_RETRY_INTERVAL_MS).toISOString() }, error, lastAt);
      }
      const receivedAt = copy.manifest.offsite.receivedAt;
      record = await this.saveRecord(key, { contentFailure: null, pendingReceipt: { round: manifest.round, receivedAt } });
      for (const name of await pruneCopies(dir, OFFSITE_KEEP_COUNT)) await this.log.write("OFFSITE_COPY_REMOVED", `${key} ${name}`);
      await this.log.write("OFFSITE_COPY_RECEIVED", `${key} ${manifest.round}`);
      base = { ...base, ...heldFacts(await listCopies(dir)) };
      try {
        await reportReceived(target, manifest.round, receivedAt, signal);
        await this.saveRecord(key, { ...record, pendingReceipt: null });
        receiptError = null;
      } catch (error) {
        if (signal.aborted) throw error;
        // The copy stays valid; the next check reports it again.
        receiptError = asOffsiteError(error);
      }
      return finish({ ...base, state: "idle" });
    } catch (error) {
      if (signal.aborted) return this.set(key, { ...base, state: base.state === "running" ? "idle" : base.state });
      return this.fail(key, base, asOffsiteError(error), at);
    }
  }

  private async saveRecord(key: string, record: ServerRecord): Promise<ServerRecord> {
    const state = await readOffsiteState(this.deps.paths.dataDir);
    state.servers[key] = record;
    await writeJsonAtomic(join(this.deps.paths.dataDir, OFFSITE_STATE_FILE), state);
    return record;
  }
}

function asOffsiteError(error: unknown): OffsiteError {
  return error instanceof OffsiteError ? error : new OffsiteError("OFFSITE_WRITE_FAILED", causeOf(error));
}

/** The server's backup facts the manifest carries: a failure while its backups keep failing, and its newest verified time. */
function serverFacts(manifest: OffsiteManifest, at: string): Pick<OffsiteCopyStatus, "serverBackupFailure" | "serverLatestVerifiedAt"> {
  const health = manifest.serverHealth;
  if ("error" in health) return { serverBackupFailure: { at, reason: health.error, stage: null, consecutiveFailures: 0 }, serverLatestVerifiedAt: null };
  return {
    serverBackupFailure: health.consecutiveFailures > 0 && health.lastFailure
      ? { at: health.lastFailure.at, reason: health.lastFailure.reason, stage: health.lastFailure.stage, consecutiveFailures: health.consecutiveFailures } : null,
    serverLatestVerifiedAt: health.latestVerifiedAt,
  };
}

/** The newest copy this PC holds and when the next one is due. */
function heldFacts(copies: HeldCopy[]): Pick<OffsiteCopyStatus, "lastReceivedAt" | "lastRound" | "nextDueAt"> {
  let newest: HeldCopy | null = null;
  for (const copy of copies)
    if (!newest || Date.parse(copy.manifest.offsite.receivedAt) > Date.parse(newest.manifest.offsite.receivedAt)) newest = copy;
  if (!newest) return { lastReceivedAt: null, lastRound: null, nextDueAt: null };
  const receivedAt = newest.manifest.offsite.receivedAt;
  return { lastReceivedAt: receivedAt, lastRound: newest.manifest.offsite.sourceRound,
    nextDueAt: new Date(Date.parse(receivedAt) + OFFSITE_INTERVAL_MS).toISOString() };
}
