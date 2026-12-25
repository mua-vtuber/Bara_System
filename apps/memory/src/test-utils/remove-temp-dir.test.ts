/** 닫았지만 문장을 finalize 하지 않은 실제 SQLite 파일이 있어도 임시 폴더가 지워지는지 확인한다(Windows EBUSY). */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "./remove-temp-dir.ts";

function openAndLeaveStatement(file: string): void {
  const db = new Database(file);
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE t (a)");
  db.prepare("SELECT * FROM t").all();
  db.close();
}

test("finalize 하지 않은 문장이 남은 DB 폴더도 지운다", () => {
  const dir = mkdtempSync(join(tmpdir(), "bara-remove-temp-"));
  openAndLeaveStatement(join(dir, "a.sqlite"));
  removeTempDir(dir);
  expect(existsSync(dir)).toBe(false);
});

test("없는 폴더를 지워도 오류가 아니다", () => {
  removeTempDir(join(tmpdir(), "bara-remove-temp-없는-폴더"));
});
