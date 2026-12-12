/**
 * shutdown-gate.test.ts — 종료 중 503 과 진행 중 요청 세기(단계 G 설계 5장, G1d).
 *
 * 실제 Hono 앱에 미들웨어를 얹어 app.request 로 확인한다(mock 없음). 실제 Bun.serve 와
 * 바깥 프로세스 클라이언트로 보는 종료 순서 시험은 graceful-exit.serve.test.ts 에 있다.
 */

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { createShutdownGate, SERVER_SHUTTING_DOWN_CODE, SHUTDOWN_EVENT_STREAM_RETRY_MS } from "./shutdown-gate.ts";

/** 시험 앱의 알림 스트림 경로(운영은 routes/events.ts 의 EVENTS_STREAM_PATH). */
const TEST_EVENT_STREAM_PATH = "/sse";

function buildApp() {
  const gate = createShutdownGate({ eventStreamPath: TEST_EVENT_STREAM_PATH });
  const app = new Hono();
  app.use("*", gate.middleware);
  let releaseSlow: () => void = () => {};
  app.get("/ok", (c) => c.json({ ok: true }));
  app.get("/slow-body", (c) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first"));
        releaseSlow = () => {
          controller.enqueue(new TextEncoder().encode("-last"));
          controller.close();
        };
      },
    });
    return c.body(body);
  });
  app.get(TEST_EVENT_STREAM_PATH, (c) => streamSSE(c, async (stream) => {
    await stream.writeSSE({ data: "hi" });
    await new Promise(() => {});
  }));
  // MCP 도구 호출처럼 POST 에 text/event-stream 으로 답하고, 답을 다 쓰면 끝나는 응답.
  let releaseTool: () => void = () => {};
  app.post("/tool-call", (c) => streamSSE(c, async (stream) => {
    await new Promise<void>((resolve) => { releaseTool = resolve; });
    await stream.writeSSE({ event: "message", data: "result" });
  }));
  // MCP 의 GET /mcp 알림 대기 연결처럼, 알림 스트림 경로가 아닌 곳에서 GET 에 끝나지 않는 SSE 로 답하는 응답.
  app.get("/listen", (c) => streamSSE(c, async (stream) => {
    await stream.writeSSE({ event: "ping", data: "" });
    await new Promise(() => {});
  }));
  app.get("/boom", () => {
    throw new Error("처리 함수 실패 시험");
  });
  app.onError((e, c) => c.json({ error: e.message }, 500));
  return { gate, app, releaseSlow: () => releaseSlow(), releaseTool: () => releaseTool() };
}

describe("createShutdownGate", () => {
  test("종료 전 요청은 그대로 처리하고, 본문을 다 읽은 뒤 셈에서 빠진다", async () => {
    const { gate, app } = buildApp();
    const res = await app.request("/ok");
    expect(gate.inFlight()).toBe(1);
    expect(await res.json()).toEqual({ ok: true });
    expect(gate.inFlight()).toBe(0);
  });

  test("종료가 시작되면 새 요청은 처리 함수에 닿지 않고 503 SERVER_SHUTTING_DOWN", async () => {
    const { gate, app } = buildApp();
    gate.beginShutdown();
    const res = await app.request("/ok");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe(SERVER_SHUTTING_DOWN_CODE);
    expect(body.error.length).toBeGreaterThan(0);
    expect(gate.inFlight()).toBe(0);
  });

  test("흐름 본문은 처리 함수가 끝나도 세고, 흐름이 끝난 때 빠진다", async () => {
    const { gate, app, releaseSlow } = buildApp();
    const res = await app.request("/slow-body");
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("first");
    expect(gate.inFlight()).toBe(1);
    releaseSlow();
    let text = "";
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      text += new TextDecoder().decode(r.value);
    }
    expect(text).toBe("-last");
    expect(gate.inFlight()).toBe(0);
  });

  test("받는 쪽이 흐름을 취소하면 셈에서 빠진다", async () => {
    const { gate, app } = buildApp();
    const res = await app.request("/slow-body");
    expect(gate.inFlight()).toBe(1);
    await res.body!.cancel();
    expect(gate.inFlight()).toBe(0);
  });

  test("알림 스트림 경로(GET)는 세지 않는다", async () => {
    const { gate, app } = buildApp();
    const res = await app.request(TEST_EVENT_STREAM_PATH);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(gate.inFlight()).toBe(0);
    await res.body!.cancel();
  });

  test("경로와 상관없이 GET 에 끝나지 않는 SSE 로 답한 연결은 세지 않고, closeStandingStreams 가 닫는다", async () => {
    const { gate, app } = buildApp();
    const res = await app.request("/listen");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(gate.inFlight()).toBe(0);
    expect(gate.standingStreams()).toBe(1);
    expect(await gate.waitForIdle(30)).toBe("idle");
    const reading = res.text();
    expect(gate.closeStandingStreams()).toBe(1);
    expect(await reading).toContain("event: ping");
    expect(gate.standingStreams()).toBe(0);
    // 두 번째 부름은 닫을 것이 없다.
    expect(gate.closeStandingStreams()).toBe(0);
  });

  test("받는 쪽이 끊은 끝나지 않는 스트림은 목록에서 빠진다", async () => {
    const { gate, app } = buildApp();
    const res = await app.request("/listen");
    expect(gate.standingStreams()).toBe(1);
    await res.body!.cancel();
    expect(gate.standingStreams()).toBe(0);
    expect(gate.closeStandingStreams()).toBe(0);
  });

  test("closeStandingStreams 뒤에 생긴 끝나지 않는 스트림(종료 게이트를 지나 처리 중이던 요청의 답)은 바로 닫힌다", async () => {
    // 종료 표시 전에 들어와 처리 중이던 요청을 그대로 만들 수는 없어서, 종료 표시 없이 닫기만 한 게이트로 확인한다.
    const { gate, app } = buildApp();
    expect(gate.closeStandingStreams()).toBe(0);
    const res = await app.request("/listen");
    expect(gate.standingStreams()).toBe(0);
    expect(await res.text()).toBe("");
    expect(gate.inFlight()).toBe(0);
  });

  test("text/event-stream 으로 답하는 다른 경로(MCP 도구 호출)는 세고, 답을 다 쓴 때 빠진다", async () => {
    const { gate, app, releaseTool } = buildApp();
    const res = await app.request("/tool-call", { method: "POST" });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(gate.inFlight()).toBe(1);
    const reading = res.text();
    expect(await gate.waitForIdle(30)).toBe("timeout");
    releaseTool();
    expect(await reading).toContain("data: result");
    expect(gate.inFlight()).toBe(0);
  });

  test("종료 중 알림 스트림 요청은 503 이 아니라 retry 만 담고 바로 끝나는 200 SSE(EventSource 가 다시 붙도록)", async () => {
    const { gate, app } = buildApp();
    gate.beginShutdown();
    for (const path of [TEST_EVENT_STREAM_PATH, `${TEST_EVENT_STREAM_PATH}/`]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(await res.text()).toBe(`retry: ${SHUTDOWN_EVENT_STREAM_RETRY_MS}\n\n`);
    }
    // 같은 경로라도 GET 이 아니면 알림 스트림이 아니므로 503.
    const post = await app.request(TEST_EVENT_STREAM_PATH, { method: "POST" });
    expect(post.status).toBe(503);
    expect(((await post.json()) as { code: string }).code).toBe(SERVER_SHUTTING_DOWN_CODE);
    expect(gate.inFlight()).toBe(0);
  });

  test("HEAD 요청은 본문이 버려지므로 처리 함수가 끝난 때 빠진다", async () => {
    const { gate, app } = buildApp();
    const res = await app.request("/ok", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(gate.inFlight()).toBe(0);
  });

  test("처리 함수가 실패해도(오류 응답) 셈은 남지 않는다", async () => {
    const { gate, app } = buildApp();
    const res = await app.request("/boom");
    expect(res.status).toBe(500);
    await res.text();
    expect(gate.inFlight()).toBe(0);
  });

  test("waitForIdle: 진행 중이 없으면 바로 idle, 남아 있으면 끝나는 때 idle, 안 끝나면 timeout", async () => {
    const { gate, app, releaseSlow } = buildApp();
    expect(await gate.waitForIdle(10)).toBe("idle");

    const res = await app.request("/slow-body");
    expect(await gate.waitForIdle(30)).toBe("timeout");
    expect(gate.inFlight()).toBe(1);

    const waiting = gate.waitForIdle(5000);
    releaseSlow();
    await res.text();
    expect(await waiting).toBe("idle");
  });
});
