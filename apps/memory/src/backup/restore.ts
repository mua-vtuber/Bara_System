/**
 * restore.ts — 서버 회차·펫 사본 복구 + 다운로드 ZIP의 비어 있는 새 폴더 복원.
 *
 * planRestore 는 회차 폴더 또는 ZIP을 검증·나열하는 조회(소스·대상 쓰기 0). manifest 없는
 * 회차(readManifest=null)나 스냅샷(.sqlite) 없는 손상 회차는 RestoreError 로 거부한다
 * — 무효 회차를 복원한 척하는 silent 성공을 막는다. manifest 2판이면 파일마다 sha256 을 대조한다.
 * executeRestore 는 그 계획대로 파일을 되돌린다(runRestore):
 *   0) 덮어쓸 기존 DB·-wal/-shm·회차 파일(과 다른 서버의 첨부 폴더)을 before-restore 폴더로 이동해 보존,
 *   1) DB 스냅샷 → 스냅샷 자리 (낡은 사이드파일은 보존 폴더에만 둔다),
 *   2) 설정·비밀값·토큰 등 나머지 회차 파일 → 각 자리,
 *   3) 자산은 manifest.assets 목록만 mirrorDir 에서 `<assetDir>/content/` 로 복사. 회차가 상해서 뺀 첨부(manifest.corruptAssets)는
 *      되돌릴 수 없으므로 결과의 corruptAssets 로 그 이름을 알린다(판정 R113 Jx5-2).
 *
 * 경로는 한 폴더 방식(flatTargets) 또는 펫 방식 관리 배치(managedTargets, restore-targets.ts)가 정한다. 관리 배치로
 * 다운로드 ZIP·펫 사본을 넣는 일은 restore-managed-portable-kinds.ts 가 계획을 만들어 runRestore 를 부른다.
 *
 * DB·첨부 폴더 짝(설계 17.19 설계 3, 단계 G 설계 8.4): 복원은 파일을 쓰기 전에 스냅샷의 짝 번호(asset_folder_pairing,
 * 행이 없으면 건너뜀)와 대상 첨부 폴더의 짝 표시를 본다 — 빈 폴더면 복원 뒤 그 번호로 표시를 만들고, 같은 번호면 그대로,
 * 다른 번호이거나 표시 없이 항목이 있으면 그 폴더를 **지우지 않고** 통째로 보존 폴더의 `assets` 로 옮긴 뒤 빈 폴더로
 * 복원한다(원천 종류를 가리지 않는다 — Q11). 읽을 수 없는 표시는 아무것도 쓰지 않고 RestoreError.
 * 그래서 복원한 DB 의 첫 시작이 짝을 찾는다. 다운로드 ZIP 의 새 폴더 복원은 자산 없이 새 빈 폴더를 가리켜 첫 시작이 표시를 만든다.
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ASSET_PAIRING_FILE_NAME,
  createAssetFolderMarker,
  readAssetFolderState,
  type AssetPairingFolder,
} from "../assets/asset-folder-pairing.ts";
import { AssetStore } from "../assets/asset-store.ts";
import { AssetFolderPairingRepository } from "../db/store-internal/asset-folder-pairing-repository.ts";
import { nowKst } from "../db/store-internal/helpers.ts";
import { MANIFEST_NAME, readManifest } from "./backup-manifest.ts";
import { corruptAssetsOf, isCorruptAssetList } from "./corrupt-assets.ts";
import { readDownloadBackup } from "./download-backup.ts";
import { preserveBeforeRestore, restoreFileOperation } from "./restore-preserve.ts";
import { assertBackupFilename, assertMirrorAssetHashes, assertRoundFileHashes, RestoreError, validateSnapshot } from "./restore-validation.ts";
import { assertFlatRestoreSource, flatTargets, roundSourceKind, type RestoreSourceKind, type RestoreTargets } from "./restore-targets.ts";
export { RestoreAssetHashError, RestoreError } from "./restore-validation.ts";
export {
  assertFlatRestoreSource, assertManagedRound, flatTargets, managedTargets, PetCopyNeedsManagedRestoreError, readManagedRestoreSettings,
} from "./restore-targets.ts";
export type { ManagedRestoreSettings, RestoreSourceKind, RestoreTargets } from "./restore-targets.ts";

export interface RestorePlan {
  /** 원천 종류(restore-targets.ts roundSourceKind). 다운로드 ZIP은 한 폴더 방식에서 비어 있는 새 폴더에만 복원한다. */
  sourceFormat?: RestoreSourceKind;
  /** dataDir 에 `bara.sqlite` 로 되돌릴 DB 스냅샷 파일명(회차 폴더 안). */
  snapshotFile: string;
  /** 스냅샷·manifest 를 제외한 회차 파일들(설정·비밀값·토큰 존재분). */
  extraFiles: string[];
  /** mirrorDir 에서 되돌릴 자산 파일명 목록(manifest.assets). */
  assetsToRestore: string[];
  /** 상해서 그 회차 사본에서 빠진 첨부 파일 이름(manifest.corruptAssets, 판정 R113 Jx5-2). 복원되지 않는다. */
  corruptAssets: string[];
}

/** 복원이 쓰는 파일 하나: 보존 폴더 안 이름, 자리, 원천(회차 파일 경로 또는 바이트). */
export interface RestoreFile { name: string; dest: string; source: string | Uint8Array }

/** 복원이 할 일 전부. 스냅샷의 -wal/-shm 은 스냅샷 자리 옆이고 보존 폴더 안 이름은 `<snapshot.name>-wal` 이다. */
/** `corruptAssets` = 원천 회차에서 상해 빠져 되돌리지 못하는 첨부 이름(결과로 그대로 알린다). */
export interface RestoreWork { snapshot: RestoreFile; files: RestoreFile[]; assets: string[]; mirrorDir: string; corruptAssets: string[] }

export interface RestoreResult {
  files: number;
  assets: number;
  /** 원천 회차에서 상해 빠져 복원하지 못한 첨부 파일 이름(manifest.corruptAssets). 없으면 빈 목록. */
  corruptAssets: string[];
  /** 기존 파일이나 첨부 폴더를 옮겨 둔 보존 폴더(있었을 때만). */
  beforeRestoreDir?: string;
  /** 다른 서버의 첨부 폴더를 옮겨 둔 자리(옮겼을 때만). */
  movedAssetsDir?: string;
}

/** 자산 폴더(RestoreTargets.assetDir) 아래 asset-store 가 첨부 파일을 두는 하위 폴더. */
const ASSET_CONTENT_SUBDIR = "content";

function placedFiles(work: RestoreWork): RestoreFile[] {
  const { name, dest } = work.snapshot;
  // -wal/-shm 원천은 쓰지 않는다(옛 사이드파일은 보존만 한다).
  return [work.snapshot, { name: `${name}-wal`, dest: `${dest}-wal`, source: "" },
    { name: `${name}-shm`, dest: `${dest}-shm`, source: "" }, ...work.files];
}

/**
 * 회차 또는 다운로드 ZIP을 검증하고 복원 계획을 만든다. 파일 쓰기 없음.
 * manifest 없음 = 무효 회차 → RestoreError (spec D2-d). files 에 .sqlite 가 없으면
 * DB 스냅샷이 없는 손상 회차이므로 역시 RestoreError. manifest 2판의 sha256 이 다르면 RestoreError.
 */
export function planRestore(roundDir: string): RestorePlan {
  if (isDownloadFile(roundDir)) {
    readDownloadBackup(roundDir);
    return { sourceFormat: "download-zip", snapshotFile: "bara.sqlite", extraFiles: ["memory-settings.json"], assetsToRestore: [], corruptAssets: [] };
  }
  const manifest = readManifest(roundDir);
  if (manifest === null) {
    throw new RestoreError(
      `무효 회차 — manifest(${MANIFEST_NAME}) 없거나 파싱 불가: ${roundDir}`,
    );
  }
  const sourceFormat = roundSourceKind(manifest, roundDir);

  const names = new Set<string>();
  for (const file of manifest.files) {
    if (!file || typeof file !== "object") throw new RestoreError("무효 회차 — 잘못된 파일 항목");
    assertBackupFilename(file.name);
    if (names.has(file.name) || file.name === MANIFEST_NAME || !Number.isSafeInteger(file.bytes) || file.bytes < 0) {
      throw new RestoreError("무효 회차 — 파일 목록 중복 또는 크기 오류");
    }
    names.add(file.name);
    const path = requireFile(join(roundDir, file.name), "회차 파일");
    if (lstatSync(path).size !== file.bytes) throw new RestoreError("무효 회차 — 파일 크기 불일치");
  }
  for (const name of manifest.assets) assertBackupFilename(name);
  if (new Set(manifest.assets).size !== manifest.assets.length) throw new RestoreError("무효 회차 — 중복 자산");
  if (!isCorruptAssetList(manifest.corruptAssets)) throw new RestoreError("무효 회차 — 빠진 첨부 목록(corruptAssets)이 문자열 배열이 아니다");
  const corruptAssets = corruptAssetsOf(manifest);
  for (const name of corruptAssets) assertBackupFilename(name);
  const snapshots = manifest.files.filter((f) => f.name.endsWith(".sqlite"));
  const snapshot = snapshots[0];
  if (snapshot === undefined || snapshots.length !== 1) {
    throw new RestoreError(
      `무효 회차 — DB 스냅샷(.sqlite)이 manifest.files 에 없음: ${roundDir}`,
    );
  }
  assertRoundFileHashes(roundDir, manifest);
  validateSnapshot(readFileSync(join(roundDir, snapshot.name)), manifest.schemaVersion);

  const extraFiles = manifest.files
    .filter((f) => f.name !== snapshot.name && f.name !== MANIFEST_NAME)
    .map((f) => f.name);

  return {
    sourceFormat,
    snapshotFile: snapshot.name,
    extraFiles,
    assetsToRestore: [...manifest.assets],
    corruptAssets: [...corruptAssets],
  };
}

/**
 * planRestore 계획대로 회차 파일을 되돌린다. 문자열 = 한 폴더 방식(`<dataDir>/<name>`, 자산 `<dataDir>/assets/content/`),
 * 관리 배치는 managedTargets 로 받는다. 펫 사본은 한 폴더 방식으로 받지 않는다(PetCopyNeedsManagedRestoreError). 다운로드 ZIP은 한 폴더 방식의 비어 있는 새 폴더에만 여기서 복원한다.
 * 회차·미러의 파일이 없으면 RestoreError(빈 결과로 위장 금지).
 */
export function executeRestore(
  roundDir: string,
  mirrorDir: string,
  target: string | RestoreTargets,
): RestoreResult {
  if (isDownloadFile(roundDir)) {
    if (typeof target !== "string") throw new RestoreError("다운로드 ZIP을 관리 배치로 넣는 일은 executeManagedPortableRestore 가 한다.");
    return restoreDownload(roundDir, target);
  }
  const targets = typeof target === "string" ? flatTargets(target) : target;
  const plan = planRestore(roundDir);
  if (typeof target === "string") assertFlatRestoreSource(plan.sourceFormat, roundDir);
  else if (plan.sourceFormat === "pet-copy")
    throw new RestoreError("펫 사본을 관리 배치로 넣는 일은 executeManagedPortableRestore 가 한다(설정 경로를 바꿔 써야 한다).");
  const fileOf = (name: string): RestoreFile =>
    ({ name, dest: targets.fileDestination(name), source: requireFile(join(roundDir, name), "회차 파일") });
  return runRestore({
    snapshot: fileOf(plan.snapshotFile), files: plan.extraFiles.map(fileOf), assets: plan.assetsToRestore, mirrorDir,
    corruptAssets: plan.corruptAssets,
  }, targets);
}

/**
 * 복원 할 일(work)을 targets 로 쓴다. 모든 원천·대상을 먼저 확인하고, 기존 파일(과 다른 서버의 첨부 폴더)을 보존 폴더로
 * 옮긴 뒤 쓴다. 보존 뒤 단계가 실패하면 오류에 보존 폴더 경로를 붙인다.
 */
export function runRestore(work: RestoreWork, targets: RestoreTargets): RestoreResult {
  const placed = placedFiles(work);
  for (const name of work.assets) requireFile(join(work.mirrorDir, name), "자산 미러");
  // 첨부는 복사하기 전에 이름의 sha256 과 대조한다 — 상한 미러 파일을 복원하지 않고 아무것도 바꾸기 전에 멈춘다.
  assertMirrorAssetHashes(work.mirrorDir, work.assets);
  assertRestoreDestination(targets, placed, work.assets);
  const assetFolder = new AssetStore(targets.assetDir);
  const pairing = restoreAssetPairing(snapshotPairingId(work.snapshot.source), assetFolder);

  // 절대 경로로 바꿔 부른다(아래 자산 폴더도): Bun 1.3.6 / Windows 는 이미 있는 상대 경로에 `..` 가 있으면 recursive mkdir 도 EEXIST 를 던진다.
  for (const folder of new Set([targets.preserveRoot, ...placed.map((file) => dirname(file.dest))])) {
    mkdirSync(resolve(folder), { recursive: true });
  }

  // 0) 모든 검증 뒤 기존 파일·다른 서버 첨부 폴더를 보존한다. 하나라도 옮기지 못하면 원위치로 되돌리고 중단한다.
  const preserved = preserveBeforeRestore(
    { preserveRoot: targets.preserveRoot, files: placed.filter((file) => pathExists(file.dest)), assetDir: pairing.moveFolder ? targets.assetDir : null },
    renameSync,
  );

  try {
    // 1) DB 스냅샷 → 스냅샷 자리. 이전 WAL·SHM 은 보존 폴더에만 있어야 한다.
    writeRestoreFile("DB 스냅샷 복사", work.snapshot);
    // 2) 설정·비밀값·토큰 등 나머지 파일 → 각 자리.
    for (const file of work.files) writeRestoreFile("회차 파일 복사", file);

    // 3) 자산 → `<assetDir>/content/`. 목록만 미러에서 되돌린다.
    const contentDir = join(targets.assetDir, ASSET_CONTENT_SUBDIR);
    if (work.assets.length > 0) mkdirSync(resolve(contentDir), { recursive: true });
    for (const name of work.assets) copyFileSync(requireFile(join(work.mirrorDir, name), "자산 미러"), join(contentDir, name));

    // 4) 빈 자산 폴더였거나 다른 서버의 폴더를 옮겼으면 복원한 DB 의 짝 번호로 짝 표시를 만든다.
    if (pairing.mark !== null) markRestoredAssetFolder(assetFolder, pairing.mark);

    return { files: 1 + work.files.length, assets: work.assets.length, corruptAssets: [...work.corruptAssets], ...preserved };
  } catch (error) {
    if (preserved.beforeRestoreDir === undefined) throw error;
    throw new RestoreError(
      `${(error as Error).message} — 복원이 중간에 멈췄다. 복원 전 파일은 보존 폴더에 있다: ${preserved.beforeRestoreDir}`,
    );
  }
}

/** 원천이 경로면 복사, 바이트면 새 파일로 쓴다(자리에 있던 파일은 이미 보존 폴더로 옮겼다). */
function writeRestoreFile(label: string, file: RestoreFile): void {
  restoreFileOperation(label, file.dest, () => {
    if (typeof file.source === "string") copyFileSync(requireFile(file.source, "복원 원천"), file.dest);
    else writeFileSync(file.dest, file.source, { flag: "wx", mode: 0o600 });
  });
}

function pathExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new RestoreError(`복원 실패 — 보존 대상 확인: ${path} — ${(error as Error).message}`);
  }
}

/** 복원 뒤 짝 표시를 만들다 다른 표시가 이미 생겨 있을 때(같은 폴더에 동시에 쓴 경우, 설계 17.19 설계 3). */
const RESTORE_PAIRING_MISMATCH =
  "복원할 첨부 파일 폴더가 다른 DB 의 것이거나 짝 표시 없이 파일이 있습니다 — 빈 폴더로 복원하거나 그 폴더를 다른 곳으로 옮긴 뒤 다시 하세요";

/**
 * 스냅샷의 짝 번호 — 메모리에서 읽기 전용으로 연다(회차 폴더에 사이드파일을 만들지 않는다). 행이 없으면 null.
 * 기준 스키마 이전 스냅샷은 planRestore 의 validateSnapshot 이 먼저 거부하므로 짝 표는 늘 있다 — 그래도 표를 읽지 못하면
 * (손상·손으로 지운 표) 그 SQLite 오류를 담은 RestoreError 로 멈춘다.
 */
function snapshotPairingId(source: string | Uint8Array): string | null {
  const label = typeof source === "string" ? source : "다운로드 ZIP 안 bara.sqlite";
  const db = Database.deserialize(typeof source === "string" ? readFileSync(source) : source, { readonly: true });
  try {
    return new AssetFolderPairingRepository(db).getPairingIdSync();
  } catch (err) {
    throw new RestoreError(
      `복원 거부 — 스냅샷 ${label} 의 DB·첨부 폴더 짝 표를 읽을 수 없다: ${(err as Error).message}`,
    );
  } finally {
    db.close();
  }
}

/**
 * 파일을 쓰기 전에 자산 폴더의 짝 표시를 판정한다. mark = 복원 뒤 표시를 만들 짝 번호(빈 폴더·옮긴 폴더), moveFolder = 다른
 * 서버의 폴더라 보존 폴더로 옮긴다. 짝 번호가 없는 스냅샷이거나 이미 같은 번호면 둘 다 하지 않는다. 읽을 수 없는 표시는 RestoreError.
 */
function restoreAssetPairing(pairingId: string | null, folder: AssetPairingFolder): { mark: string | null; moveFolder: boolean } {
  if (pairingId === null) return { mark: null, moveFolder: false };
  const state = readAssetFolderState(folder);
  switch (state.kind) {
    case "empty":
      return { mark: pairingId, moveFolder: false };
    case "marked":
      return state.pairingId === pairingId ? { mark: null, moveFolder: false } : { mark: pairingId, moveFolder: true };
    case "unmarked-items":
      return { mark: pairingId, moveFolder: true };
    case "invalid":
      throw new RestoreError(
        `복원할 첨부 파일 폴더의 짝 표시 파일 ${ASSET_PAIRING_FILE_NAME} 을 읽을 수 없습니다(${state.cause}) — 빈 폴더로 복원하거나 그 폴더를 다른 곳으로 옮긴 뒤 다시 하세요`,
      );
    case "unset":
      throw new RestoreError("복원할 첨부 파일 폴더 경로가 비어 있습니다");
  }
}

/** 복원 뒤 빈 폴더에 짝 표시를 만든다. 그 사이 다른 표시가 생겼으면(같은 폴더에 동시에 쓴 경우) RestoreError. */
function markRestoredAssetFolder(folder: AssetStore, pairingId: string): void {
  if (createAssetFolderMarker(folder.baseDir, { pairingId, createdAt: nowKst() }) === "created") return;
  const state = readAssetFolderState(folder);
  if (state.kind !== "marked" || state.pairingId !== pairingId) throw new RestoreError(RESTORE_PAIRING_MISMATCH);
}

/** 복원 소스 파일이 실재하는지 확인한다. 부재 = RestoreError(빈 결과로 위장 금지). */
function requireFile(path: string, label: string): string {
  if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) {
    throw new RestoreError(`복원 실패 — ${label} 파일 없음: ${path}`);
  }
  return path;
}

function isDownloadFile(source: string): boolean {
  if (!existsSync(source) || lstatSync(source).isSymbolicLink()) throw new RestoreError("복원 소스가 없거나 심볼릭 링크다");
  return lstatSync(source).isFile();
}

/** 대상 자리의 폴더·파일 형식을 본다. 첨부 폴더는 있으면 늘 폴더여야 한다(통째로 옮길 수도 있어서). */
function assertRestoreDestination(targets: RestoreTargets, placed: RestoreFile[], assets: string[]): void {
  const directories = [...new Set([targets.preserveRoot, ...placed.map((file) => dirname(file.dest)), targets.assetDir])];
  const files = placed.map((file) => file.dest);
  if (assets.length) {
    directories.push(join(targets.assetDir, ASSET_CONTENT_SUBDIR));
    files.push(...assets.map((name) => join(targets.assetDir, ASSET_CONTENT_SUBDIR, name)));
  }
  for (const path of [...directories, ...files]) {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || (directories.includes(path) ? !stat.isDirectory() : !stat.isFile())) {
        throw new RestoreError("복원 대상의 파일·폴더 형식이 올바르지 않거나 심볼릭 링크다");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (error instanceof RestoreError) throw error;
        throw new RestoreError("복원 대상 경로를 확인할 수 없다");
      }
    }
  }
}

function restoreDownload(source: string, dataDir: string): RestoreResult {
  const { entries, settings } = readDownloadBackup(source);
  if (existsSync(dataDir) && (lstatSync(dataDir).isSymbolicLink() || !lstatSync(dataDir).isDirectory() || readdirSync(dataDir).length > 0)) {
    throw new RestoreError("다운로드 ZIP은 비어 있는 새 폴더에만 복원할 수 있다. 기존 운영 데이터를 덮어쓰지 않는다.");
  }
  const target = resolve(dataDir);
  // Keep user settings, but never carry production storage paths into a rehearsal.
  settings.db = { ...(settings.db as object), path: join(target, "bara.sqlite") };
  settings.assets = { ...(settings.assets as object), dir: join(target, "assets") };
  settings.backup = { ...(settings.backup as object), dir: join(target, "backups") };
  mkdirSync(target, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(join(target, "bara.sqlite"), entries["bara.sqlite"]!, { flag: "wx", mode: 0o600 });
    writeFileSync(join(target, "memory-settings.json"), JSON.stringify(settings, null, 2), { flag: "wx", mode: 0o600 });
  } catch {
    // Do not delete the directory: a concurrent writer may own other files.
    throw new RestoreError("복원 파일 쓰기 실패 — 대상 폴더를 확인하고 다른 비어 있는 폴더로 다시 복원하라.");
  }
  return { files: 2, assets: 0, corruptAssets: [] };
}
