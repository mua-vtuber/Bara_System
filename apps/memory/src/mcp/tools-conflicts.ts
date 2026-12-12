/**
 * mcp/tools-conflicts.ts — MCP 도구 dismiss_conflict(2026-12-08 단계 C 설계 6.5, 작업 C-5).
 *
 * 충돌 후보로 묶인 두 기억을 "충돌 아님"으로 닫는다. REST `POST /conflicts/dismiss` 와 같은 내부 함수(dismissConflict)를
 * 부른다. 기존 도구에 동작을 더하지 않고 새 도구로 둔다 — 한 도구의 입력 규칙이 두 갈래가 되지 않게.
 * 쓰기 도구라 읽기 전용 연결의 tools/list 에는 나오지 않는다(access.ts WRITE_TOOLS). 행위자는 토큰의 adapterId 다.
 * 정리 제안 승인과는 다른 일이다 — 제안 승인은 대시보드에만 있고 MCP 로 내놓지 않는다.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CONFLICT_DISMISS_REASON_MAX, ConflictDismissError, dismissConflict } from "../memory/conflict-dismiss.ts";
import { applyWriteGuard, SecretDetectedError } from "../server-internal/write-guard/write-guard.ts";
import { EVENT_TYPES } from "../server-internal/event-bus.ts";
import { TOOL_DESCRIPTIONS } from "./descriptions.ts";
import { TOOL_ANNOTATIONS } from "./annotations.ts";
import { canUseMcpTool } from "./access.ts";
import { requireAdapterId, toolError, toolJson, type McpToolContext } from "./server.ts";

const TOOL_NAME = "dismiss_conflict";

export function registerConflictTools(server: McpServer, ctx: McpToolContext): void {
  server.registerTool(TOOL_NAME, {
    description: TOOL_DESCRIPTIONS[TOOL_NAME], annotations: TOOL_ANNOTATIONS[TOOL_NAME],
    inputSchema: {
      memoryId: z.number().int().positive(),
      otherId: z.number().int().positive(),
      reason: z.string().max(CONFLICT_DISMISS_REASON_MAX).optional(),
    },
  }, async (args) => {
    if (!canUseMcpTool(ctx.scope, TOOL_NAME)) return toolError("FORBIDDEN", `${TOOL_NAME} is not allowed by this token`);
    try {
      const reason = args.reason === undefined ? undefined : applyWriteGuard(args.reason, ctx.deps.getSettings?.().writeGuard);
      const result = await dismissConflict(ctx.deps.store, {
        aId: args.memoryId, bId: args.otherId, actor: requireAdapterId(ctx), ...(reason !== undefined ? { reason } : {}),
      });
      if (!result.alreadyDismissed) {
        ctx.deps.eventBus?.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "memory-edited", nodeId: result.pair[0] });
      }
      return toolJson(result);
    } catch (e) {
      if (e instanceof ConflictDismissError) {
        return toolError(e.code, e.message, e.nodeId !== undefined ? { nodeId: e.nodeId } : undefined);
      }
      if (e instanceof SecretDetectedError) {
        const payload = e.toPayload();
        return toolError(payload.code, payload.message, payload.details);
      }
      return toolError("INTERNAL", `Dismissing the conflict failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}
