/**
 * snapshot-job 시험 — 실제 일꾼(Worker), 실제 파일 DB, 실제 VACUUM INTO 로 검증한다. 가짜 구현체 없음.
 * (단계 G 설계 2.5)
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { cleanupTempDir } from "../db/wal-test-helpers.ts";
import { CURRENT_SCHEMA_VERSION } from "../db/migrations.ts";
import { BACKUP_COMPARED_TABLES, SNAPSHOT_COUNT_RETRY, SNAPSHOT_JOB_TIMEOUT_MS } from "./backup-constants.ts";
import {
  countTables,
  retryOnCountMismatch,
  SnapshotJobAborted,
  SnapshotJobError,
  verifySnapshotFile,
} from "./backup-verify.ts";
import { runSnapshotJob, type RoundSnapshotResult } from "./snapshot-job.ts";
import { publicBackupReason } from "./public-reason.ts";
import { makeEnv, type BackupTestEnv } from "./backup-test-env.ts";

const envs: BackupTestEnv[] = [];
afterEach(() => {
  while (envs.length > 0) {
    const e = envs.pop()!;
    e.db.close();
    cleanupTempDir(e.dir);
  }
});

function newEnv(): BackupTestEnv {
  const e = makeEnv();
  envs.push(e);
  return e;
}

/** 스냅샷이 몇십 밀리초는 걸리도록 지어낸 긴 글을 여러 줄 넣는다. */
function fillNodes(e: BackupTestEnv, count: number): void {
  const insert = e.db.prepare("INSERT INTO knowledge_nodes (content, memory_type, created_at) VALUES (?, ?, ?)");
  const body = "시험용으로 지어낸 메모 문장입니다. 날씨와 산책과 차 한 잔에 관한 짧은 기록. ".repeat(20);
  e.db.transaction(() => {
    for (let i = 0; i < count; i++) insert.run(`${i} ${body}`, "note", "2026-07-03 12:00:00");
  })();
}

/**
 * 실제 원본 DB 로 스냅샷을 한 번 뜨고 실제 검증을 돌린다(일꾼의 한 번 뜨기와 같은 순서: 전 행 수 → VACUUM INTO →
 * 후 행 수 → verifySnapshotFile). `race` 면 일꾼 밖의 쓰기가 끼어든 상황을 실제로 만든다: 전 행 수를 센 뒤 한 줄을
 * 넣고 VACUUM 한 다음 그 줄을 지운다. 그러면 스냅샷 행 수가 전·후 범위 밖이 된다(실제 count-mismatch).
 */
function snapshotWithRace(e: BackupTestEnv, destPath: string, race: boolean) {
  const before = countTables(e.db, BACKUP_COMPARED_TABLES);
  let raced: number | bigint | null = null;
  if (race) {
    raced = e.db
      .prepare("INSERT INTO knowledge_nodes (content, memory_type, created_at) VALUES (?, ?, ?)")
      .run("끼어든 쓰기", "note", "2026-07-03 12:00:00").lastInsertRowid;
  }
  e.db.run(`VACUUM INTO '${destPath.replaceAll("'", "''")}'`);
  if (raced !== null) e.db.prepare("DELETE FROM knowledge_nodes WHERE id = ?").run(raced);
  const after = countTables(e.db, BACKUP_COMPARED_TABLES);
  const bracket: Record<string, { before: number; after: number }> = {};
  for (const table of BACKUP_COMPARED_TABLES) bracket[table] = { before: before[table]!, after: after[table]! };
  return verifySnapshotFile(destPath, CURRENT_SCHEMA_VERSION, bracket);
}

function roundReq(e: BackupTestEnv) {
  return {
    kind: "round" as const,
    sourceDbPath: e.file,
    destPath: join(e.dir, "round-snap.sqlite"),
    expectedSchemaVersion: CURRENT_SCHEMA_VERSION,
  };
}

describe("runSnapshotJob — 회차", () => {
  test("일꾼 회차 — sha256 이 파일을 따로 해시한 값과 같고 검증 기록이 있다", async () => {
    const e = newEnv();
    const req = roundReq(e);
    const result = (await runSnapshotJob(req, SNAPSHOT_JOB_TIMEOUT_MS, new AbortController().signal)) as RoundSnapshotResult;
    expect(result.kind).toBe("round");
    expect(result.sha256).toBe(createHash("sha256").update(readFileSync(req.destPath)).digest("hex"));
    expect(result.bytes).toBe(statSync(req.destPath).size);
    expect(result.verification.quickCheck).toBe("ok");
    expect(result.verification.comparedTables.knowledge_nodes).toEqual({ before: 1, snapshot: 1, after: 1 });
    // VACUUM INTO 결과는 delete 저널이라 곁 파일이 남지 않는다.
    expect(existsSync(`${req.destPath}-journal`)).toBe(false);
  });

  test("쓰기와 동시 — 일꾼이 VACUUM 하는 동안 본 줄기 넣기가 실제로 끼어들고, 모든 넣기가 성공한다", async () => {
    const e = newEnv();
    fillNodes(e, 3000);
    const req = roundReq(e);
    let jobSettled = false;
    const job = runSnapshotJob(req, SNAPSHOT_JOB_TIMEOUT_MS, new AbortController().signal).finally(() => {
      jobSettled = true;
    });
    const insert = e.db.prepare("INSERT INTO knowledge_nodes (content, memory_type, created_at) VALUES (?, ?, ?)");
    // 일꾼이 끝날 때까지(적어도 100건) 계속 넣는다 — 넣기가 일꾼이 뜨기 전에 다 끝나 버리지 않게.
    let inserted = 0;
    while (inserted < 100 || !jobSettled) {
      insert.run(`동시 넣기 ${inserted}`, "note", "2026-07-03 12:00:00");
      inserted++;
      await Bun.sleep(0);
    }
    const result = (await job) as RoundSnapshotResult;
    const total = (e.db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get() as { n: number }).n;
    expect(total).toBe(3001 + inserted);
    const kn = result.verification.comparedTables.knowledge_nodes!;
    // 일꾼은 VACUUM 바로 앞(before)과 바로 뒤(after)에 원본 행 수를 센다. after 가 더 크면 그 사이, 곧 VACUUM 이
    // 도는 동안 본 줄기의 넣기가 커밋됐다는 뜻이다 — 본 줄기가 일꾼을 기다리며 막혔다면 이 둘은 같다.
    expect(kn.after).toBeGreaterThan(kn.before);
    expect(kn.snapshot).toBeGreaterThanOrEqual(kn.before);
    expect(kn.snapshot).toBeLessThanOrEqual(kn.after);
  });

  test("시간 초과 — timeoutMs 1 이면 stage timeout, 대상 파일 없음", async () => {
    const e = newEnv();
    const req = roundReq(e);
    let caught: unknown;
    try {
      await runSnapshotJob(req, 1, new AbortController().signal);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SnapshotJobError);
    expect((caught as SnapshotJobError).stage).toBe("timeout");
    expect(existsSync(req.destPath)).toBe(false);
  });

  test("중단 — 시작 직후 abort 면 SnapshotJobAborted, 대상 파일 없음", async () => {
    const e = newEnv();
    fillNodes(e, 500);
    const req = roundReq(e);
    const ac = new AbortController();
    const job = runSnapshotJob(req, SNAPSHOT_JOB_TIMEOUT_MS, ac.signal);
    ac.abort();
    let caught: unknown;
    try {
      await job;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SnapshotJobAborted);
    expect(caught).not.toBeInstanceOf(SnapshotJobError);
    expect(existsSync(req.destPath)).toBe(false);
  });

  test("이미 끊긴 신호면 일꾼을 띄우지 않고 SnapshotJobAborted", async () => {
    const e = newEnv();
    const ac = new AbortController();
    ac.abort();
    await expect(runSnapshotJob(roundReq(e), SNAPSHOT_JOB_TIMEOUT_MS, ac.signal)).rejects.toBeInstanceOf(SnapshotJobAborted);
  });

  test("검증 실패 — 기대 스키마 버전+1 이면 stage schema, 대상 파일 없음", async () => {
    const e = newEnv();
    const req = { ...roundReq(e), expectedSchemaVersion: CURRENT_SCHEMA_VERSION + 1 };
    let caught: unknown;
    try {
      await runSnapshotJob(req, SNAPSHOT_JOB_TIMEOUT_MS, new AbortController().signal);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SnapshotJobError);
    expect((caught as SnapshotJobError).stage).toBe("schema");
    expect(existsSync(req.destPath)).toBe(false);
    // 일꾼 경계를 넘어도 바깥용 재료(문장·파일 이름)가 이어지고, 바깥 이유에는 폴더 경로가 없다(판정 R105).
    const { reason } = publicBackupReason(caught);
    expect(reason).toBe(
      `스냅샷 스키마 버전 ${CURRENT_SCHEMA_VERSION} 이 기대값 ${CURRENT_SCHEMA_VERSION + 1} 과 다르다 (파일 ${basename(req.destPath)})`,
    );
    expect(reason).not.toContain(e.dir);
    expect((caught as SnapshotJobError).message).toContain(req.destPath);
  });

  test("다시 뜨기 — 첫 스냅샷의 비교 표 행 수가 범위 밖이면 지우고 한 번 다시 떠서 통과한다", () => {
    const e = newEnv();
    const destPath = join(e.dir, "retry-snap.sqlite");
    const attempts: number[] = [];
    let discards = 0;
    const verification = retryOnCountMismatch(
      SNAPSHOT_COUNT_RETRY,
      () => {
        attempts.push(attempts.length);
        return snapshotWithRace(e, destPath, attempts.length === 1);
      },
      () => {
        discards++;
        rmSync(destPath, { force: true });
      },
    );
    expect(attempts).toHaveLength(SNAPSHOT_COUNT_RETRY + 1);
    expect(discards).toBe(SNAPSHOT_COUNT_RETRY);
    expect(verification.comparedTables.knowledge_nodes).toEqual({ before: 1, snapshot: 1, after: 1 });
    expect(existsSync(destPath)).toBe(true);
  });

  test("다시 뜨기 — 다시 뜬 스냅샷도 범위 밖이면 count-mismatch 로 끝난다(더 다시 뜨지 않는다)", () => {
    const e = newEnv();
    const destPath = join(e.dir, "retry-snap.sqlite");
    let attempts = 0;
    let discards = 0;
    let caught: unknown;
    try {
      retryOnCountMismatch(
        SNAPSHOT_COUNT_RETRY,
        () => {
          attempts++;
          return snapshotWithRace(e, destPath, true);
        },
        () => {
          discards++;
          rmSync(destPath, { force: true });
        },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SnapshotJobError);
    expect((caught as SnapshotJobError).stage).toBe("count-mismatch");
    expect(attempts).toBe(SNAPSHOT_COUNT_RETRY + 1);
    expect(discards).toBe(SNAPSHOT_COUNT_RETRY);
  });

  test("다시 뜨기 — count-mismatch 가 아닌 실패는 다시 뜨지 않고 바로 던진다", () => {
    const e = newEnv();
    let attempts = 0;
    expect(() =>
      retryOnCountMismatch(
        SNAPSHOT_COUNT_RETRY,
        () => {
          attempts++;
          return verifySnapshotFile(join(e.dir, "no-such-snap.sqlite"), CURRENT_SCHEMA_VERSION, {});
        },
        () => {
          throw new Error("count-mismatch 가 아니면 지우기를 부르지 않아야 한다");
        },
      ),
    ).toThrow(SnapshotJobError);
    expect(attempts).toBe(1);
  });

  test("원본 DB 가 없으면 stage count", async () => {
    const e = newEnv();
    const req = { ...roundReq(e), sourceDbPath: join(e.dir, "no-such.sqlite") };
    let caught: unknown;
    try {
      await runSnapshotJob(req, SNAPSHOT_JOB_TIMEOUT_MS, new AbortController().signal);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SnapshotJobError);
    expect((caught as SnapshotJobError).stage).toBe("count");
  });
});
