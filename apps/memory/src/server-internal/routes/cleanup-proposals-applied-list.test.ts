/**
 * cleanup-proposals-applied-list.test.ts — GET /cleanup-proposals?status=applied (판정 R98 F1cx).
 *
 * 되돌릴 수 있는 충돌 정리·중복 합치기 적용 목록: 두 종류의 applied 만, 최근에 처리된 것부터, 상한
 * APPLIED_UNDOABLE_LIST_LIMIT 건. 다른 status 값은 지금처럼 400. 정리 대상 거름에 걸리는 제안도 목록에 남는다
 * (되돌리기는 그 거름과 무관하게 열려 있다). 실제 SQLite + 실제 Repository + 실제 Hono 앱. 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { CleanupProposalsRepository } from "../../db/store-internal/cleanup-proposals-repository.ts";
import type { SqliteMemoryStore } from "../../db/store.ts";
import type { MemoryApiDeps } from "../types.ts";
import { APPLIED_UNDOABLE_LIST_LIMIT, registerCleanupProposalsRoutes } from "./cleanup-proposals.ts";
import { CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND } from "../cleanup-external/conflict-merge-payload.ts";

interface AppliedPage {
  proposals: Array<{ id: string; kind: string; status: string; resolvedAt: string | null; items: unknown[] }>;
  total: number;
  limit: number;
}

let db: Database;
let repo: CleanupProposalsRepository;
let app: Hono;

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 384 });
  repo = new CleanupProposalsRepository(db);
  // 이 목록 경로는 store 에서 getRawDb 만 쓴다(가짜 클래스 없이 필요한 칸만 둔 객체).
  const deps: MemoryApiDeps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store: { getRawDb: () => db } as unknown as SqliteMemoryStore,
    retriever: undefined as unknown as MemoryApiDeps["retriever"],
    assembler: undefined as unknown as MemoryApiDeps["assembler"],
  };
  app = new Hono({ strict: false });
  registerCleanupProposalsRoutes(app, deps);
});

afterEach(() => db.close());

function conflictPayload(left: number, right: number): Record<string, unknown> {
  return {
    pairKey: `${Math.min(left, right)}:${Math.max(left, right)}`, leftId: left, rightId: right,
    decision: "not_conflict", reason: "가상의 두 메모는 서로 다른 날의 이야기", fingerprintGuard: { leftRevision: 0, rightRevision: 0 },
  };
}

function mergePayload(survivor: number, merged: number): Record<string, unknown> {
  return {
    pairKey: `${Math.min(survivor, merged)}:${Math.max(survivor, merged)}`, survivorId: survivor, mergedId: merged,
    similarity: 0.95, reason: "가상의 같은 장보기 메모", fingerprintGuard: { survivorRevision: 0, mergedRevision: 0 },
  };
}

/** 상태와 처리 시각을 직접 정한다 — 같은 초 안의 updateStatus 로는 "최근 것부터"를 가를 수 없다. */
function settle(id: string, status: string, resolvedAt: string): void {
  db.query("UPDATE cleanup_proposals SET status = ?, resolved_at = ? WHERE id = ?").run(status, resolvedAt, id);
}

async function getApplied(query = ""): Promise<Response> {
  return app.request(`/cleanup-proposals?status=applied${query}`);
}

describe("GET /cleanup-proposals?status=applied", () => {
  test("두 종류의 applied 만, 최근에 처리된 것부터 돌려준다", async () => {
    const older = repo.insert(CONFLICT_RESOLVE_KIND, conflictPayload(11, 12));
    const newer = repo.insert(MEMORY_MERGE_KIND, mergePayload(21, 22));
    const pendingConflict = repo.insert(CONFLICT_RESOLVE_KIND, conflictPayload(31, 32));
    const undone = repo.insert(CONFLICT_RESOLVE_KIND, conflictPayload(41, 42));
    const otherKind = repo.insert("lens_draft", { typeName: "project", entityId: "가상-프로젝트" });
    settle(older, "applied", "2026-12-01 10:00:00");
    settle(newer, "applied", "2026-12-03 09:00:00");
    settle(undone, "undone", "2026-12-04 09:00:00");
    settle(otherKind, "applied", "2026-12-05 09:00:00");

    const res = await getApplied();
    expect(res.status).toBe(200);
    const body = await res.json() as AppliedPage;
    expect(body.proposals.map((p) => p.id)).toEqual([newer, older]);
    expect(body.proposals.every((p) => p.status === "applied")).toBe(true);
    expect(body.proposals.map((p) => p.items)).toEqual([[], []]);
    expect(body.total).toBe(2);
    expect(body.limit).toBe(APPLIED_UNDOABLE_LIST_LIMIT);
    expect(body.proposals.map((p) => p.id)).not.toContain(pendingConflict);
  });

  test("같은 처리 시각이면 나중에 들어온 제안이 먼저다", async () => {
    const first = repo.insert(CONFLICT_RESOLVE_KIND, conflictPayload(51, 52));
    const second = repo.insert(CONFLICT_RESOLVE_KIND, conflictPayload(53, 54));
    settle(first, "applied", "2026-12-02 08:00:00");
    settle(second, "applied", "2026-12-02 08:00:00");
    const body = await (await getApplied()).json() as AppliedPage;
    expect(body.proposals.map((p) => p.id)).toEqual([second, first]);
  });

  test("상한 APPLIED_UNDOABLE_LIST_LIMIT 건에서 자르고 total 은 자르기 전 개수다", async () => {
    const count = APPLIED_UNDOABLE_LIST_LIMIT + 3;
    for (let i = 0; i < count; i++) {
      const id = repo.insert(MEMORY_MERGE_KIND, mergePayload(1000 + i * 2, 1001 + i * 2));
      settle(id, "applied", `2026-11-${String(1 + (i % 28)).padStart(2, "0")} 12:00:00`);
    }
    const body = await (await getApplied("&limit=999")).json() as AppliedPage;
    expect(body.proposals).toHaveLength(APPLIED_UNDOABLE_LIST_LIMIT);
    expect(body.total).toBe(count);
    const resolved = body.proposals.map((p) => p.resolvedAt!);
    expect(resolved).toEqual([...resolved].sort().reverse());
  });

  test("limit 은 상한 안에서 줄일 수 있다", async () => {
    for (const n of [1, 2, 3]) settle(repo.insert(CONFLICT_RESOLVE_KIND, conflictPayload(60 + n, 70 + n)), "applied", `2026-12-0${n} 00:00:00`);
    const body = await (await getApplied("&limit=2")).json() as AppliedPage;
    expect(body.proposals).toHaveLength(2);
    expect(body.total).toBe(3);
    expect(body.limit).toBe(2);
  });

  test("offset 은 받지 않는다 — 0 이 아니면 400", async () => {
    expect((await getApplied("&offset=0")).status).toBe(200);
    const res = await getApplied("&offset=5");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("offset");
  });

  test("적용된 것이 없으면 빈 목록과 total 0 (성공한 조회의 진짜 빈 결과)", async () => {
    const body = await (await getApplied()).json() as AppliedPage;
    expect(body).toEqual({ proposals: [], total: 0, limit: APPLIED_UNDOABLE_LIST_LIMIT });
  });

  test("정리 대상 거름에 걸리는 기억의 제안도 목록에 남는다(되돌리기는 거름과 무관)", async () => {
    // AI(MCP)가 프로젝트에 저장한 기억 — cleanupEligibleNodeSql 이 제외하는 모양.
    const insertNode = db.query(
      `INSERT INTO knowledge_nodes (content, source_type, project_id, platform, metadata_json) VALUES (?, 'auto_capture', 'gasang-project', 'mcp', '{}')`,
    );
    const a = Number(insertNode.run("가상 메모 하나").lastInsertRowid);
    const b = Number(insertNode.run("가상 메모 둘").lastInsertRowid);
    const id = repo.insert(CONFLICT_RESOLVE_KIND, conflictPayload(a, b));
    expect(repo.isExcluded(id)).toBe(true);
    settle(id, "applied", "2026-12-06 00:00:00");
    const body = await (await getApplied()).json() as AppliedPage;
    expect(body.proposals.map((p) => p.id)).toEqual([id]);
  });
});

describe("그 밖의 status 는 지금처럼 400", () => {
  test.each(["approved", "rejected", "undone", "needs_revision", "partially_applied", "아무거나"])("status=%s → 400", async (status) => {
    const res = await app.request(`/cleanup-proposals?status=${encodeURIComponent(status)}`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(status);
  });

  test("status 를 안 주면 대기 목록이고 applied 는 섞이지 않는다", async () => {
    const pending = repo.insert(CONFLICT_RESOLVE_KIND, conflictPayload(81, 82));
    settle(repo.insert(CONFLICT_RESOLVE_KIND, conflictPayload(83, 84)), "applied", "2026-12-07 00:00:00");
    const body = await (await app.request("/cleanup-proposals")).json() as AppliedPage;
    expect(body.proposals.map((p) => p.id)).toEqual([pending]);
    expect(body.total).toBe(1);
  });
});
