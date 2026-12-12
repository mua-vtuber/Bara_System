/**
 * 복원 전 보존(restore-preserve.ts) — 첨부 폴더 옮기기와 DB 파일 보존이 한 묶음인지(단계 G 설계 8.4 "옮기기 규칙").
 * 실제 파일 시스템과 실제 renameSync 를 쓴다. 실패 순서를 만들어야 하는 시험만 renameSync 앞뒤에 파일을 만드는 함수를 넘긴다.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetFolderMoveError, PRESERVED_ASSETS_NAME, preserveBeforeRestore } from "./restore-preserve.ts";
import { RestoreError } from "./restore-validation.ts";

const dirs: string[] = [];
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** 데이터 폴더 하나: 다른 서버의 첨부 폴더(짝 표시 + content/ 파일 하나)와 기존 DB 파일. */
function dataFolder() {
  const root = mkdtempSync(join(tmpdir(), "bara-restore-preserve-"));
  dirs.push(root);
  const assetDir = join(root, "assets");
  mkdirSync(join(assetDir, "content"), { recursive: true });
  writeFileSync(join(assetDir, "bara-asset-pairing.json"), "other-server-marker");
  writeFileSync(join(assetDir, "content", `${"c".repeat(64)}.png`), "other-server-attachment");
  const dbFile = join(root, "bara.sqlite");
  writeFileSync(dbFile, "existing-db");
  return { root, assetDir, dbFile };
}

const beforeDirs = (root: string) => readdirSync(root).filter((name) => name.startsWith("before-restore-"));

function attachmentAt(assetDir: string): string {
  return readFileSync(join(assetDir, "content", `${"c".repeat(64)}.png`), "utf8");
}

test("첨부 폴더와 기존 파일을 같은 보존 폴더로 옮기고, 첨부는 보존 폴더의 assets 에 짝 표시째 있다", () => {
  const f = dataFolder();
  const out = preserveBeforeRestore({ preserveRoot: f.root, files: [{ name: "bara.sqlite", dest: f.dbFile }], assetDir: f.assetDir }, renameSync);
  expect(out.movedAssetsDir).toBe(join(out.beforeRestoreDir!, PRESERVED_ASSETS_NAME));
  expect(readFileSync(join(out.movedAssetsDir!, "bara-asset-pairing.json"), "utf8")).toBe("other-server-marker");
  expect(attachmentAt(out.movedAssetsDir!)).toBe("other-server-attachment");
  expect(readFileSync(join(out.beforeRestoreDir!, "bara.sqlite"), "utf8")).toBe("existing-db");
  expect(existsSync(f.assetDir)).toBe(false);
});

test("옮길 DB 파일이 없어도 첨부를 옮기면 보존 폴더를 만든다", () => {
  const f = dataFolder();
  const out = preserveBeforeRestore({ preserveRoot: f.root, files: [], assetDir: f.assetDir }, renameSync);
  expect(beforeDirs(f.root)).toHaveLength(1);
  expect(attachmentAt(out.movedAssetsDir!)).toBe("other-server-attachment");
});

test("첨부를 옮긴 뒤 DB 보존이 실패하면 옮긴 파일과 첨부 폴더를 원래 자리로 되돌리고 보존 폴더를 남기지 않는다", () => {
  const f = dataFolder();
  const missing = join(f.root, "bara.sqlite-wal");
  const attempt = () => preserveBeforeRestore({
    preserveRoot: f.root,
    files: [{ name: "bara.sqlite", dest: f.dbFile }, { name: "bara.sqlite-wal", dest: missing }],
    assetDir: f.assetDir,
  }, renameSync);
  expect(attempt).toThrow(RestoreError);
  let message = "";
  try { attempt(); } catch (error) { message = (error as Error).message; }
  expect(message).toContain("이미 옮긴 파일은 원위치로 되돌렸다");
  expect(message).toContain(`옮긴 첨부 폴더는 원위치(${f.assetDir})로 되돌렸다`);
  expect(attachmentAt(f.assetDir)).toBe("other-server-attachment");
  expect(readFileSync(join(f.assetDir, "bara-asset-pairing.json"), "utf8")).toBe("other-server-marker");
  expect(readFileSync(f.dbFile, "utf8")).toBe("existing-db");
  expect(beforeDirs(f.root)).toEqual([]);
});

test("되돌리기도 실패하면(원래 자리를 막아 둠) 오류에 첨부의 현재 경로를 적고 '첨부를 되돌렸다'고 쓰지 않는다", () => {
  const f = dataFolder();
  const missing = join(f.root, "bara.sqlite-wal");
  // DB 쪽 이동을 시작하는 순간 원래 첨부 자리에 다른 폴더가 생긴다(되돌릴 자리를 막는다). 이동 자체는 실제 renameSync.
  const blockingRename = (from: string, to: string) => {
    if (from === missing && !existsSync(f.assetDir)) {
      mkdirSync(f.assetDir);
      writeFileSync(join(f.assetDir, "blocker.txt"), "someone else");
    }
    renameSync(from, to);
  };
  let message = "";
  try {
    preserveBeforeRestore({
      preserveRoot: f.root,
      files: [{ name: "bara.sqlite", dest: f.dbFile }, { name: "bara.sqlite-wal", dest: missing }],
      assetDir: f.assetDir,
    }, blockingRename);
  } catch (error) {
    expect(error).toBeInstanceOf(RestoreError);
    message = (error as Error).message;
  }
  const [beforeName] = beforeDirs(f.root);
  const movedAssets = join(f.root, beforeName!, PRESERVED_ASSETS_NAME);
  expect(message).toContain(`첨부 폴더는 지금 ${movedAssets} 에 있다`);
  expect(message).not.toContain("옮긴 첨부 폴더는 원위치");
  expect(message).toContain("이미 옮긴 파일은 원위치로 되돌렸다");
  expect(attachmentAt(movedAssets)).toBe("other-server-attachment");
  expect(readFileSync(join(f.assetDir, "blocker.txt"), "utf8")).toBe("someone else");
  expect(readFileSync(f.dbFile, "utf8")).toBe("existing-db");
});

test("EXDEV(다른 디스크)는 복사 후 삭제로 대신하지 않고 원인과 할 일을 적은 오류로 복원 전에 멈춘다", () => {
  const exdev = Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
  const error = assetFolderMoveError(exdev, "/data/assets", "/other/before-restore-x/assets");
  expect(error).toBeInstanceOf(RestoreError);
  expect(error.message).toContain("서로 다른 디스크");
  expect(error.message).toContain("직접 다른 곳으로 옮긴 뒤 다시 실행");
  expect(error.message).toContain("아무 파일도 바꾸지 않았다");
  const other = assetFolderMoveError(Object.assign(new Error("denied"), { code: "ENOSPC" }), "/data/assets", "/x/assets");
  expect(other.message).not.toContain("서로 다른 디스크");
  expect(other.message).toContain("denied");

  // 옮기기 단계가 EXDEV 를 내면 첨부·DB 는 그대로이고 보존 폴더도 남지 않는다.
  const f = dataFolder();
  const crossDevice = () => { throw exdev; };
  expect(() => preserveBeforeRestore({ preserveRoot: f.root, files: [{ name: "bara.sqlite", dest: f.dbFile }], assetDir: f.assetDir }, crossDevice))
    .toThrow("서로 다른 디스크");
  expect(attachmentAt(f.assetDir)).toBe("other-server-attachment");
  expect(readFileSync(f.dbFile, "utf8")).toBe("existing-db");
  expect(beforeDirs(f.root)).toEqual([]);
});

test("옮길 것이 없으면 보존 폴더를 만들지 않는다", () => {
  const f = dataFolder();
  expect(preserveBeforeRestore({ preserveRoot: f.root, files: [], assetDir: null }, renameSync)).toEqual({});
  expect(beforeDirs(f.root)).toEqual([]);
});
