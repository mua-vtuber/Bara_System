/**
 * conflict-merge-applied-list.int.test.ts — 적용된 충돌 정리·중복 합치기 제안을 목록에서 다시 찾아 되돌린다(판정 R98 F1cx).
 *
 * 실제 인증 관문 + 실제 토큰 저장소 + 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 라우트 등록 함수로
 * 승인 → GET ?status=applied 에 보임 → 그 목록의 id 로 되돌리기 → 목록에서 빠짐 을 잇는다(페이지를 다시 연 경우와 같은 길).
 * 가짜 객체 없음. 글은 모두 지어낸 것이다.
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
import { CleanupProposalsRepository } from "../../db/store-internal/cleanup-proposals-repository.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { SseTokenStore } from "../../federation/sse-tokens.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { createAuthGate } from "../auth-gate.ts";
import type { MemoryApiDeps } from "../types.ts";
import { registerCleanupProposalsRoutes } from "../routes/cleanup-proposals.ts";
import { flaggedPair, proposeConflict, proposeMerge, settleConflictScan, statusOf } from "./test-utils/conflict-merge-fixtures.ts";

const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
let repo: CleanupProposalsRepository;
let dir: string;
let app: Hono;
let fullToken: string;

beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bara-applied-list-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  repo = new CleanupProposalsRepository(db);
  const tokenStore = new SseTokenStore(join(dir, "tokens.json"));
  app = new Hono({ strict: false });
  app.use("*", createAuthGate({
    sseTokens: tokenStore, remoteAddrOf: () => "127.0.0.1", getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  const deps: MemoryApiDeps = { cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings };
  registerCleanupProposalsRoutes(app, deps);
  fullToken = tokenStore.issueToken("owner-client", undefined, undefined, "full");
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${fullToken}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text.length > 0 ? JSON.parse(text) : null };
}

const appliedIds = async (): Promise<string[]> => {
  const res = await call("GET", "/cleanup-proposals?status=applied");
  expect(res.status).toBe(200);
  return (res.body as { proposals: Array<{ id: string }> }).proposals.map((p) => p.id);
};

describe("적용된 제안 목록에서 되돌리기", () => {
  test("충돌 정리: 승인 뒤 목록에 보이고, 목록의 id 로 되돌리면 빠지며 두 기억이 적용 전 상태다", async () => {
    const pair = await flaggedPair(store, "가상등대");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "left_newer");
    expect(await appliedIds()).toEqual([]);
    expect((await call("POST", `/cleanup-proposals/${id}/approve`)).status).toBe(200);
    expect(statusOf(db, pair.older)).toBe("superseded");

    // 페이지를 다시 연 것과 같다 — 대기 목록에는 없고 적용 목록에만 있다.
    const pending = await call("GET", "/cleanup-proposals?status=pending");
    expect((pending.body as { proposals: Array<{ id: string }> }).proposals.map((p) => p.id)).not.toContain(id);
    const listed = await appliedIds();
    expect(listed).toEqual([id]);

    const undo = await call("POST", `/cleanup-proposals/${listed[0]}/undo`);
    expect(undo).toMatchObject({ status: 200, body: { status: "undone" } });
    expect(statusOf(db, pair.older)).toBe("active");
    expect(statusOf(db, pair.newer)).toBe("active");
    expect(await appliedIds()).toEqual([]);
  });

  test("중복 합치기도 같은 목록에 들고, 거절된 제안은 들지 않는다", async () => {
    const a = await store.addNode({ content: "가상 텃밭에 상추를 심었다" });
    const b = await store.addNode({ content: "가상 텃밭에 상추를 심었음" });
    for (const nodeId of [a, b]) settleConflictScan(db, nodeId);
    const mergeId = proposeMerge(repo, db, a, b);
    const other = await flaggedPair(store, "가상연못");
    const rejectedId = proposeConflict(repo, db, other.newer, other.older, "not_conflict");
    expect((await call("POST", `/cleanup-proposals/${mergeId}/approve`)).status).toBe(200);
    expect((await call("POST", `/cleanup-proposals/${rejectedId}/reject`)).status).toBe(200);
    expect(await appliedIds()).toEqual([mergeId]);
  });
});
