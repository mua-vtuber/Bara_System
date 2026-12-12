import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  updateSharedMemory, retractSharedMemory, supersedeSharedMemory, SharedMemoryMutationError,
} from "../memory/shared-memory-mutations.ts";
import { extractHashtagTokens, hasHashtagSyntax, isHashtagOnlyText } from "../memory/tag-extractor.ts";
import { applyWriteGuard, SecretDetectedError } from "../server-internal/write-guard/write-guard.ts";
import {
  contentWithPreservedTags, contentWithReplacedTags, UNEDITABLE_SOURCE_TYPES, rewireEditedNodeContent,
  replaceHashtagEdges, recheckEditedNodeConflicts,
} from "../server-internal/routes/memories-shared.ts";
import { EVENT_TYPES } from "../server-internal/event-bus.ts";
import { TOOL_DESCRIPTIONS } from "./descriptions.ts";
import { TOOL_ANNOTATIONS } from "./annotations.ts";
import { canUseMcpTool } from "./access.ts";
import { withMemoryMutationLock } from "../memory/shared-memory-mutation-lock.ts";
import { requireAdapterId, toolError, toolJson, type McpToolContext } from "./server.ts";

const mutationInput = {
  id: z.number().int().positive(), expectedRevision: z.number().int().nonnegative(),
  requestId: z.string().trim().min(1).max(200).describe("A new id for each change. Reuse only for identical retries."), reason: z.string().max(2000).optional(),
};

/**
 * update_memory 만의 입력(2026-12-08 단계 C 설계 7.3). content·tags 중 하나는 있어야 한다. tags 는 태그 줄 전체를
 * 바꾸고 "" 는 태그를 모두 뗀다. 유효기간 칸의 형식(시간대가 붙은 ISO 시각)은 updateSharedMemory 가 INVALID_INPUT
 * 으로 검사한다 — 여기서 걸러 SDK 검증 오류가 되면 다른 입력 오류와 code 가 달라진다.
 */
const updateInput = {
  content: z.string().trim().min(1).optional(),
  tags: z.string().optional().describe("Replaces the whole tag line, for example \"#a, #b\"; \"\" removes all tags. Omit to keep the existing tags."),
  validFrom: z.string().nullable().optional(),
  validUntil: z.string().nullable().optional(),
};

interface UpdateMemoryArgs {
  content?: string;
  tags?: string;
  validFrom?: string | null;
  validUntil?: string | null;
}

export function registerMutationTools(server: McpServer, ctx: McpToolContext): void {
  for (const name of ["update_memory", "retract_memory", "supersede_memory"] as const) {
    server.registerTool(name, {
      description: TOOL_DESCRIPTIONS[name], annotations: TOOL_ANNOTATIONS[name],
      inputSchema: {
        ...mutationInput,
        ...(name === "update_memory" ? updateInput : {}),
        ...(name === "supersede_memory" ? { replacementId: z.number().int().positive() } : {}),
      },
    }, async (args) => {
      if (!canUseMcpTool(ctx.scope, name)) return toolError("FORBIDDEN", `${name} is not allowed by this token`);
      return withMemoryMutationLock(ctx.deps.store, async () => {
      try {
        const { store } = ctx.deps;
        const writeGuard = ctx.deps.getSettings?.().writeGuard;
        const common = {
          nodeId: args.id, expectedRevision: args.expectedRevision, requestId: args.requestId,
          actor: requireAdapterId(ctx), reason: args.reason === undefined ? undefined : applyWriteGuard(args.reason, writeGuard),
        };
        let outcome;
        let warnings: string[] = [];
        if (name === "update_memory") {
          const input = args as UpdateMemoryArgs;
          if (input.content === undefined && input.tags === undefined) {
            return toolError("INVALID_INPUT", "Provide content, tags, or both");
          }
          const body = input.content === undefined ? undefined : applyWriteGuard(input.content, writeGuard);
          if (body !== undefined && hasHashtagSyntax(body)) {
            return toolError("INVALID_INPUT", "Edit the body without hashtags; existing tags are preserved");
          }
          // tags 가 태그 줄인지는 B1 의 isHashtagOnlyText 하나로 판정한다. 정확히 "" 만 "태그를 모두 뗀다"이다 —
          // 공백·줄바꿈만 든 값은 실수로 보고 거절한다(작업 Cx2, 태그를 조용히 다 떼지 않게).
          if (input.tags !== undefined && input.tags.length > 0 && input.tags.trim().length === 0) {
            return toolError("INVALID_INPUT", "tags must not be only whitespace; pass \"\" to remove all tags");
          }
          const tags = input.tags === undefined ? undefined : applyWriteGuard(input.tags, writeGuard);
          if (tags !== undefined && tags.length > 0 && !isHashtagOnlyText(tags)) {
            return toolError("INVALID_INPUT", "tags must contain only hashtags separated by commas, spaces or line breaks; pass \"\" to remove all tags");
          }
          const existing = await store.getNode(args.id);
          if (!existing) return toolError("NOT_FOUND", `memory ${args.id} not found`);
          if (UNEDITABLE_SOURCE_TYPES.has(existing.sourceType)) {
            return toolError("INVALID_INPUT", "Edit a text memory; binary/document assets are not directly editable");
          }
          const oldTags = extractHashtagTokens(existing.content);
          const content = tags === undefined
            ? contentWithPreservedTags(body!, oldTags)
            : contentWithReplacedTags(body ?? existing.content, tags);
          outcome = await updateSharedMemory(store, {
            ...common, content,
            ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
            ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
          });
          if (!outcome.replayed) {
            // 수정은 이미 커밋됐다. 뒤따르는 배선·재검사의 실패는 되돌리지 않고 warnings 에 원인으로 싣는다(REST 편집과 같은
            // 순서: 배선 → 태그 교체 → 충돌 재검사).
            warnings = await rewireEditedNodeContent(store, ctx.deps, args.id, outcome.node.content);
            const tagsChanged = oldTags.join("\n") !== extractHashtagTokens(outcome.node.content).join("\n");
            if (tagsChanged) warnings.push(...(await replaceHashtagEdges(store, ctx.deps, args.id, outcome.node.content)));
            warnings.push(...(await recheckEditedNodeConflicts(store, ctx.deps, args.id)));
          }
        } else if (name === "supersede_memory") {
          outcome = await supersedeSharedMemory(store, { ...common, replacementId: (args as { replacementId: number }).replacementId });
        } else {
          outcome = await retractSharedMemory(store, common);
        }
        if (!outcome.replayed) ctx.deps.eventBus?.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "memory-edited", nodeId: args.id });
        return toolJson({ ...outcome, warnings });
      } catch (e) {
        if (e instanceof SharedMemoryMutationError) return toolError(e.code, e.message, {
          ...(e.currentRevision !== undefined ? { currentRevision: e.currentRevision } : {}),
          ...(e.nodeId !== undefined ? { nodeId: e.nodeId } : {}),
        });
        if (e instanceof SecretDetectedError) {
          const payload = e.toPayload();
          return toolError(payload.code, payload.message, payload.details);
        }
        return toolError("INTERNAL", `Memory mutation failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      });
    });
  }
}
