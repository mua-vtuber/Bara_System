/**
 * 백업 회차 manifest — 회차 폴더에 마지막으로 기록되는 파일이자 유효성 기준.
 * manifest.json 이 없거나 파싱 불가한 회차 폴더는 무효 회차로 취급되어 부팅 청소
 * (cleanupIncompleteRounds) 대상이 된다. (spec D1, P4 T2)
 *
 * 2판(단계 G 설계 2.2): 파일마다 sha256 과 일꾼이 남긴 검증 기록(`verification`)을 더한다.
 * 1판 manifest 도 그대로 읽힌다(`listValidRounds` 에는 나오고 `listVerifiedRounds` 에는 안 나온다).
 * manifest 는 임시 파일에 쓰고 디스크까지 내린(fsync) 뒤 이름을 바꿔 넣는다 — 정전 뒤 내용 없는
 * 회차가 "검증됨"으로 남지 않게 하기 위해서다.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { formatInZone } from "../db/store-internal/helpers.ts";
import { DOWNLOAD_TEMP_DIR } from "./backup-constants.ts";
import type { SnapshotVerification } from "./backup-verify.ts";
import { isCorruptAssetList } from "./corrupt-assets.ts";

/** 이 코드가 쓰는 manifest 판. 1판은 이 칸이 없다. */
export const BACKUP_MANIFEST_VERSION = 2;

export interface BackupManifest {
  /** 2판부터 있음. 없으면 1판(검증 기록 없음). */
  manifestVersion?: typeof BACKUP_MANIFEST_VERSION;
  /** nowInZone() 포맷 "YYYY-MM-DD HH:MM:SS" (설정 시간대 기준). */
  timestamp: string;
  /** 회차 시작 시각 epoch ms — retention 만료 판정용(시간대 파싱 없이 산술 비교). */
  epochMs: number;
  appVersion: string;
  schemaVersion: number;
  /** 회차 폴더 안 파일(스냅샷·설정·비밀값·토큰) — manifest 자신은 제외. 2판은 파일마다 sha256. */
  files: { name: string; bytes: number; sha256?: string }[];
  /** 그 시점 자산 파일명 목록 (content/ 하위, "sha.ext"). 상해서 뺀 첨부는 여기 없다. */
  assets: string[];
  /**
   * 상해서(내용 sha256 이 이름과 다름) 이 회차 사본에서 뺀 첨부 파일 이름(판정 R113 Jx5-2, corrupt-assets.ts). 없으면 빈 목록과
   * 같다(칸이 생기기 전 회차). 모양이 틀리면 그 회차는 검증 회차로 치지 않는다(isVerifiedManifest).
   */
  corruptAssets?: string[];
  durationMs: number;
  /** 2판: 일꾼이 스냅샷을 열어 확인한 기록(quick_check·스키마 버전·표 행 수). */
  verification?: SnapshotVerification;
}

export const MANIFEST_NAME = "manifest.json";

/**
 * 회차 폴더명 접두사. `<backupDir>/pre-migration/`(T4 소유)·`assets-mirror/` 를
 * 회차 나열·청소·retention 이 건드리지 않도록 이 접두사만 대상으로 삼는다.
 */
export const ROUND_DIR_PREFIX = "round-";

/** 회차 폴더 이름 모양 `round-YYYYMMDD-HHMMSS`. 이름 만들기(`roundDirName`)와 검사가 함께 쓰는 한 곳. */
export const ROUND_DIR_PATTERN = /^round-\d{8}-\d{6}$/;

/**
 * 회차 폴더 이름을 만든다 — 시각 `epochMs` 를 시간대 `zone` 의 벽시계 글자
 * ("YYYY-MM-DD HH:MM:SS")로 적고 구분 기호를 빼 `round-YYYYMMDD-HHMMSS` 로 만든다.
 * backup-runner.ts 가 지금 만드는 이름과 같은 모양이다.
 */
export function roundDirName(epochMs: number, zone: string): string {
  const compact = formatInZone(new Date(epochMs), zone).replace(/[-: ]/g, "");
  const name = `${ROUND_DIR_PREFIX}${compact.slice(0, 8)}-${compact.slice(8)}`;
  if (!ROUND_DIR_PATTERN.test(name)) {
    throw new Error(`회차 폴더 이름이 round-YYYYMMDD-HHMMSS 모양이 아니다: ${name} (시간대 ${zone})`);
  }
  return name;
}

/**
 * manifest 를 원자적으로 쓴다: 임시 파일에 쓰기 → fsync → 이름 바꾸기 → 폴더 fsync.
 * 폴더 fsync 는 Windows 에서 하지 않는다 — Windows 는 폴더 손잡이 fsync 를 허락하지 않고
 * (EPERM, Bun 1.3.6 실측) 이름 바꾸기는 NTFS 메타데이터 기록이 지킨다. 운영(Linux)에서는
 * 폴더 fsync 실패가 그대로 오류로 올라간다.
 */
export function writeManifest(roundDir: string, m: BackupManifest): void {
  const finalPath = join(roundDir, MANIFEST_NAME);
  const tmpPath = `${finalPath}.tmp-${process.pid}`;
  try {
    const fd = openSync(tmpPath, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(m, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, finalPath);
  } catch (e) {
    rmSync(tmpPath, { force: true });
    throw e;
  }
  if (process.platform !== "win32") {
    const dirFd = openSync(roundDir, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  }
}

/**
 * 회차 manifest 를 읽는다. 없거나 파싱 불가 = null(무효 회차 — 계약).
 * 파일이 존재하는데 읽기 자체가 실패(권한 등)하면 전파한다 — 유효 회차를
 * 무효로 오판해 부팅 청소가 지우는 사고를 막는다.
 */
export function readManifest(roundDir: string): BackupManifest | null {
  const path = join(roundDir, MANIFEST_NAME);
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isBackupManifest(parsed) ? parsed : null;
}

/** manifest 있는(유효한) 회차만, timestamp 오름차순. backupDir 부재 = 회차 0개. */
export function listValidRounds(
  backupDir: string,
): { dir: string; manifest: BackupManifest }[] {
  if (!existsSync(backupDir)) return [];
  const rounds: { dir: string; manifest: BackupManifest }[] = [];
  for (const entry of readdirSync(backupDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(ROUND_DIR_PREFIX)) continue;
    const dir = join(backupDir, entry.name);
    const manifest = readManifest(dir);
    if (manifest !== null) rounds.push({ dir, manifest });
  }
  rounds.sort((a, b) => a.manifest.timestamp.localeCompare(b.manifest.timestamp));
  return rounds;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * 검증된 회차인가: 2판 manifest 이고, 검증 기록이 quick_check "ok" 이며 스키마 버전이
 * manifest 와 같고, 파일이 하나 이상이며 모든 파일에 sha256 이 있고, 빠진 첨부 목록 칸이 있으면 문자열 배열이다.
 */
export function isVerifiedManifest(m: BackupManifest): boolean {
  if (m.manifestVersion !== BACKUP_MANIFEST_VERSION) return false;
  const v = m.verification;
  if (typeof v !== "object" || v === null) return false;
  if (v.quickCheck !== "ok" || v.schemaVersion !== m.schemaVersion || typeof v.verifiedAt !== "string") return false;
  if (typeof v.tableCounts !== "object" || v.tableCounts === null) return false;
  if (typeof v.comparedTables !== "object" || v.comparedTables === null) return false;
  if (m.files.length === 0) return false;
  if (!isCorruptAssetList(m.corruptAssets)) return false;
  return m.files.every((f) => typeof f.sha256 === "string" && SHA256_HEX.test(f.sha256));
}

/** 이름이 `ROUND_DIR_PATTERN` 에 맞고 검증된 manifest 를 가진 회차만, `epochMs` 오름차순. */
export function listVerifiedRounds(
  backupDir: string,
): { dir: string; manifest: BackupManifest }[] {
  if (!existsSync(backupDir)) return [];
  const rounds: { dir: string; manifest: BackupManifest }[] = [];
  for (const entry of readdirSync(backupDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ROUND_DIR_PATTERN.test(entry.name)) continue;
    const dir = join(backupDir, entry.name);
    const manifest = readManifest(dir);
    if (manifest !== null && isVerifiedManifest(manifest)) rounds.push({ dir, manifest });
  }
  rounds.sort((a, b) => a.manifest.epochMs - b.manifest.epochMs);
  return rounds;
}

/**
 * 시작 때 한 번: 프로세스가 죽어 남은 내려받기 임시 폴더(`<backupDir>/download-tmp/` 안)를 지운다.
 * 시작 시점에는 진행 중인 내려받기가 없으므로 안의 것을 모두 지운다. 지운 경로 목록을 돌려준다.
 * 지우기 실패는 그대로 던진다.
 */
export function cleanupDownloadTemp(backupDir: string): string[] {
  // 절대 경로로 바꿔 쓴다: Bun 1.3.6 / Windows 는 `..` 가 든 상대 경로에서 폴더 조작이 어긋난 적이 있다(backup-runner.ts mirrorAssets).
  const tempRoot = resolve(backupDir, DOWNLOAD_TEMP_DIR);
  if (!existsSync(tempRoot)) return [];
  const removed: string[] = [];
  for (const entry of readdirSync(tempRoot)) {
    const path = join(tempRoot, entry);
    rmSync(path, { recursive: true, force: true });
    removed.push(path);
  }
  return removed;
}

function isBackupManifest(v: unknown): v is BackupManifest {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  return (
    typeof m["timestamp"] === "string" &&
    typeof m["epochMs"] === "number" &&
    typeof m["appVersion"] === "string" &&
    typeof m["schemaVersion"] === "number" &&
    Array.isArray(m["files"]) &&
    Array.isArray(m["assets"]) &&
    typeof m["durationMs"] === "number"
  );
}
