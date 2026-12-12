/**
 * memory/derived-node.ts — "이 노드는 파생물인가, 어떤 파생물인가"를 답하는 한 곳
 * (2026-12-08 단계 B 설계 2.1).
 *
 * 파생물 = 원본 글에서 서버가 만든 노드. 표시는 지금 저장된 그대로 읽는다(이관 없음):
 *   - source_type 'document_chunk' → chunk(긴 글·문서의 청크)
 *   - source_type 'llm_extract'    → llm_sentence(작은 모델이 뽑은 문장)
 *   - source_type 'image_caption'  → image_caption(이미지 캡션)
 *   - source_type 'auto_capture' 이면서 metadata.source 가 정규식 조각 표시 → regex_fragment
 * 그 밖(사람·AI 가 쓴 원본, 일정 발생 기록 포함)은 원본이다(null).
 *
 * SQL 조각은 source_type 비교를 먼저 하고, metadata JSON 은 source_type 이 'auto_capture' 일 때만
 * 읽는다(CASE 는 앞 갈래가 맞으면 뒤 갈래를 계산하지 않는다). 조각의 alias 는 호출부가 정한 SQL
 * 별칭만 받는다 — 외부 입력을 이어 붙이지 않는다.
 *
 * 이 파일은 shared-memory-contract.ts 를 가져다 쓰고, 그쪽 isDerivedShaped 도 이 파일을 부른다.
 * 서로 가져오는 관계라 상수는 함수 안에서만 읽는다(모듈을 읽는 순서와 무관하게 값이 준비돼 있다).
 */

import {
  AUTO_CAPTURE_SOURCE_TYPE,
  REGEX_ATOM_SOURCE,
} from "./shared-memory-contract.ts";
import type { SHARED_MEMORY_DERIVED_SOURCE_TYPES } from "./shared-memory-contract.ts";
import { SCHEDULE_OCCURRENCE_KEY } from "./cleanup-deep-pass/entity-register/constants.ts";

/**
 * 파생물 규칙 판(2026-12-08 단계 F 설계 3.2). 새 정규식 조각·LLM 추출 문장은 metadata 의 DERIVED_RULE_METADATA_KEY 에
 * 이 값을 적는다(buildChildMetadata, linkRegexAtomics). 값이 없거나 이보다 작으면 옛 규칙 파생물이라 파생물 다시 만들기
 * 도구(memory/derived-rebuild/)가 새 규칙으로 바꾼다. 파생 규칙을 다시 바꾸면 이 값을 올린다.
 */
export const DERIVED_RULE_VERSION = 1;
/** 파생물 규칙 판을 적는 metadata 키. */
export const DERIVED_RULE_METADATA_KEY = "derivedRule";

export type DerivedKind = "chunk" | "llm_sentence" | "image_caption" | "regex_fragment";

/**
 * source_type 만으로 정해지는 파생 종류. 키는 shared-memory-contract.ts 의 파생 source_type 목록과
 * 같아야 한다 — Record 형이라 목록이 늘면 이 표를 채우기 전에는 컴파일되지 않는다.
 */
const DERIVED_KIND_BY_SOURCE_TYPE: Readonly<
  Record<(typeof SHARED_MEMORY_DERIVED_SOURCE_TYPES)[number], DerivedKind>
> = {
  document_chunk: "chunk",
  llm_extract: "llm_sentence",
  image_caption: "image_caption",
};

/** LLM 추출 문장의 source_type — 위 표가 한 곳이다. */
const LLM_SENTENCE_SOURCE_TYPE = "llm_extract" satisfies keyof typeof DERIVED_KIND_BY_SOURCE_TYPE;

/** 노드가 파생물이면 그 종류, 원본이면 null. */
export function derivedKindOf(node: {
  sourceType: string;
  metadata: Record<string, unknown>;
}): DerivedKind | null {
  if (Object.hasOwn(DERIVED_KIND_BY_SOURCE_TYPE, node.sourceType)) {
    return DERIVED_KIND_BY_SOURCE_TYPE[node.sourceType as keyof typeof DERIVED_KIND_BY_SOURCE_TYPE];
  }
  if (node.sourceType === AUTO_CAPTURE_SOURCE_TYPE && node.metadata.source === REGEX_ATOM_SOURCE) {
    return "regex_fragment";
  }
  return null;
}

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** alias 행의 metadata.source 가 정규식 조각 표시와 같다(값이 없으면 거짓). */
function regexMarkerSql(alias: string): string {
  return `COALESCE(${alias}.metadata_json ->> '$.source' = ${sqlText(REGEX_ATOM_SOURCE)}, 0)`;
}

/** alias 행이 파생물이다(SQL 조건 조각). */
export function derivedNodeSql(alias: string): string {
  const sourceTypes = Object.keys(DERIVED_KIND_BY_SOURCE_TYPE).map(sqlText).join(", ");
  return `(CASE WHEN ${alias}.source_type IN (${sourceTypes}) THEN 1`
    + ` WHEN ${alias}.source_type = ${sqlText(AUTO_CAPTURE_SOURCE_TYPE)} THEN ${regexMarkerSql(alias)}`
    + ` ELSE 0 END = 1)`;
}

/** alias 행이 정규식 조각이다. */
export function regexFragmentSql(alias: string): string {
  return `(CASE WHEN ${alias}.source_type = ${sqlText(AUTO_CAPTURE_SOURCE_TYPE)} THEN ${regexMarkerSql(alias)}`
    + ` ELSE 0 END = 1)`;
}

/**
 * alias 행이 옛 규칙 파생물이다(단계 F 설계 3.2) — 정규식 조각이거나 LLM 추출 문장이고, metadata 의 파생물 규칙 판이
 * 없거나 DERIVED_RULE_VERSION 보다 작다. 항목·일정 자동 등록이 만든 일정 발생 기록(source_type 이 'llm_extract' 지만
 * 추출기 문장이 아니다)은 추출 규칙과 무관해 넣지 않는다.
 */
export function oldRuleDerivedSql(alias: string): string {
  const ruleValue = `${alias}.metadata_json ->> ${sqlText(`$.${DERIVED_RULE_METADATA_KEY}`)}`;
  const scheduleOccurrence = `COALESCE(${alias}.metadata_json ->> ${sqlText(`$.${SCHEDULE_OCCURRENCE_KEY}`)}, 0)`;
  return `((${regexFragmentSql(alias)}`
    + ` OR (${alias}.source_type = ${sqlText(LLM_SENTENCE_SOURCE_TYPE)} AND ${scheduleOccurrence} = 0))`
    + ` AND COALESCE(${ruleValue}, 0) < ${DERIVED_RULE_VERSION})`;
}

/** alias 행이 원본이다 = NOT derivedNodeSql(alias). */
export function originNodeSql(alias: string): string {
  return `(NOT ${derivedNodeSql(alias)})`;
}
