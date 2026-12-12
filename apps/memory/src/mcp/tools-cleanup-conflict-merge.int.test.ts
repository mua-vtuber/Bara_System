/**
 * mcp/tools-cleanup-conflict-merge.int.test.ts — MCP 로 충돌 정리·중복 합치기 두 단계가 실제로 도는가(2026-12-08 단계 F 설계 5.7,
 * 5.9-7).
 *
 * 실제 bge-m3 + 실제 SqliteMemoryStore + 실제 인증 관문 + Bun.serve + SDK StreamableHTTPClientTransport
 * (tools-cleanup.int.test.ts harness 와 같은 방식). 후보 조회 → 제출 → 무산출 신고를 도구로 부르고 DB 의 제안·원장을 본다.
 * 이 경로는 LLM 을 부르지 않는다(판정은 도구를 부르는 외부 AI 몫) — 그래서 LLM 서버를 띄우지 않는다. 가짜 객체 없음.
 * 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { EMBEDDING_CONFLICT_THRESHOLDS, EMBEDDING_DIMENSIONS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { SseTokenStore } from "../federation/sse-tokens.ts";
import { resolveConflictBand } from "../memory/conflict-band.ts";
import { getStageResult } from "../memory/cleanup-deep-pass/stage-results-ledger.ts";
import { pairKeyOf } from "../memory/cleanup-deep-pass/conflict-merge-candidate-query.ts";
import { createAuthGate } from "../server-internal/auth-gate.ts";
import type { MemoryApiDeps } from "../server-internal/types.ts";
import { flaggedPair, settleConflictScan } from "../server-internal/cleanup-apply/test-utils/conflict-merge-fixtures.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { registerMcpRoutes } from "./server.ts";

const DIM = EMBEDDING_DIMENSIONS["bge-m3"];

let embedder: Bgem3Embedder;
let tmpDir: string;
let db: Database;
let store: SqliteMemoryStore;
let settings: MemorySettings;
let deps: MemoryApiDeps;
let server: ReturnType<typeof Bun.serve>;
let client: Client;

beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "bara-mcp-conflict-merge-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: DIM });
  store = new SqliteMemoryStore(db, embedder);
  settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  deps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store,
    retriever: undefined as unknown as MemoryApiDeps["retriever"],
    assembler: undefined as unknown as MemoryApiDeps["assembler"],
    getSettings: () => settings,
    conflictBand: resolveConflictBand(settings.search, EMBEDDING_CONFLICT_THRESHOLDS["bge-m3"]),
  };
  const inner = new Hono({ strict: false });
  registerMcpRoutes(inner, deps);
  const sseTokens = new SseTokenStore(join(tmpDir, "tokens.json"));
  const token = sseTokens.issueToken("claude-code");
  const outer = new Hono({ strict: false });
  outer.use("*", createAuthGate({ sseTokens, remoteAddrOf: () => "127.0.0.1", getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes }));
  outer.route("/", inner);
  server = Bun.serve({ port: 0, fetch: outer.fetch });
  client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
});
afterEach(async () => {
  await client.close();
  server.stop(true);
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

function json(res: Awaited<ReturnType<Client["callTool"]>>): any {
  return JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
}
const proposalCount = () => (db.query("SELECT COUNT(*) AS n FROM cleanup_proposals").get() as { n: number }).n;

test("tools/list — 단계 열거에 두 단계, 제출 kind 열거에 두 종류가 있다", async () => {
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  const stageEnum = (tools.get("cleanup_list_candidates")!.inputSchema.properties!.stage as { enum: string[] }).enum;
  expect(stageEnum).toEqual(expect.arrayContaining(["conflictResolve", "duplicateMerge"]));
  const kindEnum = (tools.get("cleanup_submit_proposal")!.inputSchema.properties!.kind as { enum: string[] }).enum;
  expect(kindEnum).toEqual(expect.arrayContaining(["conflict_resolve", "memory_merge"]));
  const payloadText = (tools.get("cleanup_submit_proposal")!.inputSchema.properties!.payload as { description: string }).description;
  expect(payloadText).toContain("conflictResolve: {decision, reason}");
  expect(payloadText).toContain("duplicateMerge: {survivorId, reason}");
});

test("conflictResolve — 도구로 후보를 받아 제출하면 제안 1행과 원장 completed, 다시 조회하면 빠진다", async () => {
  const pair = await flaggedPair(store, "공방");
  const listed = json(await client.callTool({ name: "cleanup_list_candidates", arguments: { stage: "conflictResolve" } }));
  expect(listed.count).toBe(1);
  expect(typeof listed.shared.instruction).toBe("string");
  const c = listed.candidates[0];
  expect(c.targetKey).toBe(pairKeyOf(pair.older, pair.newer));
  const submitted = await client.callTool({
    name: "cleanup_submit_proposal",
    arguments: {
      kind: "conflict_resolve", payload: { decision: "right_newer", reason: "오른쪽 본문이 더 나중 시점을 말한다" },
      candidate: { stage: "conflictResolve", targetKey: c.targetKey, inputFingerprint: c.inputFingerprint, stageVersion: c.stageVersion },
    },
  });
  expect(submitted.isError).toBeFalsy();
  expect(json(submitted).proposalId).toMatch(/^cp_/);
  expect(proposalCount()).toBe(1);
  expect(getStageResult(db, "conflict_resolve", c.targetKey)).toMatchObject({ status: "completed" });
  expect(json(await client.callTool({ name: "cleanup_list_candidates", arguments: { stage: "conflictResolve" } })).count).toBe(0);
});

test("duplicateMerge — 도구로 후보를 받아 무산출 신고하면 completed_noop, 제출 kind 를 바꿔 내면 INVALID_INPUT", async () => {
  const texts = ["가상 도시 바람시의 시립 도서관은 매주 월요일에 쉰다.", "가상 도시 바람시 시립 도서관은 매주 월요일마다 쉰다."];
  const a = await store.addNode({ content: texts[0]! });
  const b = await store.addNode({ content: texts[1]! });
  settleConflictScan(db, a);
  settleConflictScan(db, b);
  const listed = json(await client.callTool({ name: "cleanup_list_candidates", arguments: { stage: "duplicateMerge" } }));
  expect(listed.count).toBe(1);
  const c = listed.candidates[0];
  const candidate = { stage: "duplicateMerge", targetKey: c.targetKey, inputFingerprint: c.inputFingerprint, stageVersion: c.stageVersion };
  const wrongKind = await client.callTool({
    name: "cleanup_submit_proposal", arguments: { kind: "conflict_resolve", payload: { decision: "keep_both", reason: "이유" }, candidate },
  });
  expect(wrongKind.isError).toBe(true);
  expect(json(wrongKind).code).toBe("INVALID_INPUT");
  const noFinding = await client.callTool({ name: "cleanup_report_no_finding", arguments: candidate });
  expect(noFinding.isError).toBeFalsy();
  expect(getStageResult(db, "memory_merge", c.targetKey)).toMatchObject({ status: "completed_noop" });
  expect(proposalCount()).toBe(0);
});

test("duplicateMerge — survivorId 만 낸 제출이 받아들여지고, 꺼지면 후보 조회가 DISABLED", async () => {
  const texts = ["가상 마을 별빛리의 우체국은 토요일 오전에만 연다.", "가상 마을 별빛리 우체국은 토요일 오전에만 문을 연다."];
  const a = await store.addNode({ content: texts[0]! });
  const b = await store.addNode({ content: texts[1]! });
  settleConflictScan(db, a);
  settleConflictScan(db, b);
  const c = json(await client.callTool({ name: "cleanup_list_candidates", arguments: { stage: "duplicateMerge" } })).candidates[0];
  const submitted = await client.callTool({
    name: "cleanup_submit_proposal",
    arguments: {
      kind: "memory_merge", payload: { survivorId: b, reason: "문을 연다는 표현이 더 분명하다" },
      candidate: { stage: "duplicateMerge", targetKey: c.targetKey, inputFingerprint: c.inputFingerprint, stageVersion: c.stageVersion },
    },
  });
  expect(submitted.isError).toBeFalsy();
  expect(proposalCount()).toBe(1);

  settings.cleanupDeepPass.duplicateMerge.enabled = false;
  const disabled = await client.callTool({ name: "cleanup_list_candidates", arguments: { stage: "duplicateMerge" } });
  expect(disabled.isError).toBe(true);
  expect(json(disabled).code).toBe("DISABLED");
});
