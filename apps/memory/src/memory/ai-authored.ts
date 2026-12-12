/**
 * memory/ai-authored.ts — "AI 가 쓴 기록인가" 판정의 한 곳(2026-12-08 단계 B 설계 2.4, 계획서 P1).
 *
 * AI 가 쓴 기록 = MCP 로 저장된 글(platform 'mcp'), 또는 `#AI기록` 태그가 붙은 글. AI 가 이미 다듬어
 * 넣은 기록이라 정규식 조각·작은 모델 문장으로 다시 쪼개지 않는다(설정 extractor.aiRecords.decompose
 * 가 켜지면 예전처럼 쪼갠다). 같은 판정을 정리 제외 규칙(cleanup-eligibility.ts)도 쓴다 — 그쪽은
 * 프로젝트 조건을 따로 더한다.
 *
 * 태그 비교: 앞의 `#` 를 걷어내고 소문자로 바꾼 값이 AI_RECORD_TAG 와 같으면 맞다(SQL 의
 * lower(ltrim(tag,'#')) 와 같은 규칙).
 */

/** AI(MCP 클라이언트)가 저장한 글의 platform 값. mcp/server.ts 의 MCP_SOURCE 가 이 값을 쓴다. */
export const AI_AUTHORED_PLATFORM = "mcp";
/** AI 가 쓴 기록을 표시하는 태그(앞의 # 없이, 소문자). */
export const AI_RECORD_TAG = "ai기록";

function normalizedTag(tag: string): string {
  return tag.replace(/^#+/, "").toLowerCase();
}

/**
 * 저장 전 입력이 AI 가 쓴 기록인가. tags 는 본문 태그 + 인자 hashtags + metadata.tags 를 합친 것.
 */
export function isAiAuthoredInput(input: {
  platform: string | undefined;
  tags: readonly string[];
}): boolean {
  if (input.platform === AI_AUTHORED_PLATFORM) return true;
  return input.tags.some((tag) => normalizedTag(tag) === AI_RECORD_TAG);
}

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * alias 행이 AI 가 쓴 기록이다(플랫폼 mcp, metadata.tags 의 ai기록, 또는 role='tag' 개념 ai기록).
 * 프로젝트 조건은 없다 — 필요한 호출부(정리 제외 규칙)가 따로 붙인다. alias 는 호출부가 정한 SQL
 * 별칭만 받는다.
 */
export function aiAuthoredNodeSql(alias: string): string {
  const tag = sqlText(AI_RECORD_TAG);
  return `(${alias}.platform = ${sqlText(AI_AUTHORED_PLATFORM)}
          OR EXISTS (
            SELECT 1 FROM json_each(
              CASE WHEN json_valid(${alias}.metadata_json) THEN ${alias}.metadata_json ELSE '{}' END,
              '$.tags'
            ) ai_record_tag
            WHERE ai_record_tag.type = 'text' AND lower(ltrim(ai_record_tag.value, '#')) = ${tag}
          )
          OR EXISTS (
            SELECT 1 FROM node_concept_edges ai_record_tagged
              JOIN concept_nodes ai_record_concept ON ai_record_concept.concept_id = ai_record_tagged.concept_id
              WHERE ai_record_tagged.node_id = ${alias}.id AND ai_record_tagged.role = 'tag'
                AND lower(ltrim(ai_record_concept.name, '#')) = ${tag}
          ))`;
}
