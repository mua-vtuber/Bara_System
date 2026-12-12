import { Database } from "bun:sqlite";
import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import * as sqliteVec from "sqlite-vec";
import { storedAssetNameSha256 } from "../assets/asset-store.ts";
import { BASELINE_VERSION } from "../db/baseline-schema.ts";
import { CURRENT_SCHEMA_VERSION, getAppliedSchemaVersion } from "../db/migrations.ts";
import { MEMORY_GROUP_KEYS, PASSWORD_FIELD_PATHS } from "../settings/memory-schema.ts";
import { checkLoadedSettings } from "../settings/memory-settings-check.ts";
import { getByPath, setByPath } from "../settings/memory-settings-merge.ts";
import { validateMemorySettings } from "../settings/memory-settings-validate.ts";
import { BACKUP_MANIFEST_VERSION } from "./backup-manifest.ts";

export class RestoreError extends Error {}

/** 첨부 미러 파일의 내용 sha256 이 이름(`{sha256}.{ext}`)의 sha256 과 다르다 — 상했거나 바뀐 첨부를 복원하지 않는다. */
export class RestoreAssetHashError extends RestoreError {
  constructor(readonly assetName: string, message: string) {
    super(message);
    this.name = "RestoreAssetHashError";
  }
}

/** Backup members are flat filenames on both Windows and Linux. */
export function assertBackupFilename(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value === "." || value === ".." ||
      /[\\/:\x00-\x1f<>"|?*]/.test(value) || /[. ]$/.test(value) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
    throw new RestoreError("복원 거부 — 안전하지 않은 백업 파일명");
  }
}

export function validateSnapshot(bytes: Uint8Array, schemaVersion: number): void {
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new RestoreError("복원 거부 — 지원하지 않는 DB 스키마 버전. 같은 버전 또는 더 최신 앱을 사용하라.");
  }
  // 기준 스키마 이전 백업은 복원해도 시작 판정(SchemaVersionTooOldError)에서 멈출 DB 라 받지 않는다.
  if (schemaVersion < BASELINE_VERSION) {
    throw new RestoreError(
      `복원 거부 — 새로 시작(기준 스키마 v${BASELINE_VERSION}) 이전 백업이라 이 버전으로 열 수 없다. 옛 앱 버전으로만 복원한다.`,
    );
  }
  let db: Database | undefined;
  try {
    // Read-only, in-memory inspection: no migrations and no writes to source/live DB.
    db = Database.deserialize(bytes, { readonly: true });
    sqliteVec.load(db);
    const checks = db.query("PRAGMA quick_check").all() as { quick_check: string }[];
    if (checks.length !== 1 || checks[0]?.quick_check !== "ok") throw new Error("integrity");
    if (getAppliedSchemaVersion(db) !== schemaVersion) throw new Error("schema mismatch");
    db.query("SELECT id, content, memory_type FROM knowledge_nodes LIMIT 1").all();
  } catch {
    throw new RestoreError("복원 거부 — DB 손상 또는 manifest와 DB 스키마 불일치");
  } finally { db?.close(); }
}

/** 백업 사본 설정을 검사할 때 오류 문장에 적는 출처 이름. */
export const BACKUP_SETTINGS_SOURCE = "백업 사본의 memory-settings.json";

/**
 * 백업 사본(다운로드 ZIP·서버 회차·펫 사본)의 설정 바이트를 검사한다: 그룹 모양 → 부팅과 같은 검사(checkLoadedSettings,
 * 복제본에) → 저장 검사(validateMemorySettings). 옛 다운로드의 일부 칸만 있는 설정도 기본값 병합 뒤 통과한다.
 * 돌려주는 것은 **옮기기 전 원본**이다 — 복원 뒤 첫 부팅이 옮기기와 비밀 값 복사를 이어서 한다(문서 OCR spec D8).
 * 그래서 sanitizeDownloadSettings 가 내놓는 바이트는 검사 강화와 무관하게 그대로다.
 */
export function parseBackupSettings(bytes: Uint8Array): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new RestoreError("복원 거부 — 설정 JSON이 손상됨"); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RestoreError("복원 거부 — 설정은 JSON 객체여야 한다");
  }
  const settings = parsed as Record<string, unknown>;
  for (const group of MEMORY_GROUP_KEYS) {
    const value = settings[group];
    if (value !== undefined && (typeof value !== "object" || value === null || Array.isArray(value))) {
      throw new RestoreError("복원 거부 — 설정 그룹 형식이 올바르지 않다");
    }
  }
  let merged: unknown;
  try {
    merged = checkLoadedSettings(structuredClone(settings), BACKUP_SETTINGS_SOURCE).merged;
  } catch (error) {
    throw new RestoreError(`복원 거부 — ${(error as Error).message}`);
  }
  const validation = validateMemorySettings(merged);
  if (!validation.ok) {
    throw new RestoreError(`복원 거부 — 설정 필드의 형식 또는 값이 올바르지 않다: ${validation.errors.join("; ")}`);
  }
  return settings;
}

/** 파일 조각 크기 — 큰 DB 스냅샷도 메모리에 통째로 올리지 않고 sha256 을 계산한다. */
const HASH_CHUNK_BYTES = 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** 파일의 sha256(16진수 소문자). 조각 단위로 읽는다(동기 — 복원 계획은 동기 함수다). */
function sha256OfFileSync(path: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  const buffer = new Uint8Array(HASH_CHUNK_BYTES);
  const fd = openSync(path, "r");
  try {
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) hasher.update(buffer.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hasher.digest("hex");
}

/**
 * manifest 2판 회차(서버 회차·펫 사본)는 파일마다 sha256 을 적는다. 복원 전에 실제 파일 해시와 대조하고, 없거나 다르면
 * 파일 이름을 적은 RestoreError. 1판(해시 칸 없음)은 대조하지 않는다.
 */
export function assertRoundFileHashes(
  roundDir: string,
  manifest: { manifestVersion?: number; files: Array<{ name: string; sha256?: string }> },
): void {
  if (manifest.manifestVersion !== BACKUP_MANIFEST_VERSION) return;
  for (const file of manifest.files) {
    if (typeof file.sha256 !== "string" || !SHA256_HEX.test(file.sha256)) {
      throw new RestoreError(`무효 회차 — manifest 2판인데 ${file.name} 의 sha256 이 없거나 형식이 틀리다: ${roundDir}`);
    }
    const actual = sha256OfFileSync(join(roundDir, file.name));
    if (actual !== file.sha256) {
      throw new RestoreError(
        `복원 거부 — 회차 파일 ${file.name} 의 sha256 이 manifest 와 다르다(manifest ${file.sha256}, 실제 ${actual}). ` +
          `파일이 상했거나 바뀌었다: ${roundDir}`,
      );
    }
  }
}

/**
 * 복원할 첨부(미러 파일)마다 내용의 sha256 을 이름의 sha256 과 대조한다 — 첨부는 내용 주소 파일이라 이름이 곧 내용의
 * 해시다. 다르면 그 이름을 적은 RestoreAssetHashError(복원은 아무것도 바꾸기 전에 멈춘다). `{sha256}.{ext}` 꼴이 아닌
 * 이름(옛 회차에 섞인 임시 조각 등)은 대조할 값이 없어 넘긴다.
 */
export function assertMirrorAssetHashes(mirrorDir: string, names: readonly string[]): void {
  for (const name of names) {
    const expected = storedAssetNameSha256(name);
    if (expected === null) continue;
    const actual = sha256OfFileSync(join(mirrorDir, name));
    if (actual !== expected) {
      throw new RestoreAssetHashError(
        name,
        `첨부 미러 파일 ${name} 의 내용 sha256(${actual})이 이름의 sha256 과 다르다. 미러 파일이 상했거나 바뀌었다: ${mirrorDir}`,
      );
    }
  }
}

/** Never download inline credentials, including legacy settings not yet migrated. */
export function sanitizeDownloadSettings(bytes: Uint8Array): Uint8Array {
  const settings = parseBackupSettings(bytes);
  for (const path of PASSWORD_FIELD_PATHS) {
    if (getByPath(settings, path) !== undefined) setByPath(settings, path, "");
  }
  return new TextEncoder().encode(JSON.stringify(settings, null, 2));
}

export function assertNoDownloadSecrets(settings: Record<string, unknown>): void {
  if (PASSWORD_FIELD_PATHS.some((path) => Boolean(getByPath(settings, path)))) {
    throw new RestoreError("복원 거부 — 다운로드 사본 설정에 비밀값이 포함되어 있다");
  }
}
