/**
 * restore-managed-portable-kinds.ts — 다른 서버에서 온 사본(다운로드 ZIP·펫 사본)을 펫 방식 관리 배치로 복원하는 계획
 * (단계 G 설계 8.3, 결점 5-3 F9).
 *
 * 서버 회차는 같은 서버 폴더의 것만 받는다(assertManagedRound). 이 두 원천은 다른 서버의 것이므로 설정을 그대로 쓰지 않는다:
 *   - DB 스냅샷 → 관리 배치의 DB 자리(layout.dbPath). 스냅샷 파일 이름이 달라도 그 자리로 간다.
 *   - 설정 → 원천 설정에서 db.path·assets.dir·backup.dir(와 db.host·db.port)를 대상 관리 설정 값으로 바꿔 쓴다.
 *   - 비밀 칸: 원천은 비밀이 빠져 있다. 대상 설정 파일에 값이 있으면 그 값으로 채우고, 대상 비밀 파일에 있으면 비워 둔다
 *     (첫 부팅이 비밀 파일에서 얹는다). 어디에도 없으면 비운 채 복원하고 "다시 넣어야 할 값" 목록으로 알린다.
 *   - 대상 비밀·토큰 파일은 건드리지 않는다(복원할 파일 목록에 없다).
 *   - 첨부: ZIP 은 없다. 펫 사본은 사본 옆 `assets-mirror`.
 * 첨부 폴더 짝 판정·보존 폴더 옮기기는 restore.ts runRestore 가 원천 종류와 무관하게 한다.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AssetStore } from "../assets/asset-store.ts";
import { PASSWORD_FIELD_PATHS } from "../settings/memory-schema.ts";
import { getByPath } from "../settings/memory-settings-merge.ts";
import type { ManagedLayout } from "../settings/managed-layout.ts";
import { SecretStore } from "../settings/secrets.ts";
import { readDownloadBackup } from "./download-backup.ts";
import { runRestore, type RestoreFile, type RestorePlan, type RestoreResult } from "./restore.ts";
import { managedTargets, ROUND_SETTINGS_FILE, type ManagedRestoreSettings } from "./restore-targets.ts";
import { assertNoDownloadSecrets, parseBackupSettings, RestoreError } from "./restore-validation.ts";

/** ZIP 안 DB 스냅샷 이름(download-backup.ts DOWNLOAD_BACKUP_CONTENTS 의 DB). */
const DOWNLOAD_SNAPSHOT = "bara.sqlite";

export interface ManagedPortableResult extends RestoreResult {
  /** 어디에도 값이 없어 비운 채 복원한 비밀 칸 경로 — 이 칸을 쓰는 기능이 있으면 다시 넣어야 한다. */
  secretsToReenter: string[];
  /** 복원한 DB 의 asset_files 가 가리키지만 대상 첨부 폴더에 없는 첨부 수(ZIP 은 첨부를 담지 않는다). */
  missingAssets: number;
}

/**
 * 다운로드 ZIP 또는 펫 사본(`source`)을 관리 배치로 복원한다. `plan` 은 같은 원천의 planRestore 결과다(호출자가 원천 종류를
 * 가르려고 이미 만든 계획 — 큰 ZIP·스냅샷을 다시 풀고 해시하지 않게 받는다). 서버 회차를 넘기면 RestoreError.
 * `mirrorDir` 는 펫 사본의 `assets-mirror` 이고 ZIP 에서는 쓰지 않는다.
 */
export function executeManagedPortableRestore(
  source: string,
  plan: RestorePlan,
  mirrorDir: string,
  layout: ManagedLayout,
  settings: ManagedRestoreSettings & { db: { port: number } },
): ManagedPortableResult {
  const targets = managedTargets(layout, settings);
  let snapshotSource: string | Uint8Array;
  let sourceSettings: Record<string, unknown>;
  let assets: string[] = [];
  if (plan.sourceFormat === "download-zip") {
    const zip = readDownloadBackup(source);
    snapshotSource = zip.entries[DOWNLOAD_SNAPSHOT]!;
    sourceSettings = zip.settings;
  } else if (plan.sourceFormat === "pet-copy") {
    const unexpected = plan.extraFiles.filter((name) => name !== ROUND_SETTINGS_FILE);
    if (unexpected.length > 0)
      throw new RestoreError(`펫 사본에 있으면 안 되는 파일이 있다(비밀·토큰은 사본에 담지 않는다): ${unexpected.join(", ")} — ${source}`);
    if (!plan.extraFiles.includes(ROUND_SETTINGS_FILE))
      throw new RestoreError(`펫 사본에 설정 파일(${ROUND_SETTINGS_FILE})이 없어 관리 설정을 만들 수 없다: ${source}`);
    snapshotSource = join(source, plan.snapshotFile);
    sourceSettings = parseBackupSettings(readFileSync(join(source, ROUND_SETTINGS_FILE)));
    assertNoDownloadSecrets(sourceSettings);
    assets = plan.assetsToRestore;
  } else {
    throw new RestoreError(`서버 회차는 같은 서버 폴더의 회차 확인(assertManagedRound) 뒤 executeRestore 로 복원한다: ${source}`);
  }

  const { bytes, secretsToReenter } = managedSettingsBytes(sourceSettings, layout, settings);
  const snapshot: RestoreFile = { name: basename(layout.dbPath), dest: layout.dbPath, source: snapshotSource };
  const settingsFile: RestoreFile = { name: basename(layout.settingsPath), dest: layout.settingsPath, source: bytes };
  const result = runRestore({ snapshot, files: [settingsFile], assets, mirrorDir, corruptAssets: plan.corruptAssets }, targets);
  return { ...result, secretsToReenter, missingAssets: missingAssetCount(snapshotSource, targets.assetDir) };
}

/**
 * 원천 설정(옮기기 전 원본)에 대상 관리 설정의 경로·연결 값과 대상에 남아 있는 비밀 값을 넣은 설정 파일 바이트.
 * 쓰기 전에 복원 설정 검사(부팅과 같은 검사 + 저장 검사)를 다시 돌린다.
 */
function managedSettingsBytes(
  sourceSettings: Record<string, unknown>,
  layout: ManagedLayout,
  settings: ManagedRestoreSettings & { db: { port: number } },
): { bytes: Uint8Array; secretsToReenter: string[] } {
  const out = structuredClone(sourceSettings);
  const targetRaw = readTargetSettings(layout);
  const targetHost = getByPath(targetRaw, "db.host");
  out.db = { ...objectOrEmpty(out.db), path: settings.db.path, port: settings.db.port,
    ...(typeof targetHost === "string" ? { host: targetHost } : {}) };
  out.assets = { ...objectOrEmpty(out.assets), dir: settings.assets.dir };
  out.backup = { ...objectOrEmpty(out.backup), dir: settings.backup.dir };

  const targetSecrets = new SecretStore(layout.secretsPath);
  const secretsToReenter: string[] = [];
  for (const path of PASSWORD_FIELD_PATHS) {
    if (nonEmpty(getByPath(out, path))) continue;
    const inTargetSettings = getByPath(targetRaw, path);
    if (nonEmpty(inTargetSettings)) setCreatingPath(out, path, inTargetSettings);
    else if (!targetSecrets.has(path)) secretsToReenter.push(path);
  }
  const bytes = new TextEncoder().encode(`${JSON.stringify(out, null, 2)}\n`);
  parseBackupSettings(bytes);
  return { bytes, secretsToReenter };
}

/** 대상 관리 설정 파일을 읽은 그대로(readManagedRestoreSettings 가 이미 있음·필수 칸을 확인했다). */
function readTargetSettings(layout: ManagedLayout): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(layout.settingsPath, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON 객체가 아니다");
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new RestoreError(`관리 설정 파일을 읽을 수 없다: ${layout.settingsPath} — ${(error as Error).message}`);
  }
}

/**
 * 복원한 DB 의 asset_files 행 가운데 대상 첨부 폴더(`content/`)에 파일이 없는 수. 파일 이름은 asset_path 의 마지막 조각
 * (`{sha256}.{ext}`)이다. DB 는 메모리에서 읽기 전용으로 연다(대상 DB 파일에 손잡이를 남기지 않는다).
 */
function missingAssetCount(snapshotSource: string | Uint8Array, assetDir: string): number {
  const bytes = typeof snapshotSource === "string" ? readFileSync(snapshotSource) : snapshotSource;
  const db = Database.deserialize(bytes, { readonly: true });
  let paths: string[];
  try {
    paths = (db.query("SELECT asset_path FROM asset_files").all() as Array<{ asset_path: string }>).map((row) => row.asset_path);
  } finally {
    db.close();
  }
  const present = new Set(new AssetStore(assetDir).listContentNames());
  return paths.filter((path) => !present.has(path.split(/[\\/]/).pop() ?? "")).length;
}

function objectOrEmpty(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** 점 경로에 값을 넣되 중간 객체가 없으면 만든다(원천 설정이 옛 일부 칸만 가진 경우). */
function setCreatingPath(root: Record<string, unknown>, dotPath: string, value: string): void {
  const parts = dotPath.split(".");
  let cursor = root;
  for (const key of parts.slice(0, -1)) {
    const next = cursor[key];
    if (next === null || typeof next !== "object" || Array.isArray(next)) cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
}
