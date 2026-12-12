/**
 * mcp/response-shape.ts — MCP 응답에서 같은 값이 두 번 나오는 칸을 뺀다(단계 E 설계 4.2).
 *
 * REST 응답은 펫·대시보드가 읽으므로 바꾸지 않는다. 같은 내부 서비스 함수가 만든 응답을
 * MCP 층에서만 다듬는다. 이 파일의 함수는 칸을 빼기만 한다 — 새 칸은 각 도구 처리기가 채운다.
 * 뺄 칸이 다른 칸과 같은 값이라는 근거가 이 호출에서 깨지면(값이 다르면) 그 칸은 남긴다.
 */

import { isDeepStrictEqual } from "node:util";

/** get_memory 가 기억마다 싣는 개정 이력 줄의 최대 수. */
export const MEMORY_REVISION_SUMMARY_LIMIT = 5;
/** 개정 이력 줄의 바뀌기 전 본문 미리보기 글자 수. */
export const REVISION_TEXT_EXCERPT_MAX_CHARS = 80;

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * search_memory 응답에서 뺀다:
 *  - `query`: 호출 인자와 같다.
 *  - `count`: results 길이이자 processing_info.returned 와 같다(full·index 모두). 다르면 남긴다.
 *  - `context.memoriesTrimmed`: processing_info.trimmedByBudget 과 같다. 다르면 남긴다.
 */
export function shapeSearchResponseForMcp(response: Rec): Rec {
  const { query: _query, count, ...rest } = response;
  const out: Rec = rest;
  const info = isRec(response.processing_info) ? response.processing_info : null;
  const resultCount = Array.isArray(response.results) ? response.results.length : null;
  if (!(count === resultCount && info !== null && info.returned === count)) out.count = count;
  if (isRec(out.context)) {
    const { memoriesTrimmed, ...contextRest } = out.context;
    out.context = info !== null && info.trimmedByBudget === memoriesTrimmed ? contextRest : out.context;
  }
  return out;
}

/**
 * get_memory 의 기억 한 건에서 `metadata.sharedMemory` 를 뺀다 — 같은 값이 바깥 `sharedMemory` 칸에 있다.
 * 파생 기억은 바깥 칸이 부모에서 복사된 evidenceRefs 를 떨구고 읽으므로 값이 다를 수 있다. 값이 같을 때만 뺀다.
 */
export function shapeMemoryForMcp<T extends { metadata: Rec }>(memory: T): T {
  const outer = (memory as unknown as Rec).sharedMemory;
  if (!("sharedMemory" in memory.metadata) || !isDeepStrictEqual(memory.metadata.sharedMemory, outer)) return memory;
  const { sharedMemory: _dup, ...metadata } = memory.metadata;
  return { ...memory, metadata };
}

/**
 * store_memory 응답에서 뺀다: `originNodeId`(memory 갈래는 `id` 와 같고 entity_patch 갈래는 늘 null 이라
 * `type` 이 이미 알려 준다), `node`(호출자가 보낸 본문의 되돌림). REST 저장 응답은 그대로다.
 */
export function shapeStoreResultForMcp<T extends Rec>(result: T): Omit<T, "originNodeId" | "node"> {
  const { originNodeId: _origin, node: _node, ...rest } = result;
  return rest;
}
