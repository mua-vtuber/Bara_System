/**
 * server-internal/routes/backup.ts — 백업 상태·다운로드 라우트 등록기 (P4 D2 / T5)
 *
 * GET /backup/status   — 회차 manifest 스캔(디스크) + 건강 기록(디스크 backup-health.json) + 마지막 결과(메모리)
 *   합쳐 회신. 마지막 성공은 따로 저장하지 않고 디스크의 최신 검증 회차(latestVerified)가 단일 출처다. 최신 검증 회차에서
 *   상해 빠진 첨부가 있으면 corruptAssets 경고(개수·파일 이름·문장)를 싣는다(판정 R113 Jx5-2).
 * GET /backup/download — 즉석 DB 스냅샷 zip 회신(비밀값·자산·토큰 미포함). 스냅샷·검증·ZIP 은
 *   일꾼(backup/snapshot-job.ts)이 백업 폴더 아래 임시 폴더에서 만들고, 라우트는 ZIP 파일을 흘려 보낸다.
 *
 * 절대 제약:
 *   deps.backup 은 createMemoryApi 가 나중에 채우는 선택 의존이므로 구조분해로 미리
 *   꺼내지 않는다. 핸들러 안에서 호출 시점에 deps.backup 으로 lookup — undefined 면
 *   503(archive.ts / assets.ts 선택 의존 양식 정합 — 정직한 비활성, silent no-op 아님).
 *
 *   다운로드 zip 에는 DB 스냅샷 + memory-settings.json + manifest.json 만 담는다.
 *   secrets.json·SSE 토큰·자산 미러는 절대 넣지 않는다 — 브라우저에 평문 비밀값이
 *   잔존하지 않게 하는 사용자 확정 사항. (회차 백업 backup-runner.ts 와 다르다 —
 *   그쪽은 A1 로컬 회차라 비밀값을 포함하나, 이 통로는 브라우저로 내려보내는 사본이다.)
 */

import type { Hono } from "hono";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { MemoryApiDeps } from "../types.ts";
import { err } from "../http-helpers.ts";
import { getBackupStatus } from "../../backup/backup-status.ts";
import { isVerifiedManifest, listValidRounds, listVerifiedRounds, type BackupManifest } from "../../backup/backup-manifest.ts";
import { corruptAssetsOf, corruptAssetsReason, isCorruptAssetList } from "../../backup/corrupt-assets.ts";
import { readBackupHealth } from "../../backup/backup-health.ts";
import { publicBackupReason } from "../../backup/public-reason.ts";
import { DOWNLOAD_BACKUP_CONTENTS, DOWNLOAD_BACKUP_FORMAT } from "../../backup/download-backup.ts";
import { sanitizeDownloadSettings } from "../../backup/restore-validation.ts";
import { DOWNLOAD_TEMP_DIR, SNAPSHOT_JOB_TIMEOUT_MS } from "../../backup/backup-constants.ts";
import { SnapshotJobAborted, SnapshotJobError } from "../../backup/backup-verify.ts";
import { runSnapshotJob } from "../../backup/snapshot-job.ts";

/** 회차 한 항목의 상태 요약(GET /backup/status rounds 원소). */
interface BackupRoundSummary {
  /** 회차 폴더 이름(전체 경로가 아니라 basename — 디스크 경로 비노출). */
  dir: string;
  timestamp: string;
  /** 회차 파일 개수(manifest.files 길이). */
  files: number;
  /** 그 시점 자산 개수(manifest.assets 길이). */
  assets: number;
  /** 회차 파일 바이트 합(manifest.files 각 bytes 합산). */
  bytes: number;
  /** 2판 manifest 에 일꾼 검증 기록과 파일마다 sha256 이 있는 회차인가(isVerifiedManifest). */
  verified: boolean;
  /** 상해서 이 회차 사본에서 뺀 첨부 개수(manifest.corruptAssets 길이, 칸이 없거나 모양이 틀리면 0). */
  corruptAssets: number;
}

/**
 * 최신 검증 회차에서 상해 빠진 첨부 경고(판정 R113 Jx5-2). 이름은 첨부 파일 이름(`{sha256}.{ext}`)만, 문장은
 * corrupt-assets.ts corruptAssetsReason 이 짓는다. 빠진 첨부가 없으면 응답의 이 칸은 null.
 */
interface CorruptAssetsWarning {
  round: string;
  count: number;
  names: string[];
  message: string;
}

/** 최신 검증 회차의 빠진 첨부 경고. 그 회차에 빠진 첨부가 없거나 검증 회차가 없으면 null. */
function corruptAssetsWarning(latest: { dir: string; manifest: BackupManifest } | undefined): CorruptAssetsWarning | null {
  if (latest === undefined) return null;
  const names = corruptAssetsOf(latest.manifest);
  if (names.length === 0) return null;
  return { round: basename(latest.dir), count: names.length, names, message: corruptAssetsReason(names) };
}

/**
 * 백업 상태·다운로드 두 라우트를 app 에 등록한다.
 *
 * deps 객체 자체를 받는다(backup 구조분해 금지 — createMemoryApi 가 나중에 채우는
 * 선택 의존이라 호출 시점 lookup 이라야 한다).
 */
export function registerBackupRoutes(app: Hono, deps: MemoryApiDeps): void {
  // ── GET /backup/status — 회차 목록(디스크) + 마지막 결과(메모리) ────────────
  app.get("/backup/status", (c) => {
    const backup = deps.backup;
    if (backup === undefined) {
      return err(c, 503, "backup 미주입 — 백업 상태를 조회할 수 없다");
    }
    const status = getBackupStatus();
    const rounds: BackupRoundSummary[] = listValidRounds(backup.backupDir).map(
      ({ dir, manifest }) => ({
        dir: basename(dir),
        timestamp: manifest.timestamp,
        files: manifest.files.length,
        assets: manifest.assets.length,
        bytes: manifest.files.reduce((sum, f) => sum + f.bytes, 0),
        verified: isVerifiedManifest(manifest),
        corruptAssets: isCorruptAssetList(manifest.corruptAssets) ? corruptAssetsOf(manifest).length : 0,
      }),
    );
    const latest = listVerifiedRounds(backup.backupDir).at(-1);
    // 건강 기록이 깨져 있으면 처음 상태로 바꾸지 않고 오류 문구를 그대로 보인다(기동·상태 조회는 막지 않음).
    let health: ReturnType<typeof readBackupHealth> | { error: string };
    try {
      health = readBackupHealth(backup.backupDir);
    } catch (e) {
      // 바깥으로 나가는 글이라 오류 원문 대신 알려진 재료로 지은 이유를 싣고, 원문은 서버 로그에 남긴다(설계 0장 원칙 5).
      console.error("[backup] 백업 건강 기록을 읽지 못했다:", e);
      health = { error: publicBackupReason(e).reason };
    }
    // 마지막 성공의 회차 자리는 폴더 이름만 싣는다(디스크 경로 비노출 — rounds·latestVerified 와 같은 규칙).
    const lastResult = status.lastResult === null || status.lastResult.roundDir === undefined
      ? status.lastResult
      : { ...status.lastResult, roundDir: basename(status.lastResult.roundDir) };
    return c.json({
      enabled: backup.enabled,
      minKeepCount: backup.minKeepCount,
      lastResult,
      nextRunAt: status.nextRunAt,
      health,
      healthWriteError: status.healthWriteError,
      latestVerified:
        latest === undefined
          ? null
          : { round: basename(latest.dir), at: new Date(latest.manifest.epochMs).toISOString() },
      corruptAssets: corruptAssetsWarning(latest),
      appVersion: backup.appVersion,
      schemaVersion: backup.schemaVersion,
      rounds,
    });
  });

  // ── GET /backup/download — 즉석 스냅샷 zip(비밀값·자산·토큰 미포함) ──────────
  app.get("/backup/download", async (c) => {
    const backup = deps.backup;
    if (backup === undefined) {
      return err(c, 503, "backup 미주입 — 스냅샷을 만들 수 없다");
    }
    // 파일 DB 전용 — :memory: 는 스냅샷을 만들 수 없어 정직 거부(silent skip 금지).
    if (backup.dbPath === ":memory:" || backup.dbPath === "") {
      return err(c, 400, "백업 다운로드는 파일 DB 전용이다 — 지금 서버는 파일 DB 를 쓰지 않는다");
    }

    // 스냅샷·검증·ZIP 은 일꾼이 `<backupDir>/download-tmp/<임의>/` 안에서 만든다(본 연결을 막지 않음).
    // 요청이 끊기면 그 중단 신호가 일꾼까지 가서 일을 멈춘다. 실패 어느 지점에서든(임시 폴더 만들기 포함) 임시 폴더를
    // 지우고 오류로 답한다 — 부분 zip 은 회신하지 않는다.
    let workDir: string | null = null;
    let handedOff = false;
    try {
      // 절대 경로로 바꿔 쓴다: Bun 1.3.6 / Windows 는 `..` 가 든 상대 경로의 recursive mkdir 에서 EEXIST 를 던진다.
      const tempRoot = resolve(backup.backupDir, DOWNLOAD_TEMP_DIR);
      mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
      workDir = mkdtempSync(join(tempRoot, "dl-"));
      const settingsJson = new TextDecoder().decode(
        sanitizeDownloadSettings(readFileSync(backup.settingsFilePath)),
      );
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const manifest = {
        format: DOWNLOAD_BACKUP_FORMAT,
        timestamp: stamp,
        appVersion: backup.appVersion,
        schemaVersion: backup.schemaVersion,
        contents: DOWNLOAD_BACKUP_CONTENTS,
        excludes: ["assets", "secrets", "tokens"],
      };
      const result = await runSnapshotJob(
        {
          kind: "download-zip",
          sourceDbPath: backup.dbPath,
          workDir,
          settingsJson,
          manifestJson: JSON.stringify(manifest, null, 2),
          expectedSchemaVersion: backup.schemaVersion,
        },
        SNAPSHOT_JOB_TIMEOUT_MS,
        c.req.raw.signal,
      );
      if (result.kind !== "download-zip") {
        throw new Error(`스냅샷 일꾼이 내려받기 ZIP 이 아닌 결과(${result.kind})를 돌려줬다`);
      }

      // ZIP 파일을 조각 단위로 흘려 보내고, 다 보냈거나 받는 쪽이 끊으면 임시 폴더를 지운다.
      const body = streamThenRemove(result.zipPath, workDir);
      handedOff = true;
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Length": String(result.bytes),
          "Content-Disposition": `attachment; filename="bara-backup-${stamp}.zip"`,
          "Cache-Control": "no-store",
        },
      });
    } catch (e) {
      if (e instanceof SnapshotJobAborted) {
        // 받는 쪽이 이미 끊었다 — 이 응답은 아무도 받지 않지만 서버 기록에는 이유가 남는다.
        console.error("[backup] 내려받기 요청이 끊겨 스냅샷을 멈췄다:", e);
        return err(c, 503, "내려받기 요청이 끊겨 스냅샷을 멈췄다");
      }
      // 바깥으로 나가는 글이라 오류 원문·절대 경로 대신 알려진 재료로 지은 이유를 싣고, 원문은 서버 로그에 남긴다(설계 0장 원칙 5).
      console.error("[backup] 스냅샷 다운로드 실패:", e);
      const { reason, stage } = publicBackupReason(e);
      const stageText = e instanceof SnapshotJobError ? ` [단계 ${stage}]` : "";
      return err(c, 500, `스냅샷 다운로드 실패${stageText}: ${reason}`);
    } finally {
      // 흘려 보내기로 넘기지 못한 경우(실패·중단)에만 여기서 지운다. 넘겼으면 흐름이 끝날 때 지운다.
      if (!handedOff && workDir !== null) removeWorkDir(workDir);
    }
  });
}

/**
 * 내려받기 임시 폴더를 지운다. 지우기에 실패하면 서버 기록에 남긴다 — 이미 정해진 응답(오류 응답이나
 * 나가는 중인 ZIP)을 이 실패로 덮어쓰지 않기 위해서다. 남은 폴더는 다음 시작 때 `cleanupDownloadTemp` 가 지운다.
 */
function removeWorkDir(workDir: string): void {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch (e) {
    console.error(
      `[backup] 내려받기 임시 폴더 삭제 실패(${workDir}) — 다음 시작 때 cleanupDownloadTemp 가 지운다: ${(e as Error).message}`,
    );
  }
}

/**
 * `zipPath` 를 조각 단위로 읽는 응답 본문. 끝까지 보냈거나(마지막 조각 뒤) 받는 쪽이 끊으면
 * (cancel) `workDir` 를 지운다.
 */
function streamThenRemove(zipPath: string, workDir: string): ReadableStream<Uint8Array> {
  const reader = Bun.file(zipPath).stream().getReader();
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    removeWorkDir(workDir);
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          reader.releaseLock();
          controller.close();
          remove();
          return;
        }
        controller.enqueue(value);
      } catch (e) {
        controller.error(e);
        remove();
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
      remove();
    },
  });
}
