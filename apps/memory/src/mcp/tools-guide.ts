/**
 * mcp/tools-guide.ts — 사용 안내 도구 get_usage_guide (2026-10-21 mcp-usage-and-guidance spec 12.1).
 *
 * 입력 없음. 안내 문안(usage-guide.ts, 토큰 scope 별) + 지금 쓰이는 분류 값·프로젝트 목록
 * (server-internal/classification-vocabulary.ts)을 돌려준다. 목록 조회가 실패하거나 저장소가
 * 주입되지 않았으면 도구 오류 INTERNAL — 빈 목록으로 가리지 않는다. 안내의 설정 의존 문장(충돌 뒤 상태, AI 기록
 * 쪼개기)은 호출 때의 지금 설정으로 만들고, 설정 배선(getSettings)이 없으면 DISABLED 다(단계 E 설계 8.2).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readClassificationVocabulary } from "../server-internal/classification-vocabulary.ts";
import { TOOL_DESCRIPTIONS } from "./descriptions.ts";
import { TOOL_ANNOTATIONS } from "./annotations.ts";
import { canUseMcpTool } from "./access.ts";
import { buildUsageGuideText, type UsageGuideBehavior } from "./usage-guide.ts";
import { toolError, toolJson, type McpToolContext } from "./server.ts";
import { AI_RECORDS_DECOMPOSE_SETTING, requireLiveSettings, SettingsWiringMissingError } from "../server-internal/settings-wiring.ts";

/** 안내 문장을 만드는 데 필요한 설정 경로 — 배선이 없을 때의 오류 문구에 쓴다. */
const USAGE_GUIDE_SETTINGS = `search.conflictMode, ${AI_RECORDS_DECOMPOSE_SETTING}`;

export function registerGuideTools(server: McpServer, ctx: McpToolContext): void {
  server.registerTool(
    "get_usage_guide",
    {
      description: TOOL_DESCRIPTIONS.get_usage_guide,
      annotations: TOOL_ANNOTATIONS.get_usage_guide,
      inputSchema: {},
    },
    async () => {
      if (!canUseMcpTool(ctx.scope, "get_usage_guide")) return toolError("FORBIDDEN", "get_usage_guide is not allowed by this token");
      try {
        if (!ctx.deps.store) {
          throw new Error("deps.store 누락 — 분류 값·프로젝트 목록을 읽을 저장소가 주입되지 않았다");
        }
        // 설정에 따라 달라지는 문장은 호출 때의 지금 설정으로 만든다(단계 E 설계 8.2). 배선이 없으면 DISABLED.
        const settings = requireLiveSettings(ctx.deps.getSettings, USAGE_GUIDE_SETTINGS);
        const behavior: UsageGuideBehavior = {
          conflictMode: settings.search.conflictMode,
          aiRecordsDecompose: settings.extractor.aiRecords.decompose === true,
        };
        const vocabulary = await readClassificationVocabulary(ctx.deps.store);
        return toolJson({ guide: buildUsageGuideText(ctx.scope, behavior), ...vocabulary });
      } catch (e) {
        if (e instanceof SettingsWiringMissingError) return toolError("DISABLED", e.message);
        return toolError("INTERNAL", `Usage guide failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  );
}
