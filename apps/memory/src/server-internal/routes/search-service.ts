/**
 * server-internal/routes/search-service.ts — POST /search 파이프라인 본체(서비스 함수).
 *
 * MCP T4(spec 4.4) — HTTP 자기호출 금지 원칙의 귀결로 search.ts 라우트 본문에서
 * 이 파일로 이동한다(코드 이동만, 식별자·순서·주석 무변경). search.ts 는 body
 * JSON 파싱 + runSearchPipeline 호출 + 에러 매핑만 남은 얇은 라우트가 되고,
 * mcp/tools-memory.ts 의 search_memory 도구가 같은 함수를 직접 호출한다(REST
 * 재노출 — 자기 서버에 HTTP 요청을 보내지 않는다).
 *
 * query 검증 실패는 SearchInputError 로 던진다 — 라우트가 이를 400 으로,
 * MCP 도구가 isError 텍스트로 각각 매핑한다(같은 원인 문구 공유).
 */

import type {
  MemoryApiDeps,
  SearchBody,
  SearchEnrichedResult,
  ProcessingInfo,
  RerankProcessingInfo,
  ScoreBasis,
} from "../types.ts";
import type { RetrievalResult } from "../../memory/retriever.ts";
import type { RerankStats } from "../../memory/reranker.ts";
import { isPositiveString, parseLimit } from "../http-helpers.ts";
import { toNfc } from "../../memory/nfc.ts";
import { parseMemoryReadScope, SHARED_MEMORY_STATUSES, type ResolvedMemoryScope } from "../../memory/shared-memory-contract.ts";
import { INPUT_KINDS } from "../../memory/input-kind.ts";
import { resolveMemoryReadScope } from "../../memory/project-scope-resolver.ts";
import type { SqliteMemoryStore } from "../../db/store.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { DEFAULT_MAX_CONTEXT_TOKENS } from "../../memory/neighbor-chunks.ts";
import {
  parseClassificationFiltersFromSearchParams,
  mergeFilters,
} from "../../memory/classification-filter.ts";
import {
  parsePolarity,
  parseMemoryType,
  parseFilter,
  parseKind,
  parseFieldFilters,
  parsePlace,
  parseImageSearch,
  resolveDateRange,
  parseEnumList,
} from "./search-params.ts";
import {
  retrieveEntities,
  type EntitySearchHit,
} from "../../memory/retrieve-entities-channel.ts";
import { explicitDisplayKind } from "../../memory/entity-type-classifier.ts";
import { buildEnriched } from "./search-enrich.ts";
import { readAncillaryVisibility } from "./search-ancillary-visibility.ts";
import { runSearchRetrieval, withSavedOnlyIds } from "./search-retrieval.ts";
import {
  applyNeighborContext,
  applyOpenConflicts,
  applyRankFields,
  applyRevisionFlags,
  applySummaries,
  dedupChildToParent,
  rowRankFieldsOf,
  UNSCORED_RANK,
  type RankedRow,
} from "./search-post-process.ts";
import {
  applyRelevanceGate,
  applyRerankerFloor,
  type RelevanceGateOutcome,
  type RerankerFloorSetting,
} from "./search-result-floor.ts";
import {
  assembleIndexList,
  INDEX_RETRIEVAL_CANDIDATE_LIMIT,
  parseResponseMode,
  POINTER_SENTENCE,
  type IndexAssembly,
} from "./search-index-mode.ts";
import { StageTimer } from "../../memory/stage-timer.ts";
import {
  formatSearchTimingLine,
  type SearchTimingRecord,
} from "./search-timing.ts";

/** query 부재·비문자열 등 입력 오류 — 라우트가 400, MCP 도구가 isError 로 매핑. */
export class SearchInputError extends Error {}

/**
 * 호출측이 명시하는 파이프라인 적용 옵션(T20 / spec F · 단락 11 확정 3).
 *
 * `applyResultFloor` 는 검색 결과 하한선을 걸지 여부다. **호출자 정체로 조용히
 * 갈리지 않는다** — MCP `search_memory`(AI 경로)가 true 를 명시하고, REST
 * `/search`(대시보드)는 이 옵션을 안 넘겨 false 로 남는다. 사람 눈 탐색은 낮은
 * 점수 결과도 단서로 쓰므로 대시보드는 전체 표시를 유지한다.
 *
 * 미지정 default 는 false — 이 옵션을 모르는 기존 호출자(외부 소비처·테스트)의
 * 동작이 도입 전과 byte 동일하다. AI 경로만 명시적으로 켠다.
 */
export interface SearchPipelineOptions {
  applyResultFloor?: boolean;
  /**
   * 호출측이 이미 해석한 읽기 범위(recall_context 가 기본값 "global" 로 해석한 것). 주면
   * body.scope 는 비어 있어야 한다 — 두 범위가 갈리는 호출을 조용히 한쪽으로 고르지 않는다.
   * 안 주면 body.scope 를 여기서 해석한다(없으면 거름 없음, spec 10.1 단계 1).
   */
  resolvedScope?: ResolvedMemoryScope;
  /**
   * runIndexSearchForContext 만 쓴다(단계 E 설계 7.3) — index 갈래가 조립한 IndexAssembly 를 받아 간다.
   * 응답 모양은 바뀌지 않는다.
   */
  onIndexAssembly?: (assembly: IndexAssembly) => void;
}

/**
 * index 모드 limit 의 하드 최대(T21 / spec C — "최대 100").
 *
 * settings 의 `indexModeLimit` 도, 호출자가 body.limit 으로 명시한 값도 이 위로는
 * 못 올라간다. index 회신 총 토큰이 `limit × 건당 상한` 으로 위에서 닫히는 계약의
 * 절반이 이 상수다(나머지 절반은 search-index-mode.ts 의 ONE_LINE_MAX_CHARS).
 * parseLimit 은 거부가 아니라 *clamp* 라 101 을 넣으면 100 으로 접힌다 — 기존
 * limit 파싱 관례(전 통로 clamp)를 그대로 따른다.
 */
export const INDEX_MODE_LIMIT_MAX = 100;

/** settings 미주입 시 쓰는 index 건수 default — 스키마 default(40)와 같은 값. */
const INDEX_MODE_DEFAULT_LIMIT = 40;

/**
 * settings 의 index 건수 상한을 읽는다. 미주입(buildMemoryApi 직호출·테스트)이면
 * 스키마 default 와 같은 40 을 쓴다 — 설정 없이도 index 모드가 도는 것이 계약이고,
 * 스키마 default 와 다른 값을 여기 두면 두 곳이 조용히 갈린다.
 *
 * 값이 유효 범위를 벗어나면(0 이하·비정수·100 초과) 그 값을 그대로 믿지 않고
 * parseLimit 이 clamp 한다 — 이 함수는 default 후보만 고른다.
 */
function resolveIndexModeLimit(settings: MemorySettings | undefined): number {
  return settings?.search?.indexModeLimit ?? INDEX_MODE_DEFAULT_LIMIT;
}

/**
 * 응답에 실제로 실은 노드의 접근 시각·접근 횟수만 고친다(D1a / 판정 R35 가·R55).
 * 검색기는 DB 에 쓰지 않는다 — 하한·리랭커에서 떨어진 후보나 캐시 적중 전 결과를
 * 건드리지 않도록, 응답이 다 만들어진 뒤 이 함수가 한 번만 부른다. 캐시 적중도 같다.
 * 같은 번호가 여러 번 들어와도 한 번만 고치고, 빈 배열이면 아무것도 안 한다.
 * DB 오류는 삼키지 않고 그대로 올려 검색 응답도 실패하게 한다.
 */
async function touchReturnedNodes(
  store: SqliteMemoryStore,
  ids: readonly number[],
): Promise<void> {
  if (ids.length === 0) return;
  await store.touchNodesBatch([...new Set(ids)]);
}

/**
 * AI 경로에서 리랭커가 채점했는데 서버 시작 때 정한 리랭커 점수 하한이 deps 에 없으면 멈춘다.
 * createMemoryApi 는 리랭커를 만들 때 하한을 함께 정하므로, 이 오류는 deps 를 직접 조립한 호출자가
 * rerankerFloor 를 빠뜨린 경우다. 하한을 조용히 건너뛰지 않는다.
 */
function requireRerankerFloor(floor: RerankerFloorSetting | undefined): RerankerFloorSetting {
  if (floor === undefined) {
    throw new Error("deps.rerankerFloor 가 없음 — 리랭커를 넣을 때 resolveRerankerResultFloor 로 정한 하한도 함께 넣어야 함");
  }
  return floor;
}

/** processing_info.rerank(설계 7.2). 리랭커가 실제로 채점한 응답에만 싣는다 — 꺼졌거나 채점하지 않았으면 칸이 없다. */
function rerankProcessingInfo(stats: RerankStats | null, unscoredReturned: number): Partial<ProcessingInfo> {
  if (stats === null || !stats.scored) return {};
  const rerank: RerankProcessingInfo = {
    scoredCandidates: stats.scoredCandidates,
    pairs: stats.pairs,
    partialCandidates: stats.partialCandidates,
    unscoredReturned,
  };
  return { rerank };
}

/** processing_info 의 판정 칸(설계 6.5). 판정이 돈 응답에만 싣고, 꺼진 경로는 도입 전 모양 그대로 둔다. */
function relevanceProcessingInfo(
  gate: RelevanceGateOutcome,
  rerankerFloor: { dropped: number; floor: RerankerFloorSetting } | null,
): Partial<ProcessingInfo> {
  if (!gate.applied) return {};
  return {
    relevanceGate: {
      droppedBelowFloor: gate.droppedBelowFloor,
      droppedUnmeasured: gate.droppedUnmeasured,
      droppedUnmeasuredImages: gate.droppedUnmeasuredImages,
      lexicalExemptions: gate.lexicalExemptions,
    },
    ...(rerankerFloor
      ? { rerankerFloorDropped: rerankerFloor.dropped, rerankerFloor: { ...rerankerFloor.floor } }
      : {}),
  };
}

/**
 * 장소 칸 신호를 해석한다(활용 단계4 T4 / D3). 우선순위:
 *   1. 명시 body.place(parsePlace)가 유효하면 그대로 — "딱 이 장소" 호출자 의도라
 *      query 자동 추출보다 우선한다(resolveDateRange 의 명시>자동 선례 정합).
 *   2. 없으면 query 안에서 *저장된 장소 leaf 이름*(store.listPlaceLeafNames)을 부분
 *      일치로 찾아 신호로 쓴다(A안·LLM 0·신규 장소 자동 커버). 직접 입력·추론 장소
 *      모두 포함(listPlaceLeafNames 가 has_place 두 경로 OR).
 *   3. 둘 다 없으면 undefined → 라우트가 placeValue 를 안 넘김 → 장소 가산 미적용
 *      (회귀 0). 소프트 가산이라 신호가 없어도 평소 검색과 같다(탈락 없음).
 *
 * 가장 긴 이름 우선(구체적 우선): listPlaceLeafNames 가 이름 길이 내림차순으로
 * 회신하므로, query 에 부분일치하는 *첫* 이름이 곧 가장 긴 매칭이다. '강남 A마트' 와
 * '강남' 이 둘 다 저장돼 있고 query 에 '강남 A마트' 가 있으면 긴 쪽('강남 A마트')을
 * 신호로 잡아 더 정확히 매칭한다. 조사 정규식(B안)은 안 쓴다 — 저장 이름 부분매칭
 * 만으로 신규 장소까지 커버되고 2단계 엔티티 확인이 불필요하다(plan D3).
 *
 * 정밀도: 저장 장소 이름이 query 의 부분문자열일 때만 신호다(짧은 우연 이름은 긴
 * 이름 우선 + 저장 장소만 후보라는 두 겹으로 완화). 소프트 가산이라 우연 매칭이
 * 나도 후보 탈락이 아니라 가산점만 더해지므로(다른 글 살아남음) 과도한 정밀 로직
 * 없이 저장 이름 부분매칭에 충실한다(plan D3 의도).
 *
 * query·leaf 이름 모두 toLowerCase 비교(저장 시점 정규화값 정합 / searchPlaceNodeScores).
 */
export function resolvePlaceSignal(
  rawPlace: unknown,
  query: string,
  store: SqliteMemoryStore,
): string | undefined {
  // 1. 명시 우선.
  const explicit = parsePlace(rawPlace);
  if (explicit) return explicit;

  // 2. query 자동 추출 — 저장 장소 이름 부분일치(가장 긴 이름 우선).
  const haystack = query.toLowerCase();
  for (const name of store.listPlaceLeafNames()) {
    // listPlaceLeafNames 는 이미 toLowerCase 저장값이라 그대로 비교. 빈 이름·공백은
    // 부분일치 의미가 없어 건너뛴다(정상 데이터엔 없지만 방어).
    const trimmed = name.trim();
    if (trimmed.length > 0 && haystack.includes(trimmed)) {
      return name; // 첫 매칭 = 가장 긴 이름(길이 내림차순 회신).
    }
  }
  return undefined;
}

/**
 * recall_context 용 index 검색(단계 E 설계 7.3). runSearchPipeline 의 index 갈래를 그대로 돌리고(하한선·접기·
 * 접근 기록 모두 같다), 응답 대신 그 갈래가 조립한 IndexAssembly(줄·접힌 구성원)를 돌려준다 —
 * MCP search_memory 응답에는 foldMembers 가 없으므로 recall_context 가 맞은 부분을 실으려면 이것이 필요하다.
 */
export async function runIndexSearchForContext(
  deps: MemoryApiDeps,
  body: Omit<SearchBody, "responseMode">,
  options: Omit<SearchPipelineOptions, "onIndexAssembly">,
): Promise<IndexAssembly> {
  let assembly: IndexAssembly | undefined;
  await runSearchPipeline(deps, { ...body, responseMode: "index" }, new URLSearchParams(), {
    ...options,
    onIndexAssembly: (built) => { assembly = built; },
  });
  if (assembly === undefined) throw new Error("index 검색이 줄 조립 결과(IndexAssembly)를 내지 않음");
  return assembly;
}

/**
 * POST /search 파이프라인 본체. body 검증 + 하이브리드 검색 + 후처리 + 선택적
 * 컨텍스트 조립까지 REST 라우트와 MCP search_memory 도구가 공유하는 단일 실행부.
 *
 * searchParams 는 URL `?filter.<category>=`/`?memory_type=` 통로다. REST 라우트는
 * `new URL(c.req.url).searchParams` 를 그대로 넘기고, MCP 는 URL 통로가 없어
 * 빈 URLSearchParams 를 넘긴다(둘 다 없으면 필터 미적용 = 동작 불변).
 */
export async function runSearchPipeline(
  deps: MemoryApiDeps,
  body: SearchBody,
  searchParams: URLSearchParams,
  options?: SearchPipelineOptions,
): Promise<Record<string, unknown>> {
  const { retriever, assembler, store } = deps;

  if (!isPositiveString(body.query)) {
    throw new SearchInputError("query must be a non-empty string");
  }

  // NFC 정규화 경계(G3-a) — body.query 를 검증 직후 NFC 로 한 번 통일해 로컬
  // `query` 로 고정한다. 하류(날짜/장소 신호 추출, 캐시 키, retriever.retrieve,
  // 리랭커, 엔티티 채널, 응답 echo)가 모두 이 로컬을 쓴다 — 한 곳이라도 원본
  // body.query 를 다시 읽으면 NFC/NFD 입력에 따라 캐시 키·임베딩이 갈려 같은
  // 질의가 다른 결과·다른 캐시 슬롯을 만든다. trim 은 하지 않는다(질의 앞뒤
  // 공백 의미는 이 경계 밖 — 기존 파싱 계약 불변).
  const query = toNfc(body.query);
  let requestedScope;
  try { requestedScope = parseMemoryReadScope(body.scope); }
  catch (error) { throw new SearchInputError(`Invalid memory scope: ${error instanceof Error ? error.message : String(error)}`); }
  if (options?.resolvedScope !== undefined && requestedScope !== undefined) {
    throw new SearchInputError("scope must not be given twice (body.scope and a resolved scope)");
  }
  // 프로젝트 이름·별칭·번호·옛 글자값을 실제 project_id 값 묶음으로 해석한다. 모르는·애매한
  // 값은 ProjectScopeError 로 그대로 던진다(REST 400 / MCP 도구 오류 — 빈 결과로 가리지 않음).
  const scope = options?.resolvedScope ?? await resolveMemoryReadScope(store, requestedScope, "unfiltered");
  if (body.includeInactive !== undefined && typeof body.includeInactive !== "boolean") throw new SearchInputError("includeInactive must be a boolean");
  // 저장 종류·상태 한정(단계 E). 모르는 값·빈 목록은 조용히 미적용하지 않고 입력 오류로 되돌린다.
  const inputKinds = parseEnumList(body.inputKind, INPUT_KINDS);
  if (inputKinds === null) throw new SearchInputError(`inputKind must be a non-empty array of: ${INPUT_KINDS.join(", ")}`);
  const statuses = parseEnumList(body.status, SHARED_MEMORY_STATUSES);
  if (statuses === null) throw new SearchInputError(`status must be a non-empty array of: ${SHARED_MEMORY_STATUSES.join(", ")}`);
  if (body.autoDateRange !== undefined && typeof body.autoDateRange !== "boolean") throw new SearchInputError("autoDateRange must be a boolean");
  // 상태 목록에 active 가 아닌 값이 있으면 기본 보기(비활성을 뺀 보기)로는 그 기억이 후보에 들지 못한다.
  // 그래서 보기를 includeInactive 로 넓힌 뒤 상태 통과 Set 으로 거른다. 넓힌 값이 이 요청의 실제 보기다
  // (가시성·캐시 키·부가 출력 판정·appliedFilters 모두 이 값을 쓴다).
  const statusWidensView = statuses?.some((status) => status !== "active") === true;
  const includeInactive = body.includeInactive === true || statusWidensView;

  // settings snapshot 한 번 — 캐시 키·retriever 노브·인접 청크 한도·요약 토글·
  // 하한선·index 건수 상한이 같은 호출 시점 값을 본다(deps.getSettings 동적
  // lookup — 구조분해 금지). T21 에서 index limit 이 이 값을 필요로 해 스냅샷
  // 위치가 limit 파싱 *앞* 으로 올라왔다(호출 1회 유지 — 이중 lookup 금지).
  const settings = deps.getSettings?.();

  // ── T21 회신 양식(spec C) ────────────────────────────────────────────────
  // "index" 는 본문 대신 색인만 회신하는 2단계 검색의 1회차다. 무효·부재는 전부
  // "full" 로 떨어져 이 칸을 모르는 호출자의 응답이 도입 전과 byte 동일하다.
  const responseMode = parseResponseMode(body.responseMode);

  // limit 상한이 양식별로 다르다(spec C) — full 은 건당 본문을 실어 50 이 상한이지만,
  // index 는 건당 한 줄(oneLine 120자 상한)이라 더 많이 실어도 회신이 감당된다.
  // default 도 갈린다: full 은 10, index 는 settings.search.indexModeLimit(40).
  // 하드 최대 100 은 여기 리터럴이 아니라 아래 INDEX_MODE_LIMIT_MAX 단일 출처다.
  //
  // 검색기에 넘기는 건수(retrievalLimit)는 양식별로 다르다(단계 E 설계 3.3·판정 R58): full 은 이
  // limit 그대로, index 는 통로 합집합을 자르지 않는 INDEX_RETRIEVAL_CANDIDATE_LIMIT 이다 — index 는
  // 파생물을 원본으로 접은 뒤 limit 까지 자르므로(assembleIndexList), 검색기가 접기 전에 limit 으로
  // 자르면 같은 글의 청크·조각이 자리를 차지해 다른 기억이 밀려난다. 이 retrievalLimit 이 캐시 키의
  // `limit` 칸으로 흘러가므로 index 호출끼리는 요청 limit 과 무관하게 한 슬롯을 쓰고, full 과는 슬롯이
  // 갈린다(옛 "full/index 같은 슬롯" 공유는 이 변경으로 없어졌다).
  const limit =
    responseMode === "index"
      ? parseLimit(
          body.limit,
          resolveIndexModeLimit(settings),
          INDEX_MODE_LIMIT_MAX,
        )
      : parseLimit(body.limit, 10, 50);
  const retrievalLimit = responseMode === "index" ? INDEX_RETRIEVAL_CANDIDATE_LIMIT : limit;
  const contextBudget =
    typeof body.contextBudget === "number" && body.contextBudget >= 0
      ? Math.floor(body.contextBudget)
      : 0;

  // project 칸은 문자열 + 공백 제거 후 1자 이상일 때만 retriever 에 전달한다.
  // 비문자열·빈 문자열이면 undefined — project expansion 없이 그대로 검색.
  const project =
    typeof body.project === "string" && body.project.trim().length > 0
      ? body.project.trim()
      : undefined;

  // polarity·filter 도 project 와 같은 방어 패턴 — 유효할 때만 retriever 에
  // 전달한다(부재·무효면 미전달 = 필터 미적용 = 1.1b 동작 불변). cue 검출은
  // retriever 가 query 에서 자동 수행하므로 라우트가 따로 파싱하지 않는다
  // (1.1c T2 — query 토큰 불변 / 채널 가중치 조정만).
  const polarity = parsePolarity(body.polarity);
  const bodyFilter = parseFilter(body.filter);

  // memory_type 한정 필터(1.2 / 통일 원칙) — polarity 방어 패턴 그대로. body 의
  // camelCase·snake_case 둘 다 받고, URL ?memory_type= 통로도 같은 값으로 흡수한다
  // (body 우선 — 명시 body 가 query 보다 강하다). 유효 enum 일 때만 retriever 로
  // 전달해 RRF 합산 *전* 후보를 줄인다(가중치 아님 — RRF 코어 불변). 부재·무효면
  // 미전달 = 필터 미적용(전 후보 통과 / 도입 전 동작 불변).
  const memoryType =
    parseMemoryType(body.memoryType) ??
    parseMemoryType(body.memory_type) ??
    parseMemoryType(searchParams.get("memory_type")) ??
    parseMemoryType(searchParams.get("memoryType"));

  // Phase 11b T6 — URL searchParams 의 `?filter.<category>=<값>` 양식을
  // 옛 body.filter 양식과 합쳐서 retriever 의 filter 칸으로 흘려보낸다.
  // 옛 body 통로는 그대로 보존하고 URL 통로만 추가. 같은 카테고리가 URL
  // 에 두 번 들어오는 케이스(`filter.character=A&filter.character=B`)도
  // mergeFilters 가 별 키로 보관해서 retriever step 4.5 (c) 의
  // Object.values 순회 양식과 자연 정합(모든 값이 passSets 에 추가 →
  // AND 교집합). retriever / rrf / search-tuning 코어 코드는 한 글자도
  // 안 건드림.
  const urlClassificationFilters =
    parseClassificationFiltersFromSearchParams(searchParams);
  const filter = mergeFilters(bodyFilter, urlClassificationFilters);

  // 검색 시간 범위(Phase 7 갈래 1 / Task 5) — 명시 since/until 우선, 없으면
  // 검색어에서 닫힌 시간 표현 자동 추출. 지정되면 retriever 가 RRF 합산 *전*
  // COALESCE(event_at, created_at) 후보를 이 구간으로 거른다(RRF 코어 불변).
  // 시간 표현 없으면 undefined → 필터 미적용(전 후보 통과 / 회귀 0).
  // autoDateRange:false 면 질의의 날짜 말을 읽지 않는다(명시 since/until 은 그대로). 출처는 응답
  // appliedFilters.dateRange.source 로 드러난다.
  const resolvedDateRange = resolveDateRange(body.since, body.until, query, new Date(), {
    autoDateRange: body.autoDateRange !== false,
  });
  const dateRange = resolvedDateRange?.range;

  // 장소 칸 소프트 가산 신호(활용 단계4 T2·T4 / search-field-filter D6·D3) — 명시
  // body.place 우선, 없으면 query 에서 저장 장소 이름 부분일치 자동 추출
  // (resolvePlaceSignal·LLM 0). 유효하면 retriever 가 RRF 합산 후 step 9 점수에
  // 장소 매칭 글 가산점을 더한다(후보 축소 아님 — 표기 흔들림 대응). 명시·자동 둘 다
  // 없으면 undefined → 미전달 = 미적용 = byte 동일(회귀 0).
  const placeValue = resolvePlaceSignal(body.place, query, store);

  // 종류·종류별 칸 검색 캡슐(활용 단계6 T4) — project·filter 와 같은 방어 파싱.
  // 유효할 때만 retriever 에 전달한다(부재·무효면 미전달 = 필터 미적용 = 도입 전
  // byte 동일). kind 는 종류 분류 글로, fieldFilters 는 그 종류 칸값 글로 RRF 합산
  // *전* 후보를 줄인다(가중치 아님 — RRF 코어 불변). 둘 다 지정되면 AND 교집합.
  const kindFilter = parseKind(body.kind);
  const fieldFilters = parseFieldFilters(body.fieldFilters);
  const imageSearch = parseImageSearch(body.imageSearch);

  // ── R4 캐시 + retriever 실행 + 명시 relaxed 2-pass — search-retrieval.ts ──
  //
  // T21 수정 1회차(Medium 1) — index 모드는 `contextBudget` 을 0 으로 고정해 넘긴다.
  // 이 값은 캐시 키 칸(10)이라(search-cache.ts) 그대로 흘리면 budget 만 다른 index
  // 호출끼리도 슬롯이 갈린다. index 는 컨텍스트를 *아예 조립하지 않으므로* 0 이
  // 의미상 정확한 값이다 — "조립 분기" 칸에 "조립 안 함"을 그대로 적는 것이라
  // 캐시를 속이는 게 아니다.
  //
  // 효과 범위를 정확히 적어 둔다: 이 고정은 **budget 이 어떻든 모든 index 호출을 한
  // 슬롯으로 모은다**. full 호출과는 슬롯이 갈린다 — index 는 검색 건수(retrievalLimit)가
  // 통로 합집합 크기라 캐시 키의 건수 칸이 full 의 limit 과 다르기 때문이다(위 limit 주석).
  // budget > 0 인 full 호출은 컨텍스트를 실제로 조립하므로 조립 분기 값도 달라 더욱 갈린다
  // (같은 슬롯에 넣으면 캐시가 거짓말을 한다).
  const timer = new StageTimer(); // 단계 시간(speed-step1 5.2) — 로그 한 줄용
  const outcome = await runSearchRetrieval(deps, store, retriever, settings, {
    scope,
    includeInactive,
    query,
    limit: retrievalLimit,
    contextBudget: responseMode === "index" ? 0 : contextBudget,
    project,
    polarity,
    filter,
    dateRange,
    dateRangeSource: resolvedDateRange?.source,
    inputKinds,
    statuses,
    memoryType,
    placeValue,
    kindFilter,
    fieldFilters,
    imageSearch,
    relaxFilters: body.relaxFilters === true,
  });
  const retrievalMs = timer.lap("retrieval");
  let results = outcome.results;
  // 부가 출력(부모 치환·이웃 청크·요약·엔티티·개념 확장·캡션)은 결과가 아닌 다른 노드·
  // 문서에서 온다. 응답 하나에 판정기 하나를 두고 결과 필터와 모든 부가 출력이 같은
  // 스냅샷 보기를 쓴다 — 항목마다 실제 출처를 판정하고, 실제로 뺀 항목이 있는 종류만
  // omittedAncillary 에 적는다(WP-B1-03 / search-ancillary-visibility.ts).
  const ancillary = readAncillaryVisibility(store, scope, includeInactive);
  results = results.filter((result) => ancillary.admits(result.node.id));
  const ancillaryMs = timer.lap("ancillary");
  const { searchMode, relaxed, strictCount, removedFilters, stats, appliedFilters } =
    outcome;

  // ── 관련도 판정 — 리랭커 *앞* (단계 D 설계 6.1 / spec F / 결정 D-B / 단락 11 확정 3) ──
  // 검색기가 모든 후보에 붙인 질의 cosine(components.relevanceCosine)으로 무관한 후보를 버린다.
  // 전부 떨어지면 0건을 그대로 회신한다(빈 결과가 정직한 상태 — D-B).
  //   - 캐시 뒤라서 캐시 키 확장이 필요 없다 — 캐시는 판정 전 검색기 결과를 보관하고, 계수를 바꿔도
  //     캐시 무효화 없이 즉시 반영되며 AI·대시보드 두 경로가 같은 캐시 슬롯을 계속 공유한다.
  //   - 리랭커 앞이라서 무관한 후보가 리랭커 쌍 수 상한을 차지하지 않는다.
  //   - enrich 앞이라서 떨어진 결과의 후처리 비용을 아예 안 쓴다.
  // 대시보드 REST(applyResultFloor 거짓)는 판정하지 않는다(설계 Q3). 판정은 search-result-floor.ts.
  const gate = applyRelevanceGate(results, query, settings, options?.applyResultFloor === true);
  results = gate.kept;
  const floorMs = timer.lap("floor");

  // ── R5 리랭커 (6b T6 / spec 10.2.3 캐시↔리랭커 순서 / 11.1.1) ────────────
  // 리랭커는 캐시 hit/miss 둘 다 그 뒤에 오는 별도 단계라 그 산출은 캐시하지 않는다(spec 10.2.3).
  // 그래서 같은 query 가 캐시 hit 이어도 리랭커는 다시 돈다.
  //
  // deps.reranker 가 주입됐을 때만 가동한다 — createMemoryApi 는
  // settings.reranker.enabled 가 true 일 때만 인스턴스를 채운다. undefined 면
  // 이 단계를 통째로 건너뛰어 검색기 순서·점수 그대로다(정직한 토글 OFF). 모델 로드 실패
  // (available=false)면 인스턴스는 있되 rerank 가 검색기 순서를 정직하게 회신한다(spec 11.2
  // degrade). 쌍 수 상한(topKInput) 배정·정렬은 Reranker 가 책임진다.
  // 활성 청크가 있는 원본은 첫 창만 채점하므로(단계 D 설계 5.3) 후보 원본의 청크 여부를
  // 계보로 한 번에 물어 넘긴다.
  //
  // 돌려주는 줄 수(단계 D 설계 7.1): full 은 topKOutput(5)까지, 상한 밖 후보로 채우지 않는다.
  // index 는 리랭커 단계에서 자르지 않는다(후보 전체) — 접은 뒤 limit 자르기는 assembleIndexList 가 한다.
  // 상한 밖 후보(unscored)는 index 에서만 채점분 뒤에 붙인다(설계 7.2 ③).
  //
  // 리랭커 점수 하한(설계 6.3·6.5): AI 경로 판정이 켜졌고 리랭커가 실제로 채점했을 때만 건다.
  // 리랭커가 꺼졌거나 불러오기에 실패하면 걸지 않는다(rerank.scored=false 가 알린다). 하한은 채점한
  // 글에만 걸린다 — 상한 밖 줄은 리랭커 점수가 없어 하한을 받지 않는다(cosine 판정은 위에서 받았다).
  //
  // 응답 score 의 근거(설계 7.4): 리랭커가 실제로 채점했으면 "reranker", 아니면(꺼짐·실패·글 0건) "retrieval".
  const rerankerStage = deps.reranker;
  let rerank: SearchTimingRecord["rerank"] = null;
  let rerankerFloorApplied: { dropped: number; floor: RerankerFloorSetting } | null = null;
  let scoreBasis: ScoreBasis = "retrieval";
  let unscored: RetrievalResult[] = [];
  if (rerankerStage) {
    const chunkedOrigins = store.nodeRepo.listOriginsWithActiveChunks(results.map((r) => r.node.id));
    const outputLimit = responseMode === "index" ? results.length : rerankerStage.topKOutput;
    const reranked = await rerankerStage.rerankWithStats(
      query,
      results,
      { maxPairs: rerankerStage.topKInput, outputLimit },
      chunkedOrigins,
    );
    results = reranked.results;
    if (reranked.stats.scored) {
      scoreBasis = "reranker";
      unscored = reranked.unscored;
    }
    if (gate.applied && reranked.stats.scored) {
      const floor = requireRerankerFloor(deps.rerankerFloor);
      const floored = applyRerankerFloor(reranked.results, query, floor, true);
      results = floored.kept;
      rerankerFloorApplied = { dropped: floored.dropped, floor };
    }
    rerank = { ms: timer.lap("rerank"), stats: reranked.stats };
  }
  // 한 응답의 모든 줄이 같은 근거의 score 를 갖는다(설계 7.4). 채점분·구역 안 이미지 뒤에 index 만 상한 밖 꼬리.
  const rankedRows: RankedRow[] = results.map((result) => ({ result, rank: rowRankFieldsOf(result, scoreBasis) }));
  const rerankStats = rerank?.stats ?? null;
  const relevanceInfo = relevanceProcessingInfo(gate, rerankerFloorApplied);
  // 두 갈래(index·full) 모두 return 직전에 한 번 부른다. 질의 글은 길이만 쓴다.
  const logTiming = (resultCount: number, tail: SearchTimingRecord["tail"]): void => {
    console.log(formatSearchTimingLine({
      totalMs: timer.elapsed(), floorOn: gate.applied, queryChars: query.length,
      resultCount, retrievalMs, passes: outcome.passes, ancillaryMs, rerank, floorMs, tail,
    }));
  };

  // ── T21 index 모드 분기 (spec C) ─────────────────────────────────────────
  // 여기서 갈라져 아래 무거운 후처리를 통째로 건너뛴다. **분기 위치가 계약이다**:
  //   - 하한선 *뒤* 라서 index 모드도 AI 경로 하한선을 그대로 탄다(T20 과 같은
  //     플래그·같은 판정). 무관 질의는 index 모드에서도 0건이 정직하게 나온다.
  //   - enrich *앞* 이라서 개념 펼침(buildEnriched → getNodeConceptExpansion)·
  //     인접 청크·자식→부모 dedup·revision 플래그·관계요약·컨텍스트 조립이
  //     아예 안 돈다. 색인 회신이 지연·토큰을 함께 줄이는 근거가 이 생략이다(D-D).
  //   - **엔티티 채널의 store.embedQuery 도 여기서 끊긴다** — 그 호출은 아래에
  //     있어서 index 모드는 도달조차 하지 않는다. 쿼리 임베딩(콜드 추론 수초)이
  //     1회차에서 통째로 빠지는 것이 spec C 가 지목한 절감분이다.
  //
  // processing_info — **index 회신은 하한선 토글과 무관하게 생존자 기준으로 센다**
  // (수정 1회차 Low). full 모드는 하한선 미적용 시 `stats.afterFiltering`(retriever 가
  // limit 절단 *전* 에 잰 수)을 그대로 써서 도입 전 byte 동일을 지키지만, index 는
  // 애초에 새 회신 양식이라 지킬 옛 계약이 없다. 그런데 index limit 은 최대 100 까지
  // 열려 있어 절단 전후 모집단 차이가 full(최대 50)보다 크게 벌어진다 — 하한선을 끈
  // 순간 `afterFiltering`(절단 전 9) 과 `returned`(절단 후 3) 가 다른 것을 세는
  // 상태가 된다. 두 수가 같은 모집단을 가리키도록 index 는 항상 손에 든 결과 수를
  // 센다(totalFound >= afterFiltering >= returned 단조성 유지).
  if (responseMode === "index") {
    const indexRows = [...rankedRows, ...unscored.map((result) => ({ result, rank: UNSCORED_RANK }))];
    const indexAssembly = await assembleIndexList(store, indexRows, ancillary, limit, statuses);
    const { items: indexItems, touchIds } = indexAssembly;
    options?.onIndexAssembly?.(indexAssembly);
    // 돌려준 줄과 그 줄로 접힌 자식 id 가 같은 배열(touchIds)에서 나온다(R55).
    await touchReturnedNodes(store, touchIds);
    const indexMs = timer.lap("index");
    const omittedAncillary = ancillary.omittedKinds(indexItems.map((item) => item.id));
    const indexProcessingInfo: ProcessingInfo = {
      totalFound: stats.totalFound,
      // 손에 든 줄 수 — 채점분·구역 안 이미지 + 상한 밖 꼬리(접기·limit 자르기 전).
      afterFiltering: indexRows.length,
      // dedup 으로 항목이 합쳐질 수 있어 afterFiltering 과 다를 수 있다 — 실제로
      // 회신한 항목 수를 그대로 센다.
      returned: indexItems.length,
      // index 모드는 컨텍스트 조립을 안 한다 — 예산 절단이 원천적으로 발생할 수
      // 없으므로 0 이 정직한 값이다(fallback 아님 / T10 contextBudget=0 선례와 동형).
      trimmedByBudget: 0,
      ...relevanceInfo,
      ...rerankProcessingInfo(rerankStats, indexItems.filter((item) => item.rerankScored === false).length),
    };
    logTiming(indexItems.length, { kind: "index", indexMs });
    return {
      query,
      responseMode,
      count: indexItems.length,
      results: indexItems,
      scoreBasis,
      ...(omittedAncillary.length > 0 ? { omittedAncillary } : {}),
      // 절단은 항상 포인터 동반(spec C) — oneLine 이 조각이라는 사실과 본문을
      // 어디서 받는지를 회신 자체가 말한다. 문구는 search-index-mode.ts 단일 출처.
      pointer: POINTER_SENTENCE,
      searchMode,
      relaxed,
      strictCount,
      removedFilters,
      processing_info: indexProcessingInfo,
      // 저장 날짜로만 맞은 줄(접힌 줄 id) — 단계 E 설계 6.1.
      appliedFilters: withSavedOnlyIds(store, appliedFilters, indexItems.map((item) => item.id)),
      ...(scope ? { appliedScope: scope } : {}),
    };
  }

  // 결과 노드 종류(kind) 배지 — 글 본문(r.node.content)을 콜론 명시일 때만
  // (explicitDisplayKind) 한국어 배지로 바꾼다(2026-06-28 "종류" 허브 버그 수정·spec
  // §4.3 + 2026-07-06 평문 자동 추론 범위 조이기 Task 3·P-2). 옛 코드는
  // store.getNodeKinds(글의 "종류" 분류 꼬리표)에서 배지를 읽었는데, 그 꼬리표가
  // 그래프의 "종류" 허브 노드를 만든 데이터 출처라 ingest 가 자동 승격을 끊었다.
  // explicitDisplayKind 는 콜론 명시(source "explicit")일 때만 배지를 인정하고 평문
  // 어휘 경계(source "seed")는 null 로 접는다 — 저장 측(ingest 종류값 노드·Task 2)과
  // 같은 규칙을 공유해, 평문 "클로드 코드"의 "코드"가 material 배지를 달던 저장·표시
  // 불일치를 없앤다. 순수 함수 조합이라 추가 DB 조회 0(본문은 이미 손에 있음).
  // 본문에 종류 신호 없는 노드는 Map 에 키가 없어 아래에서 null 로 떨어진다(가짜 0 금지).
  // 검색 캡슐(kind·fieldFilters)은 retriever 가 개념 이름 매칭으로 이미 처리했고, 여기는
  // 응답 표시 배지만 산출한다(검색 로직 무접촉).
  const displayKindByNodeId = new Map<number, string>();
  for (const r of results) {
    const kind = explicitDisplayKind(r.node.content);
    if (kind !== null) {
      displayKindByNodeId.set(r.node.id, kind);
    }
  }

  // 결과 노드마다 개념 1단계 펼침을 합류(1.1a T6). getNodeConceptExpansion 이
  // async 라 Promise.all 로 병렬 조회. 결과 개수가 limit(최대 50) 이라 N+1 부담 작음.
  //
  // neighbors/documentRef 는 *모든* 항목에 default(빈 배열 / null)로 먼저 더한다 —
  // 아래 후처리가 상위 K document_chunk 항목만 채워 일반 노드는 빈 상태로 남는다.
  // 이 매핑은 results 순서를 그대로 유지하므로 RRF 순위·점수·count 가 불변이다.
  const enriched: SearchEnrichedResult[] = await Promise.all(
    rankedRows.map(async ({ result: r, rank }) =>
      // 11b T7 — image_asset 노드 분기 표시 통로(buildEnriched 헬퍼).
      // 이 매핑은 results 순서를 그대로 유지한다. score 는 순서를 정한 값으로 덮는다(설계 7.4).
      applyRankFields(
        await buildEnriched(
          store,
          r.node,
          r.score,
          r.sources,
          r.components,
          displayKindByNodeId.get(r.node.id) ?? null,
          ancillary,
        ),
        rank,
      ),
    ),
  );

  const enrichMs = timer.lap("enrich");

  // ── 14b T3 인접 청크 + 문서 ref 후처리 — search-post-process.ts ─────────
  // maxContextTokens 는 settings.chunking 에서 흘러 들어온다(T2). settings 미주입
  // (buildMemoryApi 직호출 / 테스트)이면 DEFAULT_MAX_CONTEXT_TOKENS(2000) 로 degrade.
  const maxContextTokens =
    settings?.chunking?.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
  applyNeighborContext(store, results, enriched, maxContextTokens, ancillary);

  // ── 자식 노드 → 부모 원본 치환 + dedup — search-post-process.ts ──────────
  const { results: dedupedResults, droppedChildIds } = await dedupChildToParent(store, enriched, ancillary, statuses);

  // ── Phase 7 ④ Task 7 revision 양방향 플래그 — search-post-process.ts ─────
  await applyRevisionFlags(store, dedupedResults);

  // ── WP-B1-10(SL-3 표시) 열린 충돌 표시 — search-post-process.ts ──────────
  applyOpenConflicts(store, dedupedResults);

  // ── Phase 7 둘째 단계 Task 8 요약 검색 채널 — search-post-process.ts ─────
  await applySummaries(store, settings, body.withSummaries, dedupedResults, ancillary);
  const postMs = timer.lap("post");

  // ── 새 종류 검색 별 통로 entityHits (분류 단계3 T5·D14) ──────────────────
  // 새 종류(사용자가 화면으로 더한 종류) 엔티티를 *엔티티 자체* 로 찾는 별 통로다.
  // retriever.retrieve()·rrf.ts·점수식 6파일을 호출조차 안 한다 — 위 results
  // (글 RRF) 조립과 완전히 분리된 칸이다(공백 1·2 무접촉·compute.ts 선례). 쿼리
  // 임베딩은 store.embedQuery 로 1회 만들어 entities_vec KNN 입력으로 쓰고,
  // entities_fts BM25 와 문자열 키 RRF 로 엔티티끼리 합산한다.
  //
  // 성능 게이트(D14·plan "새 종류 0개 byte 동일"의 성능 측면): 새 종류가 0개면
  // entities_fts·entities_vec 가 비어 검색이 무의미한데, store.embedQuery 는 쿼리를
  // 모델로 임베딩한다(콜드 추론 ~수초). 그 비용을 새 종류 0개일 때 통째로 건너뛰어야
  // 검색 성능이 도입 전과 같다. 명부 존재 검사(listUserEntityTypes — 작은 entity_types
  // 테이블 prepared 쿼리)는 임베딩 대비 무시 가능한 비용이다. 새 종류 없음 = 정직한
  // 빈 결과(silent fallback 아님 — 데이터가 진짜 없는 상태를 그대로 회신).
  //
  // WP-B1-03 — 엔티티는 결과가 아닌 출처 노드에서 만들어진다. 출처 판정에 걸린 엔티티는
  // 빼고 다음 순위가 자리를 채운다(ancillary.admitsEntityHit).
  let entityHits: EntitySearchHit[] = [];
  let entityEmbedMs: number | null = null;
  const hasUserEntityTypes =
    store.entityTypeRegistryDb.listUserEntityTypes().length > 0;
  if (hasUserEntityTypes) {
    const entityQueryVec = await store.embedQuery(query);
    entityEmbedMs = timer.lap("entityEmbed");
    entityHits = await retrieveEntities(
      store.entitiesRepo,
      query,
      entityQueryVec,
      limit,
      (entityId) => ancillary.admitsEntityHit(entityId),
    );
  }
  const entityMs = timer.lap("entity");
  // 모든 부가 출력 단계가 끝난 뒤 — 실제로 표시한 항목에서 뺀 부가 출력이 있는 종류만
  // (부모로 바뀌어 안 보이는 자식의 개념 펼침 생략은 세지 않는다).
  const omittedAncillary = ancillary.omittedKinds(dedupedResults.map((item) => item.id));

  // T10 — processing_info.trimmedByBudget 은 컨텍스트 조립이 예산 초과로 뺀
  // 메모리 수(ContextAssembler.memoriesTrimmed 그대로 노출 — 재계산 0). contextBudget
  // 이 0(미지정)이면 조립 자체가 안 돌아 trim 이 원천적으로 발생할 수 없으므로
  // 0(정직한 값 — fallback 아님). assemble() 은 여기서 한 번만 호출해 response.context
  // 와 processing_info 양쪽이 같은 산출을 공유한다(D-D — 중복 조립 0).
  //
  // 문맥 재료는 검색기 결과(results — 맞은 자식 글 그대로)에서, 부모로 바꾸는 단계가 줄에서 뺀 자식
  // (droppedChildIds — 부모 상태가 요청 밖)을 덜어 낸 것이다(판정 R95·R108). 덜어 내지 않으면 줄에는
  // 없는데 문맥에는 그 자식 글이 남아, 요청하지 않은 상태의 기억에서 나온 글이 실린다. 덜어 낸 자식은
  // 예산 때문에 잘린 것이 아니므로 trimmedByBudget 에도 세지 않는다(조립 입력에서 빠지므로 저절로 그렇다).
  const droppedSet = new Set(droppedChildIds);
  const contextMemories = droppedSet.size === 0 ? results : results.filter((r) => !droppedSet.has(r.node.id));
  const assembled =
    contextBudget > 0
      ? assembler.assemble(contextMemories, { memoryBudget: contextBudget, scope, includeInactive })
      : undefined;

  const assembleMs = assembled ? timer.lap("assemble") : null;

  // T10 — processing_info(spec B 항목1). afterFiltering 의 의미는 **"이 단계에서
  // 모든 거름망(retriever 필터 + T20 하한선)을 통과해 살아남은 수"** 다(context
  // 예산 절단 전 — 그건 trimmedByBudget 칸이 따로 본다).
  //
  // T20 — 하한선이 돌았으면 *생존자를 직접 센다*. 뺄셈을 쓰지 않는 이유가 있다:
  // stats.afterFiltering 은 retriever 가 limit 절단 *전* 에 잰 수인데(retriever.ts
  // 가 `results.length` 를 `slice(0, limit)` 앞에서 캡처) 하한선은 이미 절단된
  // 배열을 거른다. 모집단이 달라서 코퍼스가 limit 보다 크면 뺄셈이 어긋난다 —
  // 실제로 코퍼스 12·limit 3 에서 전건 탈락인데도 afterFiltering 9 가 나와 D-B 의
  // 정직한 0 신호가 뒤집혔다(2026-08-03 수정 순환 1회차 재현). 리랭커 topKOutput
  // 절단까지 겹치면 음수도 가능했다.
  //
  // 생존자 기준이면 세 수가 항상 단조롭다(totalFound >= afterFiltering >= returned).
  // 하한선 미적용(대시보드 경로·토글 OFF)이면 stats 값을 그대로 써 기존 동작과
  // byte 동일하다 — 그 경로에서는 limit 절단 전 의미가 유지된다.
  //
  // 전부 하한선에 걸리면 totalFound > 0 인데 afterFiltering = 0 이 된다. 이것이
  // D-B 가 의도한 정직한 회신이다 — AI 가 "기억이 아예 없음"과 "있었지만 관련
  // 있는 게 없음"을 구분해서 읽는다.
  const processingInfo: ProcessingInfo = {
    totalFound: stats.totalFound,
    afterFiltering: gate.applied
      ? results.length
      : stats.afterFiltering,
    returned: dedupedResults.length,
    trimmedByBudget: assembled?.memoriesTrimmed ?? 0,
    ...relevanceInfo,
    // full 은 상한 밖 후보로 채우지 않는다(설계 7.1) — 돌려준 상한 밖 줄은 늘 0.
    ...rerankProcessingInfo(rerankStats, 0),
  };

  // 응답에 실린 결과 id(부모로 치환된 뒤의 id)와, 부모로 바뀌어 그 줄에 합쳐진 자식(추출 문장·캡션) id 를
  // 함께 갱신한다(단계 E 판정 R55·R92). 자식은 맞아서 돌려준 것이므로, 갱신하지 않으면 "한 번도 안 쓰인 것"으로
  // 보여 자동 휴지통 후보가 된다. dedup 은 자식을 부모로 바꿀 때 부모 상태를 다시 보고, 요청한 상태가 아닌 부모의
  // 줄은 뺀다(droppedChildIds). 그렇게 빠진 줄을 빼면 enriched 의 나머지 줄은 그대로든 부모로든 응답에 실린다.
  // 요청 상태에 안 맞아 줄에서 빠진 부모의 자식은 돌려준 것이 아니므로 갱신하지 않는다(droppedSet 은 위 문맥 조립과 같은 것).
  await touchReturnedNodes(store, [
    ...dedupedResults.map((item) => item.id),
    ...enriched.filter((item) => !droppedSet.has(item.id)).map((item) => item.id),
  ]);

  const response: Record<string, unknown> = {
    query,
    count: dedupedResults.length,
    results: dedupedResults,
    scoreBasis,
    ...(omittedAncillary.length > 0 ? { omittedAncillary } : {}),
    searchMode,
    relaxed,
    strictCount,
    removedFilters,
    // 글 results 와 완전히 분리된 칸(D14-1) — 새 종류 0개면 [] 라 기존 소비처 무해.
    entityHits,
    // T10 — 항상 존재하는 두 칸(additive only / 기존 칸 무변경).
    processing_info: processingInfo,
    appliedFilters: withSavedOnlyIds(store, appliedFilters, dedupedResults.map((item) => item.id)),
    // 실제로 적용한 읽기 범위(해석 결과). 범위를 안 주면 거름이 없어 칸을 생략한다.
    ...(scope ? { appliedScope: scope } : {}),
  };

  if (assembled) {
    response.context = {
      memoryBlock: assembled.memoryBlock,
      tokensUsed: assembled.tokensUsed,
      memoriesIncluded: assembled.memoriesIncluded,
      memoriesTrimmed: assembled.memoriesTrimmed,
    };
  }

  logTiming(dedupedResults.length, {
    kind: "full", enrichMs, postMs, assembleMs,
    entity: hasUserEntityTypes ? { ms: entityMs + (entityEmbedMs ?? 0), embedMs: entityEmbedMs } : null,
  });
  return response;
}
