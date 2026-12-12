/**
 * snapshot-worker.ts — 스냅샷 일꾼 입구(단계 G 설계 2.1·2.3). snapshot-job.ts 가
 * `new Worker(new URL("./snapshot-worker.ts", import.meta.url))` 로 띄운다.
 *
 * 본 서버 연결을 쓰지 않고 자기 연결로 원본 DB 를 읽기 전용으로 연다. 순서:
 *   비교 표 행 수(전) → `VACUUM INTO` → 비교 표 행 수(후) → 스냅샷 검증(backup-verify.ts)
 *   → 회차면 sha256, 내려받기면 ZIP 파일.
 * 비교 표가 전·후 범위를 벗어나면 스냅샷을 지우고 `SNAPSHOT_COUNT_RETRY` 번 다시 뜬다.
 *
 * 실패는 단계 이름과 함께 돌려보낸다. 일꾼은 결과 메시지 하나를 보내고, 끝내는 것은 띄운 쪽이 한다.
 * 이 파일 이름에 `.test.`·`test-setup` 을 넣지 않는다(펫 런타임 묶음에서 빠진다).
 */
import { Database } from "bun:sqlite";
import { closeSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { Zip, ZipDeflate, strToU8 } from "fflate";
import * as sqliteVec from "sqlite-vec";
import { BACKUP_COMPARED_TABLES, SNAPSHOT_BUSY_TIMEOUT_MS, SNAPSHOT_COUNT_RETRY } from "./backup-constants.ts";
import { MANIFEST_NAME } from "./backup-manifest.ts";
import {
  SnapshotJobError,
  countTables,
  retryOnCountMismatch,
  sha256OfFile,
  verifySnapshotFile,
  type SnapshotVerification,
} from "./backup-verify.ts";
import { DOWNLOAD_BACKUP_CONTENTS } from "./download-backup.ts";
import {
  downloadWorkFiles,
  type DownloadZipResult,
  type RoundSnapshotResult,
  type SnapshotJobRequest,
  type SnapshotWorkerReply,
} from "./snapshot-job.ts";

/** 내려받기 ZIP 안의 이름 — `bara-download-v1` 모양 그대로(DB, 설정, manifest). */
const [ZIP_DB_MEMBER, ZIP_SETTINGS_MEMBER] = DOWNLOAD_BACKUP_CONTENTS;
const ZIP_MANIFEST_MEMBER = MANIFEST_NAME;
/** ZIP 에 담을 때 스냅샷을 읽는 조각 크기(1 MiB). DB 를 메모리에 통째로 올리지 않기 위한 단위. */
const ZIP_READ_CHUNK_BYTES = 1024 * 1024;

interface WorkerScope {
  onmessage: ((ev: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
}
const scope = globalThis as unknown as WorkerScope;

/** 원본 DB 를 읽기 전용으로 열고 busy_timeout·sqlite-vec 를 건다(vec_nodes 행 수를 세려면 필요). */
function openSource(path: string): Database {
  try {
    const db = new Database(path, { readonly: true });
    db.run(`PRAGMA busy_timeout = ${SNAPSHOT_BUSY_TIMEOUT_MS}`);
    sqliteVec.load(db);
    return db;
  } catch (e) {
    throw new SnapshotJobError("count", `원본 DB 를 읽기 전용으로 열 수 없다(${path}): ${(e as Error).message}`, {
      publicMessage: "원본 DB 를 읽기 전용으로 열 수 없다", path, cause: e,
    });
  }
}

function countCompared(db: Database, path: string): Record<string, number> {
  try {
    return countTables(db, BACKUP_COMPARED_TABLES);
  } catch (e) {
    throw new SnapshotJobError("count", `원본 비교 표 행 수 세기 실패(${path}): ${(e as Error).message}`, {
      publicMessage: "원본 비교 표 행 수 세기 실패", path, cause: e,
    });
  }
}

interface VerifiedSnapshot {
  verification: SnapshotVerification;
  vacuumMs: number;
  verifyMs: number;
}

/** 스냅샷을 뜨고 검증한다. 범위 밖이면 지우고 다시 뜬다. 통과한 스냅샷이 `destPath` 에 남는다. */
function snapshotAndVerify(sourceDbPath: string, destPath: string, expectedSchemaVersion: number): VerifiedSnapshot {
  const source = openSource(sourceDbPath);
  try {
    return retryOnCountMismatch(
      SNAPSHOT_COUNT_RETRY,
      () => {
        const before = countCompared(source, sourceDbPath);
        const vacuumStarted = performance.now();
        try {
          // 파라미터 바인딩 지원이 SQLite 버전마다 달라 따옴표를 두 번 적는 방식으로 조립한다(backup-runner.ts 와 같음).
          source.run(`VACUUM INTO '${destPath.replaceAll("'", "''")}'`);
        } catch (e) {
          throw new SnapshotJobError("vacuum", `VACUUM INTO 실패(${destPath}): ${(e as Error).message}`, {
            publicMessage: "VACUUM INTO 실패", path: destPath, cause: e,
          });
        }
        const vacuumMs = performance.now() - vacuumStarted;
        const after = countCompared(source, sourceDbPath);

        const bracket: Record<string, { before: number; after: number }> = {};
        for (const table of BACKUP_COMPARED_TABLES) {
          bracket[table] = { before: before[table]!, after: after[table]! };
        }
        const verifyStarted = performance.now();
        const verification = verifySnapshotFile(destPath, expectedSchemaVersion, bracket);
        return { verification, vacuumMs, verifyMs: performance.now() - verifyStarted };
      },
      () => rmSync(destPath, { force: true }),
    );
  } finally {
    source.close();
  }
}

async function runRound(req: Extract<SnapshotJobRequest, { kind: "round" }>): Promise<RoundSnapshotResult> {
  const { verification, vacuumMs, verifyMs } = snapshotAndVerify(req.sourceDbPath, req.destPath, req.expectedSchemaVersion);
  let sha256: string;
  try {
    sha256 = await sha256OfFile(req.destPath);
  } catch (e) {
    throw new SnapshotJobError("hash", `스냅샷 sha256 계산 실패(${req.destPath}): ${(e as Error).message}`, {
      publicMessage: "스냅샷 sha256 계산 실패", path: req.destPath, cause: e,
    });
  }
  return { kind: "round", bytes: statSync(req.destPath).size, sha256, vacuumMs, verifyMs, verification };
}

/** 스냅샷 파일과 두 JSON 을 ZIP 파일로 묶는다. DB 는 조각 단위로 읽어 메모리에 통째로 올리지 않는다. */
async function writeDownloadZip(snapshotPath: string, zipPath: string, settingsJson: string, manifestJson: string): Promise<void> {
  const sink = Bun.file(zipPath).writer();
  let zipFailure: Error | null = null;
  const finished = new Promise<void>((resolve, reject) => {
    const zip = new Zip((err, data, final) => {
      if (err) {
        zipFailure = err;
        reject(err);
        return;
      }
      sink.write(data);
      if (final) resolve();
    });
    void (async () => {
      const dbEntry = new ZipDeflate(ZIP_DB_MEMBER);
      zip.add(dbEntry);
      // node:fs 로 직접 열고 닫는다 — Bun.file().stream() 은 다 읽은 뒤에도 Windows 에서 파일 손잡이를
      // 바로 놓지 않아 뒤의 스냅샷 삭제가 EBUSY 로 실패했다(Bun 1.3.6 실측).
      const fd = openSync(snapshotPath, "r");
      try {
        const buf = new Uint8Array(ZIP_READ_CHUNK_BYTES);
        for (;;) {
          if (zipFailure !== null) return;
          const n = readSync(fd, buf, 0, buf.length, null);
          if (n === 0) break;
          dbEntry.push(buf.slice(0, n), false);
        }
      } finally {
        closeSync(fd);
      }
      dbEntry.push(new Uint8Array(0), true);
      const settingsEntry = new ZipDeflate(ZIP_SETTINGS_MEMBER);
      zip.add(settingsEntry);
      settingsEntry.push(strToU8(settingsJson), true);
      const manifestEntry = new ZipDeflate(ZIP_MANIFEST_MEMBER);
      zip.add(manifestEntry);
      manifestEntry.push(strToU8(manifestJson), true);
      zip.end();
    })().catch(reject);
  });
  try {
    await finished;
  } finally {
    await sink.end();
  }
}

async function runDownloadZip(req: Extract<SnapshotJobRequest, { kind: "download-zip" }>): Promise<DownloadZipResult> {
  const { snapshotPath, zipPath } = downloadWorkFiles(req.workDir);
  snapshotAndVerify(req.sourceDbPath, snapshotPath, req.expectedSchemaVersion);
  try {
    await writeDownloadZip(snapshotPath, zipPath, req.settingsJson, req.manifestJson);
  } catch (e) {
    throw new SnapshotJobError("zip", `내려받기 ZIP 만들기 실패(${zipPath}): ${(e as Error).message}`, {
      publicMessage: "내려받기 ZIP 만들기 실패", path: zipPath, cause: e,
    });
  }
  // ZIP 에 담았으니 스냅샷 원본은 바로 지워 임시 폴더가 DB 크기의 두 배를 차지하지 않게 한다.
  rmSync(snapshotPath, { force: true });
  return { kind: "download-zip", zipPath, bytes: statSync(zipPath).size };
}

scope.onmessage = (ev: MessageEvent) => {
  const req = ev.data as SnapshotJobRequest;
  const work = req.kind === "round" ? runRound(req) : runDownloadZip(req);
  work.then(
    (result) => scope.postMessage({ ok: true, result } satisfies SnapshotWorkerReply),
    (e: unknown) => {
      // 오류 객체는 일꾼 경계를 넘지 못하므로(원인 사슬이 끊김) 바깥용 재료(문장·코드·파일 이름)를 여기서 지어 보낸다.
      const err =
        e instanceof SnapshotJobError
          ? e
          : new SnapshotJobError("worker", `일꾼 안의 예상 밖 오류: ${(e as Error)?.message ?? String(e)}`, {
              publicMessage: "스냅샷 일꾼 안의 예상 밖 오류", cause: e,
            });
      const reply: SnapshotWorkerReply = {
        ok: false, stage: err.stage, message: err.message,
        publicMessage: err.publicMessage, code: err.code, fileName: err.fileName,
      };
      scope.postMessage(reply);
    },
  );
};
