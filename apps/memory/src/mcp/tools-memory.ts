/**
 * mcp/tools-memory.ts — 기본 검색·저장 도구 4종 (spec 5.1).
 * REST 재노출 원칙: HTTP 자기호출 없이 같은 내부 서비스 함수를 부른다 —
 * search_memory=runSearchPipeline / get_memory=store.getNode(+listImageAttachments) /
 * list_recent=store.getRecent(+toRecentListPayload) / store_memory=saveTextInput.
 * search_memory 는 D-5 확정대로 POST /search body 세부 칸 전부를 선택 입력으로
 * 노출한다(미전달 = REST 칸 부재와 동일 동작). author 는 입력 칸이 아니다 —
 * 서버가 토큰 유래 adapterId 로 기록한다(spec 7.3).
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SearchBody } from "../server-internal/types.ts";
import {
  INDEX_MODE_LIMIT_MAX,
  runSearchPipeline,
  SearchInputError,
} from "../server-internal/routes/search-service.ts";
import {
  listImageAttachments,
  toRecentListPayload,
  batchGetMemories,
  BATCH_GET_IDS_MAX,
} from "../server-internal/routes/memories-crud.ts";
import { saveSharedMemoryInput, memoryEvidenceSchema, MemoryEvidenceError, SourceEventBodyMismatchError, listMemoryEvidence } from "../server-internal/shared-memory-write.ts";
import { memoryReadScopeSchema, readSharedMemoryForNode, SHARED_MEMORY_STATUSES } from "../memory/shared-memory-contract.ts";
import { selectRecentMemories } from "./list-recent.ts";
import { canUseMcpTool } from "./access.ts";
import {
  MEMORY_REVISION_SUMMARY_LIMIT, REVISION_TEXT_EXCERPT_MAX_CHARS,
  shapeMemoryForMcp, shapeSearchResponseForMcp, shapeStoreResultForMcp,
} from "./response-shape.ts";
import { INPUT_KINDS, readInputKind } from "../memory/input-kind.ts";
import { readMemoryVisibility } from "../memory/shared-memory-read.ts";
import { ProjectScopeError, resolveMemoryReadScope } from "../memory/project-scope-resolver.ts";
import { listOpenConflicts, listOriginMarks } from "../memory/open-conflicts.ts";
import { applyWriteGuard, SecretDetectedError } from "../server-internal/write-guard/write-guard.ts";
import { PreparedExtractionMismatchError } from "../server-internal/save-input.ts";
import { saveResponseConflictReport } from "../server-internal/save-input-conflicts.ts";
import { AI_RECORDS_DECOMPOSE_SETTING, requireLiveSettings, SettingsWiringMissingError } from "../server-internal/settings-wiring.ts";
import { messageSourceInputProblem } from "../memory/node-sources/source-ref.ts";
import { PROFILE_EXCLUDED_PREFERENCE_WARNING } from "../server-internal/profile.ts";
import { DuplicateMemoryError } from "../server-internal/write-guard/duplicate-check.ts";
import { notifyMemoSaved } from "../server-internal/memo-saved-cleanup.ts";
import { EVENT_TYPES } from "../server-internal/event-bus.ts";
import { MEMORY_TYPES, POLARITIES, type MemoryType } from "../memory/types.ts";
import { TOOL_DESCRIPTIONS } from "./descriptions.ts";
import { TOOL_ANNOTATIONS } from "./annotations.ts";
import {
  hashtagWarningDetails, hashtagWarningFields, prepareHashtagCheck, projectPlanForSave,
} from "./hashtag-warning-fields.ts";
import {
  MCP_SOURCE,
  requireAdapterId,
  toolError,
  toolJson,
  type McpToolContext,
} from "./server.ts";

/** 허용값은 memory/types.ts 의 단일 출처(MEMORY_TYPES·POLARITIES)를 그대로 쓴다. */
const MEMORY_TYPE_ENUM = z.enum(MEMORY_TYPES);
const POLARITY_ENUM = z.enum(POLARITIES);
/** 저장 종류·상태 한정 인자(search_memory·list_recent 공통). 허용 값은 상수 한 곳(INPUT_KINDS·SHARED_MEMORY_STATUSES). */
const INPUT_KIND_FILTER = z.array(z.enum(INPUT_KINDS)).min(1).max(INPUT_KINDS.length);
const STATUS_FILTER = z.array(z.enum(SHARED_MEMORY_STATUSES)).min(1).max(SHARED_MEMORY_STATUSES.length);

/**
 * spec 5.1 칸 목록 그대로 — 전부 선택, memoryType 은 camelCase 한 칸만(별칭 이중 칸 금지).
 * polarity·memoryType 은 허용값 enum 으로 호출 시점에 거른다(오타가 조용히 필터 미적용이
 * 되면 AI 가 필터가 걸린 줄 안다). kind·since·until·filter 등 나머지 칸은 runSearchPipeline
 * 의 REST 공유 방어 파싱이 적용 불가 값을 조용히 미적용하므로, 실제 적용 결과는 회신의
 * appliedFilters 로 확인하게 describe 에 적는다. query 검증(비어 있음·비문자열)은
 * SearchInputError 경유로 REST 와 같은 400 문구가 toolError 로 회신된다.
 * 칸 .describe() 문구는 tools/list 의 inputSchema 에 그대로 실린다(server.test.ts 가 감시).
 * 칸 하나에만 해당하는 안내는 여기 두고, descriptions.ts 도구 문안에 되풀이하지 않는다.
 */
const SEARCH_MEMORY_SHAPE = {
  query: z.string(),
  limit: z.number().optional(),
  contextBudget: z.number().optional().describe("> 0 adds an assembled context block; ignored when responseMode is index."),
  project: z.string().optional().describe("Project name whose vocabulary expands the query. On its own it does not limit results to that project; use scope.projectId for that."),
  scope: memoryReadScopeSchema.optional(),
  includeInactive: z.boolean().optional(),
  polarity: POLARITY_ENUM.optional().describe("Keep only memories with this polarity."),
  filter: z.record(z.string(), z.string()).optional(),
  since: z.string().optional().describe(
    "YYYY-MM-DD, inclusive. Set with until whenever the question names or implies a time, in any language. " +
      "Keeps only memories whose event range overlaps, or whose saved date falls in, the range and drops the rest, " +
      "so widen it when the time is vague. appliedFilters.dateRange.savedOnlyIds lists results kept only by their saved date. Overrides time words read from the query; " +
      "without since/until, only Korean time words in the query are read. " +
      "Used only together with a valid until; otherwise dropped (see appliedFilters.dateRange).",
  ),
  until: z.string().optional().describe("YYYY-MM-DD, inclusive. Used only together with a valid since; otherwise dropped (see appliedFilters.dateRange)."),
  autoDateRange: z.boolean().optional().describe("false stops date words in the query from becoming a date filter; explicit since/until still apply."),
  inputKind: INPUT_KIND_FILTER.optional().describe("Keep only memories saved through these kinds; derived parts count by their source memory. Memories saved before kinds were recorded match none."),
  status: STATUS_FILTER.optional().describe("Keep only memories in these states; conflict candidates usually stay active and show in `conflicts`; disputed appears only in hide mode or older data. A non-active value widens the view like includeInactive."),
  place: z.string().optional(),
  withSummaries: z.boolean().optional(),
  memoryType: MEMORY_TYPE_ENUM.optional().describe("Keep only this memory type."),
  kind: z.string().optional().describe("Entity kind name to restrict results to (free text; see appliedFilters.kind)."),
  fieldFilters: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
  imageSearch: z.boolean().optional(),
  relaxFilters: z.boolean().optional(),
  /**
   * T21(spec C) — 2단계 검색 토글. 이 칸만 예외적으로 enum + 설명문을 단다.
   *
   * 위 통과형 칸들과 달리 여기에 enum 을 두는 이유: 나머지 칸은 무효값이 "필터
   * 미적용"으로 조용히 떨어져도 회신 *양식* 이 같지만, responseMode 오타는 AI 가
   * 색인을 기대하고 본문 전체를 받는 양식 착오를 만든다. 오타를 호출 시점에
   * 되돌려주는 편이 정직하다(runSearchPipeline 의 방어 파싱은 REST 통로를 위해
   * 그대로 유지 — 두 겹 다 full 로 떨어진다).
   *
   * 설명문을 도구 description(TOOL_DESCRIPTIONS)이 아니라 *스키마 칸* 에 두는
   * 이유: 도구 설명문은 세션 초기화마다 전량 지불되는 토큰이고 90단어 예산이
   * 걸려 있다(mcp/server.test.ts 문안 길이 예산). 칸 설명문은 그 예산 밖이고
   * 기존 문안 고정(DESCRIPTION_PINS)도 건드리지 않는다.
   */
  responseMode: z
    .enum(["full", "index"])
    .optional()
    .describe(
      "full (default) returns complete memory content. index returns one row per distinct memory, " +
        "{id, memoryType, inputKind, oneLine, entities, savedDate} plus score, eventDate, status, conflicts " +
        "and matchedVia (derived parts that matched, folded into their source) when present, and a pointer sentence — " +
        "use it to survey what exists, then call get_memory with the ids you need. " +
        "score orders rows within this response and is not a confidence; rows with rerankScored false or positionPreserved have no score. " +
        `index skips heavy post-processing and allows a higher limit (max ${INDEX_MODE_LIMIT_MAX}), counted in distinct memories.`,
    ),
};

export function registerMemoryTools(server: McpServer, ctx: McpToolContext): void {
  const { deps } = ctx;

  server.registerTool(
    "search_memory",
    {
      description: TOOL_DESCRIPTIONS.search_memory,
      annotations: TOOL_ANNOTATIONS.search_memory,
      inputSchema: SEARCH_MEMORY_SHAPE,
    },
    async (args) => {
      if (!canUseMcpTool(ctx.scope, "search_memory")) return toolError("FORBIDDEN", "search_memory is not allowed by this token");
      try {
        const response = await runSearchPipeline(
          deps,
          args as SearchBody,
          new URLSearchParams(),
          // T20(spec F / 단락 11 확정 3) — 여기가 AI 경로라 결과 하한선을 켠다.
          // 명시 플래그다: runSearchPipeline 이 호출자 정체를 추측해 조용히
          // 갈리지 않는다. 대시보드가 쓰는 REST /search 는 이 옵션을 안 넘겨
          // 전체 표시를 유지한다(사람 눈 탐색은 낮은 점수도 단서로 쓴다).
          // 하한선에 전부 걸리면 0건 회신 — processing_info 의 totalFound 와
          // afterFiltering 이 "있었지만 관련 있는 게 없음"을 구분해 보여준다.
          { applyResultFloor: true },
        );
        // 결과 건수 = 돌려준 results 줄 수(index·full 모두). 하한선에 전부 걸려 0건이면 0 이다.
        if (!Array.isArray(response.results)) throw new Error("search 응답에 results 배열이 없음 — 결과 건수를 셀 수 없다");
        return toolJson(shapeSearchResponseForMcp(response), response.results.length);
      } catch (e) {
        if (e instanceof SearchInputError) return toolError("INVALID_INPUT", e.message);
        if (e instanceof ProjectScopeError) {
          const payload = e.toPayload();
          return toolError(payload.code, payload.message, payload.details);
        }
        return toolError("INTERNAL", `Search failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  );

  server.registerTool(
    "get_memory",
    {
      description: TOOL_DESCRIPTIONS.get_memory,
      annotations: TOOL_ANNOTATIONS.get_memory,
      inputSchema: {
        id: z.number().int().min(1).optional(),
        // T22(spec C) — search_memory responseMode:"index" 가 안내하는 포인터 문장
        // ("get_memory with ids")을 실제로 성립시킨다. id 와는 상호 배타적 — 단건은
        // 기존 id 칸, 복수는 이 칸(REST POST /memories/batch-get 과 같은 상한).
        // .max() 초과는 zod 검증 실패(reject)로 떨어진다 — clamp 하지 않는 이유는
        // memories-crud.ts 의 BATCH_GET_IDS_MAX 상한 검증 주석 참조(존재하지 않아
        // notFound 로 뜨는 id 와, 상한 밖이라 조회조차 안 된 id 를 혼동시키지 않기 위함).
        ids: z
          .array(z.number().int().min(1))
          .min(1)
          .max(BATCH_GET_IDS_MAX)
          .optional()
          .describe(
            `Fetch multiple memories in one call (max ${BATCH_GET_IDS_MAX}). ` +
              "Mutually exclusive with `id` — use exactly one. Missing ids are " +
              "reported honestly in `notFound` rather than silently dropped.",
          ),
      },
    },
    async (args) => {
      if (!canUseMcpTool(ctx.scope, "get_memory")) return toolError("FORBIDDEN", "get_memory is not allowed by this token");
      const hasId = args.id !== undefined;
      const hasIds = args.ids !== undefined;
      if (hasId === hasIds) {
        return toolError(
          "INVALID_INPUT",
          "id 와 ids 중 정확히 하나만 지정해야 합니다",
        );
      }

      if (hasIds) {
        const result = await batchGetMemories(deps.store, args.ids!);
        const visible = readMemoryVisibility(deps.store).allowedIds;
        const idNumbers = result.memories.map((node) => Number(node.id));
        // WP-B1-10(SL-3 표시) — 표시 대상 전체를 한 번의 일괄 질의로 조회해 N+1을 피한다.
        const openConflicts = listOpenConflicts(deps.store.getRawDb(), idNumbers);
        // WP-B1-10R — 원문(auto_capture 등)에 자식 계보 표시를 함께 싣는다(같은 일괄 질의 원칙).
        const originMarks = listOriginMarks(deps.store.getRawDb(), idNumbers);
        // 개정 이력 요약은 기억마다 묻지 않고 전체를 한 번에 읽는다.
        const revisions = deps.store.getRevisionSummariesForNodes(idNumbers, MEMORY_REVISION_SUMMARY_LIMIT, REVISION_TEXT_EXCERPT_MAX_CHARS);
        return toolJson({ ...result, memories: result.memories.map((node) => {
          const { records, omitted } = listMemoryEvidence(deps.store, Number(node.id));
          const omittedCount = omitted.malformed + omitted.unsafe;
          const marks = originMarks.get(Number(node.id));
          return shapeMemoryForMcp({
            ...node, metadata: node.metadata as Record<string, unknown>, sharedMemory: readSharedMemoryForNode({
              sourceType: node.sourceType as string, metadata: node.metadata as Record<string, unknown>,
            }),
            revisions: revisions.get(Number(node.id))!,
            evidence: records,
            ...(omittedCount > 0 ? { evidenceOmitted: omitted } : {}),
            current: visible === undefined || visible.has(Number(node.id)),
            conflicts: openConflicts.get(Number(node.id)) ?? [],
            ...(marks ? { originMarks: marks } : {}),
          });
        }) }, result.memories.length);
      }

      const node = await deps.store.getNode(args.id!);
      if (!node) return toolError("NOT_FOUND", `memory ${args.id} not found`);
      const visible = readMemoryVisibility(deps.store).allowedIds;
      const { records, omitted } = listMemoryEvidence(deps.store, node.id);
      const omittedCount = omitted.malformed + omitted.unsafe;
      const openConflicts = listOpenConflicts(deps.store.getRawDb(), [node.id]);
      // WP-B1-10R — 원문(auto_capture 등)에 자식 계보 표시를 함께 싣는다.
      const originMarks = listOriginMarks(deps.store.getRawDb(), [node.id]).get(node.id);
      const revisions = deps.store.getRevisionSummariesForNodes([node.id], MEMORY_REVISION_SUMMARY_LIMIT, REVISION_TEXT_EXCERPT_MAX_CHARS).get(node.id)!;
      return toolJson({
        memory: shapeMemoryForMcp({
          ...node, sharedMemory: readSharedMemoryForNode(node),
          revisions,
          current: visible === undefined || visible.has(node.id),
          evidence: records,
          ...(omittedCount > 0 ? { evidenceOmitted: omitted } : {}),
          imageAttachments: listImageAttachments(deps.store, args.id!),
          conflicts: openConflicts.get(node.id) ?? [],
          ...(originMarks ? { originMarks } : {}),
        }),
      }, 1);
    },
  );

  server.registerTool(
    "list_recent",
    {
      description: TOOL_DESCRIPTIONS.list_recent,
      annotations: TOOL_ANNOTATIONS.list_recent,
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        scope: memoryReadScopeSchema.optional(),
        includeInactive: z.boolean().optional(),
        inputKind: INPUT_KIND_FILTER.optional().describe("Keep only memories saved through these kinds. Memories saved before kinds were recorded match none."),
        status: STATUS_FILTER.optional().describe("Keep only memories in these states; conflict candidates usually stay active and show in `conflicts`; disputed appears only in hide mode or older data. A non-active value widens the view like includeInactive."),
        openConflicts: z.boolean().optional().describe("true lists memories in unresolved conflict pairs instead of the newest ones, each with `conflicts`."),
      },
    },
    async (args) => {
      if (!canUseMcpTool(ctx.scope, "list_recent")) return toolError("FORBIDDEN", "list_recent is not allowed by this token");
      let scope;
      try {
        // 범위 없음 = 거름 없음(기존 동작). 프로젝트 이름·옛 글자값은 해석기가 묶는다.
        scope = await resolveMemoryReadScope(deps.store, args.scope, "unfiltered");
      } catch (e) {
        if (e instanceof ProjectScopeError) {
          const payload = e.toPayload();
          return toolError(payload.code, payload.message, payload.details);
        }
        throw e;
      }
      // 고르는 규칙(원본만·보기·종류·상태·열린 충돌)은 list-recent.ts 한 곳에 있다.
      const selected = selectRecentMemories(deps.store, {
        limit: args.limit ?? 10, scope, includeInactive: args.includeInactive,
        inputKinds: args.inputKind, statuses: args.status, openConflicts: args.openConflicts === true,
      });
      const memories = selected.memories;
      const payload = toRecentListPayload(memories);
      return toolJson({ ...payload, ...(scope ? { scope } : {}), memories: memories.map((node, i) => ({
        ...(payload.memories[i] as Record<string, unknown>), projectId: node.projectId,
        inputKind: readInputKind(node.metadata),
        sharedMemory: readSharedMemoryForNode(node),
        ...(selected.conflicts ? { conflicts: selected.conflicts.get(node.id) ?? [] } : {}),
      })) }, memories.length);
    },
  );

  server.registerTool(
    "store_memory",
    {
      description: TOOL_DESCRIPTIONS.store_memory,
      annotations: TOOL_ANNOTATIONS.store_memory,
      inputSchema: {
        content: z.string().min(1),
        memoryType: MEMORY_TYPE_ENUM.optional(),
        importance: z.number().min(0).max(1).optional(),
        project: z.string().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
        evidence: memoryEvidenceSchema.optional(),
        // T16(결정 D-A) — 유사-중복 차단 우회. 호출 AI 가 DUPLICATE 회신을 받고도
        // "따로 남길 기억이 맞다"고 판단했을 때만 켠다.
        force: z.boolean().optional().describe("true only to override a DUPLICATE refusal for a genuinely distinct memory."),
      },
    },
    async (args) => {
      if (!canUseMcpTool(ctx.scope, "store_memory")) return toolError("FORBIDDEN", "store_memory is not allowed by this token");
      try {
        const adapterId = requireAdapterId(ctx);
        // 출처 키 구분자(설계 17.18 설계 7) — REST 저장 경계와 같은 문구의 도구 오류.
        const keyProblem = messageSourceInputProblem({ source: MCP_SOURCE, author: adapterId, metadata: args.metadata });
        if (keyProblem !== null) return toolError("INVALID_INPUT", keyProblem);
        // 배선이 없으면 extractor.aiRecords.decompose 를 모르므로 아무것도 쓰기 전에 DISABLED(Bx1).
        const settings = requireLiveSettings(deps.getSettings, AI_RECORDS_DECOMPOSE_SETTING);
        // 해시태그 경고는 저장 경로와 같은 관문을 지난 글로 본다(비밀값이면 저장과 같은 오류로 끝난다).
        const hashtagCheck = await prepareHashtagCheck(deps.store, applyWriteGuard(args.content, settings.writeGuard), args.project);
        const saved = await saveSharedMemoryInput(deps.store, {
          content: args.content,
          source: MCP_SOURCE,
          // author = 토큰 유래 adapterId(spec 7.3). userId 는 비운다 — AI 클라이언트를
          // 사람 노드로 연결하지 않는다(linkAuthorPerson 은 userId 없으면 no-op).
          author: adapterId,
          memoryType: args.memoryType as MemoryType | undefined,
          importance: args.importance,
          extraMetadata: args.metadata,
          projectId: args.project ?? null,
          chunking: {
            tokenCap: settings.chunking.tokenCap,
            minChunkTokens: settings.chunking.minChunkTokens,
          },
          extractor: deps.extractor,
          extractorSettings: settings.llm.extractor,
          regexL0: deps.regexL0,
          regexEnabled: settings.extractor.regex.enabled === true,
          aiRecordsDecompose: settings.extractor.aiRecords.decompose === true,
          inputKind: "general",
          trigger: deps.autoCleanupTrigger,
          // T15(결정 D-C) — 저장 관문 토글.
          writeGuard: settings.writeGuard,
          // T16(결정 D-A) — 유사-중복 검사 설정 + 우회 플래그.
          duplicateCheck: settings.writeGuard.duplicateCheck,
          force: args.force === true,
          // 단계 C 16.7.5·16.9.5 (C-3b) — 저장 뒤 충돌 검사 대기열(호출 시점에 읽는다, 구조분해 금지).
          conflictScan: deps.conflictScan,
        }, args.evidence, projectPlanForSave(hashtagCheck));
        // memories-crud.ts:233 과 같은 위치·같은 조건 — kind 분기 앞에서 무조건 emit
        // 한다(entity_patch 포함, REST 동형 계약, review Fix 2). deps.autoCleanupTrigger
        // 동적 lookup(구조분해 금지) — 미주입이면 no-op.
        deps.autoCleanupTrigger?.emit("external-sdk-write");
        notifyMemoSaved(deps, saved);
        if (saved.kind === "entity_patch") {
          // REST 201 entity_patch 응답과 같은 칸 — 도구 계약(id·originNodeId·cacheHit)의
          // 경계 사례를 REST 직렬화 그대로 정직 회신한다(spec "기존 REST 재노출").
          // memories-crud.ts:236 과 같은 조건·같은 이벤트 — MCP 저장도 REST 저장과
          // 똑같이 대시보드 라이브 그래프를 갱신시킨다(review Fix 1).
          deps.eventBus?.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "entity-patched" });
          return toolJson(shapeStoreResultForMcp({
            type: "entity_patch",
            id: null,
            originNodeId: null,
            nodeIds: [],
            entities: saved.entities,
            warnings: saved.warnings,
            ...hashtagWarningFields(hashtagCheck, "entity_patch"),
          }));
        }
        if (saved.originNodeId === null) {
          return toolError("INTERNAL", "Memory save failed: origin node id missing", hashtagWarningDetails(hashtagCheck, "memory"));
        }
        // memories-crud.ts:259 와 같은 조건·같은 이벤트(review Fix 1) — 저장 성공
        // 시점에서만 발행(에러 응답 경로는 여기 못 온다). eventBus 미주입이면 no-op.
        deps.eventBus?.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "memory-added" });
        // REST POST /memories 는 { type, id, originNodeId, cacheHit, node } 전 칸을 회신한다. MCP 는
        // shapeStoreResultForMcp 로 originNodeId·node 를 빼고(호출자가 방금 보낸 본문 중복), 서버가 정한
        // projectId·memoryType·createdAt 을 대신 싣는다.
        const node = await deps.store.getNode(saved.originNodeId);
        if (node === null) return toolError("INTERNAL", `Memory save failed: saved memory ${saved.originNodeId} not found`, hashtagWarningDetails(hashtagCheck, "memory"));
        const visible = readMemoryVisibility(deps.store).allowedIds;
        const { records, omitted } = listMemoryEvidence(deps.store, saved.originNodeId);
        const omittedCount = omitted.malformed + omitted.unsafe;
        return toolJson(shapeStoreResultForMcp({
          type: "memory",
          id: saved.originNodeId,
          originNodeId: saved.originNodeId,
          cacheHit: saved.cacheHit,
          node,
          // 본문은 되돌려 주지 않는다(호출자가 방금 보냈다). 서버가 정한 값만 싣는다.
          projectId: node.projectId,
          memoryType: node.memoryType,
          createdAt: node.createdAt,
          current: visible === undefined || visible.has(saved.originNodeId),
          evidence: records,
          ...(omittedCount > 0 ? { evidenceOmitted: omitted } : {}),
          ...hashtagWarningFields(hashtagCheck, "memory"),
          // 단계 C 4.5 — 저장 경고(충돌 검사 실패 conflict check failed 등)가 있을 때만 싣는다. 단계 E 7.2 —
          // preference 로 저장된 store_memory 기록은 get_profile 에 들지 않으므로 그 사실을 함께 알린다.
          ...(saved.warnings.length > 0 || node.memoryType === "preference" ? { warnings: [...saved.warnings, ...(node.memoryType === "preference" ? [PROFILE_EXCLUDED_PREFERENCE_WARNING] : [])] } : {}),
          ...saveResponseConflictReport(deps.store, saved, saved.originNodeId),
        }));
      } catch (e) {
        if (e instanceof SettingsWiringMissingError) return toolError("DISABLED", e.message);
        if (e instanceof MemoryEvidenceError) return toolError(e.code, e.message, e.details);
        // 2026-12-08 단계 B 설계 5.2 — 같은 sourceEventId 로 다른 본문을 보낸 재전송(아무것도 저장 안 함).
        if (e instanceof SourceEventBodyMismatchError) return toolError(e.code, e.message, e.details());
        // WP-B1-08 — 준비한 즉시 추출 결과를 쓸 수 없게 된 요청(아무것도 저장 안 함) — REST 409 와 같은
        // CONFLICT code 와 재전송 안내 메시지.
        if (e instanceof PreparedExtractionMismatchError) return toolError(e.code, e.message);
        // T15 — 비밀값 거부는 서버 결함이 아니라 보낸 본문 문제라 SECRET_DETECTED
        // 로 구분해 회신한다(REST 400 과 같은 code·message·details).
        if (e instanceof SecretDetectedError) {
          const payload = e.toPayload();
          return toolError(payload.code, payload.message, payload.details);
        }
        // T16 — 유사-중복 거부도 서버 결함이 아니라 이미 있는 기억과 부딪힌
        // 것이라 DUPLICATE 로 구분해 회신한다(REST 409 와 같은 code·message·
        // details). 호출 AI 는 details.existingId 로 기존 기억을 고치거나
        // force:true 로 다시 보낼 수 있다.
        if (e instanceof DuplicateMemoryError) {
          const payload = e.toPayload();
          return toolError(payload.code, payload.message, payload.details);
        }
        return toolError(
          "INTERNAL",
          `메모리 저장 실패: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    },
  );
}
