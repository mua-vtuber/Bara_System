/**
 * mcp/tools-memory.date-basis.int.test.ts — 날짜 말 검색이 저장 날짜도 본다(2026-12-08 단계 E 설계 6.1, 작업 E2b).
 *
 * 결점: 어제 저장했고 본문이 "다음 주 화요일" 일을 말하는 메모는 사건 날짜가 다음 주라, "어제 메모해 둔 …"
 * 질의의 어제 범위에서 빠졌다. 고친 뒤에는 검색에서만 "사건 범위가 겹치거나 저장 날짜가 범위 안"이면 맞고,
 * 저장 날짜로만 맞은 줄 id 가 appliedFilters.dateRange.savedOnlyIds 에 실린다.
 *
 * 실제 bge-m3 + SQLite + SDK 클라이언트 + 인증 게이트. 글은 모두 지어낸 것이다. 사건 날짜는 저장 뒤 추출·정리가
 * 채우는 칸이라(추출은 LLM 이 필요하다) 저장 뒤 저장소에서 직접 적는다 — 값은 추출이 쓰는 같은 환산 함수
 * (extractIngestEventDate)로 만든다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { pastCutoffInZone } from "../db/store-internal/helpers.ts";
import { HybridRetriever } from "../memory/retriever.ts";
import { ContextAssembler } from "../memory/context-assembler.ts";
import { extractIngestEventDate } from "../memory/event-date.ts";
import { SseTokenStore } from "../federation/sse-tokens.ts";
import { createAuthGate } from "../server-internal/auth-gate.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { registerMcpRoutes } from "./server.ts";

const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * 시험의 고정 시계. 저장 시각을 "어제"로 옮기는 쪽(시험)과 질의의 "어제"를 계산하는 쪽(서버)이 따로 시계를
 * 읽으므로, 자정을 걸치면 둘이 어긋난다. 설정 시간대(기본 Asia/Seoul)로 15시, UTC 로 06시라 어느 쪽에서도
 * 자정과 멀다. 시계는 매 시험이 끝나면 되돌린다.
 */
const PINNED_CLOCK = "2026-12-09T06:00:00Z";

let embedder: Bgem3Embedder;
let tmpDir: string;
let db: Database;
let store: SqliteMemoryStore;
let server: ReturnType<typeof Bun.serve>;
let client: Client;

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});
beforeEach(async () => {
  setSystemTime(new Date(PINNED_CLOCK));
  tmpDir = mkdtempSync(join(tmpdir(), "bara-mcp-date-basis-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
  const sseTokens = new SseTokenStore(join(tmpDir, "tokens.json"));
  const app = new Hono({ strict: false });
  app.use("*", createAuthGate({
    sseTokens,
    remoteAddrOf: () => "127.0.0.1",
    getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  registerMcpRoutes(app, { cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings });
  server = Bun.serve({ port: 0, fetch: app.fetch, idleTimeout: 60 });
  client = new Client({ name: "date-basis", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${sseTokens.issueToken("claude-code")}` } },
  }));
});
afterEach(async () => {
  setSystemTime();
  await client.close();
  server.stop(true);
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>)[0]!.text;
  return { error: result.isError === true, data: JSON.parse(text) };
}

async function saved(content: string): Promise<number> {
  const res = await call("store_memory", { force: true, content });
  expect(`store_memory: ${res.error ? JSON.stringify(res.data) : "ok"}`).toBe("store_memory: ok");
  return res.data.id as number;
}

/** 저장 시각과 사건 날짜를 원하는 날로 옮긴다(저장 시각은 설정 시간대 벽시계 글자 — 저장 경로와 같은 형식). */
function moveDates(id: number, createdAtMs: number, eventAt: string | null): void {
  db.query("UPDATE knowledge_nodes SET created_at = ?, event_at = ? WHERE id = ?")
    .run(pastCutoffInZone(createdAtMs), eventAt, id);
}

const idsOf = (data: { results: Array<{ id: number }> }) => data.results.map((r) => r.id);

/**
 * 어제 저장·다음 주 사건 글과 한 달 전 저장·어제 사건 글. 사건 날짜는 저장한 날을 기준으로 환산한다.
 */
async function saveDatePair() {
  const nowMs = Date.now();
  const yesterdayMs = nowMs - DAY_MS;
  const meeting = await saved("다음 주 화요일 회의 장소는 별관 2층 소회의실로 정했다. 약속 장소를 잊지 말 것.");
  const nextTuesday = extractIngestEventDate("다음 주 화요일", new Date(yesterdayMs));
  expect(nextTuesday).not.toBeNull();
  moveDates(meeting, yesterdayMs, nextTuesday);
  const old = await saved("어제 저녁 약속 장소는 역 앞 분식집이었다고 한 달 전에 미리 적어 둔 기록.");
  const yesterdayDate = pastCutoffInZone(yesterdayMs).slice(0, 10);
  moveDates(old, nowMs - 30 * DAY_MS, yesterdayDate);
  return { meeting, old, nextTuesday: nextTuesday!, yesterdayDate };
}

describe("search_memory 날짜 말 — 저장 날짜도 본다", () => {
  test("다음 주 사건 날짜가 실제로 다음 주로 채워진다(환산 함수가 저장일 기준)", async () => {
    const { nextTuesday, yesterdayDate } = await saveDatePair();
    // 다음 주의 화요일: 화요일이고, 저장한 주의 화요일(+1일 이내)보다 뒤이며 2주 안이다.
    expect(new Date(`${nextTuesday}T00:00:00Z`).getUTCDay()).toBe(2);
    const gapDays = (Date.parse(nextTuesday) - Date.parse(yesterdayDate)) / DAY_MS;
    expect(gapDays).toBeGreaterThanOrEqual(2);
    expect(gapDays).toBeLessThanOrEqual(13);
  });

  test("어제 저장한 다음 주 약속 글이 '어제 메모해 둔 약속 장소' 에 나오고 savedOnlyIds 에 든다(index)", async () => {
    const { meeting, old } = await saveDatePair();
    const res = await call("search_memory", { query: "어제 메모해 둔 약속 장소", responseMode: "index" });
    expect(res.error).toBe(false);
    expect(idsOf(res.data)).toContain(meeting);
    expect(res.data.appliedFilters.dateRange.source).toBe("query");
    expect(res.data.appliedFilters.dateRange.basis).toBe("event_or_saved");
    expect(res.data.appliedFilters.dateRange.savedOnlyIds).toContain(meeting);
    // 사건 날짜가 어제인 한 달 전 글은 사건 범위로 맞았으므로 savedOnlyIds 에 들지 않는다.
    expect(res.data.appliedFilters.dateRange.savedOnlyIds).not.toContain(old);
  });

  test("full 응답도 같은 글을 돌려주고 savedOnlyIds 는 돌려준 줄 안에서만 고른다", async () => {
    const { meeting } = await saveDatePair();
    const res = await call("search_memory", { query: "어제 메모해 둔 약속 장소" });
    expect(res.error).toBe(false);
    const returned = idsOf(res.data);
    expect(returned).toContain(meeting);
    const savedOnly: number[] = res.data.appliedFilters.dateRange.savedOnlyIds;
    expect(savedOnly).toContain(meeting);
    for (const id of savedOnly) expect(returned).toContain(id);
  });

  test("날짜 범위가 없는 검색은 dateRange 칸 자체가 없다", async () => {
    await saveDatePair();
    const res = await call("search_memory", { query: "회의 장소", responseMode: "index", autoDateRange: false });
    expect(res.data.appliedFilters.dateRange).toBeUndefined();
  });
});
