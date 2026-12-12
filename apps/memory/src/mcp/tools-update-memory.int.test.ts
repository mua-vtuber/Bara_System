/**
 * mcp/tools-update-memory.int.test.ts — update_memory 보강(2026-12-08 단계 C 작업 C-6, 설계 7.3·7.4).
 *
 * 실제 SQLite + sqlite-vec + 실제 bge-m3 + 실제 MCP Client(Streamable HTTP, 인증 게이트 통과). 충돌 재검사는 실제
 * ConflictScanQueue 를 쓴다 — 판정이 필요한 시험은 실제 로컬 Ollama 판정기로 돌고, Ollama 가 없으면 이유를 적은 경고와
 * 함께 그 시험만 건너뛴다. 판정이 필요 없는 시험은 판정기가 꺼진 실제 판정기(createTestConflictScan 기본)를 넣는다.
 * 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Database } from "bun:sqlite";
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
import { registerMcpRoutes } from "./server.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import type { MemoryApiDeps } from "../server-internal/types.ts";
import { createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";
import {
  createOllamaConflictJudge, ollamaJudgeAvailable, ollamaJudgeSkipMessage,
} from "../test-utils/conflict-judge-ollama.ts";
import { DEFAULT_EMBEDDER_MODEL, EMBEDDING_CONFLICT_THRESHOLDS } from "../embedding/factory.ts";
import { readConflictDismissals } from "../memory/conflict-dismissal.ts";
import { REGEX_ATOM_SOURCE } from "../memory/shared-memory-contract.ts";
import {
  contentWithReplacedTags, replaceHashtagEdges, sharedDerivedNotMovedWarning,
} from "../server-internal/routes/memories-shared.ts";

const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
let dir: string;
let server: ReturnType<typeof Bun.serve>;
let client: Client;
let deps: MemoryApiDeps;

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bara-update-memory-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  const tokens = new SseTokenStore(join(dir, "tokens.json"));
  const app = new Hono({ strict: false });
  app.use("*", createAuthGate({
    sseTokens: tokens, remoteAddrOf: () => "127.0.0.1", getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  deps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings,
    conflictScan: createTestConflictScan(store, embedder),
  };
  registerMcpRoutes(app, deps);
  server = Bun.serve({ port: 0, fetch: app.fetch, idleTimeout: 60 });
  client = new Client({ name: "ai-a", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${tokens.issueToken("ai-a")}` } },
  }));
});
afterEach(async () => {
  await deps.conflictScan?.stop();
  await client.close();
  server.stop(true);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { error: result.isError === true, data: JSON.parse(content[0]!.text) };
}

function contradictsBetween(a: number, b: number): number {
  return (db.query(`SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts'
    AND ((source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?))`).get(a, b, b, a) as { n: number }).n;
}

/** 노드와 그 이름의 개념 사이 연결 수(콜론 태그는 role='classification', 콜론 없는 태그는 role='tag' 로 붙는다). */
function tagEdgeCount(nodeId: number, conceptName: string): number {
  return (db.query(`SELECT COUNT(*) AS n FROM node_concept_edges e JOIN concept_nodes c ON c.concept_id = e.concept_id
    WHERE e.node_id = ? AND c.name = ?`).get(nodeId, conceptName) as { n: number }).n;
}

/** 판정이 필요한 시험 — 실제 Ollama 판정기를 단 대기열로 바꾼다. */
async function useOllamaQueue(): Promise<NonNullable<MemoryApiDeps["conflictScan"]>> {
  await deps.conflictScan?.stop();
  const queue = createTestConflictScan(store, embedder, {
    judge: createOllamaConflictJudge(), simLow: EMBEDDING_CONFLICT_THRESHOLDS[DEFAULT_EMBEDDER_MODEL].conflictLow,
  });
  deps.conflictScan = queue;
  return queue;
}

test("철회된 기억은 고칠 수 없다", async () => {
  const saved = await call("store_memory", { content: "가상 솔숲 약수터는 새벽 다섯 시에 연다." });
  const retracted = await call("retract_memory", { id: saved.data.id, expectedRevision: 0, requestId: "withdraw-spring" });
  expect(retracted.error).toBe(false);
  const edited = await call("update_memory", {
    id: saved.data.id, content: "가상 솔숲 약수터는 새벽 여섯 시에 연다.", expectedRevision: 1, requestId: "revive-spring",
  });
  expect(edited).toMatchObject({ error: true, data: { code: "INVALID_INPUT", message: "retracted memory cannot be edited" } });
  const node = (await store.getNode(saved.data.id))!;
  expect(node.content).toBe("가상 솔숲 약수터는 새벽 다섯 시에 연다.");
  expect(node.metadata.sharedMemory).toMatchObject({ status: "retracted", revision: 1 });
});

test("disputed 기억을 고쳐도 disputed 로 남는다", async () => {
  // hide 방식에서 충돌 후보가 된 기억의 모양(상태 disputed)을 행에 직접 둔다.
  const saved = await call("store_memory", { content: "가상 바람골 전망대는 매주 월요일에 쉰다." });
  db.query("UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory.status', 'disputed') WHERE id = ?")
    .run(saved.data.id);
  const edited = await call("update_memory", {
    id: saved.data.id, content: "가상 바람골 전망대는 매주 화요일에 쉰다.", expectedRevision: 0, requestId: "edit-disputed",
  });
  expect(edited.error).toBe(false);
  expect(edited.data.revision).toBe(1);
  expect(edited.data.node.metadata.sharedMemory).toMatchObject({ status: "disputed", revision: 1 });
  expect((await store.getNode(saved.data.id))!.metadata.sharedMemory).toMatchObject({ status: "disputed", revision: 1 });
});

test("고친 뒤 새 충돌을 찾는다", async () => {
  if (!(await ollamaJudgeAvailable())) {
    console.warn(ollamaJudgeSkipMessage("고친 뒤 새 충돌을 찾는다"));
    return;
  }
  const queue = await useOllamaQueue();
  const older = await call("store_memory", { content: "가상 언덕 빵집은 매주 화요일에 문을 닫는다." });
  const newer = await call("store_memory", { content: "가상 언덕 빵집은 단팥빵이 유명하다." });
  await queue.drain();
  expect(contradictsBetween(older.data.id, newer.data.id)).toBe(0);
  const edited = await call("update_memory", {
    id: newer.data.id, content: "가상 언덕 빵집은 화요일에도 문을 연다.", expectedRevision: 0, requestId: "edit-into-conflict",
  });
  expect(edited.error).toBe(false);
  expect(edited.data.warnings).toEqual([]);
  // 수정 응답은 판정을 기다리지 않는다 — 엣지는 대기열 판정 뒤에 생긴다(판정 R79).
  await queue.drain();
  expect(contradictsBetween(older.data.id, newer.data.id)).toBe(1);
}, 300_000);

test("태그 교체는 옛 태그 연결을 지운다", async () => {
  const saved = await call("store_memory", { content: "#주제:가상가지, 가상 등대는 해 질 녘에 불을 켠다." });
  expect(tagEdgeCount(saved.data.id, "가상가지")).toBe(1);
  const edited = await call("update_memory", {
    id: saved.data.id, tags: "#주제:가상나무,", expectedRevision: 0, requestId: "swap-tag",
  });
  expect(edited.error).toBe(false);
  expect(edited.data.node.content).toBe("가상 등대는 해 질 녘에 불을 켠다.\n\n#주제:가상나무,");
  expect(tagEdgeCount(saved.data.id, "가상가지")).toBe(0);
  expect(tagEdgeCount(saved.data.id, "가상나무")).toBe(1);
  // tags: "" 는 태그를 모두 뗀다.
  const cleared = await call("update_memory", { id: saved.data.id, tags: "", expectedRevision: 1, requestId: "clear-tags" });
  expect(cleared.data.node.content).toBe("가상 등대는 해 질 녘에 불을 켠다.");
  expect(tagEdgeCount(saved.data.id, "가상나무")).toBe(0);
}, 60_000);

test("update_memory 입력: content·tags 가 둘 다 없거나 tags 가 태그 줄이 아니면 INVALID_INPUT, content 만 보내면 태그를 지킨다", async () => {
  const saved = await call("store_memory", { content: "#장소:가상섬, 가상 섬 선착장은 정오에 배가 뜬다." });
  const none = await call("update_memory", { id: saved.data.id, expectedRevision: 0, requestId: "nothing" });
  expect(none).toMatchObject({ error: true, data: { code: "INVALID_INPUT" } });
  const notTags = await call("update_memory", { id: saved.data.id, tags: "#장소:가상섬, 그리고 본문", expectedRevision: 0, requestId: "bad-tags" });
  expect(notTags).toMatchObject({ error: true, data: { code: "INVALID_INPUT" } });
  // 공백·줄바꿈만 든 tags 는 "태그를 모두 뗀다"("")가 아니라 입력 오류다(작업 Cx2) — 태그가 그대로 남는다.
  const blankTags = await call("update_memory", { id: saved.data.id, tags: "  \n ", expectedRevision: 0, requestId: "blank-tags" });
  expect(blankTags).toMatchObject({ error: true, data: { code: "INVALID_INPUT" } });
  expect((await store.getNode(saved.data.id))!.content).toContain("#장소:가상섬");
  const badDate = await call("update_memory", { id: saved.data.id, content: "가상 섬 선착장은 정오에 배가 뜬다.", validUntil: "내일", expectedRevision: 0, requestId: "bad-date" });
  expect(badDate).toMatchObject({ error: true, data: { code: "INVALID_INPUT" } });
  const bodyOnly = await call("update_memory", { id: saved.data.id, content: "가상 섬 선착장은 오후 한 시에 배가 뜬다.", expectedRevision: 0, requestId: "body-only" });
  expect(bodyOnly.error).toBe(false);
  // 기존 태그 보존(contentWithPreservedTags)은 지금과 같다 — 토큰을 다시 붙일 때 끝 쉼표는 남지 않는다.
  expect(bodyOnly.data.node.content).toBe("가상 섬 선착장은 오후 한 시에 배가 뜬다.\n\n#장소:가상섬");
});

test("태그만 바꾸면 충돌 아님 기록이 유지된다", async () => {
  if (!(await ollamaJudgeAvailable())) {
    console.warn(ollamaJudgeSkipMessage("태그만 바꾸면 충돌 아님 기록이 유지된다"));
    return;
  }
  const first = await call("save_preference", { content: "답변은 한국어로 해 주세요" });
  const second = await call("save_preference", { content: "앞으로 답변은 영어로 받고 싶다" });
  const [olderId, newerId] = [first.data.id as number, second.data.id as number];
  await store.addEdge({ sourceId: newerId, targetId: olderId, relation: "contradicts", provenance: "system", sourceNodeId: newerId, weight: 0.7 });
  const dismissed = await call("dismiss_conflict", { memoryId: newerId, otherId: olderId, reason: "쓰는 자리가 다르다" });
  expect(dismissed.error).toBe(false);
  const queue = await useOllamaQueue();
  const edited = await call("update_memory", { id: newerId, tags: "#주제:가상말투,", expectedRevision: 0, requestId: "tag-only" });
  expect(edited.error).toBe(false);
  await queue.drain();
  expect(readConflictDismissals((await store.getNode(newerId))!.metadata)).toHaveLength(1);
  expect(readConflictDismissals((await store.getNode(olderId))!.metadata)).toHaveLength(1);
  expect(contradictsBetween(olderId, newerId)).toBe(0);
}, 300_000);

test("유효기간을 줄 수 있다", async () => {
  const body = "가상 모래톱 야시장은 금요일 밤에 열린다.";
  const saved = await call("store_memory", { content: body });
  const ids = async () => ((await call("search_memory", { query: "모래톱 야시장" })).data.results as Array<{ id: number }>).map((r) => r.id);
  expect(await ids()).toContain(saved.data.id);
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const edited = await call("update_memory", {
    id: saved.data.id, content: body, validUntil: yesterday, expectedRevision: 0, requestId: "expire-market",
  });
  expect(edited.error).toBe(false);
  expect(edited.data.node.metadata.sharedMemory).toMatchObject({ status: "active", revision: 1, validUntil: yesterday });
  expect(await ids()).not.toContain(saved.data.id);
  // null 은 그 칸을 지운다.
  await call("update_memory", { id: saved.data.id, content: body, validUntil: null, expectedRevision: 1, requestId: "reopen-market" });
  expect((await store.getNode(saved.data.id))!.metadata.sharedMemory).not.toHaveProperty("validUntil");
  expect(await ids()).toContain(saved.data.id);
}, 60_000);

test("유효기간을 고쳐 기간 밖으로 나가면 그 기억 때문에만 확인 필요였던 상대가 풀린다(작업 Cx2)", async () => {
  const body = "가상 갈대섬 나루터는 오전 일곱 시에 첫 배가 뜬다.";
  const older = (await call("store_memory", { content: body, force: true })).data.id as number;
  const newer = (await call("store_memory", { content: "가상 갈대섬 나루터는 오전 아홉 시에 첫 배가 뜬다.", force: true })).data.id as number;
  const other = (await call("store_memory", { content: "가상 갈대섬 나루터의 첫 배는 정오에 뜬다.", force: true })).data.id as number;
  // hide 방식에서 충돌 후보가 된 모양을 행에 직접 둔다: newer → older 열린 충돌, newer 는 disputed.
  await store.addEdge({ sourceId: newer, targetId: older, relation: "contradicts", provenance: "system", sourceNodeId: newer, weight: 0.8 });
  db.query("UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory.status', 'disputed') WHERE id = ?").run(newer);
  const stateOf = async (id: number) => (await store.getNode(id))!.metadata.sharedMemory as Record<string, unknown>;
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  // 열린 상대가 하나 더 있으면(other) older 가 기간 밖으로 나가도 newer 는 그대로 disputed.
  await store.addEdge({ sourceId: newer, targetId: other, relation: "contradicts", provenance: "system", sourceNodeId: newer, weight: 0.8 });
  const expiredOlder = await call("update_memory", { id: older, content: body, validUntil: yesterday, expectedRevision: 0, requestId: "expire-older" });
  expect(expiredOlder.error).toBe(false);
  expect(await stateOf(newer)).toMatchObject({ status: "disputed", revision: 0 });

  // 마지막 열린 상대(other)도 기간 밖으로 나가면 newer 가 풀린다 — revision 이 오르고 이력 줄이 남는다.
  const otherBody = (await store.getNode(other))!.content;
  const expiredOther = await call("update_memory", { id: other, content: otherBody, validUntil: yesterday, expectedRevision: 0, requestId: "expire-other" });
  expect(expiredOther.error).toBe(false);
  expect(await stateOf(newer)).toMatchObject({ status: "active", revision: 1 });
  expect(await store.getRevisionsForNode(newer)).toHaveLength(1);
}, 60_000);

test("프로젝트를 바꿀 때 다른 프로젝트 원본과 함께 쓰이는 조각은 경고로 알린다", async () => {
  const alpha = await store.findOrCreateProject({ name: "가상알파" });
  const beta = await store.findOrCreateProject({ name: "가상베타" });
  const a = await store.addNode({ content: "가상 원본 하나: 회의 결론을 적는다. 배포는 금요일로 정했다.\n\n#프로젝트:가상알파,", project_id: alpha.projectId });
  const b = await store.addNode({ content: "가상 원본 둘: 다시 적는다. 배포는 금요일로 정했다.", project_id: beta.projectId });
  const fragment = await addFragment("배포는 금요일로 정했다.", a, null);
  expect(await addFragment("배포는 금요일로 정했다.", b, null)).toBe(fragment);
  const owned = await addFragment("회의 결론을 적는다.", a, alpha.projectId);

  const edited = await call("update_memory", { id: a, tags: "#프로젝트:가상감마,", expectedRevision: 0, requestId: "move-project" });
  expect(edited.error).toBe(false);
  const gamma = (await store.findProjectByNameOrAlias("가상감마")).project!;
  expect((await store.getNode(a))!.projectId).toBe(gamma.projectId);
  expect((await store.getNode(owned))!.projectId).toBe(gamma.projectId);
  expect((await store.getNode(fragment))!.projectId).toBeNull();
  expect(edited.data.warnings).toContain(sharedDerivedNotMovedWarning([fragment]));
}, 60_000);

test("replaceHashtagEdges 는 이 노드가 해시태그로 만든 태그 연결만 지우고 다시 잇는다", async () => {
  const id = await store.addNode({ content: "가상 숲길 안내판을 새로 단다.\n\n#가상새태그," });
  const other = await store.addNode({ content: "다른 가상 글\n\n#가상옛태그," });
  const concept = async (name: string) => store.findOrCreateTagConcept(name);
  const [oldTag, oldClass, llmTag, mentionTag, otherSource] = await Promise.all([
    concept("가상옛태그"), concept("가상옛분류"), concept("가상엘엘엠"), concept("가상언급"), concept("가상다른출처"),
  ]);
  const insert = db.query(`INSERT INTO node_concept_edges (node_id, concept_id, role, provenance, source_node_id) VALUES (?, ?, ?, ?, ?)`);
  insert.run(id, oldTag, "tag", "hashtag", id);              // 지울 줄: 뗀 콜론 없는 태그의 연결
  insert.run(id, oldClass, "classification", "hashtag", id); // 지울 줄: 뗀 콜론 태그의 연결
  insert.run(id, llmTag, "tag", "llm_extract", id);          // 다른 출처
  insert.run(id, mentionTag, "mention", "hashtag", id);      // 다른 역할
  insert.run(id, otherSource, "tag", "hashtag", other);    // 다른 노드가 만든 연결
  insert.run(other, oldTag, "tag", "hashtag", other);      // 다른 노드의 줄

  const warnings = await replaceHashtagEdges(store, deps, id, (await store.getNode(id))!.content);
  expect(warnings).toEqual([]);
  const rows = db.query(`SELECT node_id, concept_id, role, provenance, source_node_id FROM node_concept_edges
    WHERE node_id IN (?, ?) ORDER BY node_id, concept_id, role`).all(id, other) as Array<Record<string, unknown>>;
  const newTag = (db.query("SELECT concept_id FROM concept_nodes WHERE name = ?").get("가상새태그") as { concept_id: string }).concept_id;
  expect(rows).toEqual(expect.arrayContaining([
    { node_id: id, concept_id: llmTag, role: "tag", provenance: "llm_extract", source_node_id: id },
    { node_id: id, concept_id: mentionTag, role: "mention", provenance: "hashtag", source_node_id: id },
    { node_id: id, concept_id: otherSource, role: "tag", provenance: "hashtag", source_node_id: other },
    { node_id: other, concept_id: oldTag, role: "tag", provenance: "hashtag", source_node_id: other },
    { node_id: id, concept_id: newTag, role: "tag", provenance: "hashtag", source_node_id: id },
  ]));
  expect(rows.some((row) => row.node_id === id && (row.concept_id === oldTag || row.concept_id === oldClass))).toBe(false);
  expect(rows).toHaveLength(5);
});

test("contentWithReplacedTags 는 본문의 태그를 떼고 받은 태그 줄을 그대로 붙인다", () => {
  expect(contentWithReplacedTags("#옛:태그, 가상 본문 한 줄", "#새:태그,\n#둘째:태그")).toBe("가상 본문 한 줄\n\n#새:태그,\n#둘째:태그");
  expect(contentWithReplacedTags("가상 본문 한 줄\n\n#옛:태그,", "")).toBe("가상 본문 한 줄");
  expect(contentWithReplacedTags("#옛:태그,", "#새:태그,")).toBe("#새:태그,");
});

/** 정규식 조각 노드를 원본 계보로 붙인다(저장 경로가 만드는 모양과 같은 표시). */
async function addFragment(content: string, parentId: number, projectId: string | null): Promise<number> {
  return store.addNode({
    content, sourceType: "auto_capture", metadata: { source: REGEX_ATOM_SOURCE }, project_id: projectId,
    provenance: { kind: "derived", parentId, relation: "merged_into", edgeProvenance: "regex" },
  });
}
