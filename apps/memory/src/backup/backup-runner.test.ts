/**
 * backup-runner 통합 테스트 — 실 SQLite(WAL) + 실 파일시스템으로 검증한다.
 * 가짜 구현체 없음.
 *
 * brief 대비 조정 2가지(검증 의미 유지):
 *   - knowledge_nodes INSERT 컬럼: 실제 schema 에 node_type 이 없어 memory_type 사용.
 *   - retention 만료 판정: 시간대 문자열 파싱 대신 manifest.epochMs 기반
 *     (task brief Step 3 이 허용한 단순화).
 */
import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync, existsSync, statSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir } from "../db/wal-test-helpers.ts";
import {
  runBackupRound,
  cleanupIncompleteRounds,
  applyRetention,
  BackupError,
} from "./backup-runner.ts";
import {
  readManifest,
  listValidRounds,
  listVerifiedRounds,
  isVerifiedManifest,
  writeManifest,
  roundDirName,
  BACKUP_MANIFEST_VERSION,
  MANIFEST_NAME,
} from "./backup-manifest.ts";
import { CURRENT_SCHEMA_VERSION } from "../db/migrations.ts";
import {
  getBackupStatus,
  recordBackupSuccess,
  recordBackupFailure,
  recordNextRunAt,
  resetBackupStatus,
} from "./backup-status.ts";
import { makeEnv, depsOf, TEST_ASSET_BYTES, TEST_ASSET_NAME, type BackupTestEnv } from "./backup-test-env.ts";

const envs: BackupTestEnv[] = [];
afterEach(() => {
  while (envs.length > 0) {
    const e = envs.pop()!;
    e.db.close();
    cleanupTempDir(e.dir);
  }
});

/** 중단되지 않는 신호 — 중단을 시험하지 않는 회차가 쓴다. */
const NO_ABORT = new AbortController().signal;
const DAY_MS = 24 * 3600 * 1000;

function newEnv(): BackupTestEnv {
  const e = makeEnv();
  envs.push(e);
  return e;
}

describe("runBackupRound", () => {
  test("스냅샷 무결 + 행 보존 + manifest 마지막 기록", async () => {
    const e = newEnv();
    const { roundDir, manifest } = await runBackupRound(depsOf(e), NO_ABORT);
    const snapName = manifest.files.find((f) => f.name.endsWith(".sqlite"))!.name;
    const snap = new Database(join(roundDir, snapName), { readonly: true });
    expect(
      (snap.prepare("PRAGMA integrity_check").get() as { integrity_check: string })
        .integrity_check,
    ).toBe("ok");
    expect(
      (snap.prepare("SELECT COUNT(*) AS c FROM knowledge_nodes").get() as { c: number }).c,
    ).toBe(1);
    snap.close();
    expect(existsSync(join(roundDir, MANIFEST_NAME))).toBe(true);
    expect(readManifest(roundDir)).not.toBeNull();
    // 2판: 일꾼 검증 기록 + 파일마다 sha256 — 검증 회차 목록에 오른다.
    expect(manifest.manifestVersion).toBe(BACKUP_MANIFEST_VERSION);
    expect(manifest.verification?.quickCheck).toBe("ok");
    expect(manifest.files.every((f) => typeof f.sha256 === "string" && f.sha256.length === 64)).toBe(true);
    expect(isVerifiedManifest(manifest)).toBe(true);
    expect(listVerifiedRounds(e.backupDir).map((r) => r.dir)).toEqual([roundDir]);
    expect(manifest.assets).toEqual([TEST_ASSET_NAME]);
    expect(existsSync(join(e.backupDir, "assets-mirror", TEST_ASSET_NAME))).toBe(true);
    // secrets 는 회차 폴더에 포함(서버측 완전 세트) — 다운로드 제외는 T5 의 몫.
    expect(existsSync(join(roundDir, "secrets.json"))).toBe(true);
    // 부재 sse 토큰 파일은 복사 안 됨 — manifest.files 에도 없어 부재가 드러난다.
    expect(existsSync(join(roundDir, "sse-tokens.json"))).toBe(false);
    expect(manifest.files.some((f) => f.name === "sse-tokens.json")).toBe(false);
  });

  test("WAL 미체크포인트 쓰기가 스냅샷에 포함된다 (plain copy 대비)", async () => {
    const e = newEnv();
    e.db
      .prepare("INSERT INTO knowledge_nodes (content, memory_type, created_at) VALUES (?, ?, ?)")
      .run("WAL 안 글", "note", "2026-07-03 12:01:00");
    const { roundDir, manifest } = await runBackupRound(depsOf(e), NO_ABORT);
    const snapName = manifest.files.find((f) => f.name.endsWith(".sqlite"))!.name;
    const snap = new Database(join(roundDir, snapName), { readonly: true });
    expect(
      (snap.prepare("SELECT COUNT(*) AS c FROM knowledge_nodes").get() as { c: number }).c,
    ).toBe(2);
    snap.close();
  });

  test(":memory: DB 는 BackupError — silent skip 금지", async () => {
    const e = newEnv();
    await expect(runBackupRound({ ...depsOf(e), dbPath: ":memory:" }, NO_ABORT)).rejects.toMatchObject({
      name: "BackupError",
      stage: "setup",
    });
  });

  test("실패 시 부분 산출물 삭제 — backupDir 를 파일로 막아 mkdir 실패 유도", async () => {
    const e = newEnv();
    const blocked = join(e.dir, "blocked");
    writeFileSync(blocked, "not-a-dir");
    await expect(runBackupRound({ ...depsOf(e), backupDir: blocked }, NO_ABORT)).rejects.toBeInstanceOf(
      BackupError,
    );
  });

  test("찢어진 미러 파일이 원본과 크기 일치로 복구된다", async () => {
    const e = newEnv();
    // 미러에 이전 회차가 남긴 찢어진(부분) 파일을 손작성 — 원본(9바이트)보다 짧다.
    const mirrorDir = join(e.backupDir, "assets-mirror");
    mkdirSync(mirrorDir, { recursive: true });
    const tornMirror = join(mirrorDir, TEST_ASSET_NAME);
    writeFileSync(tornMirror, "torn");
    const originalBytes = statSync(join(e.assetDir, "content", TEST_ASSET_NAME)).size;
    expect(statSync(tornMirror).size).not.toBe(originalBytes);

    const { manifest } = await runBackupRound(depsOf(e), NO_ABORT);
    // 크기 불일치를 감지해 다시 복사 — 미러가 원본과 크기 일치로 복구.
    expect(statSync(tornMirror).size).toBe(originalBytes);
    expect(manifest.assets).toEqual([TEST_ASSET_NAME]);
    // 원자 복사의 임시 파일이 미러에 잔류하지 않는다.
    expect(
      readdirSync(mirrorDir).some((n) => n.includes(".tmp-")),
    ).toBe(false);
  });

  test("크기는 같지만 내용이 이름의 sha256 과 다른 미러 파일은 재사용하지 않고 다시 복사한다", async () => {
    const e = newEnv();
    const mirrorDir = join(e.backupDir, "assets-mirror");
    mkdirSync(mirrorDir, { recursive: true });
    const mirror = join(mirrorDir, TEST_ASSET_NAME);
    // 원본과 같은 9바이트지만 내용이 다르다 — 크기만 보면 재사용된다.
    writeFileSync(mirror, "x".repeat(TEST_ASSET_BYTES.length));
    await runBackupRound(depsOf(e), NO_ABORT);
    expect(readFileSync(mirror, "utf8")).toBe(TEST_ASSET_BYTES);
    expect(readdirSync(mirrorDir).some((n) => n.includes(".tmp-"))).toBe(false);
  });

  test("상한 첨부는 사본에서 빼고 DB 백업 회차는 남기며 manifest 에 그 파일 이름을 싣는다(판정 R113 Jx5-2)", async () => {
    const e = newEnv();
    // 원본 첨부가 이름의 해시와 다른 내용으로 상했다(같은 크기) — 미러는 비어 있어 새로 복사한다.
    writeFileSync(join(e.assetDir, "content", TEST_ASSET_NAME), "z".repeat(TEST_ASSET_BYTES.length));
    const okBytes = "멀쩡한 첨부";
    const okName = `${new Bun.CryptoHasher("sha256").update(okBytes).digest("hex")}.txt`;
    writeFileSync(join(e.assetDir, "content", okName), okBytes);
    const { roundDir, manifest } = await runBackupRound(depsOf(e), NO_ABORT);
    // DB 스냅샷 회차는 검증 완료 회차로 남는다.
    expect(isVerifiedManifest(manifest)).toBe(true);
    expect(listVerifiedRounds(e.backupDir).map((r) => r.dir)).toEqual([roundDir]);
    // 상한 첨부는 사본(assets·미러)에 없고 빠진 목록에 이름만 있다.
    expect(manifest.assets).toEqual([okName]);
    expect(manifest.corruptAssets).toEqual([TEST_ASSET_NAME]);
    expect(readManifest(roundDir)?.corruptAssets).toEqual([TEST_ASSET_NAME]);
    const mirrorDir = join(e.backupDir, "assets-mirror");
    expect(readdirSync(mirrorDir)).toEqual([okName]);
  });

  test("이름과 맞는 미러 사본이 있으면 원본 첨부가 상해(크기까지 달라)도 그 사본을 쓰고 빠진 첨부로 세지 않는다", async () => {
    const e = newEnv();
    const mirrorDir = join(e.backupDir, "assets-mirror");
    mkdirSync(mirrorDir, { recursive: true });
    writeFileSync(join(mirrorDir, TEST_ASSET_NAME), TEST_ASSET_BYTES);
    writeFileSync(join(e.assetDir, "content", TEST_ASSET_NAME), "상한 원본이 길이도 다르다");
    const { manifest } = await runBackupRound(depsOf(e), NO_ABORT);
    expect(manifest.assets).toEqual([TEST_ASSET_NAME]);
    expect(manifest.corruptAssets).toEqual([]);
    expect(readFileSync(join(mirrorDir, TEST_ASSET_NAME), "utf8")).toBe(TEST_ASSET_BYTES);
  });

  test("{sha}.{ext} 꼴이 아닌 첨부 이름은 대조할 해시가 없어 지금처럼 복사만 한다", async () => {
    const e = newEnv();
    const odd = "upload-left-over.bin";
    writeFileSync(join(e.assetDir, "content", odd), "odd-bytes");
    const { manifest } = await runBackupRound(depsOf(e), NO_ABORT);
    expect(manifest.assets).toEqual([TEST_ASSET_NAME, odd].sort());
    expect(readFileSync(join(e.backupDir, "assets-mirror", odd), "utf8")).toBe("odd-bytes");
  });

  test("이름의 sha256 과 내용이 맞는 미러 파일은 다시 복사하지 않는다", async () => {
    const e = newEnv();
    const mirrorDir = join(e.backupDir, "assets-mirror");
    mkdirSync(mirrorDir, { recursive: true });
    const mirror = join(mirrorDir, TEST_ASSET_NAME);
    writeFileSync(mirror, TEST_ASSET_BYTES);
    const before = statSync(mirror);
    await runBackupRound(depsOf(e), NO_ABORT);
    expect(statSync(mirror).ino).toBe(before.ino);
    expect(statSync(mirror).mtimeMs).toBe(before.mtimeMs);
  });

  test("이미 있는 자산 미러를 `..` 가 든 상대 backupDir(../backups)로 줘도 회차가 끝난다 — Bun 1.3.6 / Windows mkdir EEXIST 회귀", async () => {
    const e = newEnv();
    mkdirSync(join(e.backupDir, "assets-mirror"), { recursive: true });
    mkdirSync(join(e.dir, "cwd"));
    const before = process.cwd();
    process.chdir(join(e.dir, "cwd"));
    let assets: string[] = [];
    try {
      assets = (await runBackupRound({ ...depsOf(e), backupDir: "../backups" }, NO_ABORT)).manifest.assets;
    } finally {
      process.chdir(before);
    }
    expect(assets).toEqual([TEST_ASSET_NAME]);
    expect(existsSync(join(e.backupDir, "assets-mirror", TEST_ASSET_NAME))).toBe(true);
  });
});

describe("cleanupIncompleteRounds + applyRetention", () => {
  test("manifest 없는 회차 청소 + 보존일 초과 회차·고아 미러 정리(최소 1개 보관)", async () => {
    const e = newEnv();
    const nowMs = Date.now();
    const r1 = await runBackupRound({ ...depsOf(e), now: () => nowMs - 10 * DAY_MS }, NO_ABORT);
    const r2 = await runBackupRound({ ...depsOf(e), now: () => nowMs }, NO_ABORT);
    // pre-migration/ 은 T4 소유 — 청소·retention 이 건드리면 안 된다.
    const preMigration = join(e.backupDir, "pre-migration");
    mkdirSync(preMigration, { recursive: true });
    writeFileSync(join(preMigration, "keep.sqlite"), "t4-owned");
    // manifest 없는 반쪽 회차 손작성
    const half = join(e.backupDir, "round-19990101-000000");
    mkdirSync(half, { recursive: true });
    writeFileSync(join(half, "bara-x.sqlite"), "torn");
    expect(cleanupIncompleteRounds(e.backupDir)).toEqual([half]);
    expect(existsSync(half)).toBe(false);
    expect(existsSync(r1.roundDir)).toBe(true); // 유효 회차 보존
    expect(listValidRounds(e.backupDir).map((r) => r.dir)).toEqual([r1.roundDir, r2.roundDir]);
    // 어느 회차도 가리키지 않는 미러 파일 — 고아로 지워져야 한다.
    const orphan = join(e.backupDir, "assets-mirror", "b".repeat(64) + ".png");
    writeFileSync(orphan, "orphan");
    // retention: 7일, 최소 1개 — 10일 된 r1 은 지우고 최신 검증 회차 r2 는 남긴다.
    const out = applyRetention(e.backupDir, 7, 1, nowMs);
    expect(out.removed).toEqual([r1.roundDir, orphan]);
    expect(existsSync(r1.roundDir)).toBe(false);
    expect(existsSync(r2.roundDir)).toBe(true);
    expect(existsSync(join(e.backupDir, "assets-mirror", TEST_ASSET_NAME))).toBe(true);
    expect(existsSync(join(preMigration, "keep.sqlite"))).toBe(true);
  });

  test("최소 개수 — 검증 회차 4개가 모두 10일 전이어도 min 3 이면 가장 오래된 1개만 지운다", async () => {
    const e = newEnv();
    const nowMs = Date.now();
    const rounds = [];
    for (let i = 0; i < 4; i++) {
      rounds.push(await runBackupRound({ ...depsOf(e), now: () => nowMs - 10 * DAY_MS + i * 1000 }, NO_ABORT));
    }
    expect(listVerifiedRounds(e.backupDir)).toHaveLength(4);
    const out = applyRetention(e.backupDir, 7, 3, nowMs);
    expect(out.removed).toEqual([rounds[0]!.roundDir]);
    expect(listVerifiedRounds(e.backupDir).map((r) => r.dir)).toEqual(rounds.slice(1).map((r) => r.roundDir));
  });

  test("검증 0개면 옛 회차 보존 — 검증 기록 없는 옛 회차 2개가 10일 전이어도 둘 다 남는다", () => {
    const e = newEnv();
    const nowMs = Date.now();
    const oldDirs: string[] = [];
    for (let i = 0; i < 2; i++) {
      const epochMs = nowMs - 10 * DAY_MS + i * 1000;
      const dir = join(e.backupDir, roundDirName(epochMs, "Asia/Seoul"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "bara.sqlite"), "v1-snapshot");
      // 1판 manifest(manifestVersion·sha256·verification 없음).
      writeManifest(dir, {
        timestamp: `2026-01-0${i + 1} 04:00:00`,
        epochMs,
        appVersion: "0.1.0",
        schemaVersion: CURRENT_SCHEMA_VERSION,
        files: [{ name: "bara.sqlite", bytes: 11 }],
        assets: [],
        durationMs: 1,
      });
      oldDirs.push(dir);
    }
    expect(listVerifiedRounds(e.backupDir)).toEqual([]);
    const out = applyRetention(e.backupDir, 7, 3, nowMs);
    expect(out.removed).toEqual([]);
    expect(oldDirs.every((d) => existsSync(d))).toBe(true);
  });
});

describe("runBackupRound — 검증 실패", () => {
  test("기대 스키마 버전+1 로 회차 → 회차 폴더 없음, BackupError 단계 schema", async () => {
    const e = newEnv();
    const err = await runBackupRound({ ...depsOf(e), schemaVersion: CURRENT_SCHEMA_VERSION + 1 }, NO_ABORT).then(
      () => null,
      (x: unknown) => x,
    );
    expect(err).toBeInstanceOf(BackupError);
    expect((err as BackupError).stage).toBe("schema");
    expect(existsSync(e.backupDir) ? readdirSync(e.backupDir).filter((n) => n.startsWith("round-")) : []).toEqual([]);
  });
});

describe("backup-status 싱글턴", () => {
  // 프로세스 공유 싱글턴이므로, 이 테스트 전후로 상태를 초기화해 다른 테스트 파일과
  // 서로 오염되지 않게 한다(자기 시작 보장 + 자기 뒷정리).
  beforeEach(resetBackupStatus);
  afterEach(resetBackupStatus);

  test("성공·실패·다음 실행 시각 기록이 스냅샷에 반영된다", () => {
    expect(getBackupStatus().lastResult).toBeNull();
    recordBackupSuccess("2026-07-03 04:00:00", "/backups/round-20260703-040000");
    expect(getBackupStatus().lastResult).toEqual({
      ok: true,
      at: "2026-07-03 04:00:00",
      roundDir: "/backups/round-20260703-040000",
    });
    recordBackupFailure("2026-07-04 04:00:00", "disk full", "copy");
    expect(getBackupStatus().lastResult).toEqual({
      ok: false,
      at: "2026-07-04 04:00:00",
      error: "disk full",
      stage: "copy",
    });
    recordNextRunAt("2026-07-05T04:00:00+09:00");
    expect(getBackupStatus().nextRunAt).toBe("2026-07-05T04:00:00+09:00");
    recordNextRunAt(null);
    expect(getBackupStatus().nextRunAt).toBeNull();
  });
});
