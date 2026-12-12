/**
 * server-internal/shutdown-gate.ts — 종료 중 표시와 진행 중 요청 세기(단계 G 설계 5장, G1d)
 *
 * 바깥 앱(outerApp) 맨 앞에 얹는 미들웨어 하나가 두 가지를 한다.
 *   1. 종료가 시작되면(beginShutdown) 그 뒤 들어오는 요청은 처리 함수에 닿기 전에
 *      503 `{ code: "SERVER_SHUTTING_DOWN" }` 으로 돌려보낸다. 이미 열린 keep-alive 연결로
 *      들어온 새 요청도 같다 — Bun 의 stop(false) 는 이런 요청을 계속 처리하므로 쓰지 않는다.
 *      예외 하나: 알림 스트림 경로(GET eventStreamPath)에는 503 대신 "retry 값만 담고 바로 끝나는
 *      200 SSE" 를 준다. 브라우저 EventSource 는 200 이 아닌 응답을 받으면 다시 붙지 않고 멈추기
 *      때문이다(대시보드 그래프의 실시간 갱신이 새로 고침 전까지 멈춤). 끝난 200 스트림은 retry
 *      간격 뒤 다시 붙고, 서버가 완전히 꺼진 뒤의 연결 거절에도 계속 다시 붙는다. 봇의 SSE 소비자는
 *      스트림이 끝나면 다시 연결하므로 같은 응답으로 문제없다. 이 응답에는 이벤트가 하나도 없다.
 *   2. 진행 중 요청을 직접 센다. 들어올 때 +1, 응답 본문 흐름이 끝났거나(Bun 이 마지막 조각을
 *      가져감) 받는 쪽이 끊어 흐름이 취소된 때 -1. Hono 의 `await next()` 는 처리 함수가 응답
 *      객체를 돌려준 때 끝나므로(G1d 첫 단계 실험) 본문 흐름을 감싸 끝·취소를 본다.
 *      HEAD 요청은 Hono 가 본문을 버리므로 처리 함수가 끝난 때 뺀다(감싼 흐름이 읽히지 않는다).
 *   3. 스스로 끝나지 않는 스트림은 세지 않고, 종료 때 닫는다. 경로 이름이 아니라 응답 성질로 가린다:
 *      GET 요청에 `text/event-stream` 으로 답한 응답 = 구독 연결(대시보드·봇의 알림 스트림, MCP 의
 *      GET /mcp 알림 대기 연결). 처리 함수가 답을 돌려준 때 셈에서 빼고, 열린 목록에 넣어 두었다가
 *      closeStandingStreams 가 닫는다(종료 순서의 "SSE 먼저 닫기"). 닫은 뒤에 생긴 것은 바로 닫는다.
 *      POST 에 `text/event-stream` 으로 답한 응답(MCP 도구 호출)은 요청 하나의 답이라 끝날 때까지 센다 —
 *      종류만으로 가리면 AI 의 저장·검색 요청이 셈에서 빠진다.
 *
 * 한계(G1d 첫 단계 실험, Bun 1.3.6 Windows·1.3.14 Linux): Bun 은 응답 본문 흐름을 받는 쪽
 * 속도와 상관없이 자기 버퍼로 다 읽어 간다. 그래서 "흐름 끝"은 "받는 쪽이 다 받음"이 아니라
 * "Bun 이 다 가져감"이다. Linux 에서는 그 뒤 stop(true) 가 아직 못 보낸 바이트를 버린다.
 * 천천히 만들어지는 흐름(조각을 기다려 만드는 응답)은 다 만들어질 때까지 세지만, 이미 메모리에
 * 있는 큰 본문을 느린 받는 쪽이 받는 중이면 종료가 그 전송을 자를 수 있다(대시보드 ZIP 내려받기,
 * G2a 서버 밖 사본 — 받는 쪽이 해시 확인·재시도로 지켜야 한다).
 */

import type { MiddlewareHandler } from "hono";

/** 종료 중 503 응답의 code. 클라이언트가 "서버가 곧 꺼진다"를 다른 503 과 구별하는 값. */
export const SERVER_SHUTTING_DOWN_CODE = "SERVER_SHUTTING_DOWN";

/** 종료 중 503 응답의 사람이 읽는 설명. */
export const SERVER_SHUTTING_DOWN_MESSAGE = "기억 서버가 종료하는 중이라 새 요청을 받지 않아요. 서버가 다시 켜진 뒤 다시 보내 주세요.";

/**
 * 종료 중 알림 스트림 요청에 주는 다시 붙기 간격(ms, SSE `retry:` 값). 브라우저 EventSource 의
 * 기본 간격(Chrome 약 3초)과 같은 크기 — 종료·재시작 동안 짧은 요청만 몇 번 오간다.
 */
export const SHUTDOWN_EVENT_STREAM_RETRY_MS = 3000;

/** 알림 스트림 응답 종류. */
const EVENT_STREAM_CONTENT_TYPE = "text/event-stream";

/** 종료 때 끝나지 않는 스트림을 닫으며 원본 흐름에 넘기는 취소 사유. */
const STANDING_STREAM_CLOSE_REASON = "기억 서버 종료 — 끝나지 않는 스트림을 서버 쪽에서 닫는다";

export interface ShutdownGateOptions {
  /** 알림 스트림(SSE) 경로. 종료 중 이 경로의 GET 에는 503 대신 retry 만 담은 200 으로 답한다. */
  eventStreamPath: string;
}

export interface ShutdownGate {
  /** 바깥 앱 맨 앞에 얹는 미들웨어. */
  middleware: MiddlewareHandler;
  /** 종료 시작. 이 뒤 들어오는 요청은 503(알림 스트림은 retry 만 담은 200). 되돌리지 않는다. */
  beginShutdown(): void;
  /** 지금 진행 중인 요청 수(끝나지 않는 스트림 제외, MCP 도구 호출 포함). */
  inFlight(): number;
  /** 지금 열려 있는 끝나지 않는 스트림 수(GET 에 text/event-stream 으로 답한 연결). */
  standingStreams(): number;
  /**
   * 열린 끝나지 않는 스트림을 모두 서버 쪽에서 닫고 닫은 수를 돌려준다. 이 뒤에 생기는 것은 바로 닫는다.
   * 종료 순서가 부른다(되돌리지 않는다).
   */
  closeStandingStreams(): number;
  /** 진행 중 요청이 0 이 되면 "idle", timeoutMs 안에 0 이 안 되면 "timeout". */
  waitForIdle(timeoutMs: number): Promise<"idle" | "timeout">;
}

/** 경로 끝의 "/" 하나를 떼어 비교한다(바깥 앱이 strict:false 라 "/events/stream/" 도 같은 라우트다). */
function normalizePath(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

export function createShutdownGate(options: ShutdownGateOptions): ShutdownGate {
  const eventStreamPath = normalizePath(options.eventStreamPath);
  let shuttingDown = false;
  let count = 0;
  const idleWaiters = new Set<() => void>();

  const isEventStreamRequest = (method: string, path: string): boolean =>
    method === "GET" && normalizePath(path) === eventStreamPath;

  const notifyIdle = (): void => {
    if (count !== 0) return;
    for (const wake of [...idleWaiters]) wake();
  };

  /** 요청 하나를 셈에서 한 번만 뺀다(끝·취소·오류 중 먼저 온 것). */
  const enter = (): (() => void) => {
    count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      count -= 1;
      notifyIdle();
    };
  };

  /** 열린 끝나지 않는 스트림마다 닫기 함수. 스트림이 끝나거나 끊기면 스스로 빠진다. */
  const standing = new Set<() => void>();
  let standingClosed = false;

  const middleware: MiddlewareHandler = async (c, next) => {
    if (shuttingDown) {
      if (isEventStreamRequest(c.req.method, c.req.path)) {
        return new Response(`retry: ${SHUTDOWN_EVENT_STREAM_RETRY_MS}\n\n`, {
          status: 200,
          headers: { "content-type": EVENT_STREAM_CONTENT_TYPE, "cache-control": "no-cache" },
        });
      }
      return c.json({ code: SERVER_SHUTTING_DOWN_CODE, error: SERVER_SHUTTING_DOWN_MESSAGE }, 503);
    }
    const release = enter();
    try {
      await next();
    } catch (cause) {
      release();
      throw cause;
    }
    const res = c.res;
    if (res.body === null || c.req.method === "HEAD") {
      release();
      return;
    }
    if (isStandingStream(c.req.method, res)) {
      // 구독 연결은 처리 함수가 답을 돌려준 때 셈에서 빼고, 닫을 수 있게 목록에 둔다.
      release();
      const tracked = trackStandingStream(res.body, (close) => standing.delete(close));
      if (standingClosed) {
        tracked.close();
      } else {
        standing.add(tracked.close);
      }
      c.res = new Response(tracked.stream, { status: res.status, statusText: res.statusText, headers: res.headers });
      return;
    }
    c.res = new Response(trackBodyEnd(res.body, release), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };

  return {
    middleware,
    beginShutdown: () => {
      shuttingDown = true;
    },
    inFlight: () => count,
    standingStreams: () => standing.size,
    closeStandingStreams: () => {
      standingClosed = true;
      const closers = [...standing];
      for (const close of closers) close();
      return closers.length;
    },
    waitForIdle: (timeoutMs) => {
      if (count === 0) return Promise.resolve("idle");
      return new Promise((resolve) => {
        const finish = (result: "idle" | "timeout"): void => {
          clearTimeout(timer);
          idleWaiters.delete(onIdle);
          resolve(result);
        };
        const onIdle = (): void => finish("idle");
        const timer = setTimeout(() => finish("timeout"), timeoutMs);
        idleWaiters.add(onIdle);
      });
    },
  };
}

/** GET 요청에 text/event-stream 으로 답한 응답인가 — 스스로 끝나지 않는 구독 연결(SSE 규약상 구독은 GET). */
function isStandingStream(method: string, res: Response): boolean {
  if (method !== "GET") return false;
  const contentType = res.headers.get("content-type");
  return contentType !== null && contentType.split(";")[0]!.trim().toLowerCase() === EVENT_STREAM_CONTENT_TYPE;
}

/**
 * 끝나지 않는 스트림을 그대로 흘리면서 서버 쪽에서 닫을 수 있게 감싼다. 원본이 끝나거나, 읽다 오류가 나거나,
 * 받는 쪽이 끊거나, close 가 불린 때 onDone(close) 를 한 번 부른다. close 는 받는 쪽에 흐름 끝을 보내고 원본
 * 흐름을 취소한다(원본 쪽 정리 — 이벤트 구독 떼기, MCP 연결 정리 — 가 그 취소로 돈다).
 */
function trackStandingStream(
  body: ReadableStream<Uint8Array>,
  onDone: (close: () => void) => void,
): { stream: ReadableStream<Uint8Array>; close: () => void } {
  const reader = body.getReader();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let done = false;
  const finish = (): boolean => {
    if (done) return false;
    done = true;
    onDone(close);
    return true;
  };
  const close = (): void => {
    if (!finish()) return;
    controller.close();
    reader.cancel(STANDING_STREAM_CLOSE_REASON).catch((cause: unknown) => {
      console.error("[shutdown-gate] 끝나지 않는 스트림의 원본을 취소하다 실패했다:", cause);
    });
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    async pull(c) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (cause) {
        if (finish()) c.error(cause);
        return;
      }
      // 기다리는 사이 close 가 이미 흐름을 끝냈다.
      if (done) return;
      if (chunk.done) {
        finish();
        c.close();
        return;
      }
      c.enqueue(chunk.value);
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
  return { stream, close };
}

/**
 * 본문 흐름을 그대로 흘리면서, 원본이 끝나거나(마지막 조각 뒤) 읽다가 오류가 나거나 받는 쪽이
 * 끊어 취소된 때 onEnd 를 한 번 부른다. 오류는 그대로 응답 흐름 오류로 넘긴다(삼키지 않는다).
 */
function trackBodyEnd(body: ReadableStream<Uint8Array>, onEnd: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (cause) {
        onEnd();
        controller.error(cause);
        return;
      }
      if (chunk.done) {
        controller.close();
        onEnd();
        return;
      }
      controller.enqueue(chunk.value);
    },
    cancel(reason) {
      onEnd();
      return reader.cancel(reason);
    },
  });
}
