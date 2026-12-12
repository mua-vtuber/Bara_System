/**
 * server-internal/graceful-exit.ts — 정상 종료 절차 실행기
 *
 * SIGINT·SIGTERM(종료 코드 0)과 대시보드 재시작 요청(RESTART_EXIT_CODE)이 같은 종료 절차를 쓴다.
 * 종료 절차(stop)는 호출부가 넘기고, 프로세스 종료(exit)도 주입받아 테스트가 실제로 끝나지 않고
 * 종료 코드만 확인할 수 있다. 두 번째 호출은 무시한다(종료 절차는 한 번만).
 *
 * 서버 종료 순서(createServerStop, G1d)도 여기 둔다 — index.ts 의 stop 이 이 순서를 그대로 쓰고,
 * 시험이 실제 Bun.serve 로 같은 순서를 확인한다.
 */

import type { ShutdownGate } from "./shutdown-gate.ts";

export interface GracefulExitDeps {
  /** 스케줄러·크론·서버·DB 를 멈추는 절차. */
  stop: () => Promise<void>;
  /** 프로세스 종료. 운영은 process.exit. */
  exit: (code: number) => void;
  log: (message: string) => void;
  error: (message: string, cause: unknown) => void;
}

/** 종료 코드 failure 는 종료 절차 자체가 실패했을 때 쓴다 — 실패를 삼키지 않고 원인을 남긴 채 0 이 아닌 코드로 끝난다. */
export const SHUTDOWN_FAILED_EXIT_CODE = 1;

/** 종료 때 진행 중 요청이 끝나길 기다리는 최대 시간(ms). 넘으면 남은 수를 기록하고 강제 종료로 넘어간다(설계 Q5). */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 5000;

/** server.stop(true) 가 끝나길 기다리는 최대 시간(ms). 넘으면 기록하고 DB 닫기로 넘어간다(설계 Q5). */
export const SHUTDOWN_FORCE_STOP_TIMEOUT_MS = 2000;

/** Bun 이 세는 처리 중 요청 수(server.pendingRequests)를 다시 보는 간격(ms). */
export const SHUTDOWN_PENDING_POLL_MS = 10;

/** 서버 종료 순서(createServerStop)가 쓰는 의존. 운영은 index.ts 가 실제 객체를 넘긴다. */
export interface ServerStopDeps {
  /** 종료 중 표시·진행 중 요청 수·끝나지 않는 스트림 닫기(shutdown-gate.ts). */
  gate: Pick<ShutdownGate, "beginShutdown" | "inFlight" | "waitForIdle" | "closeStandingStreams">;
  /**
   * 이벤트 버스의 알림 구독을 모두 닫고 닫힘 표시를 남긴다(event-bus.ts). 닫은 수를 돌려준다. 게이트가 스트림을
   * 먼저 닫은 뒤 부르므로, 보통은 아직 답을 돌려주기 전이던 구독만 남아 있다.
   */
  closeEventStreams: () => number;
  /** 스케줄러·cron 을 멈추고 진행 중 백업 회차를 중단시킨다(기존 순서 그대로). */
  stopBackgroundWork: () => Promise<void>;
  /**
   * Bun.serve 서버. stop(true) 만 부른다 — stop(false) 는 열린 연결이 있으면 끝나지 않는다(설계 1장 실험).
   * pendingRequests 는 Bun 이 아직 응답을 마무리하지 않은 요청 수다. 미들웨어가 세지 않는 알림 스트림도
   * 여기에는 들어간다.
   */
  server: { stop(closeActiveConnections: boolean): Promise<void>; readonly pendingRequests: number };
  /** DB 를 닫는다. 서버가 멈춘 뒤 마지막에 부른다. */
  closeDatabase: () => void;
  drainTimeoutMs: number;
  forceStopTimeoutMs: number;
  log: (message: string) => void;
  warn: (message: string) => void;
}

/**
 * 서버 종료 순서(단계 G 설계 5.3).
 *   1. 종료 중 표시 — 그 뒤 요청은 503.
 *   2. 끝나지 않는 스트림(GET 에 SSE 로 답한 연결 — 알림 스트림, MCP 알림 대기)을 서버 쪽에서 먼저 닫는다.
 *      게이트가 연 스트림을 닫고, 이벤트 버스가 아직 답을 돌려주기 전이던 구독을 닫는다.
 *   3. 스케줄러·cron 멈춤, 백업 회차 중단.
 *   4. 진행 중 요청이 0 이 되길 drainTimeoutMs 까지 기다린다(넘으면 남은 수 기록). 같은 시간 안에서
 *      Bun 자신이 세는 처리 중 요청(server.pendingRequests)도 0 이 되길 기다린다 — 미들웨어의 셈이
 *      0 이 된 직후에도 Bun 은 응답 마무리(닫은 SSE 의 끝 전송 포함)를 하고 있고, Windows 의 Bun 은
 *      그때 부른 stop(true) 가 끝나지 않는다(G1d 첫 단계 실험).
 *   5. server.stop(true) 하나만, forceStopTimeoutMs 상한과 함께 기다린다(넘으면 기록).
 *   6. DB 닫기.
 */
export function createServerStop(deps: ServerStopDeps): () => Promise<void> {
  return async () => {
    deps.gate.beginShutdown();
    const closedStreams = deps.gate.closeStandingStreams();
    const closedSubscriptions = deps.closeEventStreams();
    deps.log(
      `[memory-api] 종료: 새 요청은 503 으로 돌려보내고, 열린 끝나지 않는 스트림(SSE) ${closedStreams}개를 닫았다(아직 답 전이던 알림 구독 ${closedSubscriptions}개 닫음)`,
    );
    await deps.stopBackgroundWork();
    const drainDeadline = Date.now() + deps.drainTimeoutMs;
    const drain = await deps.gate.waitForIdle(deps.drainTimeoutMs);
    if (drain === "timeout") {
      deps.warn(
        `[memory-api] 종료: 진행 중 요청 ${deps.gate.inFlight()}개가 ${deps.drainTimeoutMs}ms 안에 끝나지 않아 연결을 강제로 끊는다`,
      );
    } else if ((await waitForServerIdle(deps.server, drainDeadline)) === "timeout") {
      deps.warn(
        `[memory-api] 종료: 미들웨어가 세지 않는 연결 중 Bun 이 아직 마무리하지 않은 요청 ${deps.server.pendingRequests}개(닫은 알림 스트림의 끝 전송, 종료 직전 게이트를 지나 아직 구독 전이던 알림 스트림 등)가 ${deps.drainTimeoutMs}ms 안에 끝나지 않아 연결을 강제로 끊는다`,
      );
    }
    const stopped = await waitWithin(deps.server.stop(true), deps.forceStopTimeoutMs);
    if (stopped === "timeout") {
      deps.warn(
        `[memory-api] 종료: server.stop(true) 가 ${deps.forceStopTimeoutMs}ms 안에 끝나지 않았다 — 기다리지 않고 DB 를 닫는다`,
      );
    }
    deps.closeDatabase();
  };
}

/** server.pendingRequests 가 0 이 되면 "idle", deadlineMs(시각)까지 안 되면 "timeout". */
async function waitForServerIdle(server: { readonly pendingRequests: number }, deadlineMs: number): Promise<"idle" | "timeout"> {
  while (server.pendingRequests > 0) {
    if (Date.now() >= deadlineMs) return "timeout";
    await Bun.sleep(SHUTDOWN_PENDING_POLL_MS);
  }
  return "idle";
}

/** promise 가 timeoutMs 안에 끝나면 "done", 아니면 "timeout". promise 의 실패는 그대로 던진다. */
async function waitWithin(promise: Promise<void>, timeoutMs: number): Promise<"done" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    return await Promise.race([promise.then(() => "done" as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createGracefulExit(deps: GracefulExitDeps): (reason: string, exitCode: number) => Promise<void> {
  let stopping = false;
  return async (reason, exitCode) => {
    if (stopping) return;
    stopping = true;
    deps.log(`[memory-api] received ${reason}, shutting down...`);
    try {
      await deps.stop();
    } catch (cause) {
      deps.error(`[memory-api] 종료 절차 실패 (${reason}) — 종료 코드 ${SHUTDOWN_FAILED_EXIT_CODE} 로 끝낸다`, cause);
      deps.exit(SHUTDOWN_FAILED_EXIT_CODE);
      return;
    }
    deps.exit(exitCode);
  };
}
