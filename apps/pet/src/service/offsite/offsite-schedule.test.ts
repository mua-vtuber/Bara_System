import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectionSettings } from "../../shared/contracts.ts";
import { asset, fixtureServer, flipped, makeRound, OWNER_TOKEN, remoteConnection, sha256, type FixtureServer } from "../test-utils/offsite-fixture.ts";
import { OFFSITE_CHECK_EVERY_MS, OFFSITE_CONTENT_RETRY_INTERVAL_MS, OFFSITE_CONTENT_RETRY_MAX, OFFSITE_INTERVAL_MS, OFFSITE_STATE_FILE,
  OffsiteSchedule } from "./offsite-schedule.ts";
import { COPY_ASSETS_DIR, COPY_MANIFEST_NAME, serverDir, serverKey, type CopyManifest } from "./offsite-store.ts";

// Stage G spec 7.4: a real file system and a real `Bun.serve` answering the server's copy routes from data fixtures.

const HOUR = 60 * 60_000;
const START = Date.parse("2026-12-01T05:00:00.000Z");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) { try { cleanup(); } catch { /* Windows may still hold a handle */ } } });

interface Harness {
  server: FixtureServer; schedule: OffsiteSchedule; dataDir: string; backupDir: string; dir: string;
  clock: { now: number }; free: { bytes: number | null };
}

function harness(options: { ownerToken?: string | null; backupDir?: boolean; connection?: (baseUrl: string) => ConnectionSettings; credentialsError?: Error } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), "pet-offsite-"));
  const server = fixtureServer();
  cleanups.push(() => server.stop(), () => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data"); mkdirSync(dataDir);
  const backupDir = join(root, "Bara Backups");
  const clock = { now: START };
  const free = { bytes: null as number | null };
  const connection = (options.connection ?? remoteConnection)(server.baseUrl);
  const schedule = new OffsiteSchedule({
    paths: { dataDir, ...(options.backupDir === false ? {} : { backupDir }) },
    credentials: async () => { if (options.credentialsError) throw options.credentialsError; return { connection, ownerToken: options.ownerToken === undefined ? OWNER_TOKEN : options.ownerToken }; },
    assertSendable: async () => {},
    freeSpace: async () => free.bytes,
    now: () => new Date(clock.now),
  });
  cleanups.unshift(() => { void schedule.close(); });
  return { server, schedule, dataDir, backupDir, clock, free, dir: serverDir(backupDir, serverKey(remoteConnection("").ssh!)) };
}

const copyFolders = (dir: string) => existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith("round-") && !name.endsWith(".partial")).sort() : [];
const mirror = (dir: string) => existsSync(join(dir, COPY_ASSETS_DIR)) ? readdirSync(join(dir, COPY_ASSETS_DIR)).sort() : [];
const copyManifest = (dir: string, round: string) => JSON.parse(readFileSync(join(dir, round, COPY_MANIFEST_NAME), "utf8")) as CopyManifest;

test("a due copy is received whole: files and attachments matched, the database opened by bun:sqlite, receipt sent", async () => {
  const h = harness();
  const pictures = [asset("fern picture"), asset("balcony picture", "jpg")];
  h.server.round = makeRound(START - HOUR, pictures);
  const status = await h.schedule.check();
  expect(status.state).toBe("idle");
  expect(status.lastError).toBeNull();
  expect(status.lastRound).toBe(h.server.round.name);
  expect(status.lastReceivedAt).toBe(new Date(START).toISOString());
  expect(status.nextDueAt).toBe(new Date(START + OFFSITE_INTERVAL_MS).toISOString());
  expect(status.serverLatestVerifiedAt).toBe("2026-12-01T04:00:05.000Z");
  expect(copyFolders(h.dir)).toEqual([h.server.round.name]);
  const copy = join(h.dir, h.server.round.name);
  for (const file of h.server.round.files) expect(sha256(readFileSync(join(copy, file.name)))).toBe(sha256(file.bytes));
  expect(mirror(h.dir)).toEqual(pictures.map((entry) => entry.id).sort());
  const manifest = copyManifest(h.dir, h.server.round.name);
  expect(manifest.manifestVersion).toBe(2);
  expect(manifest.offsite).toEqual({ sourceRound: h.server.round.name, sourceRoundEpochMs: h.server.round.epochMs,
    receivedAt: new Date(START).toISOString(), excludes: ["secrets", "tokens", "password-fields"] });
  expect(manifest.assets.sort()).toEqual(pictures.map((entry) => entry.id).sort());
  // The pet's own Bun opens the copied database (spec 1 F19).
  const db = new Database(join(copy, "memory.db"), { readonly: true });
  expect((db.query("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n).toBe(20);
  db.close();
  expect(h.server.receipts).toEqual([{ round: h.server.round.name, receivedAt: new Date(START).toISOString(), client: "bara-pet" }]);
  expect(readdirSync(h.dir).some((name) => name.endsWith(".partial"))).toBe(false);
});

test("a file whose bytes differ from the manifest leaves no new copy and keeps the one held", async () => {
  const h = harness();
  const first = h.server.round = makeRound(START - HOUR, []);
  await h.schedule.check();
  h.clock.now += OFFSITE_INTERVAL_MS + HOUR;
  const second = h.server.round = makeRound(h.clock.now - HOUR, []);
  second.served = { "memory.db": flipped(second.files[0]!.bytes) };
  const status = await h.schedule.check();
  expect(status.state).toBe("failed");
  expect(status.lastError?.code).toBe("OFFSITE_HASH_MISMATCH");
  expect(status.lastError?.detail).toBe("memory.db");
  expect(copyFolders(h.dir)).toEqual([first.name]);
  expect(readdirSync(h.dir).some((name) => name.endsWith(".partial"))).toBe(false);
  expect(status.lastRound).toBe(first.name);
});

test("three rounds received a week apart keep the newest two, and attachments only the oldest used are removed", async () => {
  const h = harness();
  const shared = asset("shared fern picture");
  const onlyFirst = asset("first round only");
  const rounds = [makeRound(START - HOUR, [shared, onlyFirst]), makeRound(START + OFFSITE_INTERVAL_MS, [shared]),
    makeRound(START + 2 * OFFSITE_INTERVAL_MS + HOUR, [shared, asset("third round only")])];
  for (const [index, round] of rounds.entries()) {
    h.server.round = round;
    h.clock.now = START + index * (OFFSITE_INTERVAL_MS + 2 * HOUR);
    expect((await h.schedule.check()).lastError).toBeNull();
  }
  expect(copyFolders(h.dir)).toEqual([rounds[1]!.name, rounds[2]!.name].sort());
  expect(mirror(h.dir)).toEqual([shared.id, rounds[2]!.assets[1]!.id].sort());
  expect(h.server.receipts.map((receipt) => receipt.round)).toEqual(rounds.map((round) => round.name));
});

test("within 7 days of the newest copy nothing is received, though the server has a new round", async () => {
  const h = harness();
  const first = h.server.round = makeRound(START - HOUR, []);
  await h.schedule.check();
  h.clock.now += OFFSITE_INTERVAL_MS - HOUR;
  h.server.round = makeRound(h.clock.now - HOUR, []);
  h.server.fileRequests = 0;
  const status = await h.schedule.check();
  expect(status.state).toBe("idle");
  expect(h.server.fileRequests).toBe(0);
  expect(copyFolders(h.dir)).toEqual([first.name]);
});

test("a due check whose server round this PC already holds receives nothing, says no-new-round and keeps both copies", async () => {
  const h = harness();
  const first = h.server.round = makeRound(START - HOUR, []);
  await h.schedule.check();
  h.clock.now += OFFSITE_INTERVAL_MS + HOUR;
  const second = h.server.round = makeRound(h.clock.now - HOUR, []);
  const received = (await h.schedule.check()).lastReceivedAt;
  h.clock.now += OFFSITE_INTERVAL_MS + HOUR;
  h.server.health = { lastFailure: { at: "2026-12-14T04:00:00.000Z", reason: "disk full", stage: "snapshot" }, consecutiveFailures: 6,
    latestVerifiedAt: new Date(second.epochMs).toISOString() };
  h.server.fileRequests = 0;
  const status = await h.schedule.check();
  expect(status.state).toBe("no-new-round");
  expect(status.lastReceivedAt).toBe(received);
  expect(status.serverLatestVerifiedAt).toBe(new Date(second.epochMs).toISOString());
  expect(status.serverBackupFailure).toEqual({ at: "2026-12-14T04:00:00.000Z", reason: "disk full", stage: "snapshot", consecutiveFailures: 6 });
  expect(h.server.fileRequests).toBe(0);
  expect(copyFolders(h.dir)).toEqual([first.name, second.name].sort());
});

test("a content failure repeats at most OFFSITE_CONTENT_RETRY_MAX times, 6 hours apart, then waits for a new server round", async () => {
  expect(OFFSITE_CONTENT_RETRY_MAX).toBe(2);
  const h = harness();
  const broken = h.server.round = makeRound(START - HOUR, []);
  broken.served = { "memory.db": flipped(broken.files[0]!.bytes) };
  const attempts: number[] = [];
  const run = async () => { h.server.fileRequests = 0; const status = await h.schedule.check(); attempts.push(h.server.fileRequests); return status; };
  expect((await run()).lastError?.code).toBe("OFFSITE_HASH_MISMATCH");
  h.clock.now += OFFSITE_CHECK_EVERY_MS;
  const waiting = await run();
  expect(waiting.lastError?.code).toBe("OFFSITE_HASH_MISMATCH");
  expect(waiting.nextDueAt).toBe(new Date(START + OFFSITE_CONTENT_RETRY_INTERVAL_MS).toISOString());
  h.clock.now = START + OFFSITE_CONTENT_RETRY_INTERVAL_MS;
  expect((await run()).lastError?.code).toBe("OFFSITE_HASH_MISMATCH");
  h.clock.now += OFFSITE_CONTENT_RETRY_INTERVAL_MS;
  const exhausted = await run();
  expect(exhausted.lastError?.code).toBe("OFFSITE_CONTENT_RETRY_EXHAUSTED");
  expect(exhausted.lastError?.detail).toContain(broken.name);
  h.clock.now += 5 * OFFSITE_CONTENT_RETRY_INTERVAL_MS;
  expect((await run()).lastError?.code).toBe("OFFSITE_CONTENT_RETRY_EXHAUSTED");
  // First try, one wait, two retries, then nothing fetched while exhausted.
  expect(attempts.map((count) => count > 0)).toEqual([true, false, true, true, false]);
  expect(copyFolders(h.dir)).toEqual([]);
  // The server's round changes: received again.
  const fresh = h.server.round = makeRound(h.clock.now - HOUR, []);
  const status = await h.schedule.check();
  expect(status.lastError).toBeNull();
  expect(copyFolders(h.dir)).toEqual([fresh.name]);
  expect(JSON.parse(readFileSync(join(h.dataDir, OFFSITE_STATE_FILE), "utf8")).servers[serverKey(remoteConnection("").ssh!)].contentFailure).toBeNull();
});

test("an attachment whose bytes do not hash to its name is OFFSITE_HASH_MISMATCH", async () => {
  const h = harness();
  const picture = asset("fern picture");
  const round = h.server.round = makeRound(START - HOUR, [picture]);
  round.served = { [picture.id]: flipped(picture.bytes) };
  const status = await h.schedule.check();
  expect(status.lastError).toMatchObject({ code: "OFFSITE_HASH_MISMATCH", detail: picture.id });
  expect(copyFolders(h.dir)).toEqual([]);
  expect(mirror(h.dir)).toEqual([]);
});

test("a database that fails to open or check is OFFSITE_DB_CHECK_FAILED and leaves no copy", async () => {
  const h = harness();
  const round = h.server.round = makeRound(START - HOUR, []);
  const broken = new Uint8Array(4096); broken.set(new TextEncoder().encode("SQLite format 3\0")); broken.fill(7, 16);
  round.files[0] = { name: "memory.db", bytes: broken };
  const status = await h.schedule.check();
  expect(status.lastError?.code).toBe("OFFSITE_DB_CHECK_FAILED");
  expect(copyFolders(h.dir)).toEqual([]);
  expect(readdirSync(h.dir).some((name) => name.endsWith(".partial"))).toBe(false);
});

test("without an owner token nothing is asked of the server", async () => {
  const h = harness({ ownerToken: null });
  h.server.round = makeRound(START - HOUR, []);
  const status = await h.schedule.check();
  expect(status.lastError?.code).toBe("OFFSITE_NO_OWNER_TOKEN");
  expect(h.server.fileRequests).toBe(0);
});

test("a 404 without a JSON code is a server from before the copy routes", async () => {
  const h = harness();
  h.server.mode = "old";
  expect((await h.schedule.check()).lastError?.code).toBe("OFFSITE_SERVER_TOO_OLD");
});

test("no verified round says whether the server's backup is on", async () => {
  const h = harness();
  h.server.mode = "no-round";
  expect((await h.schedule.check()).lastError).toMatchObject({ code: "OFFSITE_NO_VERIFIED_ROUND", detail: "enabled=false" });
});

test("without the Documents backup folder nothing is written", async () => {
  const h = harness({ backupDir: false });
  h.server.round = makeRound(START - HOUR, []);
  const status = await h.schedule.check();
  expect(status.lastError?.code).toBe("OFFSITE_BACKUP_FOLDER_UNAVAILABLE");
  expect(status.serverLatestVerifiedAt).toBe("2026-12-01T04:00:05.000Z");
  expect(existsSync(h.backupDir)).toBe(false);
});

test("too little free space stops before anything is written", async () => {
  const h = harness();
  h.server.round = makeRound(START - HOUR, [asset("fern picture")]);
  h.free.bytes = 1_000;
  const status = await h.schedule.check();
  expect(status.lastError?.code).toBe("OFFSITE_DISK_LOW");
  expect(h.server.fileRequests).toBe(0);
  expect(copyFolders(h.dir)).toEqual([]);
});

test("a receipt the server refuses keeps the copy and is reported again at the next check", async () => {
  const h = harness();
  const round = h.server.round = makeRound(START - HOUR, []);
  h.server.receivedStatus = 500;
  const failed = await h.schedule.check();
  expect(failed.state).toBe("failed");
  expect(failed.lastError).toMatchObject({ code: "OFFSITE_SERVER_ERROR", detail: "HTTP 500 RECEIPT_WRITE_FAILED" });
  expect(failed.lastRound).toBe(round.name);
  expect(copyFolders(h.dir)).toEqual([round.name]);
  h.server.receivedStatus = 200;
  h.clock.now += OFFSITE_CHECK_EVERY_MS;
  const delivered = await h.schedule.check();
  expect(delivered.lastError).toBeNull();
  expect(h.server.receipts).toEqual([{ round: round.name, receivedAt: new Date(START).toISOString(), client: "bara-pet" }]);
});

test("start removes partial folders and half-received attachments a quit left, for every server", async () => {
  const h = harness({ connection: (baseUrl) => ({ mode: "local", baseUrl }) });
  const other = serverDir(h.backupDir, "other-host-3001");
  mkdirSync(join(h.dir, "round-20261201-040000.partial"), { recursive: true });
  writeFileSync(join(h.dir, "round-20261201-040000.partial", "memory.db"), "half");
  mkdirSync(join(h.dir, COPY_ASSETS_DIR), { recursive: true });
  writeFileSync(join(h.dir, COPY_ASSETS_DIR, `${"a".repeat(64)}.png.download`), "half");
  writeFileSync(join(h.dir, COPY_ASSETS_DIR, `${"b".repeat(64)}.png`), "kept");
  mkdirSync(join(other, "round-20261124-040000.partial"), { recursive: true });
  await h.schedule.start();
  expect(readdirSync(h.dir).sort()).toEqual([COPY_ASSETS_DIR]);
  expect(mirror(h.dir)).toEqual([`${"b".repeat(64)}.png`]);
  expect(readdirSync(other)).toEqual([]);
  expect(h.schedule.status().state).toBe("not-applicable");
  expect(readFileSync(join(h.dataDir, "offsite.log"), "utf8")).toContain("round-20261201-040000.partial");
});

test("an unreadable state file is a named failure and is left as it was", async () => {
  const h = harness();
  h.server.round = makeRound(START - HOUR, []);
  writeFileSync(join(h.dataDir, OFFSITE_STATE_FILE), "{ not json");
  const status = await h.schedule.check();
  expect(status.lastError?.code).toBe("OFFSITE_STATE_UNREADABLE");
  expect(readFileSync(join(h.dataDir, OFFSITE_STATE_FILE), "utf8")).toBe("{ not json");
  expect(h.server.fileRequests).toBe(0);
});

test("a settings or vault read failure shows its own code and cause, not the copy state file's", async () => {
  const h = harness({ credentialsError: new Error("vault unlock timed out") });
  h.server.round = makeRound(START - HOUR, []);
  const status = await h.schedule.check();
  expect(status.state).toBe("failed");
  expect(status.lastError?.code).toBe("OFFSITE_SETTINGS_UNREADABLE");
  expect(status.lastError?.detail).toContain("vault unlock timed out");
  expect(h.server.fileRequests).toBe(0);
  expect(readFileSync(join(h.dataDir, "offsite.log"), "utf8")).toContain("OFFSITE_SETTINGS_UNREADABLE");
});

test("a connection that is not remote is not-applicable and asks nothing", async () => {
  const h = harness({ connection: (baseUrl) => ({ mode: "existing", baseUrl }) });
  h.server.round = makeRound(START - HOUR, []);
  expect(await h.schedule.check()).toMatchObject({ state: "not-applicable", lastError: null });
  expect(h.server.fileRequests).toBe(0);
});

test("a manifest naming a path outside the copy folder is refused before anything is fetched", async () => {
  const h = harness();
  const round = h.server.round = makeRound(START - HOUR, []);
  round.files[1] = { name: "..\\secrets.json", bytes: new TextEncoder().encode("{}") };
  const status = await h.schedule.check();
  expect(status.lastError).toMatchObject({ code: "OFFSITE_SERVER_ERROR", detail: "manifest-invalid:files" });
  expect(h.server.fileRequests).toBe(0);
});

test("a server whose own backup record is unreadable is shown as a server backup failure", async () => {
  const h = harness();
  h.server.round = makeRound(START - HOUR, []);
  h.server.health = { error: "backup-health.json unreadable" };
  const status = await h.schedule.check();
  expect(status.serverBackupFailure).toEqual({ at: new Date(START).toISOString(), reason: "backup-health.json unreadable", stage: null, consecutiveFailures: 0 });
  expect(status.serverLatestVerifiedAt).toBeNull();
  expect(status.lastError).toBeNull();
});


test("a copy cut off by a server error resumes by whole files at the next check", async () => {
  const h = harness();
  const pictures = [asset("fern picture"), asset("balcony picture")];
  const round = h.server.round = makeRound(START - HOUR, pictures);
  round.failing = new Set([pictures[1]!.id]);
  const failed = await h.schedule.check();
  expect(failed.lastError).toMatchObject({ code: "OFFSITE_SERVER_ERROR", detail: "HTTP 503 OFFSITE_FILE_FAILED" });
  expect(copyFolders(h.dir)).toEqual([]);
  expect(readdirSync(join(h.dir, `${round.name}.partial`)).sort()).toEqual(["memory-settings.json", "memory.db"]);
  round.failing = undefined;
  h.clock.now += OFFSITE_CHECK_EVERY_MS;
  h.server.fileRequests = 0;
  const done = await h.schedule.check();
  expect(done.lastError).toBeNull();
  // Only the attachment that failed is fetched again.
  expect(h.server.fileRequests).toBe(1);
  expect(copyFolders(h.dir)).toEqual([round.name]);
});
