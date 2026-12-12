/**
 * server-internal/routes/conflicts.ts — 충돌을 푸는 REST 통로 네 개(2026-12-08 단계 C 설계 6.4, 작업 C-5).
 *
 *   GET  /conflicts?limit=&cursor=&projectId=   열린 충돌 쌍 목록(listOpenConflictPage). 읽기 전용 토큰도 읽는다.
 *   POST /conflicts/dismiss                      두 기억을 "충돌 아님"으로(dismissConflict).
 *   POST /memories/:id/supersede                 옛 기억을 이미 저장된 새 기억으로 대체(supersedeSharedMemory 그대로).
 *   POST /memories/:id/retract                   기억 철회(retractSharedMemory 그대로).
 *
 * 세 쓰기 경로의 행위자는 resolveRestWriter(c, undefined, { pinToToken: true }) — 호출자가 적어 보낸 이름이 아니라
 * 인증 토큰의 adapterId 다(휴지통 복원과 같은 방식). 토큰 권한 표는 federation/token-scope.ts 에 있다.
 * 목록 조회가 실패하면 실패로 답한다(빈 목록으로 바꾸지 않는다) — 예상한 입력 오류만 400 으로 바꾸고 나머지는
 * routeErrorHandler 로 간다.
 */
import type { Context, Hono } from "hono";
import type { MemoryApiDeps } from "../types.ts";
import { err, parseIntParam } from "../http-helpers.ts";
import { EVENT_TYPES } from "../event-bus.ts";
import { applyWriteGuard } from "../write-guard/write-guard.ts";
import { secretRejectionResponse } from "../write-guard/write-guard-http.ts";
import { truncateExcerpt } from "../write-guard/duplicate-check.ts";
import { resolveRestWriter } from "./memories-shared.ts";
import { stripTagsForDisplay } from "../../memory/tag-extractor.ts";
import { ProjectScopeError, resolveMemoryReadScope } from "../../memory/project-scope-resolver.ts";
import {
  InvalidOpenConflictCursor, InvalidOpenConflictLimit, OPEN_CONFLICT_PAGE_LIMIT_DEFAULT, assertOpenConflictLimit,
  listOpenConflictPage,
} from "../../memory/open-conflict-page.ts";
import { ConflictDismissError, dismissConflict } from "../../memory/conflict-dismiss.ts";
import {
  SharedMemoryMutationError, retractSharedMemory, supersedeSharedMemory,
} from "../../memory/shared-memory-mutations.ts";

function conflictExcerpt(content: string): string {
  return truncateExcerpt(stripTagsForDisplay(content));
}

/** 목록 limit — 없으면 기본값, 정수 글자가 아니거나 범위 밖이면 null(400). */
function parsePageLimit(raw: string | undefined): number | null {
  if (raw === undefined) return OPEN_CONFLICT_PAGE_LIMIT_DEFAULT;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  try {
    assertOpenConflictLimit(value);
    return value;
  } catch (error) {
    if (error instanceof InvalidOpenConflictLimit) return null;
    throw error;
  }
}

async function readJsonObject(c: Context): Promise<Record<string, unknown> | Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return err(c, 400, "invalid JSON body");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return err(c, 400, "invalid JSON body");
  return body as Record<string, unknown>;
}

/** reason 은 이력·메타데이터에 남는 사용자 입력이라 저장과 같은 비밀값 관문을 탄다. 문자열이 아니면 그대로 넘겨 검사에 맡긴다. */
function guardReason(c: Context, deps: MemoryApiDeps, reason: unknown): { reason: unknown } | Response {
  if (typeof reason !== "string") return { reason };
  try {
    return { reason: applyWriteGuard(reason, deps.getSettings?.().writeGuard) };
  } catch (error) {
    const rejected = secretRejectionResponse(c, error);
    if (rejected) return rejected;
    throw error;
  }
}

function mutationErrorResponse(c: Context, e: SharedMemoryMutationError): Response {
  const status = e.code === "CONFLICT" ? 409 : e.code === "NOT_FOUND" ? 404 : 400;
  return c.json({ code: e.code, error: e.message, nodeId: e.nodeId, currentRevision: e.currentRevision }, status);
}

export function registerConflictRoutes(app: Hono, deps: MemoryApiDeps): void {
  const { store } = deps;

  // ── GET /conflicts — 열린 충돌 쌍 목록 ─────────────────────────────────
  app.get("/conflicts", async (c) => {
    const limit = parsePageLimit(c.req.query("limit"));
    if (limit === null) return err(c, 400, new InvalidOpenConflictLimit(c.req.query("limit")).message);
    const rawProject = c.req.query("projectId");
    let projectIds: readonly string[] | undefined;
    if (rawProject !== undefined) {
      try {
        const scope = await resolveMemoryReadScope(store, { projectId: rawProject }, "unfiltered");
        if (scope?.projectIds === null || scope?.projectIds === undefined) {
          throw new Error(`GET /conflicts: 프로젝트 범위 '${rawProject}' 가 프로젝트 값 목록으로 풀리지 않았습니다`);
        }
        projectIds = scope.projectIds;
      } catch (error) {
        if (error instanceof ProjectScopeError) return c.json(error.toPayload(), 400);
        throw error;
      }
    }
    try {
      return c.json(listOpenConflictPage(store.getRawDb(), {
        limit, excerpt: conflictExcerpt,
        ...(c.req.query("cursor") !== undefined ? { cursor: c.req.query("cursor") } : {}),
        ...(projectIds !== undefined ? { projectIds } : {}),
      }));
    } catch (error) {
      if (error instanceof InvalidOpenConflictCursor) return err(c, 400, error.message);
      throw error;
    }
  });

  // ── POST /conflicts/dismiss — 충돌 아님 ────────────────────────────────
  app.post("/conflicts/dismiss", async (c) => {
    const body = await readJsonObject(c);
    if (body instanceof Response) return body;
    const actor = resolveRestWriter(c, undefined, { pinToToken: true });
    if (actor instanceof Response) return actor;
    const guarded = guardReason(c, deps, body.reason);
    if (guarded instanceof Response) return guarded;
    try {
      const result = await dismissConflict(store, {
        aId: body.aId as number, bId: body.bId as number, actor: actor.writer,
        ...(guarded.reason !== undefined ? { reason: guarded.reason as string } : {}),
      });
      if (!result.alreadyDismissed) deps.eventBus?.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "memory-edited", nodeId: result.pair[0] });
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof ConflictDismissError) {
        return c.json({ code: error.code, error: error.message, ...(error.nodeId !== undefined ? { nodeId: error.nodeId } : {}) },
          error.code === "INVALID_INPUT" ? 400 : 404);
      }
      throw error;
    }
  });

  // ── POST /memories/:id/supersede · /retract — 기존 공유 기억 변경 함수 그대로 ──
  for (const operation of ["supersede", "retract"] as const) {
    app.post(`/memories/:id/${operation}`, async (c) => {
      const id = parseIntParam(c.req.param("id"));
      if (id === null) return err(c, 400, "id must be a positive integer");
      const body = await readJsonObject(c);
      if (body instanceof Response) return body;
      const actor = resolveRestWriter(c, undefined, { pinToToken: true });
      if (actor instanceof Response) return actor;
      const guarded = guardReason(c, deps, body.reason);
      if (guarded instanceof Response) return guarded;
      const common = {
        nodeId: id, expectedRevision: body.expectedRevision as number, requestId: body.requestId as string,
        actor: actor.writer, ...(guarded.reason !== undefined ? { reason: guarded.reason as string } : {}),
      };
      try {
        const result = operation === "supersede"
          ? await supersedeSharedMemory(store, { ...common, replacementId: body.replacementId as number })
          : await retractSharedMemory(store, common);
        if (!result.replayed) deps.eventBus?.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "memory-edited", nodeId: id });
        return c.json(result, 200);
      } catch (error) {
        if (error instanceof SharedMemoryMutationError) return mutationErrorResponse(c, error);
        throw error;
      }
    });
  }
}
