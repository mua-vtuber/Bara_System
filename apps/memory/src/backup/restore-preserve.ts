/**
 * restore-preserve.ts — 복원이 덮어쓸 기존 파일과, 다른 서버의 첨부 폴더를 `before-restore-<시각>` 폴더로 옮겨 보존한다.
 *
 * 둘은 한 묶음이다(단계 G 설계 8.4 "옮기기 규칙"): 같은 보존 폴더를 쓰고, 첨부 폴더를 먼저 통째로 옮긴 뒤 기존 파일을
 * 옮긴다. 파일 하나라도 옮기지 못하면 이미 옮긴 파일과 첨부 폴더를 원래 자리로 되돌리고 멈춘다. 되돌리기까지 실패하면
 * 지금 어디에 있는지를 오류에 적는다. "되돌렸다" 문구는 실제로 되돌린 것에만 쓴다.
 *
 * 옮기기는 이름 바꾸기(rename) 한 번만 쓴다. 지우는 일은 없다(보존 폴더는 사용자만 지운다). 첨부 폴더와 보존 폴더가 다른
 * 디스크라 EXDEV 가 나면 복사 후 삭제로 대신하지 않고, 원인과 할 일을 적은 오류로 복원 전에 멈춘다.
 */
import { mkdirSync, rmdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { RestoreError } from "./restore-validation.ts";

/** 보존 폴더 안에서 옮긴 첨부 폴더의 이름. */
export const PRESERVED_ASSETS_NAME = "assets";

/** 보존할 기존 파일 하나: 보존 폴더 안 이름과 지금 자리. */
export interface PreservedFile { name: string; dest: string }

/** 옮기기 한 번(이름 바꾸기). 운영은 node:fs renameSync 를 넘긴다. */
export type RenameOperation = (from: string, to: string) => void;

export interface PreserveRequest {
  /** `before-restore-<시각>` 을 만들 폴더. */
  preserveRoot: string;
  /** 지금 자리에 실제로 있는 파일만(호출자가 확인한다). */
  files: PreservedFile[];
  /** 통째로 옮길 첨부 폴더. 옮기지 않으면 null. */
  assetDir: string | null;
}

export interface PreserveResult { beforeRestoreDir?: string; movedAssetsDir?: string }

const RESTORE_FILE_RETRY_ATTEMPTS = 20;
const RESTORE_FILE_RETRY_DELAY_MS = 50;
/** 같은 초에 만든 보존 폴더가 있으면 -2, -3, ... 을 붙여 볼 최대 횟수. */
const BEFORE_DIR_NAME_ATTEMPTS = 1_000;

/** 기존 파일·첨부 폴더를 보존 폴더로 옮긴다. 옮길 것이 없으면 보존 폴더를 만들지 않는다. */
export function preserveBeforeRestore(request: PreserveRequest, rename: RenameOperation): PreserveResult {
  if (request.files.length === 0 && request.assetDir === null) return {};
  const beforeDir = createBeforeRestoreDir(request.preserveRoot);

  let movedAssetsDir: string | undefined;
  if (request.assetDir !== null) {
    const to = join(beforeDir, PRESERVED_ASSETS_NAME);
    try {
      withBusyRetry(() => rename(request.assetDir!, to));
    } catch (error) {
      const cleanup = removeEmptyDir(beforeDir);
      const moveError = assetFolderMoveError(error, request.assetDir, to);
      throw cleanup === null ? moveError : new RestoreError(`${moveError.message} — 빈 보존 폴더 정리 실패: ${beforeDir} — ${cleanup}`);
    }
    movedAssetsDir = to;
  }

  const moved: PreservedFile[] = [];
  try {
    for (const file of request.files) {
      restoreFileOperation("기존 파일 보존 이동", file.dest, () => rename(file.dest, join(beforeDir, file.name)));
      moved.push(file);
    }
  } catch (error) {
    throw rollbackPreserve(error as Error, beforeDir, moved, request.assetDir, movedAssetsDir, rename);
  }
  return { beforeRestoreDir: beforeDir, ...(movedAssetsDir !== undefined ? { movedAssetsDir } : {}) };
}

/**
 * 첨부 폴더 옮기기 실패를 복원 전 멈춤 오류로 바꾼다. EXDEV(다른 디스크)는 원인과 할 일을 따로 적는다.
 * 이 함수가 나올 때는 아무 파일도 옮기지 않았다.
 */
export function assetFolderMoveError(error: unknown, from: string, to: string): RestoreError {
  const code = (error as { code?: unknown }).code;
  if (code === "EXDEV") {
    return new RestoreError(
      `복원 전에 멈췄다 — 첨부 폴더(${from})와 보존 폴더(${to})가 서로 다른 디스크에 있어 이름 바꾸기로 옮길 수 없다. ` +
        "복사한 뒤 지우는 방식으로 대신하지 않는다. 첨부 폴더를 직접 다른 곳으로 옮긴 뒤 다시 실행하거나, " +
        "첨부 폴더를 데이터 폴더와 같은 디스크에 두라. 아무 파일도 바꾸지 않았다.",
    );
  }
  return new RestoreError(
    `복원 전에 멈췄다 — 다른 서버의 첨부 폴더를 보존 폴더로 옮기지 못했다: ${from} → ${to} — ${(error as Error).message}. ` +
      "아무 파일도 바꾸지 않았다.",
  );
}

/** 파일 보존 실패 뒤 되돌리기. 되돌린 것과 못 되돌린 것을 나눠 적은 RestoreError 를 돌려준다. */
function rollbackPreserve(
  cause: Error,
  beforeDir: string,
  moved: PreservedFile[],
  assetDir: string | null,
  movedAssetsDir: string | undefined,
  rename: RenameOperation,
): RestoreError {
  const fileErrors: string[] = [];
  for (const file of [...moved].reverse()) {
    try {
      restoreFileOperation("보존 파일 원위치 이동", file.dest, () => rename(join(beforeDir, file.name), file.dest));
    } catch (rollbackError) {
      fileErrors.push((rollbackError as Error).message);
    }
  }
  let assetError: string | null = null;
  if (movedAssetsDir !== undefined && assetDir !== null) {
    try {
      withBusyRetry(() => rename(movedAssetsDir, assetDir));
    } catch (rollbackError) {
      assetError = (rollbackError as Error).message;
    }
  }
  const notes: string[] = [];
  if (moved.length > 0) {
    notes.push(fileErrors.length === 0
      ? "이미 옮긴 파일은 원위치로 되돌렸다"
      : `원위치 복구 실패, 보존 폴더를 확인하라: ${beforeDir} — ${fileErrors.join("; ")}`);
  }
  if (movedAssetsDir !== undefined) {
    notes.push(assetError === null
      ? `옮긴 첨부 폴더는 원위치(${assetDir})로 되돌렸다`
      : `첨부 폴더를 원위치(${assetDir})로 되돌리지 못했다. 첨부 폴더는 지금 ${movedAssetsDir} 에 있다 — ${assetError}`);
  }
  // 이번 시도에서 만든 폴더는 모두 되돌렸을 때만 지운다. 되돌리지 못한 것이 있으면 남긴다.
  if (fileErrors.length === 0 && assetError === null) {
    const cleanup = removeEmptyDir(beforeDir);
    if (cleanup !== null) notes.push(`빈 보존 폴더 정리 실패: ${beforeDir} — ${cleanup}`);
  }
  return new RestoreError(`${cause.message}${notes.map((note) => ` — ${note}`).join("")}`);
}

/** 펫과 같은 로컬 시각 이름의 새 보존 폴더. 같은 초에 이미 있으면 -2, -3, ... 기존 폴더는 다시 쓰지 않는다. */
function createBeforeRestoreDir(preserveRoot: string): string {
  const now = new Date();
  const two = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  const base = resolve(preserveRoot, `before-restore-${stamp}`);
  for (let attempt = 1; attempt <= BEFORE_DIR_NAME_ATTEMPTS; attempt += 1) {
    const candidate = attempt === 1 ? base : `${base}-${attempt}`;
    try {
      mkdirSync(candidate, { mode: 0o700 });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new RestoreError(`복원 실패 — 보존 폴더 생성: ${candidate} — ${(error as Error).message}`);
    }
  }
  throw new RestoreError(`복원 실패 — 보존 폴더 이름을 확보할 수 없다: ${base}`);
}

/** 빈 폴더를 지운다. 실패하면 그 사유, 성공하면 null. */
function removeEmptyDir(path: string): string | null {
  try {
    rmdirSync(path);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * 파일 작업 하나를 한다. Windows 에서 다른 프로그램이 잠깐 잡고 있는 파일(EBUSY·EPERM·EACCES)은 짧게 기다렸다 다시 하고,
 * 그래도 안 되거나 다른 오류면 대상 경로를 적은 RestoreError.
 */
export function restoreFileOperation(label: string, path: string, op: () => void): void {
  try {
    withBusyRetry(op);
  } catch (err) {
    if (!isBusyFileError(err)) {
      throw new RestoreError(`복원 실패 — ${label}: ${path} — ${(err as Error).message}`);
    }
    throw new RestoreError(
      `복원 실패 — ${label} 대상이 계속 잠겨 있다. 서버가 완전히 정지됐는지 확인하라: ${path} — ${(err as Error).message}`,
    );
  }
}

/** 잠김 오류면 짧게 기다렸다 다시 한다. 마지막 오류(또는 잠김이 아닌 첫 오류)를 그대로 던진다. */
function withBusyRetry(op: () => void): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      op();
      return;
    } catch (err) {
      if (!isBusyFileError(err) || attempt >= RESTORE_FILE_RETRY_ATTEMPTS) throw err;
      sleepSync(RESTORE_FILE_RETRY_DELAY_MS);
    }
  }
}

function isBusyFileError(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

function sleepSync(ms: number): void {
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(view, 0, 0, ms);
}
