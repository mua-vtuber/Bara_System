/**
 * snapshot-job.ts — 본 서버 쪽에서 스냅샷 일꾼을 띄우고 기다리는 부품(단계 G 설계 2.1~2.3).
 *
 * 서버 백업은 예전에 `VACUUM INTO` 를 본 DB 연결에서 동기로 돌려 그동안 다른 요청이 멈췄다.
 * 이제 스냅샷·검증·해시(또는 내려받기 ZIP)는 따로 도는 일꾼(snapshot-worker.ts)이 자기 연결로
 * 하고, 이 함수는 결과를 기다리면서 세 가지 멈춤을 구분해 돌려준다.
 *   - 중단 신호(`signal`) → 일꾼을 끝내고 만들던 파일을 지운 뒤 `SnapshotJobAborted`(실패 아님)
 *   - 시간 한도(`timeoutMs`) 넘김 → 일꾼을 끝내고 파일을 지운 뒤 `SnapshotJobError("timeout")`
 *   - 일꾼이 죽음 → `SnapshotJobError("worker")`, 일꾼 안의 실패는 그 단계 이름 그대로
 * 본 줄기에서 다시 `VACUUM INTO` 를 하는 대체 경로는 두지 않는다 — 일꾼이 못 하면 실패로 끝난다.
 *
 * 일꾼 파일 이름에 `.test.`·`test-setup` 을 넣지 않는다. 펫 런타임 묶음은 서버 `src/**\/*.ts` 를
 * 시험 파일만 빼고 원본 그대로 담기 때문이다(apps/pet/scripts/release-bundle.ts).
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SnapshotJobAborted, SnapshotJobError, type SnapshotStage, type SnapshotVerification } from "./backup-verify.ts";

export type SnapshotJobRequest =
  | { kind: "round"; sourceDbPath: string; destPath: string; expectedSchemaVersion: number }
  | {
      kind: "download-zip";
      sourceDbPath: string;
      workDir: string;
      settingsJson: string;
      manifestJson: string;
      expectedSchemaVersion: number;
    };

export interface RoundSnapshotResult {
  kind: "round";
  bytes: number;
  sha256: string;
  vacuumMs: number;
  verifyMs: number;
  verification: SnapshotVerification;
}

export interface DownloadZipResult {
  kind: "download-zip";
  zipPath: string;
  bytes: number;
}

/** 일꾼이 돌려주는 메시지 모양. */
export type SnapshotWorkerReply =
  | { ok: true; result: RoundSnapshotResult | DownloadZipResult }
  | {
      ok: false;
      stage: SnapshotStage;
      /** 서버 로그용 원문(경로 포함). */
      message: string;
      /** 바깥용 재료(public-reason.ts) — 오류 객체는 일꾼 경계를 넘지 못해 칸으로 나눠 보낸다. */
      publicMessage: string;
      code: string | undefined;
      fileName: string | undefined;
    };

/** 내려받기 ZIP 일이 `workDir` 안에 만드는 두 파일. 일꾼과 실패 정리가 같은 이름을 쓴다. */
export function downloadWorkFiles(workDir: string): { snapshotPath: string; zipPath: string } {
  return { snapshotPath: join(workDir, "snapshot.sqlite"), zipPath: join(workDir, "bara-download.zip") };
}

/** 이 일이 만들 수 있는 파일 목록 — 중단·실패 때 지운다. `VACUUM INTO` 가 쓰는 저널 파일도 포함. */
function producedFiles(req: SnapshotJobRequest): string[] {
  if (req.kind === "round") return [req.destPath, `${req.destPath}-journal`];
  const { snapshotPath, zipPath } = downloadWorkFiles(req.workDir);
  return [snapshotPath, `${snapshotPath}-journal`, zipPath];
}

/** 만들던 파일을 지운다. 지우기에 실패하면 무엇이 남았는지 적은 글을 돌려준다(없으면 빈 글). */
function removeProduced(req: SnapshotJobRequest): string {
  const failures: string[] = [];
  for (const path of producedFiles(req)) {
    try {
      rmSync(path, { force: true });
    } catch (e) {
      failures.push(`${path}: ${(e as Error).message}`);
    }
  }
  return failures.length === 0 ? "" : ` (만들던 파일 삭제 실패: ${failures.join("; ")})`;
}

/** 만들던 파일을 지우지 못했을 때 바깥용 문장 뒤에 붙는 고정 글(경로는 서버 로그용 원문에만). */
const PRODUCED_CLEANUP_FAILED_NOTE = " (만들던 파일 삭제 실패)";

type Settled =
  | { type: "reply"; reply: SnapshotWorkerReply }
  | { type: "worker-error"; message: string }
  | { type: "timeout" }
  | { type: "aborted" };

/**
 * 스냅샷 일 하나를 일꾼에서 돌린다. `signal` 은 필수다 — 서버 종료나 요청 끊김을 일꾼까지
 * 전하는 줄을 빠뜨리면 조용히 끝까지 돌기 때문이다(판정 R46).
 */
export async function runSnapshotJob(
  req: SnapshotJobRequest,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<RoundSnapshotResult | DownloadZipResult> {
  if (signal.aborted) throw new SnapshotJobAborted();
  if (req.kind === "round" && existsSync(req.destPath)) {
    // VACUUM INTO 는 이미 있는 파일에 쓰지 않는다. 남의 파일을 실패 정리가 지우지 않게 여기서 멈춘다.
    throw new SnapshotJobError("vacuum", `스냅샷 대상 파일이 이미 있다: ${req.destPath}`, {
      publicMessage: "스냅샷 대상 파일이 이미 있다", path: req.destPath,
    });
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL("./snapshot-worker.ts", import.meta.url).href);
  } catch (e) {
    throw new SnapshotJobError("worker", `스냅샷 일꾼(snapshot-worker.ts)을 띄울 수 없다: ${(e as Error).message}`, {
      publicMessage: "스냅샷 일꾼(snapshot-worker.ts)을 띄울 수 없다", cause: e,
    });
  }
  const closed = new Promise<void>((resolve) => {
    worker.addEventListener("close", () => resolve(), { once: true });
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const settled = await new Promise<Settled>((resolve) => {
    let done = false;
    const finish = (s: Settled) => {
      if (done) return;
      done = true;
      resolve(s);
    };
    worker.addEventListener("message", (ev: MessageEvent) => finish({ type: "reply", reply: ev.data as SnapshotWorkerReply }));
    worker.addEventListener("error", (ev: Event) => {
      const message = (ev as ErrorEvent).message || "일꾼 오류(메시지 없음)";
      finish({ type: "worker-error", message });
    });
    void closed.then(() => finish({ type: "worker-error", message: "일꾼이 결과 없이 끝났다" }));
    timer = setTimeout(() => finish({ type: "timeout" }), timeoutMs);
    onAbort = () => finish({ type: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
    worker.postMessage(req);
  });

  clearTimeout(timer);
  if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  // 결과를 받았든 아니든 일꾼을 끝내고, 일꾼이 쥔 파일 손잡이가 풀린 뒤에 파일을 다룬다.
  worker.terminate();
  await closed;

  if (settled.type === "reply" && settled.reply.ok) return settled.reply.result;

  const note = removeProduced(req);
  const publicNote = note === "" ? "" : PRODUCED_CLEANUP_FAILED_NOTE;
  switch (settled.type) {
    case "aborted":
      throw new SnapshotJobAborted(`스냅샷 일이 중단 신호로 멈췄다${note}`);
    case "timeout": {
      const text = `스냅샷 일이 ${timeoutMs}ms 안에 끝나지 않아 일꾼을 멈췄다`;
      throw new SnapshotJobError("timeout", `${text}${note}`, { publicMessage: `${text}${publicNote}` });
    }
    case "worker-error":
      throw new SnapshotJobError("worker", `스냅샷 일꾼이 죽었다: ${settled.message}${note}`, {
        publicMessage: `스냅샷 일꾼이 죽었다${publicNote}`,
      });
    case "reply": {
      const reply = settled.reply as Extract<SnapshotWorkerReply, { ok: false }>;
      throw new SnapshotJobError(reply.stage, `${reply.message}${note}`, {
        publicMessage: `${reply.publicMessage}${publicNote}`,
        ...(reply.code === undefined ? {} : { code: reply.code }),
        ...(reply.fileName === undefined ? {} : { path: reply.fileName }),
      });
    }
  }
}
