/**
 * 백업 코어 — 한 회차 실행(일꾼 스냅샷·검증 + 설정/비밀값/토큰 복사 + 자산 미러)
 * + retention + 부팅 청소. (spec D1, P4 T2, 단계 G 설계 3장)
 *
 * 회차 폴더 = `<backupDir>/round-YYYYMMDD-HHMMSS/`(`roundDirName`). DB 스냅샷·검증·해시는 본 서버와
 * 따로 도는 일꾼(snapshot-job.ts)이 원본 파일을 자기 연결로 열어 한다 — 본 연결에서 `VACUUM INTO` 를
 * 돌려 다른 요청을 멈추던 옛 방식(D-f)은 없앴다. 회차 파일과 폴더를 디스크까지 내린(fsync) 뒤
 * manifest 2판(파일마다 sha256 + 검증 기록)을 마지막에 원자적으로 쓴다 — manifest 존재가 회차 유효성
 * 기준이다. 중간 실패 시 회차 폴더를 통째로 지우고 단계 이름이 붙은 BackupError 를 던진다. 중단 신호로
 * 멈춘 회차는 실패가 아니다 — 폴더를 지우고 `SnapshotJobAborted` 를 그대로 던진다.
 *
 * 자산 미러(`<backupDir>/assets-mirror/`)는 회차 밖 단일 미러라 실패 회차가 남긴 파일도 무해하다(sha 내용
 * 주소의 불변 파일 — 다음 회차가 재사용). 내용이 이름의 sha256 과 다른(상한) 첨부는 사본에 넣지 않고 회차는 이어 간다 —
 * 빠진 첨부 이름은 manifest.corruptAssets 에 남는다(corrupt-assets.ts, 판정 R113 Jx5-2). `<backupDir>/pre-migration/` 은 T4 소유 — 청소와 retention 은
 * `round-` 접두사 폴더만 만진다.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { storedAssetNameSha256 } from "../assets/asset-store.ts";
import { formatInZone, getConfiguredTimeZone } from "../db/store-internal/helpers.ts";
import { SNAPSHOT_JOB_TIMEOUT_MS } from "./backup-constants.ts";
import { fsyncDir, fsyncFile } from "./backup-health.ts";
import {
  BACKUP_MANIFEST_VERSION,
  ROUND_DIR_PREFIX,
  listValidRounds,
  listVerifiedRounds,
  readManifest,
  roundDirName,
  writeManifest,
  type BackupManifest,
} from "./backup-manifest.ts";
import { SnapshotJobAborted, SnapshotJobError, sha256OfFile, type SnapshotStage } from "./backup-verify.ts";
import { PublicFailureError, type PublicFailureDetail } from "./public-reason.ts";
import { runSnapshotJob, type RoundSnapshotResult } from "./snapshot-job.ts";

/**
 * 회차가 멈춘 단계. 일꾼 쪽 단계(`SnapshotStage`) 그대로에 회차 쪽 단계를 더했다.
 * setup = 회차를 시작할 수 없음(파일 DB 아님·폴더 겹침·폴더 만들기), copy = 설정·비밀값·토큰 복사,
 * assets = 자산 미러, fsync = 회차 파일·폴더 디스크 내리기, manifest = manifest 쓰기,
 * cleanup = 반쪽 회차 청소, retention = 보존 정리.
 */
export type BackupStage = SnapshotStage | "setup" | "copy" | "assets" | "fsync" | "manifest" | "cleanup" | "retention";

/**
 * 백업이 실패했다. `stage` 가 어느 단계에서 멈췄는지 알려 준다(건강 기록·`backup_failed` 이벤트가 쓴다).
 * `message` 는 서버 로그용 원문(경로 포함), `detail` 은 바깥용 재료(고정 문장·원인 오류·파일 경로, public-reason.ts).
 */
export class BackupError extends PublicFailureError {
  constructor(
    readonly stage: BackupStage,
    message: string,
    detail: PublicFailureDetail,
  ) {
    super(message, detail);
    this.name = "BackupError";
  }
}

/** 우리 오류가 아닌 오류로 회차가 멈췄을 때의 바깥용 문장. 코드·파일 이름은 원인 오류에서 붙는다. */
const ROUND_FAILED_TEXT = "백업 회차 실패";
/** 실패한 회차의 부분 산출물을 지우지 못했을 때 바깥용 문장 뒤에 붙는 고정 글. */
const ROUND_CLEANUP_FAILED_NOTE = " (부분 산출물 삭제도 실패 — 부팅 청소가 회수)";

export interface BackupRunDeps {
  /** 스냅샷 원본 DB 파일 경로. 일꾼이 이 파일을 읽기 전용으로 연다. ":memory:"·"" 이면 BackupError(파일 DB 전용). */
  dbPath: string;
  backupDir: string;
  /** 미지정 시 자산 단계 skip(정직 skip — manifest.assets=[]). */
  assetDir?: string;
  settingsFilePath: string;
  secretsFilePath: string;
  sseTokenFilePath: string;
  appVersion: string;
  /** 이 서버의 스키마 버전 — 일꾼이 스냅샷의 스키마 버전이 이 값과 같은지 본다. */
  schemaVersion: number;
  now?: () => number;
}

export interface BackupRoundResult {
  roundDir: string;
  manifest: BackupManifest;
}

export const ASSETS_MIRROR_DIR = "assets-mirror";
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** 오류 하나를 회차 단계가 붙은 BackupError 로 바꾼다. 일꾼 단계는 그대로 옮긴다. */
function asBackupError(stage: BackupStage, e: unknown): BackupError {
  if (e instanceof BackupError) return e;
  if (e instanceof SnapshotJobError) return new BackupError(e.stage, e.message, { publicMessage: e.publicMessage, cause: e });
  return new BackupError(stage, e instanceof Error ? e.message : String(e), { publicMessage: ROUND_FAILED_TEXT, cause: e });
}

/**
 * 백업 한 회차를 실행한다. 실패 = 부분 산출물(회차 폴더) 삭제 후 단계가 붙은 BackupError throw.
 * 중단 신호(`signal`) = 회차 폴더 삭제 후 `SnapshotJobAborted` 를 그대로 throw(실패 아님).
 * 성공 조건 = manifest 기록까지 완료 — manifest 가 없으면 그 회차는 없던 것이다.
 * `signal` 은 필수다 — 서버 종료를 일꾼까지 전하는 줄을 빠뜨리면 조용히 끝까지 돌기 때문이다(판정 R46).
 */
export async function runBackupRound(deps: BackupRunDeps, signal: AbortSignal): Promise<BackupRoundResult> {
  const now = deps.now ?? Date.now;
  const startedMs = now();

  if (deps.dbPath === ":memory:" || deps.dbPath === "") {
    throw new BackupError(
      "setup",
      `백업은 파일 DB 전용 — dbPath="${deps.dbPath}" 는 스냅샷을 만들 수 없다 (silent skip 금지)`,
      { publicMessage: "백업은 파일 DB 전용 — 메모리 DB 는 스냅샷을 만들 수 없다" },
    );
  }
  if (signal.aborted) throw new SnapshotJobAborted("백업 회차가 시작 전에 중단 신호를 받았다");

  const zone = getConfiguredTimeZone();
  const timestamp = formatInZone(new Date(startedMs), zone);
  const roundDir = join(deps.backupDir, roundDirName(startedMs, zone));

  // 같은 초에 회차가 겹치면 기존(유효할 수 있는) 폴더를 실패 정리 경로가 지우게
  // 되므로, 폴더를 만들기 전에 멈춘다.
  if (existsSync(roundDir)) {
    throw new BackupError("setup", `회차 폴더가 이미 존재: ${roundDir}`, { publicMessage: "회차 폴더가 이미 존재", path: roundDir });
  }

  let stage: BackupStage = "setup";
  try {
    mkdirSync(roundDir, { recursive: true, mode: 0o700 });

    // 1) DB 스냅샷 + 검증 + 해시 — 일꾼이 원본을 읽기 전용으로 열어 한다(본 연결을 막지 않음).
    stage = "vacuum";
    const snapshotName = basename(deps.dbPath);
    const snapshot = (await runSnapshotJob(
      { kind: "round", sourceDbPath: deps.dbPath, destPath: join(roundDir, snapshotName), expectedSchemaVersion: deps.schemaVersion },
      SNAPSHOT_JOB_TIMEOUT_MS,
      signal,
    )) as RoundSnapshotResult;

    // 2) 설정/비밀값/SSE 토큰 — 존재하는 파일만 복사. 부재 = 정직 skip이며
    //    manifest.files 에 안 나타나 부재가 그대로 드러난다.
    stage = "copy";
    copyIfExists(deps.settingsFilePath, roundDir);
    const secretsCopy = copyIfExists(deps.secretsFilePath, roundDir);
    if (secretsCopy !== null) chmodSync(secretsCopy, 0o600);
    copyIfExists(deps.sseTokenFilePath, roundDir);

    // 3) 자산 미러 — assetDir 미지정 = 자산 단계 skip (정직 skip, assets=[]). 상한 첨부는 사본에서 빼고 이름을 남긴다
    //    (manifest.corruptAssets — 회차는 실패로 멈추지 않고, backup-cron 이 실패 이벤트·건강 기록으로 알린다).
    stage = "assets";
    const { assets, corruptAssets } = deps.assetDir === undefined
      ? { assets: [], corruptAssets: [] }
      : await mirrorAssets(deps.assetDir, deps.backupDir);

    // 4) 회차 파일마다 해시(스냅샷은 일꾼이 낸 값) 후 파일·폴더를 디스크까지 내린다 — 그 뒤에야 manifest.
    stage = "hash";
    const names = readdirSync(roundDir).sort();
    const files: BackupManifest["files"] = [];
    for (const name of names) {
      const path = join(roundDir, name);
      const sha256 = name === snapshotName ? snapshot.sha256 : await sha256OfFile(path);
      files.push({ name, bytes: statSync(path).size, sha256 });
    }
    stage = "fsync";
    for (const name of names) fsyncFile(join(roundDir, name));
    fsyncDir(roundDir);

    // 5) manifest 마지막 기록(원자적). files 는 manifest 기록 전 목록이라 manifest 자신은 포함되지 않는다.
    stage = "manifest";
    const manifest: BackupManifest = {
      manifestVersion: BACKUP_MANIFEST_VERSION,
      timestamp,
      epochMs: startedMs,
      appVersion: deps.appVersion,
      schemaVersion: deps.schemaVersion,
      files,
      assets,
      corruptAssets,
      durationMs: now() - startedMs,
      verification: snapshot.verification,
    };
    writeManifest(roundDir, manifest);
    return { roundDir, manifest };
  } catch (e) {
    // manifest 없는 반쪽 회차를 남기지 않는다. 삭제 자체가 실패해도(예: mkdir 가
    // 실패해 폴더 자체가 없음) 원래 실패를 던진다 — 남은 반쪽은 부팅 청소가 회수.
    let cleanupNote = "";
    let publicCleanupNote = "";
    try {
      rmSync(roundDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      cleanupNote = ` (부분 산출물 삭제도 실패: ${(cleanupErr as Error).message} — 부팅 청소가 회수)`;
      publicCleanupNote = ROUND_CLEANUP_FAILED_NOTE;
    }
    if (e instanceof SnapshotJobAborted) throw new SnapshotJobAborted(`${e.message}${cleanupNote}`);
    const err = asBackupError(stage, e);
    throw new BackupError(err.stage, `백업 회차 실패: ${err.message}${cleanupNote}`, {
      publicMessage: `${err.publicMessage}${publicCleanupNote}`,
      cause: err,
    });
  }
}

/** manifest 없는(무효) round-* 폴더 삭제, 삭제한 폴더 경로 목록 반환. 부팅 시와 회차 시작 때 호출. */
export function cleanupIncompleteRounds(backupDir: string): string[] {
  if (!existsSync(backupDir)) return [];
  const removed: string[] = [];
  for (const entry of readdirSync(backupDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(ROUND_DIR_PREFIX)) continue;
    const dir = join(backupDir, entry.name);
    if (readManifest(dir) !== null) continue;
    rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/**
 * 보존 정리(단계 G 설계 3.3 "보관"):
 *   - 검증 회차를 `epochMs` 새것부터 `minKeepCount` 개는 나이와 상관없이 남긴다.
 *   - 나머지 회차(그보다 오래된 검증 회차, 검증 기록 없는 옛 회차)는 `retentionDays` 가 지나면 지운다.
 *   - 검증 회차가 0개면 옛 회차도 나이로 지우지 않는다 — 서버가 오래 실패해도 회차가 0개가 되지 않게(5-2).
 *   - 그 뒤 남은 회차들의 manifest.assets 합집합에 없는 미러 파일(고아 자산)을 지운다.
 * 만료 판정은 manifest.epochMs 산술 비교 — 시간대 문자열 파싱에 기대지 않는다.
 * 돌려주는 `removed` = 지운 회차 폴더 경로(먼저) + 지운 미러 파일 경로.
 */
export function applyRetention(
  backupDir: string,
  retentionDays: number,
  minKeepCount: number,
  nowMs: number,
): { removed: string[] } {
  if (!Number.isInteger(minKeepCount) || minKeepCount < 1) {
    throw new BackupError("retention", `minKeepCount 는 1 이상 정수여야 한다: ${minKeepCount}`, {
      publicMessage: `minKeepCount 는 1 이상 정수여야 한다: ${minKeepCount}`,
    });
  }
  const verified = listVerifiedRounds(backupDir);
  const protectedDirs = new Set(verified.slice(-minKeepCount).map((r) => resolve(r.dir)));
  const maxAgeMs = retentionDays * MS_PER_DAY;
  const removed: string[] = [];
  const keptAssets = new Set<string>();
  for (const { dir, manifest } of listValidRounds(backupDir)) {
    const expired = nowMs - manifest.epochMs > maxAgeMs;
    if (verified.length > 0 && expired && !protectedDirs.has(resolve(dir))) {
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } else {
      for (const name of manifest.assets) keptAssets.add(name);
    }
  }
  const mirrorDir = join(backupDir, ASSETS_MIRROR_DIR);
  if (existsSync(mirrorDir)) {
    for (const entry of readdirSync(mirrorDir, { withFileTypes: true })) {
      if (!entry.isFile() || keptAssets.has(entry.name)) continue;
      const file = join(mirrorDir, entry.name);
      rmSync(file);
      removed.push(file);
    }
  }
  return { removed };
}

/** 존재하는 파일만 회차 폴더로 복사한다. 복사했으면 대상 경로, 부재면 null. */
function copyIfExists(src: string, roundDir: string): string | null {
  if (!existsSync(src)) return null;
  const dest = join(roundDir, basename(src));
  copyFileSync(src, dest);
  return dest;
}

/** 자산 미러 결과: 사본에 든 첨부 이름(정렬)과 상해서 뺀 첨부 이름(정렬). */
interface MirrorAssetsResult {
  assets: string[];
  corruptAssets: string[];
}

/**
 * `${assetDir}/content/` 하위 자산을 `<backupDir>/assets-mirror/` 로 미러한다.
 * 자산은 sha 내용 주소의 불변 파일이라 이름의 sha256 이 내용의 sha256 이다. 미러의 dest 재사용 판단(mirrorReusable):
 * `{sha}.{ext}` 이름이면 dest 내용의 sha256 이 이름과 같을 때만 재사용한다 — 그 사본이 곧 그 첨부의 올바른 내용이므로 원본
 * 크기는 보지 않는다(원본이 상했어도 맞는 사본을 버리지 않는다). 이름이 그 꼴이 아니면(임시 조각 등) 대조할 값이 없어 크기만 본다.
 * 복사는 `<dest>.tmp-<pid>` 에 먼저 쓰고 디스크까지 내린(fsync) 뒤 이름의 sha256 과 대조하고, 맞으면 원자 rename 한다. 바꾼
 * 파일이 있으면 미러 폴더도 내린다 — 이번 회차가 중간에 끊기거나 전원이 나가도 미러의 dest 는 완전한 이전 상태이거나 완전한
 * 새 파일 둘 중 하나다. 새 사본이 이름과 다르면(원본 첨부가 상했다) 사본을 지우고 dest 는 건드리지 않으며, 그 첨부를 이 회차
 * 사본에서 빼고 `corruptAssets` 로 돌려준다(판정 R113 Jx5-2 — 상한 첨부 하나 때문에 DB 백업까지 잃지 않는다).
 * `.tmp-` 잔재는 applyRetention 의 미러 정리(keptAssets 에 없는 파일 삭제)가 자연 회수한다. content/ 는 asset-store 가
 * 첫 write 시점에 만들므로, 폴더 부재 = 자산 0개(실제 빈 상태)다. 해시는 비동기 조각 읽기(sha256OfFile)라 회차 동안 서버
 * 요청을 막지 않는다.
 */
async function mirrorAssets(assetDir: string, backupDir: string): Promise<MirrorAssetsResult> {
  const contentDir = join(assetDir, "content");
  if (!existsSync(contentDir)) return { assets: [], corruptAssets: [] };
  const mirrorDir = join(backupDir, ASSETS_MIRROR_DIR);
  // 절대 경로로 바꿔 부른다: Bun 1.3.6 / Windows 는 이미 있는 상대 경로에 `..` 가 있으면(예 ../../data/backups) recursive mkdir 도 EEXIST 를 던진다.
  mkdirSync(resolve(mirrorDir), { recursive: true, mode: 0o700 });
  const assets: string[] = [];
  const corruptAssets: string[] = [];
  let copied = false;
  for (const entry of readdirSync(contentDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const src = join(contentDir, entry.name);
    const dest = join(mirrorDir, entry.name);
    if (await mirrorReusable(entry.name, src, dest)) {
      assets.push(entry.name);
      continue;
    }
    // Windows renameSync 는 dest 존재 시 실패하므로 rm 선행. tmp(fsync) → 해시 대조 → rm → rename 순서로 원자 교체한다.
    const tmp = `${dest}.tmp-${process.pid}`;
    copyFileSync(src, tmp);
    fsyncFile(tmp);
    if (!(await copiedAssetMatchesName(entry.name, tmp))) {
      rmSync(tmp, { force: true });
      corruptAssets.push(entry.name);
      continue;
    }
    rmSync(dest, { force: true });
    renameSync(tmp, dest);
    copied = true;
    assets.push(entry.name);
  }
  if (copied) fsyncDir(mirrorDir);
  assets.sort();
  corruptAssets.sort();
  return { assets, corruptAssets };
}

/**
 * 새로 복사한 첨부 사본(tmp)의 sha256 이 이름(`{sha}.{ext}`)과 같은가. 그 꼴이 아닌 이름은 대조할 값이 없어 같다고 본다.
 * 다르면 원본 첨부가 상한 것이다 — 서버 로그에 이름과 두 해시를 남긴다(바깥으로는 corruptAssetsReason 이 이름만 싣는다).
 */
async function copiedAssetMatchesName(name: string, tmp: string): Promise<boolean> {
  const expected = storedAssetNameSha256(name);
  if (expected === null) return true;
  const actual = await sha256OfFile(tmp);
  if (actual === expected) return true;
  console.error(`[backup] 첨부 ${name} 의 내용 sha256 ${actual} 이 이름과 달라 이 회차 사본에서 뺀다(원본 첨부가 상했을 수 있다)`);
  return false;
}

/**
 * 미러의 dest 를 그대로 써도 되는가: 있고, `{sha}.{ext}` 이름이면 내용 sha256 이 이름과 같다(원본 크기는 보지 않는다).
 * 그 꼴이 아닌 이름이면 크기가 원본과 같다.
 */
async function mirrorReusable(name: string, src: string, dest: string): Promise<boolean> {
  if (!existsSync(dest)) return false;
  const expected = storedAssetNameSha256(name);
  if (expected === null) return statSync(dest).size === statSync(src).size;
  return (await sha256OfFile(dest)) === expected;
}
