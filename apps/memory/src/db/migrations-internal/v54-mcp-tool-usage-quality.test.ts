/**
 * v54 MCP 사용 기록 질 칸·오류 표 — 실제 SQLite + 실제 마이그레이션 (2026-12-08 결점 6-2, 작업 H1).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";
import { CURRENT_SCHEMA_VERSION, MIGRATIONS, openMemoryDatabase, runMigrations } from "../migrations.ts";
import { BASELINE_VERSION } from "../baseline-schema.ts";

const DIM = 8;
const V54 = BASELINE_VERSION + 7;
const CHECK_FAILED = "CHECK constraint failed";
const NEW_COLUMNS = ["timed_calls", "duration_ms_sum", "duration_ms_max", "result_measured_calls", "result_rows_sum", "empty_result_calls"];

let db: Database;
beforeEach(() => { db = openMemoryDatabase(":memory:", { embeddingDim: DIM }); });
afterEach(() => db.close());

const columnsOf = (target: Database, table: string): string[] =>
  (target.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

describe("v54 마이그레이션", () => {
  test("새 DB 에 질 칸 여섯과 오류 표가 생기고 최고 버전은 54 이상이다", () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(V54);
    expect(columnsOf(db, "mcp_tool_usage_daily")).toEqual(expect.arrayContaining(NEW_COLUMNS));
    expect(columnsOf(db, "mcp_tool_error_daily")).toEqual(["day", "client", "name", "code", "calls"]);
  });

  test("v53 상태 DB 의 기존 줄은 calls 가 그대로이고 새 칸은 0 이다", () => {
    const old = new Database(":memory:");
    sqliteVec.load(old);
    old.run("PRAGMA foreign_keys = ON");
    runMigrations(old, MIGRATIONS.filter((m) => m.version < V54), DIM);
    old.query("INSERT INTO mcp_tool_usage_daily (day, client, kind, name, outcome, calls) VALUES ('2026-12-01', 'c', 'tool', 'search_memory', 'ok', 7)").run();
    expect(columnsOf(old, "mcp_tool_error_daily")).toEqual([]);
    runMigrations(old, MIGRATIONS, DIM);
    const row = old.query("SELECT * FROM mcp_tool_usage_daily").get() as Record<string, number>;
    expect(row.calls).toBe(7);
    for (const column of NEW_COLUMNS) expect(row[column]).toBe(0);
    expect(columnsOf(old, "mcp_tool_error_daily")).toContain("code");
    old.close();
  });

  test("새 칸은 음수를 거절하고 오류 표는 같은 열쇠 두 번과 0 이하 횟수를 거절한다", () => {
    const insertUsage = (column: string, value: number) =>
      db.query(`INSERT INTO mcp_tool_usage_daily (day, client, kind, name, outcome, calls, ${column}) VALUES ('2026-12-01', 'c', 'tool', 'x', 'ok', 1, ?)`).run(value);
    for (const column of NEW_COLUMNS) {
      db.run("DELETE FROM mcp_tool_usage_daily");
      expect(() => insertUsage(column, -1)).toThrow(CHECK_FAILED);
    }
    const insertError = (calls: number) =>
      db.query("INSERT INTO mcp_tool_error_daily (day, client, name, code, calls) VALUES ('2026-12-01', 'c', 'x', 'NOT_FOUND', ?)").run(calls);
    expect(() => insertError(0)).toThrow(CHECK_FAILED);
    insertError(1);
    expect(() => insertError(1)).toThrow("UNIQUE constraint failed");
  });
});
