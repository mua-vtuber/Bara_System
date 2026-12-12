/**
 * mcp/usage-quality — 도구 호출의 걸린 시간·결과 건수·빈 결과·오류 코드가 실제 SDK 클라이언트 + 실제 인증 문 +
 * 실제 SQLite + 실제 bge-m3 로 남는지 본다 (2026-12-08 결점 6-2, 작업 H1). 모든 글은 새로 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { HybridRetriever } from "../memory/retriever.ts";
import { ContextAssembler } from "../memory/context-assembler.ts";
import { SseTokenStore } from "../federation/sse-tokens.ts";
import { createAuthGate } from "../server-internal/auth-gate.ts";
import type { MemoryApiDeps } from "../server-internal/types.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { EventRepository } from "../db/store-internal/event-repository.ts";
import { EventBus } from "../server-internal/event-bus.ts";
import { registerMcpRoutes } from "./server.ts";
import { RESULT_COUNTED_TOOLS, USAGE_ERROR_CODES } from "./usage-quality.ts";
import type { McpUsageRecorder } from "./usage-recorder.ts";

const CLIENT_ID = "claude-code";
const SECRET_WORD = "zqxvalpha";
/** 저장 도구가 읽는 설정 배선(getSettings) — 기본 설정 사본. */
const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let tmpDir: string;
let db: Database;
let server: ReturnType<typeof Bun.serve>;
let usage: McpUsageRecorder;
let sseTokens: SseTokenStore;
let opened: Client[];

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "bara-mcp-quality-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  const store = new SqliteMemoryStore(db, embedder);
  const deps: MemoryApiDeps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(),
    eventBus: new EventBus(new EventRepository(db)), getSettings: () => settings,
  };
  sseTokens = new SseTokenStore(join(tmpDir, "tokens.json"));
  const outer = new Hono({ strict: false });
  outer.use("*", createAuthGate({
    sseTokens,
    remoteAddrOf: () => "127.0.0.1",
    getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  const inner = new Hono({ strict: false });
  usage = registerMcpRoutes(inner, deps);
  outer.route("/", inner);
  server = Bun.serve({ port: 0, fetch: outer.fetch });
  opened = [];
});

afterEach(async () => {
  for (const client of opened) await client.close();
  server.stop(true);
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

async function connect(): Promise<Client> {
  const token = sseTokens.issueToken(CLIENT_ID);
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  opened.push(client);
  return client;
}

interface UsageRow {
  name: string; outcome: string; calls: number; timed_calls: number; duration_ms_sum: number; duration_ms_max: number;
  result_measured_calls: number; result_rows_sum: number; empty_result_calls: number;
}
const usageRow = (name: string, outcome = "ok"): UsageRow | undefined =>
  db.query("SELECT * FROM mcp_tool_usage_daily WHERE kind = 'tool' AND name = ? AND outcome = ?").get(name, outcome) as UsageRow | undefined;
const errorRows = (): Array<{ name: string; code: string; calls: number }> =>
  db.query("SELECT name, code, calls FROM mcp_tool_error_daily ORDER BY name, code").all() as Array<{ name: string; code: string; calls: number }>;
const bodyOf = (result: unknown): Record<string, unknown> =>
  JSON.parse(((result as { content: unknown }).content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;

describe("MCP 사용 기록의 질 (H1)", () => {
  test("기억이 없을 때 search_memory 는 빈 결과 1 · 건수 합 0 · 시간 1회로 남는다", async () => {
    const client = await connect();
    const res = await client.callTool({ name: "search_memory", arguments: { query: "아무것도 저장하지 않은 질문" } });
    expect(res.isError).not.toBe(true);
    expect(bodyOf(res).results).toEqual([]);
    const row = usageRow("search_memory")!;
    expect(row).toMatchObject({ calls: 1, timed_calls: 1, result_measured_calls: 1, result_rows_sum: 0, empty_result_calls: 1 });
    expect(row.duration_ms_max).toBeGreaterThanOrEqual(0);
    expect(row.duration_ms_sum).toBeGreaterThanOrEqual(row.duration_ms_max);
  });

  test("기억 셋을 저장하면 건수를 세는 모든 도구가 응답의 실제 건수만큼 건수를 올린다", async () => {
    const client = await connect();
    const sentences = [
      "푸른 등대 정원에서는 매주 화요일마다 이끼 낀 돌다리를 점검한다",
      "은빛 여우 상점의 장부는 보름달이 뜨는 밤에만 새로 쓴다",
      "모래시계 공방은 유리 조각을 세 번 식힌 뒤에 이름표를 붙인다",
    ];
    const ids: number[] = [];
    for (const content of sentences) {
      const saved = await client.callTool({ name: "store_memory", arguments: { content } });
      expect(saved.isError).not.toBe(true);
      ids.push(Number(bodyOf(saved).id));
    }
    db.run("DELETE FROM mcp_tool_usage_daily");

    const search = bodyOf(await client.callTool({ name: "search_memory", arguments: { query: "등대 정원 돌다리" } }));
    const recent = bodyOf(await client.callTool({ name: "list_recent", arguments: { limit: 10 } }));
    const context = bodyOf(await client.callTool({ name: "recall_context", arguments: { query: "여우 상점 장부" } }));
    const got = bodyOf(await client.callTool({ name: "get_memory", arguments: { ids } }));
    const profile = bodyOf(await client.callTool({ name: "get_profile", arguments: {} }));

    const profileEntries = Object.values(profile.facets as Record<string, unknown[]>).reduce((sum, list) => sum + list.length, 0);
    const expected: Record<string, number> = {
      search_memory: (search.results as unknown[]).length,
      list_recent: (recent.memories as unknown[]).length,
      recall_context: (context.memories as unknown[]).length,
      get_memory: (got.memories as unknown[]).length,
      get_profile: profileEntries,
    };
    expect(Object.keys(expected).sort()).toEqual([...RESULT_COUNTED_TOOLS].sort());
    expect(expected.list_recent).toBe(3);
    expect(expected.get_memory).toBe(3);
    for (const tool of RESULT_COUNTED_TOOLS) {
      const row = usageRow(tool)!;
      expect(row.result_measured_calls).toBe(1);
      expect(row.result_rows_sum).toBe(expected[tool]!);
      expect(row.empty_result_calls).toBe(expected[tool] === 0 ? 1 : 0);
      expect(row.timed_calls).toBe(1);
    }
    expect(usageRow("search_memory")!.result_rows_sum).toBeGreaterThan(0);
  });

  test("get_memory 단건은 1건으로 센다", async () => {
    const client = await connect();
    const saved = await client.callTool({ name: "store_memory", arguments: { content: "고래 도서관의 열쇠는 새벽 종소리가 세 번 울린 뒤에만 돌아간다" } });
    db.run("DELETE FROM mcp_tool_usage_daily");
    await client.callTool({ name: "get_memory", arguments: { id: Number(bodyOf(saved).id) } });
    expect(usageRow("get_memory")).toMatchObject({ result_measured_calls: 1, result_rows_sum: 1, empty_result_calls: 0 });
  });

  test("없는 번호의 get_memory 는 오류 표에 NOT_FOUND 1 로 남고 결과 건수는 세지 않는다", async () => {
    const client = await connect();
    const res = await client.callTool({ name: "get_memory", arguments: { id: 999999 } });
    expect(res.isError).toBe(true);
    expect(errorRows()).toEqual([{ name: "get_memory", code: "NOT_FOUND", calls: 1 }]);
    const row = usageRow("get_memory", "error")!;
    expect(row).toMatchObject({ calls: 1, timed_calls: 1, result_measured_calls: 0, result_rows_sum: 0, empty_result_calls: 0 });
  });

  test("질의로 쓴 낱말은 두 사용 기록 표의 어느 칸에도 남지 않는다", async () => {
    const client = await connect();
    await client.callTool({ name: "search_memory", arguments: { query: SECRET_WORD } });
    await client.callTool({ name: "recall_context", arguments: { query: SECRET_WORD } });
    await client.callTool({ name: "get_memory", arguments: { id: 999999 } });
    const dump = [
      ...(db.query("SELECT * FROM mcp_tool_usage_daily").all() as Array<Record<string, unknown>>),
      ...(db.query("SELECT * FROM mcp_tool_error_daily").all() as Array<Record<string, unknown>>),
    ].map((row) => Object.values(row).join("|")).join("\n");
    expect(dump.length).toBeGreaterThan(0);
    expect(dump).not.toContain(SECRET_WORD);
  });

  test("기록 쓰기가 실패해도(오류 표 없음) 도구 결과는 그대로이고 writeFailures 가 오른다", async () => {
    const client = await connect();
    const before = await client.callTool({ name: "get_memory", arguments: { id: 999999 } });
    db.run("DROP TABLE mcp_tool_error_daily");
    const log = spyOn(console, "error").mockImplementation(() => {});
    const after = await client.callTool({ name: "get_memory", arguments: { id: 999999 } });
    expect(after.isError).toBe(true);
    expect((after.content as Array<{ text: string }>)[0]!.text).toBe((before.content as Array<{ text: string }>)[0]!.text);
    expect(usage.health().writeFailures).toBeGreaterThanOrEqual(1);
    expect(usage.health().lastError).toContain("mcp_tool_error_daily");
    log.mockRestore();
  });

  test("오류 표에 쓸 수 있는 코드 목록은 알려진 오류 코드 + THROWN + UNREADABLE 뿐이다", () => {
    expect([...USAGE_ERROR_CODES].slice(-2)).toEqual(["THROWN", "UNREADABLE"]);
    expect(USAGE_ERROR_CODES).toContain("NOT_FOUND");
    expect(new Set(USAGE_ERROR_CODES).size).toBe(USAGE_ERROR_CODES.length);
  });
});
