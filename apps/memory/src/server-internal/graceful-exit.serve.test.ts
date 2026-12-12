/**
 * graceful-exit.serve.test.ts — 서버 종료 순서를 실제 Bun.serve 와 바깥 프로세스 HTTP 클라이언트로 확인
 * (단계 G 설계 5.4, G1d).
 *
 * 운영 index.ts 와 같은 조립: 바깥 앱 맨 앞 종료 게이트 → 인증 게이트 → 안쪽 라우트(알림 스트림·재시작
 * 라우트 포함). 종료 절차는 운영과 같은 createServerStop 을 쓰고, 기다리는 시간도 운영 상수 그대로다.
 * 클라이언트는 `bun -e` 로 띄운 별도 프로세스라 서버와 같은 이벤트 루프를 나눠 쓰지 않는다.
 * mock 없음: 실제 SQLite(:memory:)·EventRepository·EventBus·SseTokenStore.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { openMemoryDatabase } from "../db/migrations.ts";
import { EventRepository } from "../db/store-internal/event-repository.ts";
import { SseTokenStore } from "../federation/sse-tokens.ts";
import { SERVER_IDLE_TIMEOUT_SECONDS } from "../index-helpers.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import { createAuthGate, DASHBOARD_ADAPTER_ID } from "./auth-gate.ts";
import { EventBus } from "./event-bus.ts";
import {
  createGracefulExit,
  createServerStop,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
  SHUTDOWN_FORCE_STOP_TIMEOUT_MS,
} from "./graceful-exit.ts";
import { RESTART_EXIT_CODE, RESTART_ON_EXIT_ENV, RESTART_ON_EXIT_VALUE, RESTART_TRIGGER_DELAY_MS } from "./restart-policy.ts";
import { EVENTS_STREAM_PATH, registerEventsRoutes } from "./routes/events.ts";
import { registerServerRestartRoutes, SERVER_RESTART_PATH } from "./routes/server-restart.ts";
import { createShutdownGate, SERVER_SHUTTING_DOWN_CODE, SHUTDOWN_EVENT_STREAM_RETRY_MS } from "./shutdown-gate.ts";

/** 2초 걸리는 요청(설계 5.4). */
const SLOW_REQUEST_MS = 2000;
/** 시험용 MCP 도구가 일하는 시간 — 도구 호출 응답(POST /mcp, text/event-stream)이 그동안 열려 있다. */
const MCP_TOOL_MS = 1500;
/** 시험용 MCP 도구 이름. */
const SLOW_TOOL_NAME = "slow_tool";
/** 천천히 만들어지는 큰 흐름 응답: 조각 크기·개수·조각 사이 간격. */
const BIG_CHUNK_BYTES = 64 * 1024;
const BIG_CHUNK_COUNT = 20;
const BIG_CHUNK_GAP_MS = 50;
/** 타이머 오차 여유(ms) — 강제 종료 경로의 경과 시간 상한 비교에만 쓴다. */
const TIMING_SLACK_MS = 500;
/** 시험 하나의 상한 — 강제 종료 경로(5초 + 2초)를 넉넉히 덮는다. */
const SERVE_TEST_TIMEOUT_MS = 20_000;

interface Harness {
  url: string;
  token: string;
  order: string[];
  logs: string[];
  warnings: string[];
  remotePorts: number[];
  eventBus: EventBus;
  gate: ReturnType<typeof createShutdownGate>;
  stop: () => Promise<void>;
  /** stopBackgroundWork 가 이 약속이 풀릴 때까지 기다린다(종료 중 503 을 보는 시험용). */
  holdBackground: (wait: Promise<void>) => void;
  requestRestart: { fn: () => void };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function startHarness(): Harness {
  const db: Database = openMemoryDatabase(":memory:", { embeddingDim: 384 });
  const eventRepository = new EventRepository(db);
  const eventBus = new EventBus(eventRepository);
  const tokenDir = mkdtempSync(join(tmpdir(), "bara-shutdown-"));
  const sseTokens = new SseTokenStore(join(tokenDir, "tokens.json"));
  const token = sseTokens.issueToken(DASHBOARD_ADAPTER_ID, undefined, undefined, "full");
  const gate = createShutdownGate({ eventStreamPath: EVENTS_STREAM_PATH });
  const order: string[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];
  const remotePorts: number[] = [];
  let backgroundWait: Promise<void> = Promise.resolve();
  const requestRestart = { fn: () => {} };

  const outer = new Hono({ strict: false });
  // 시험 관찰용: 들어온 요청의 원격 포트(같은 연결인지 보려고). 종료 게이트보다 앞이라 503 요청도 남는다.
  outer.use("*", async (c, next) => {
    const ip = (c.env as { requestIP?: (r: Request) => { port: number } | null }).requestIP?.(c.req.raw);
    if (ip) remotePorts.push(ip.port);
    await next();
  });
  outer.use("*", gate.middleware);
  outer.use("*", createAuthGate({
    sseTokens,
    remoteAddrOf: () => "127.0.0.1",
    getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  const inner = new Hono({ strict: false });
  inner.get("/test/ping", (c) => c.json({ ok: true }));
  inner.get("/test/slow", async (c) => {
    await Bun.sleep(SLOW_REQUEST_MS);
    order.push("slow-handler-done");
    return c.json({ ok: "slow" });
  });
  inner.get("/test/hang", async () => {
    await new Promise<never>(() => {});
    throw new Error("도달하지 않음");
  });
  inner.get("/test/big", (c) => {
    let sent = 0;
    return c.body(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent >= BIG_CHUNK_COUNT) {
          order.push("big-body-end");
          controller.close();
          return;
        }
        await Bun.sleep(BIG_CHUNK_GAP_MS);
        controller.enqueue(new Uint8Array(BIG_CHUNK_BYTES));
        sent += 1;
      },
    }));
  });
  // 운영 mcp/server.ts 와 같은 조립: 요청마다 새 McpServer + StreamableHTTPTransport(무상태).
  inner.all("/mcp", async (c) => {
    const mcp = new McpServer({ name: "shutdown-test", version: "0.0.0" });
    mcp.registerTool(SLOW_TOOL_NAME, { description: "종료 시험용 느린 도구" }, async () => {
      await Bun.sleep(MCP_TOOL_MS);
      order.push("mcp-tool-done");
      return { content: [{ type: "text", text: "tool-finished" }] };
    });
    const transport = new StreamableHTTPTransport();
    await mcp.connect(transport);
    return transport.handleRequest(c);
  });
  registerEventsRoutes(inner, { eventBus, sseTokens, eventRepository });
  registerServerRestartRoutes(
    inner,
    { requestRestart: () => requestRestart.fn(), backgroundWritersRunning: () => false },
    { env: { [RESTART_ON_EXIT_ENV]: RESTART_ON_EXIT_VALUE } },
  );
  outer.route("/", inner);

  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS, fetch: outer.fetch });
  const stop = createServerStop({
    gate,
    closeEventStreams: () => eventBus.closeAll(),
    stopBackgroundWork: async () => {
      order.push("background-stop");
      await backgroundWait;
    },
    server: {
      stop: (closeActive) => {
        order.push(`server.stop(${closeActive})`);
        return server.stop(closeActive);
      },
      get pendingRequests() {
        return server.pendingRequests;
      },
    },
    closeDatabase: () => {
      order.push("closeDatabase");
      db.close();
    },
    drainTimeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
    forceStopTimeoutMs: SHUTDOWN_FORCE_STOP_TIMEOUT_MS,
    log: (m) => logs.push(m),
    warn: (m) => warnings.push(m),
  });
  cleanups.push(() => {
    void server.stop(true);
    rmSync(tokenDir, { recursive: true, force: true });
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    token,
    order,
    logs,
    warnings,
    remotePorts,
    eventBus,
    gate,
    stop,
    holdBackground: (wait) => {
      backgroundWait = wait;
    },
    requestRestart,
  };
}

interface ClientRun {
  proc: ReturnType<typeof Bun.spawn>;
  /** 표준 출력의 줄들. 클라이언트가 0 이 아닌 코드로 끝나면 표준 오류와 종료 코드를 실은 오류로 실패한다. */
  done: Promise<string[]>;
  send: (text: string) => void;
  /** 지금까지의 표준 출력 줄·표준 오류·종료 코드(실패 메시지에 싣는다). */
  diagnostics: () => string;
}

/**
 * 바깥 프로세스로 클라이언트 코드를 돌린다. 표준 출력의 줄마다 onLine 을 부르고, 끝나면 전체 줄을 돌려준다.
 * 클라이언트가 죽으면 엉뚱한 "기다림 시간 초과"·"줄 0개" 대신 표준 오류와 종료 코드가 드러나게 한다.
 */
function runClient(code: string, env: Record<string, string>, onLine: (line: string) => void = () => {}): ClientRun {
  const proc = Bun.spawn([process.execPath, "-e", code], {
    env: { ...process.env, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(() => proc.kill());
  const lines: string[] = [];
  let stderrText = "";
  let exitCode: number | null = null;
  const stderrDone = (async () => {
    stderrText = await new Response(proc.stderr).text();
  })();
  const diagnostics = (): string =>
    `클라이언트 종료 코드=${exitCode === null ? "아직 실행 중" : exitCode}, 표준 출력=${JSON.stringify(lines)}, 표준 오류=${JSON.stringify(stderrText)}`;
  const done = (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of proc.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      let nl = buffered.indexOf("\n");
      while (nl >= 0) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        if (line.length > 0) {
          lines.push(line);
          onLine(line);
        }
        nl = buffered.indexOf("\n");
      }
    }
    exitCode = await proc.exited;
    await stderrDone;
    if (exitCode !== 0) throw new Error(`바깥 클라이언트 프로세스가 실패했다 — ${diagnostics()}`);
    return lines;
  })();
  return { proc, done, send: (text: string) => { proc.stdin.write(`${text}\n`); proc.stdin.flush(); }, diagnostics };
}

/** 조건이 참이 될 때까지 짧게 기다린다. 상한을 넘으면 무엇을 기다렸는지(와 클라이언트 상태) 적은 오류. */
async function waitUntil(what: string, cond: () => boolean, timeoutMs = 5000, client?: ClientRun): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) {
      throw new Error(`기다림 시간 초과: ${what}${client ? ` — ${client.diagnostics()}` : ""}`);
    }
    await Bun.sleep(10);
  }
}

describe("서버 종료 순서 — 실제 Bun.serve + 바깥 프로세스 클라이언트(G1d)", () => {
  test("2초 걸리는 요청 중 종료 → 그 요청은 200 으로 끝나고, 그 뒤 server.stop(true) → DB 닫기", async () => {
    const h = startHarness();
    const client = runClient(
      `const r = await fetch(process.env.TARGET + "/test/slow", { headers: { authorization: "Bearer " + process.env.TOKEN } });
       console.log(JSON.stringify({ status: r.status, body: await r.json() }));`,
      { TARGET: h.url, TOKEN: h.token },
    );
    await waitUntil("느린 요청이 진행 중으로 세어짐", () => h.gate.inFlight() === 1, undefined, client);
    await h.stop();
    const lines = await client.done;
    expect(JSON.parse(lines[0]!)).toEqual({ status: 200, body: { ok: "slow" } });
    expect(h.order).toEqual(["background-stop", "slow-handler-done", "server.stop(true)", "closeDatabase"]);
    expect(h.warnings).toEqual([]);
  }, SERVE_TEST_TIMEOUT_MS);

  test("바깥 프로세스가 SSE 를 붙잡은 채 종료 → 서버가 스트림을 먼저 닫고 7초 안에 DB 닫기에 닿는다", async () => {
    const h = startHarness();
    const client = runClient(
      `const r = await fetch(process.env.TARGET + "/events/stream?token=" + process.env.TOKEN);
       console.log("status " + r.status);
       const reader = r.body.getReader();
       try { for (;;) { const x = await reader.read(); if (x.done) { console.log("ended"); break; } } }
       catch (e) { console.log("error " + e.message); }`,
      { TARGET: h.url, TOKEN: h.token },
    );
    await waitUntil("SSE 구독이 붙음", () => h.eventBus.subscriberCount() === 1, undefined, client);
    const started = Date.now();
    await h.stop();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(SHUTDOWN_DRAIN_TIMEOUT_MS + SHUTDOWN_FORCE_STOP_TIMEOUT_MS);
    expect(h.order).toEqual(["background-stop", "server.stop(true)", "closeDatabase"]);
    expect(h.logs.some((m) => m.includes("SSE) 1개를 닫았다"))).toBe(true);
    expect(h.warnings).toEqual([]);
    const lines = await client.done;
    expect(lines).toEqual(["status 200", "ended"]);
  }, SERVE_TEST_TIMEOUT_MS);

  test("종료가 시작된 뒤 keep-alive 연결로 보낸 요청 → 503 SERVER_SHUTTING_DOWN", async () => {
    const h = startHarness();
    let release!: () => void;
    h.holdBackground(new Promise<void>((resolve) => { release = resolve; }));
    let firstDone = false;
    const client = runClient(
      `const headers = { authorization: "Bearer " + process.env.TOKEN };
       const r1 = await fetch(process.env.TARGET + "/test/ping", { headers });
       await r1.json();
       console.log("first " + r1.status);
       for await (const _ of console) { break; }
       const r2 = await fetch(process.env.TARGET + "/test/ping", { headers });
       console.log("second " + r2.status + " " + JSON.stringify(await r2.json()));`,
      { TARGET: h.url, TOKEN: h.token },
      (line) => { if (line.startsWith("first")) firstDone = true; },
    );
    await waitUntil("첫 요청 끝", () => firstDone, undefined, client);
    const stopping = h.stop();
    await waitUntil("백그라운드 멈춤 단계에 닿음", () => h.order.includes("background-stop"));
    client.send("go");
    const lines = await client.done;
    release();
    await stopping;
    expect(lines[0]).toBe("first 200");
    const [, status, json] = /^second (\d+) (.*)$/.exec(lines[1]!)!;
    expect(Number(status)).toBe(503);
    expect((JSON.parse(json!) as { code: string }).code).toBe(SERVER_SHUTTING_DOWN_CODE);
    // 두 요청이 같은 연결(같은 원격 포트)로 왔다 — keep-alive 연결의 새 요청도 막힌다.
    expect(h.remotePorts).toHaveLength(2);
    expect(h.remotePorts[0]).toBe(h.remotePorts[1]!);
    expect(h.order).toEqual(["background-stop", "server.stop(true)", "closeDatabase"]);
  }, SERVE_TEST_TIMEOUT_MS);

  test("끝나지 않는 일반 요청 → 5초 뒤 남은 수를 기록하고 강제 종료, 그 뒤 DB 닫기", async () => {
    const h = startHarness();
    const client = runClient(
      `try { const r = await fetch(process.env.TARGET + "/test/hang", { headers: { authorization: "Bearer " + process.env.TOKEN } }); console.log("status " + r.status); }
       catch (e) { console.log("cut"); }`,
      { TARGET: h.url, TOKEN: h.token },
    );
    await waitUntil("멈춘 요청이 진행 중으로 세어짐", () => h.gate.inFlight() === 1, undefined, client);
    const started = Date.now();
    await h.stop();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(SHUTDOWN_DRAIN_TIMEOUT_MS);
    expect(elapsed).toBeLessThan(SHUTDOWN_DRAIN_TIMEOUT_MS + SHUTDOWN_FORCE_STOP_TIMEOUT_MS + TIMING_SLACK_MS);
    expect(h.warnings[0]).toContain("진행 중 요청 1개");
    if (process.platform === "win32") {
      // Windows 의 Bun 은 처리 중 요청이 남은 채 부른 stop(true) 가 연결은 끊지만 끝나지 않는다(G1d 첫 단계 실험).
      // 그래서 2초 상한이 걸리고 그 사실이 기록된다. Linux 의 Bun 은 바로 끝난다.
      expect(h.warnings).toHaveLength(2);
      expect(h.warnings[1]).toContain("server.stop(true)");
    } else {
      expect(h.warnings).toHaveLength(1);
    }
    expect(h.order).toEqual(["background-stop", "server.stop(true)", "closeDatabase"]);
    expect(await client.done).toEqual(["cut"]);
  }, SERVE_TEST_TIMEOUT_MS);

  test("천천히 만들어지는 큰 흐름 응답 중 종료 → 흐름이 끝난 뒤에 server.stop(true), 받는 쪽은 전부 받음", async () => {
    const h = startHarness();
    const client = runClient(
      `const r = await fetch(process.env.TARGET + "/test/big", { headers: { authorization: "Bearer " + process.env.TOKEN } });
       console.log("bytes " + (await r.arrayBuffer()).byteLength);`,
      { TARGET: h.url, TOKEN: h.token },
    );
    await waitUntil("큰 응답이 진행 중으로 세어짐", () => h.gate.inFlight() === 1, undefined, client);
    await Bun.sleep(BIG_CHUNK_GAP_MS * 3);
    await h.stop();
    expect(h.order).toEqual(["background-stop", "big-body-end", "server.stop(true)", "closeDatabase"]);
    expect(await client.done).toEqual([`bytes ${BIG_CHUNK_BYTES * BIG_CHUNK_COUNT}`]);
    expect(h.warnings).toEqual([]);
  }, SERVE_TEST_TIMEOUT_MS);

  test("MCP 도구 호출(POST /mcp, text/event-stream 응답) 중 종료 → 미들웨어가 세고, 도구가 끝나 답이 나간 뒤에 server.stop(true)", async () => {
    const h = startHarness();
    const client = runClient(
      `const r = await fetch(process.env.TARGET + "/mcp", {
         method: "POST",
         headers: {
           authorization: "Bearer " + process.env.TOKEN,
           "content-type": "application/json",
           accept: "application/json, text/event-stream",
         },
         body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: process.env.TOOL, arguments: {} } }),
       });
       const text = await r.text();
       console.log("status " + r.status + " " + (r.headers.get("content-type") || "").split(";")[0]);
       console.log(text.includes("tool-finished") ? "result received" : "no result: " + text);`,
      { TARGET: h.url, TOKEN: h.token, TOOL: SLOW_TOOL_NAME },
    );
    await waitUntil("MCP 도구 호출이 진행 중으로 세어짐", () => h.gate.inFlight() === 1, undefined, client);
    await h.stop();
    expect(h.order).toEqual(["background-stop", "mcp-tool-done", "server.stop(true)", "closeDatabase"]);
    expect(await client.done).toEqual(["status 200 text/event-stream", "result received"]);
    expect(h.warnings).toEqual([]);
  }, SERVE_TEST_TIMEOUT_MS);

  test("표준 MCP 클라이언트가 붙어 GET /mcp 알림 대기 연결을 열어 둔 채 종료 → 그 연결은 세지 않고 닫아, 5초 상한을 채우지 않는다", async () => {
    const h = startHarness();
    const client = runClient(
      `const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
       const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
       const transport = new StreamableHTTPClientTransport(new URL(process.env.TARGET + "/mcp"), {
         requestInit: { headers: { authorization: "Bearer " + process.env.TOKEN } },
       });
       const client = new Client({ name: "shutdown-test-client", version: "0.0.0" });
       await client.connect(transport);
       console.log("connected");
       for await (const _ of console) { break; }
       process.exit(0);`,
      { TARGET: h.url, TOKEN: h.token },
    );
    await waitUntil("MCP 클라이언트의 GET /mcp 알림 대기 연결이 열림", () => h.gate.standingStreams() === 1, undefined, client);
    expect(h.gate.inFlight()).toBe(0);
    const started = Date.now();
    await h.stop();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(SHUTDOWN_DRAIN_TIMEOUT_MS);
    expect(h.warnings).toEqual([]);
    expect(h.logs.some((m) => m.includes("SSE) 1개를 닫았다"))).toBe(true);
    expect(h.order).toEqual(["background-stop", "server.stop(true)", "closeDatabase"]);
    // 클라이언트 프로세스는 신호를 받아 스스로 끝낸다(남겨 두면 정리 때 강제 종료 코드로 실패가 남는다).
    client.send("quit");
    expect(await client.done).toEqual(["connected"]);
  }, SERVE_TEST_TIMEOUT_MS);

  test("종료 중 알림 스트림에 다시 붙으면 503 이 아니라 retry 만 담고 끝나는 200 SSE(브라우저 EventSource 가 멈추지 않고 다시 붙는다)", async () => {
    const h = startHarness();
    let release!: () => void;
    h.holdBackground(new Promise<void>((resolve) => { release = resolve; }));
    const stopping = h.stop();
    await waitUntil("백그라운드 멈춤 단계에 닿음", () => h.order.includes("background-stop"));
    const client = runClient(
      `const r = await fetch(process.env.TARGET + process.env.STREAM_PATH + "?token=" + process.env.TOKEN);
       console.log("status " + r.status + " " + (r.headers.get("content-type") || "").split(";")[0]);
       console.log(JSON.stringify(await r.text()));`,
      { TARGET: h.url, TOKEN: h.token, STREAM_PATH: EVENTS_STREAM_PATH },
    );
    const lines = await client.done;
    release();
    await stopping;
    expect(lines).toEqual([
      "status 200 text/event-stream",
      JSON.stringify(`retry: ${SHUTDOWN_EVENT_STREAM_RETRY_MS}\n\n`),
    ]);
    // 종료 중 붙은 연결은 구독으로 들어가지 않는다(처리 함수에 닿지 않음).
    expect(h.eventBus.subscriberCount()).toBe(0);
    expect(h.order).toEqual(["background-stop", "server.stop(true)", "closeDatabase"]);
    expect(h.warnings).toEqual([]);
  }, SERVE_TEST_TIMEOUT_MS);

  test("재시작 경로: 202 가 다 나간 뒤 RESTART_TRIGGER_DELAY_MS 가 지나 같은 종료 순서가 돌고 종료 코드 75", async () => {
    const h = startHarness();
    const exits: number[] = [];
    const handle = createGracefulExit({ stop: h.stop, exit: (code) => { exits.push(code); }, log: () => {}, error: () => {} });
    let restartRequestedAt = 0;
    h.requestRestart.fn = () => {
      restartRequestedAt = Date.now();
      void handle("dashboard restart request", RESTART_EXIT_CODE);
    };
    let answeredAt = 0;
    const client = runClient(
      `const r = await fetch(process.env.TARGET + process.env.RESTART_PATH, { method: "POST", headers: { authorization: "Bearer " + process.env.TOKEN } });
       console.log(r.status + " " + JSON.stringify(await r.json()));`,
      { TARGET: h.url, TOKEN: h.token, RESTART_PATH: SERVER_RESTART_PATH },
      () => { answeredAt = Date.now(); },
    );
    const lines = await client.done;
    expect(lines).toHaveLength(1);
    expect(lines[0]!.startsWith("202 ")).toBe(true);
    expect((JSON.parse(lines[0]!.slice(4)) as { restarting: boolean }).restarting).toBe(true);
    await waitUntil("재시작 종료 코드", () => exits.length === 1, RESTART_TRIGGER_DELAY_MS + SHUTDOWN_DRAIN_TIMEOUT_MS, client);
    expect(exits).toEqual([RESTART_EXIT_CODE]);
    expect(restartRequestedAt).toBeGreaterThanOrEqual(answeredAt);
    expect(h.order).toEqual(["background-stop", "server.stop(true)", "closeDatabase"]);
  }, SERVE_TEST_TIMEOUT_MS);
});
