/**
 * backup-verify 시험 — 실제 파일 DB(openMemoryDatabase)와 실제 VACUUM INTO 스냅샷으로 검증한다.
 * 가짜 구현체 없음. 일꾼 없이 검증 함수를 직접 부른다(단계 G 설계 2.5).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, openSync, statSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir } from "../db/wal-test-helpers.ts";
import { CURRENT_SCHEMA_VERSION } from "../db/migrations.ts";
import { BACKUP_COMPARED_TABLES } from "./backup-constants.ts";
import { SnapshotJobError, countTables, sha256OfFile, verifySnapshotFile } from "./backup-verify.ts";
import { makeEnv, type BackupTestEnv } from "./backup-test-env.ts";

const envs: BackupTestEnv[] = [];
afterEach(() => {
  while (envs.length > 0) {
    const e = envs.pop()!;
    e.db.close();
    cleanupTempDir(e.dir);
  }
});

/** 실제 DB 를 만들고 그 스냅샷 파일 경로와 비교 표 원본 수(전·후 같음)를 돌려준다. */
function snapshotEnv(): { env: BackupTestEnv; snapPath: string; bracket: Record<string, { before: number; after: number }> } {
  const env = makeEnv();
  envs.push(env);
  const snapPath = join(env.dir, "snap.sqlite");
  env.db.run(`VACUUM INTO '${snapPath.replaceAll("'", "''")}'`);
  const counts = countTables(env.db, BACKUP_COMPARED_TABLES);
  const bracket: Record<string, { before: number; after: number }> = {};
  for (const t of BACKUP_COMPARED_TABLES) bracket[t] = { before: counts[t]!, after: counts[t]! };
  return { env, snapPath, bracket };
}

function stageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof SnapshotJobError) return e.stage;
    throw e;
  }
  throw new Error("SnapshotJobError 가 나지 않았다");
}

describe("verifySnapshotFile", () => {
  test("정상 — quick_check ok, vec_nodes 행 수 있음, 비교 표 세 수", () => {
    const { snapPath, bracket } = snapshotEnv();
    const v = verifySnapshotFile(snapPath, CURRENT_SCHEMA_VERSION, bracket);
    expect(v.quickCheck).toBe("ok");
    expect(v.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(v.tableCounts.vec_nodes).toBeDefined();
    expect(v.tableCounts.knowledge_nodes).toBe(1);
    expect(Object.keys(v.tableCounts).some((t) => t.startsWith("sqlite_"))).toBe(false);
    for (const t of BACKUP_COMPARED_TABLES) {
      expect(v.comparedTables[t]).toEqual({ before: bracket[t]!.before, snapshot: v.tableCounts[t]!, after: bracket[t]!.after });
    }
    expect(Number.isNaN(Date.parse(v.verifiedAt))).toBe(false);
  });

  test("범위 안 — 원본이 전 1·후 3 이고 스냅샷이 1 이면 통과", () => {
    const { snapPath, bracket } = snapshotEnv();
    const v = verifySnapshotFile(snapPath, CURRENT_SCHEMA_VERSION, { ...bracket, knowledge_nodes: { before: 3, after: 1 } });
    expect(v.comparedTables.knowledge_nodes).toEqual({ before: 3, snapshot: 1, after: 1 });
  });

  test("깨진 파일 — 중간 바이트를 덮어쓰면 open 또는 quick-check", () => {
    const { snapPath, bracket } = snapshotEnv();
    const size = statSync(snapPath).size;
    const fd = openSync(snapPath, "r+");
    try {
      // 첫 쪽(파일 머리)부터 중간까지 덮어 DB 구조를 망가뜨린다.
      writeSync(fd, Buffer.alloc(Math.floor(size / 2), 0x5a), 0, Math.floor(size / 2), 0);
    } finally {
      closeSync(fd);
    }
    expect(["open", "quick-check"]).toContain(stageOf(() => verifySnapshotFile(snapPath, CURRENT_SCHEMA_VERSION, bracket)));
  });

  test("스키마 불일치 — 기대 버전+1 이면 schema", () => {
    const { snapPath, bracket } = snapshotEnv();
    expect(stageOf(() => verifySnapshotFile(snapPath, CURRENT_SCHEMA_VERSION + 1, bracket))).toBe("schema");
  });

  test("범위 밖 — bracket 을 실제보다 크게 주면 count-mismatch", () => {
    const { snapPath, bracket } = snapshotEnv();
    const bigger = { ...bracket, knowledge_nodes: { before: 5, after: 9 } };
    expect(stageOf(() => verifySnapshotFile(snapPath, CURRENT_SCHEMA_VERSION, bigger))).toBe("count-mismatch");
  });

  test("비교 표가 스냅샷에 없으면 count-mismatch", () => {
    const { snapPath, bracket } = snapshotEnv();
    const extra = { ...bracket, no_such_table: { before: 0, after: 0 } };
    expect(stageOf(() => verifySnapshotFile(snapPath, CURRENT_SCHEMA_VERSION, extra))).toBe("count-mismatch");
  });
});

describe("sha256OfFile", () => {
  test("파일 전체를 한 번에 해시한 값과 같다", async () => {
    const { snapPath } = snapshotEnv();
    const expected = createHash("sha256").update(readFileSync(snapPath)).digest("hex");
    expect(await sha256OfFile(snapPath)).toBe(expected);
  });
});
