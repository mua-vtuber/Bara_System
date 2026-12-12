/**
 * v53 백필 실패 기록 표의 종류 목록 넓히기 + 충돌 판정 결과 기록 표 conflict_judgments — 실제 SQLite + 실제 마이그레이션
 * (2026-12-08 단계 C 설계 16.7.8·16.10.4, 작업 C-3b).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";
import { CURRENT_SCHEMA_VERSION, MIGRATIONS, openMemoryDatabase, runMigrations } from "../migrations.ts";
import { BASELINE_VERSION } from "../baseline-schema.ts";
import { BACKFILL_ATTEMPT_KINDS } from "../store-internal/backfill-attempts-sql.ts";

const DIM = 8;
const V53 = BASELINE_VERSION + 6;
const CHECK_FAILED = "CHECK constraint failed";

let db: Database;
beforeEach(() => { db = openMemoryDatabase(":memory:", { embeddingDim: DIM }); });
afterEach(() => db.close());

function openAt(versionBelow: number): Database {
  const old = new Database(":memory:");
  sqliteVec.load(old);
  old.run("PRAGMA foreign_keys = ON");
  runMigrations(old, MIGRATIONS.filter((m) => m.version < versionBelow), DIM);
  return old;
}

function insertNode(target: Database): number {
  return Number(
    target.query("INSERT INTO knowledge_nodes (content, source_type, created_at) VALUES ('지어낸 글', 'auto_capture', '2026-12-08 09:00:00')").run().lastInsertRowid,
  );
}

function insertAttempt(target: Database, kind: string, nodeId: number, status = "retryable_failure"): void {
  target.query(
    `INSERT INTO backfill_attempts (kind, target_key, node_id, input_fingerprint, status, attempt_count, next_retry_at, last_error, last_attempt_at)
     VALUES (?, ?, ?, 'fp-' || ?, ?, 2, '2026-12-08 10:00:00', 'err-' || ?, '2026-12-08 09:30:00')`,
  ).run(kind, String(nodeId), nodeId, kind, status, kind);
}

type Row = Record<string, unknown>;
const allRows = (target: Database): Row[] =>
  target.query("SELECT * FROM backfill_attempts ORDER BY kind, target_key").all() as Row[];

describe("v53 마이그레이션", () => {
  test("코드가 아는 최고 버전은 53 이상이고 막힘 색인이 다시 생긴다", () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(V53);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_backfill_attempts_block'").get()).not.toBeNull();
  });

  test("v52 DB 의 extraction·caption 줄이 값 그대로 남는다", () => {
    const old = openAt(V53);
    const a = insertNode(old);
    const b = insertNode(old);
    insertAttempt(old, "extraction", a);
    insertAttempt(old, "caption", b, "terminal_failure");
    // v52 에서는 새 종류가 거절된다(넓히기 전 상태 확인).
    expect(() => insertAttempt(old, "conflict_scan", a)).toThrow(CHECK_FAILED);
    const before = allRows(old);
    runMigrations(old, MIGRATIONS, DIM);
    expect(allRows(old)).toEqual(before);
    expect(old.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_backfill_attempts_block'").get()).not.toBeNull();
    old.close();
  });

  test("conflict_scan 넣기 성공, 모르는 종류 'x' 는 CHECK 실패", () => {
    const id = insertNode(db);
    insertAttempt(db, "conflict_scan", id);
    expect(() => insertAttempt(db, "x", id)).toThrow(CHECK_FAILED);
  });

  test("외래 키 ON DELETE CASCADE 가 남아 있다", () => {
    const id = insertNode(db);
    insertAttempt(db, "conflict_scan", id);
    db.query("DELETE FROM knowledge_nodes WHERE id = ?").run(id);
    expect(allRows(db)).toEqual([]);
  });

  test("CHECK 에 적힌 종류 목록이 코드 상수 BACKFILL_ATTEMPT_KINDS 와 같다", () => {
    const sql = (db.query("SELECT sql FROM sqlite_master WHERE name = 'backfill_attempts'").get() as { sql: string }).sql;
    const m = /kind\s+TEXT NOT NULL CHECK\s*\(kind IN \(([^)]*)\)\)/.exec(sql);
    if (m === null) throw new Error("kind CHECK 목록을 표 정의에서 못 찾음");
    expect(m[1]!.split(",").map((s) => s.trim().replace(/'/g, ""))).toEqual([...BACKFILL_ATTEMPT_KINDS]);
  });

  test("v52 DB 에는 없던 conflict_judgments 표가 생긴다", () => {
    const old = openAt(V53);
    expect(old.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conflict_judgments'").get()).toBeNull();
    runMigrations(old, MIGRATIONS, DIM);
    expect(old.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conflict_judgments'").get()).not.toBeNull();
    old.close();
  });

  test("conflict_judgments — 판정 두 값만 받고, (쌍 키·모델·문구 버전)이 같으면 한 줄", () => {
    const insert = (key: string, model: string, version: number, verdict: string) => db.query(
      "INSERT INTO conflict_judgments (pair_key, judge_model, prompt_version, verdict, judged_at) VALUES (?, ?, ?, ?, '2026-12-09 10:00:00')",
    ).run(key, model, version, verdict);
    insert("k1", "ollama:m", 2, "contradiction");
    insert("k1", "ollama:m", 3, "compatible");
    insert("k1", "ollama:other", 2, "compatible");
    expect(() => insert("k1", "ollama:m", 2, "compatible")).toThrow("UNIQUE constraint failed");
    expect(() => insert("k2", "ollama:m", 2, "maybe")).toThrow(CHECK_FAILED);
    expect((db.query("SELECT COUNT(*) AS n FROM conflict_judgments").get() as { n: number }).n).toBe(3);
  });
});
