/**
 * conflicts.int.test.ts — 충돌을 푸는 REST 네 경로(2026-12-08 단계 C 설계 6.4·6.6, 작업 C-5).
 *
 * 실제 인증 관문(createAuthGate + 실제 토큰 저장소) + 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 라우트 등록 함수.
 * 충돌 엣지는 충돌 검사가 남기는 모양 그대로 직접 넣는다. 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { SseTokenStore, type TokenScope } from "../../federation/sse-tokens.ts";
import { createAuthGate } from "../auth-gate.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import type { MemoryApiDeps } from "../types.ts";
import { registerMemoriesRoutes } from "./memories.ts";
import { registerConflictRoutes } from "./conflicts.ts";
import { readConflictDismissals } from "../../memory/conflict-dismissal.ts";

const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
let dir: string;
let app: Hono;
let tokens: Record<TokenScope, string>;

beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bara-conflict-routes-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  const tokenStore = new SseTokenStore(join(dir, "tokens.json"));
  app = new Hono({ strict: false });
  app.use("*", createAuthGate({
    sseTokens: tokenStore, remoteAddrOf: () => "127.0.0.1", getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  const deps: MemoryApiDeps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings,
  };
  registerMemoriesRoutes(app, deps);
  registerConflictRoutes(app, deps);
  tokens = {
    "read-only": tokenStore.issueToken("reader-client", undefined, undefined, "read-only"),
    "mcp-standard": tokenStore.issueToken("standard-client", undefined, undefined, "mcp-standard"),
    full: tokenStore.issueToken("owner-client", undefined, undefined, "full"),
  };
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

async function call(scope: TokenScope, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${tokens[scope]}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text.length > 0 ? JSON.parse(text) : null };
}

async function flaggedPair(label: string, projectId?: string) {
  const older = await store.addNode({ content: `가상 ${label} 도서관은 월요일에 쉰다`, ...(projectId ? { project_id: projectId } : {}) });
  const newer = await store.addNode({ content: `가상 ${label} 도서관은 월요일에도 연다`, ...(projectId ? { project_id: projectId } : {}) });
  await store.addEdge({ sourceId: newer, targetId: older, relation: "contradicts", provenance: "system", sourceNodeId: newer, weight: 0.7 });
  return { older, newer };
}

async function dismissals(id: number) {
  return readConflictDismissals((await store.getNode(id))!.metadata);
}

describe("권한 — 경로 × 토큰 권한", () => {
  test("GET /conflicts 는 세 권한 모두 읽는다", async () => {
    await flaggedPair("구름");
    for (const scope of ["read-only", "mcp-standard", "full"] as const) {
      const res = await call(scope, "GET", "/conflicts");
      expect(`${scope}: ${res.status}`).toBe(`${scope}: 200`);
      expect(res.body.total).toBe(1);
    }
  });

  test("쓰기 세 경로는 읽기 전용이면 403, mcp-standard·full 은 처리되고 행위자는 토큰 이름이다", async () => {
    const pairs = { "read-only": await flaggedPair("안개"), "mcp-standard": await flaggedPair("이슬"), full: await flaggedPair("서리") };
    for (const scope of ["read-only", "mcp-standard", "full"] as const) {
      const { older, newer } = pairs[scope];
      const dismissed = await call(scope, "POST", "/conflicts/dismiss", { aId: older, bId: newer, reason: "다른 지점" });
      const replacement = await store.addNode({ content: `가상 ${scope} 안내소는 새 건물로 옮겼다` });
      const old = await store.addNode({ content: `가상 ${scope} 안내소는 옛 건물에 있다` });
      const superseded = await call(scope, "POST", `/memories/${old}/supersede`, { replacementId: replacement, expectedRevision: 0, requestId: `sup-${scope}` });
      const withdrawn = await store.addNode({ content: `가상 ${scope} 안내소 전화번호는 바뀌었다` });
      const retracted = await call(scope, "POST", `/memories/${withdrawn}/retract`, { expectedRevision: 0, requestId: `ret-${scope}` });
      if (scope === "read-only") {
        expect([dismissed.status, superseded.status, retracted.status]).toEqual([403, 403, 403]);
        expect(await dismissals(older)).toEqual([]);
        continue;
      }
      expect(`${scope}: ${[dismissed.status, superseded.status, retracted.status]}`).toBe(`${scope}: 200,200,200`);
      const expectedActor = scope === "full" ? "owner-client" : "standard-client";
      expect(await dismissals(older)).toEqual([expect.objectContaining({ otherId: newer, actor: expectedActor, reason: "다른 지점" })]);
      expect(await dismissals(newer)).toEqual([expect.objectContaining({ otherId: older, actor: expectedActor })]);
      expect(superseded.body.node.metadata.sharedMemory).toMatchObject({ status: "superseded", supersededBy: replacement });
      expect(retracted.body.node.metadata.sharedMemory).toMatchObject({ status: "retracted" });
      const editor = db.query("SELECT editor FROM memory_revisions WHERE old_node_id = ? AND edit_source = 'shared_memory'").get(withdrawn) as { editor: string };
      expect(editor.editor).toBe(expectedActor);
    }
  });
});

describe("목록·충돌 아님·대체·철회", () => {
  test("목록에 나오고, 충돌 아님 뒤 사라지며, 다시 부르면 alreadyDismissed", async () => {
    const { older, newer } = await flaggedPair("바람");
    const listed = await call("full", "GET", "/conflicts");
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ total: 1, nextCursor: null });
    expect(listed.body.items[0]).toMatchObject({ left: { id: older, status: "active" }, right: { id: newer }, similarity: 0.7 });
    const dismissed = await call("full", "POST", "/conflicts/dismiss", { aId: older, bId: newer });
    expect(dismissed).toEqual({ status: 200, body: { pair: [older, newer], alreadyDismissed: false, reconciledNodeIds: [] } });
    expect((await call("full", "GET", "/conflicts")).body).toEqual({ items: [], nextCursor: null, total: 0 });
    expect((await call("full", "POST", "/conflicts/dismiss", { aId: newer, bId: older })).body.alreadyDismissed).toBe(true);
  });

  test("대체 뒤 목록 0, 낡은 개정 번호는 CONFLICT 409, 없는 기억은 404", async () => {
    const { older, newer } = await flaggedPair("햇살");
    const stale = await call("full", "POST", `/memories/${older}/supersede`, { replacementId: newer, expectedRevision: 5, requestId: "stale" });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "CONFLICT", nodeId: older, currentRevision: 0 });
    const replaced = await call("full", "POST", `/memories/${older}/supersede`, { replacementId: newer, expectedRevision: 0, requestId: "adopt" });
    expect(replaced.status).toBe(200);
    expect((await call("full", "GET", "/conflicts")).body.total).toBe(0);
    const missing = await call("full", "POST", "/memories/99999/retract", { expectedRevision: 0, requestId: "missing" });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("NOT_FOUND");
    const invalid = await call("full", "POST", `/memories/${newer}/retract`, { expectedRevision: "0", requestId: "bad" });
    expect(invalid.status).toBe(400);
  });

  test("엣지 없는 쌍은 404 CONFLICT_NOT_FOUND, 같은 id 는 400, 없는 기억은 404 NOT_FOUND", async () => {
    const a = await store.addNode({ content: "가상 들판 정류장은 첫차가 여섯 시다" });
    const b = await store.addNode({ content: "가상 들판 정류장은 막차가 열한 시다" });
    const none = await call("full", "POST", "/conflicts/dismiss", { aId: a, bId: b });
    expect(none.status).toBe(404);
    expect(none.body.code).toBe("CONFLICT_NOT_FOUND");
    expect((await call("full", "POST", "/conflicts/dismiss", { aId: a, bId: a })).status).toBe(400);
    const missing = await call("full", "POST", "/conflicts/dismiss", { aId: a, bId: 99999 });
    expect(missing).toMatchObject({ status: 404, body: { code: "NOT_FOUND" } });
  });

  test("잘못된 limit·cursor 는 400, 모르는 프로젝트는 UNKNOWN_PROJECT 400, 아는 프로젝트 값은 거른다", async () => {
    await flaggedPair("노을", "가상정원모임");
    await flaggedPair("새벽");
    for (const query of ["limit=0", "limit=101", "limit=abc", "cursor=not-a-cursor!"]) {
      expect(`${query}: ${(await call("read-only", "GET", `/conflicts?${query}`)).status}`).toBe(`${query}: 400`);
    }
    const unknown = await call("read-only", "GET", "/conflicts?projectId=없는모임");
    expect(unknown).toMatchObject({ status: 400, body: { code: "UNKNOWN_PROJECT" } });
    const scoped = await call("read-only", "GET", `/conflicts?projectId=${encodeURIComponent("가상정원모임")}`);
    expect(scoped.status).toBe(200);
    expect(scoped.body.total).toBe(1);
    expect(scoped.body.items[0].left.projectId).toBe("가상정원모임");
    const paged = await call("read-only", "GET", "/conflicts?limit=1");
    expect(paged.body.items).toHaveLength(1);
    const next = await call("read-only", "GET", `/conflicts?limit=1&cursor=${paged.body.nextCursor}`);
    expect(next.body).toMatchObject({ total: 2, nextCursor: null });
    expect(next.body.items[0].left.id).not.toBe(paged.body.items[0].left.id);
  });
});

describe("위조 방지·기록 보존", () => {
  test("POST /memories 의 metadata.conflictDismissals 는 400 으로 거른다", async () => {
    const forged = await call("full", "POST", "/memories", {
      content: "가상 등대 관리소는 밤에만 연다",
      metadata: { conflictDismissals: [{ otherId: 1, selfClaimHash: "x", otherClaimHash: "y", dismissedAt: "2026-12-08 00:00:00", actor: "forger" }] },
    });
    expect(forged.status).toBe(400);
    expect(forged.body.error).toContain("metadata.conflictDismissals");
    expect(db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get()).toEqual({ n: 0 });
  });

  test("PATCH /memories/:id 는 metadata 칸을 받지 않고, 본문을 고쳐도 충돌 아님 기록은 남는다", async () => {
    const { older, newer } = await flaggedPair("물결");
    await call("full", "POST", "/conflicts/dismiss", { aId: older, bId: newer });
    const edited = await call("full", "PATCH", `/memories/${newer}`, {
      content: "가상 물결 도서관은 이제 화요일에 쉰다", expectedRevision: 0,
      metadata: { conflictDismissals: [] },
    });
    expect(edited.status).toBe(200);
    expect(await dismissals(newer)).toEqual([expect.objectContaining({ otherId: older })]);
    expect(await dismissals(older)).toEqual([expect.objectContaining({ otherId: newer })]);
  });
});
