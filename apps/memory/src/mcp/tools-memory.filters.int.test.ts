/**
 * mcp/tools-memory.filters.int.test.ts — 종류·상태 필터, 열린 충돌 목록, 날짜 말 자동 필터 끄기
 * (2026-12-08 단계 E 설계 5장, 작업 E2a).
 *
 * 실제 bge-m3 + SQLite + SDK 클라이언트 + 인증 게이트. 글은 모두 지어낸 것이다.
 * 충돌 쌍은 저장 뒤 판정 대기열이 만드는 엣지라(판정 R80) contradicts 엣지를 저장소 함수로 직접 넣는다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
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
import { HybridRetriever } from "../memory/retriever.ts";
import { ContextAssembler } from "../memory/context-assembler.ts";
import { SseTokenStore } from "../federation/sse-tokens.ts";
import { createAuthGate } from "../server-internal/auth-gate.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { registerMcpRoutes } from "./server.ts";

const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;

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
  tmpDir = mkdtempSync(join(tmpdir(), "bara-mcp-filters-"));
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
  client = new Client({ name: "filters", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${sseTokens.issueToken("claude-code")}` } },
  }));
});
afterEach(async () => {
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

async function saved(name: string, args: Record<string, unknown>): Promise<number> {
  const res = await call(name, { force: true, ...args });
  expect(`${name}: ${res.error ? JSON.stringify(res.data) : "ok"}`).toBe(`${name}: ok`);
  return res.data.id as number;
}

const idsOf = (data: { results: Array<{ id: number }> }) => data.results.map((r) => r.id);

/** 같은 주제(배포 시각)의 결정 글과 질문 글. */
async function saveDeployPair() {
  const decision = await saved("save_decision", { content: "배포 시각은 매주 목요일 오후 네 시로 정하기로 했다." });
  const question = await saved("save_question", { content: "배포 시각을 목요일 오후 네 시에서 바꿔야 하는지 아직 모르겠다." });
  return { decision, question };
}

describe("search_memory inputKind", () => {
  test("주면 그 종류의 글만 나오고 appliedFilters 에 남는다. 주지 않으면 둘 다 나온다", async () => {
    const { decision, question } = await saveDeployPair();
    const open = await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index" });
    expect(idsOf(open.data)).toEqual(expect.arrayContaining([decision, question]));
    expect(open.data.appliedFilters.inputKind).toBeUndefined();

    const filtered = await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index", inputKind: ["decision"] });
    expect(idsOf(filtered.data)).toEqual([decision]);
    expect(filtered.data.appliedFilters.inputKind).toEqual(["decision"]);

    const full = await call("search_memory", { query: "배포 시각은 언제인가", inputKind: ["question"] });
    expect(idsOf(full.data)).toEqual([question]);
  });

  test("모르는 값·빈 목록은 입력 오류다(조용히 미적용하지 않는다)", async () => {
    const bad = await client.callTool({ name: "search_memory", arguments: { query: "배포", inputKind: ["memo2"] } });
    expect(bad.isError).toBe(true);
    const empty = await client.callTool({ name: "search_memory", arguments: { query: "배포", inputKind: [] } });
    expect(empty.isError).toBe(true);
  });

  test("필터를 주지 않은 호출은 순서가 같고 점수는 시계 차이 말고는 같다", async () => {
    await saveDeployPair();
    const first = await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index" });
    const again = await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index", inputKind: undefined });
    expect(idsOf(again.data)).toEqual(idsOf(first.data));
    again.data.results.forEach((r: any, i: number) => expect(r.score).toBeCloseTo(first.data.results[i].score, 6));
  });

  test("필터를 주지 않은 검색은 종류·상태 통과 Set 을 만들지 않는다(실제 저장소 메서드 호출 횟수)", async () => {
    await saveDeployPair();
    const calls = { kind: 0, status: 0 };
    const realKind = store.selectNodeIdsByOriginInputKind.bind(store);
    const realStatus = store.selectNodeIdsByStatus.bind(store);
    store.selectNodeIdsByOriginInputKind = (...a) => { calls.kind += 1; return realKind(...a); };
    store.selectNodeIdsByStatus = (...a) => { calls.status += 1; return realStatus(...a); };
    await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index" });
    await call("search_memory", { query: "배포 시각은 언제인가" });
    expect(calls).toEqual({ kind: 0, status: 0 });
    await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index", inputKind: ["decision"] });
    expect(calls.kind).toBeGreaterThan(0);
    await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index", status: ["active"] });
    expect(calls.status).toBeGreaterThan(0);
  });

  test("검색기: 필터 옵션을 주지 않으면 기준 시각을 고정한 두 검색의 결과·점수가 글자 그대로 같다", async () => {
    await saveDeployPair();
    const retriever = new HybridRetriever(store, embedder);
    const now = new Date();
    const base = await retriever.retrieve("배포 시각은 언제인가", { limit: 10, now });
    const withUndefined = await retriever.retrieve("배포 시각은 언제인가", { limit: 10, now, inputKinds: undefined, statuses: undefined });
    expect(JSON.stringify(withUndefined)).toBe(JSON.stringify(base));
  });
});

describe("search_memory status", () => {
  test("disputed 를 주면 보기를 넓혀 그 글만 나오고, 기본 검색에는 안 나온다", async () => {
    const { decision, question } = await saveDeployPair();
    db.run(
      `UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory.status', 'disputed') WHERE id = ?`,
      [question],
    );
    const plain = await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index" });
    expect(idsOf(plain.data)).toContain(decision);
    expect(idsOf(plain.data)).not.toContain(question);

    const disputed = await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index", status: ["disputed"] });
    expect(idsOf(disputed.data)).toEqual([question]);
    expect(disputed.data.appliedFilters.status).toEqual(["disputed"]);
    expect(disputed.data.appliedFilters.includeInactive).toBe(true);

    const activeOnly = await call("search_memory", { query: "배포 시각은 언제인가", responseMode: "index", status: ["active"] });
    expect(idsOf(activeOnly.data)).toEqual([decision]);
    expect(activeOnly.data.appliedFilters.includeInactive).toBeUndefined();
  });

  test("파생물이 맞아 원본 한 줄로 접힐 때 원본의 상태가 요청 밖이면 그 줄은 나오지 않는다", async () => {
    const origin = await saved("store_memory", { content: "분기 결산 보고서는 재무팀이 작성해서 이사회에 올린다." });
    const child = await store.addNode({
      content: "외벽 도장 공사는 비가 오지 않는 주에만 진행한다.", memoryType: "fact", sourceType: "llm_extract", author: "owner",
    });
    await store.addEdge({ sourceId: child, targetId: origin, relation: "merged_into", provenance: "system", sourceNodeId: origin, weight: 1 });
    db.run(
      `UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory.status', 'disputed') WHERE id = ?`,
      [origin],
    );
    const query = "외벽 도장 공사는 언제 하나";
    const widened = await call("search_memory", { query, responseMode: "index", includeInactive: true });
    expect(idsOf(widened.data)).toContain(origin);

    const asked = await call("search_memory", { query, responseMode: "index", status: ["active", "superseded"] });
    expect(idsOf(asked.data)).not.toContain(origin);
    const askedDisputed = await call("search_memory", { query, responseMode: "index", status: ["active", "disputed"] });
    expect(idsOf(askedDisputed.data)).toContain(origin);
  });

  test("휴지통은 상태 값이 아니므로 입력 오류다", async () => {
    const res = await client.callTool({ name: "search_memory", arguments: { query: "배포", status: ["trashed"] } });
    expect(res.isError).toBe(true);
  });
});

describe("search_memory autoDateRange · dateRange.source", () => {
  const CONTENT = "정기 회의록은 공유 폴더 안의 회의 하위 폴더에 모아 둔다.";
  const QUERY = "3월 정기 회의록은 어디에 모아 두나";

  test("질의의 날짜 말은 기본으로 거름이 되고 출처가 query 로 드러난다. autoDateRange:false 면 끈다", async () => {
    const id = await saved("store_memory", { content: CONTENT });
    const auto = await call("search_memory", { query: QUERY, responseMode: "index" });
    expect(auto.data.appliedFilters.dateRange?.source).toBe("query");
    expect(idsOf(auto.data)).not.toContain(id);

    const off = await call("search_memory", { query: QUERY, responseMode: "index", autoDateRange: false });
    expect(off.data.appliedFilters.dateRange).toBeUndefined();
    expect(idsOf(off.data)).toContain(id);
  });

  test("since/until 을 주면 출처가 arguments 이고 autoDateRange:false 여도 적용된다", async () => {
    await saved("store_memory", { content: CONTENT });
    const res = await call("search_memory", {
      query: QUERY, responseMode: "index", since: "2020-01-01", until: "2020-01-31", autoDateRange: false,
    });
    // basis·savedOnlyIds 는 단계 E 작업 E2b(설계 6.1) — 검색은 저장 날짜도 보고, 돌려준 줄이 없으니 저장 날짜로만 맞은 줄도 없다.
    expect(res.data.appliedFilters.dateRange).toEqual({
      since: "2020-01-01", until: "2020-01-31", source: "arguments", basis: "event_or_saved", savedOnlyIds: [],
    });
  });
});

describe("조건 완화 2회차", () => {
  test("날짜 + inputKind + 칸 필터로 0건 → relaxFilters → 결과가 모두 그 종류이고 appliedFilters.inputKind 가 남는다", async () => {
    const { decision, question } = await saveDeployPair();
    const strict = await call("search_memory", {
      query: "배포 시각은 언제인가", responseMode: "index", inputKind: ["decision"],
      since: "2020-01-01", until: "2020-01-31", fieldFilters: [{ key: "없는칸", value: "없는값" }],
    });
    expect(strict.data.results).toEqual([]);
    expect(strict.data.relaxed).toBe(false);

    const relaxed = await call("search_memory", {
      query: "배포 시각은 언제인가", responseMode: "index", inputKind: ["decision"],
      since: "2020-01-01", until: "2020-01-31", fieldFilters: [{ key: "없는칸", value: "없는값" }],
      relaxFilters: true,
    });
    expect(relaxed.data.relaxed).toBe(true);
    expect(idsOf(relaxed.data)).toEqual([decision]);
    expect(idsOf(relaxed.data)).not.toContain(question);
    expect(relaxed.data.appliedFilters.inputKind).toEqual(["decision"]);
    expect(relaxed.data.appliedFilters.dateRange).toBeUndefined();
  });

  test("status 로 넓힌 보기도 2회차에 남는다", async () => {
    const { question } = await saveDeployPair();
    db.run(
      `UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory.status', 'disputed') WHERE id = ?`,
      [question],
    );
    const relaxed = await call("search_memory", {
      query: "배포 시각은 언제인가", responseMode: "index", status: ["disputed"],
      since: "2020-01-01", until: "2020-01-31", relaxFilters: true,
    });
    expect(relaxed.data.relaxed).toBe(true);
    expect(idsOf(relaxed.data)).toEqual([question]);
    expect(relaxed.data.appliedFilters.status).toEqual(["disputed"]);
    expect(relaxed.data.appliedFilters.includeInactive).toBe(true);
  });
});

describe("list_recent", () => {
  test("inputKind·status 로 거른다. 종류 칸 없는 옛 글은 종류 필터에 안 든다", async () => {
    const { decision, question } = await saveDeployPair();
    const old = await store.addNode({ content: "종류 칸이 없는 옛 메모", sourceType: "auto_capture" });
    const all = await call("list_recent", {});
    expect(all.data.memories.map((m: any) => m.id)).toEqual(expect.arrayContaining([decision, question, old]));

    const kinds = await call("list_recent", { inputKind: ["decision", "question"] });
    expect(kinds.data.memories.map((m: any) => m.id).sort()).toEqual([decision, question].sort());

    db.run(
      `UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory.status', 'disputed') WHERE id = ?`,
      [question],
    );
    const disputed = await call("list_recent", { status: ["disputed"] });
    expect(disputed.data.memories.map((m: any) => m.id)).toEqual([question]);
    const active = await call("list_recent", { status: ["active"] });
    expect(active.data.memories.map((m: any) => m.id)).not.toContain(question);
  });

  test("openConflicts: contradicts 엣지로 이어진 두 기억이 둘 다 나오고 conflicts 에 서로가 든다", async () => {
    const a = await saved("store_memory", { content: "백업은 매일 새벽 두 시에 돌린다." });
    const b = await saved("store_memory", { content: "백업은 매주 일요일에만 돌린다." });
    const lone = await saved("store_memory", { content: "충돌과 상관없는 점심 메뉴 메모." });
    await store.addEdge({ sourceId: b, targetId: a, relation: "contradicts", provenance: "system", sourceNodeId: b, weight: 0.9 });

    const res = await call("list_recent", { openConflicts: true });
    const byId = new Map<number, any>(res.data.memories.map((m: any) => [m.id, m]));
    expect([...byId.keys()].sort()).toEqual([a, b].sort());
    expect(byId.has(lone)).toBe(false);
    expect(byId.get(a).conflicts).toEqual([b]);
    expect(byId.get(b).conflicts).toEqual([a]);

    const limited = await call("list_recent", { openConflicts: true, limit: 1 });
    expect(limited.data.memories).toHaveLength(1);
  });

  test("openConflicts: 충돌이 추출 문장끼리 난 것이면 그 문장의 원본이 올라와 실리고 conflicts 에 상대 문장이 든다", async () => {
    const originA = await saved("store_memory", { content: "물류 창고의 출입 기록은 종이 장부에 남긴다." });
    const originB = await saved("store_memory", { content: "방문객 안내문은 로비 게시판에 붙인다." });
    const lone = await saved("store_memory", { content: "충돌과 상관없는 복사기 소모품 메모." });
    const childOf = async (origin: number, content: string) => {
      const child = await store.addNode({ content, memoryType: "fact", sourceType: "llm_extract", author: "owner" });
      await store.addEdge({ sourceId: child, targetId: origin, relation: "merged_into", provenance: "system", sourceNodeId: origin, weight: 1 });
      return child;
    };
    const childA = await childOf(originA, "출입 기록은 전부 전산으로만 남긴다.");
    const childB = await childOf(originB, "출입 기록은 종이 장부로만 남긴다.");
    await store.addEdge({ sourceId: childB, targetId: childA, relation: "contradicts", provenance: "system", sourceNodeId: childB, weight: 0.9 });

    const res = await call("list_recent", { openConflicts: true });
    const byId = new Map<number, any>(res.data.memories.map((m: any) => [m.id, m]));
    expect([...byId.keys()].sort()).toEqual([originA, originB].sort());
    expect(byId.has(lone)).toBe(false);
    expect(byId.has(childA)).toBe(false);
    expect(byId.get(originA).conflicts).toEqual([childB]);
    expect(byId.get(originB).conflicts).toEqual([childA]);
  });

  test("openConflicts 는 inputKind 와 함께 주면 그 조건도 건다", async () => {
    const a = await saved("save_decision", { content: "백업은 매일 새벽 두 시에 돌린다." });
    const b = await saved("save_question", { content: "백업은 매주 일요일에만 돌려도 되는지 모르겠다." });
    await store.addEdge({ sourceId: b, targetId: a, relation: "contradicts", provenance: "system", sourceNodeId: b, weight: 0.9 });
    const res = await call("list_recent", { openConflicts: true, inputKind: ["decision"] });
    expect(res.data.memories.map((m: any) => m.id)).toEqual([a]);
  });

  test("해소된 충돌(한쪽 철회)은 열린 충돌 목록에 안 든다", async () => {
    const a = await saved("store_memory", { content: "주차는 지하 이층에 한다." });
    const b = await saved("store_memory", { content: "주차는 지상 별관에 한다." });
    await store.addEdge({ sourceId: b, targetId: a, relation: "contradicts", provenance: "system", sourceNodeId: b, weight: 0.9 });
    db.run(
      `UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory.status', 'retracted') WHERE id = ?`,
      [b],
    );
    const res = await call("list_recent", { openConflicts: true });
    expect(res.data.memories).toEqual([]);
  });
});
