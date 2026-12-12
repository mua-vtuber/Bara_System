/**
 * memory/conflict-scan-skip.ts — 주기 충돌 검사가 "대상 아님"으로 판정한 기록의 표시(작업 Cx2, 판정 R85).
 *
 * 주기 검사의 대상 목록(conflict-scan-targets.ts listConflictScanTargetIds)은 끝난 표지(conflictScan)가 없는 원본·추출
 * 문장을 30분마다 읽어 JS 로 대상인지 가른다. 대상이 아닌 기록(여러 문장 사람 메모, 질문·아이디어, 원본이 이미 맡는
 * 추출 문장)은 표지가 영영 붙지 않아 회차마다 다시 읽혔고, 원본이 맡는 추출 문장은 그때마다 계보를 따로 읽었다(노드 수만큼
 * 질의). 그래서 대상이 아니라고 판정한 기록에 이 표시를 남기고, 판정의 근거가 그대로인 동안 대상 목록 SQL 이 그 행을 뺀다.
 *
 * 표시를 남기는 까닭은 근거가 그 행의 칸(과 맡는 원본의 칸)으로만 정해지는 것뿐이다:
 *   - not_checkable / question_or_idea: 본문(content_hash)·종류(memory_type)·저장 종류(metadata.inputKind)로 정해진다.
 *   - same_as_origin: 위에 더해 맡는 원본마다 id·content_hash·memory_type 이 그대로이고, 그 원본이 지금도 판정 때와 같은
 *     종류(ai_sentences·single_claim)의 검사 대상이어야 한다(작업 Cx3). 원본이 지금 대상인지는 SQL 로 따로 적지 않는다 —
 *     유효기간(isCurrentMemory)·기본 조회 보임·재분해 설정까지 보는 대상 판정(conflict-scan-targets.ts
 *     conflictScanTargetKind)이 회차마다 한 번 정해 자리표시자({"원본 id": 종류} JSON)로 넘긴다
 *     (conflictScanCoveringOriginKindsJson). 원본이 기간 밖으로 나가거나 기본 조회에서 안 보이게 되거나 재분해가 켜지면
 *     그 원본은 이 JSON 에서 빠지고, SQL 이 표시를 무시해 추출 문장을 다시 읽는다.
 * 현재 기억 아님·기본 조회 밖(not_current)·재분해 켜짐(decompose_on)·파생물(derived)은 다른 행이나 설정으로 바뀔 수
 * 있거나 SQL 이 이미 거르므로 표시하지 않는다. 근거가 하나라도 바뀌면 SQL 이 표시를 무시하고 다시 읽어 판정한다(표시를
 * 지우지 않아도 된다). content_hash 가 빈 옛 행은 표시하지 않는다(근거를 맞춰 볼 수 없다).
 *
 * 표시는 서버만 쓴다(save-input-types.ts SERVER_OWNED_METADATA_KEYS). 추출 자식에게 물려주지 않는다(extractor-internal/contract.ts
 * buildChildMetadata). 쓸 때 revision·updated_at 을 바꾸지 않는다.
 */

import type { Database } from "bun:sqlite";
import { inputKindSql } from "./input-kind.ts";
import type { ConflictScanTargetKind } from "./conflict-scan-targets.ts";

/** 서버 관리 칸 — 주기 검사가 대상 아님으로 판정한 근거. */
export const CONFLICT_SCAN_SKIP_METADATA_KEY = "conflictScanSkip";

/** 표시를 남기는 대상 아님 사유 — 근거가 행(과 맡는 원본)의 칸으로만 정해지는 것. */
export const CONFLICT_SCAN_SKIP_MARK_REASONS = ["not_checkable", "question_or_idea", "same_as_origin"] as const;
export type ConflictScanSkipMarkReason = (typeof CONFLICT_SCAN_SKIP_MARK_REASONS)[number];

/** 추출 문장을 맡을 수 있는 원본의 대상 종류. */
export type ConflictScanCoveringKind = Exclude<ConflictScanTargetKind, "llm_sentence">;

/** 맡는 원본 하나의 근거. */
export interface ConflictScanSkipOrigin {
  id: number;
  contentHash: string;
  memoryType: string;
  /** 판정 때 그 원본의 대상 종류 — 지금 종류가 같아야 표시가 맞다. */
  kind: ConflictScanCoveringKind;
}

export interface ConflictScanSkipMark {
  reason: ConflictScanSkipMarkReason;
  /** 판정 때 행의 content_hash. */
  contentHash: string;
  /** 판정 때 행의 memory_type. */
  memoryType: string;
  /** 판정 때 행의 metadata.inputKind(없으면 null). */
  inputKind: string | null;
  /** same_as_origin 일 때 맡는 원본들. 그 밖의 사유는 빈 배열. */
  origins: ConflictScanSkipOrigin[];
}

export function isConflictScanSkipMarkReason(reason: string): reason is ConflictScanSkipMarkReason {
  return (CONFLICT_SCAN_SKIP_MARK_REASONS as readonly string[]).includes(reason);
}

const SKIP = `'$.${CONFLICT_SCAN_SKIP_METADATA_KEY}`;

/**
 * alias 행의 대상 아님 표시가 지금도 맞는가(SQL 조각, 참이면 1). 자리표시자 하나 = 지금 추출 문장을 맡을 수 있는 원본과
 * 그 종류의 JSON 객체(conflict-scan-targets.ts conflictScanCoveringOriginKindsJson — 원본이 대상인지는 그 대상 판정 한
 * 곳에서 나온다). 맡는 원본마다 id·content_hash·memory_type 이 그대로이고 JSON 의 종류가 판정 때 종류와 같아야 맞다.
 * 칸이 비거나 모양이 어긋나 비교가 NULL 이 되면 COALESCE·= 비교로 "맞지 않음"(다시 읽음)으로 본다 — 조용히 빼지 않는다.
 */
export function conflictScanSkipCurrentSql(alias: string): string {
  return `COALESCE((
          json_type(${alias}.metadata_json, ${SKIP}') = 'object'
          AND ${alias}.content_hash IS NOT NULL
          AND (${alias}.metadata_json ->> ${SKIP}.contentHash') IS ${alias}.content_hash
          AND (${alias}.metadata_json ->> ${SKIP}.memoryType') IS ${alias}.memory_type
          AND (${alias}.metadata_json ->> ${SKIP}.inputKind') IS ${inputKindSql(alias)}
          AND json_type(${alias}.metadata_json, ${SKIP}.origins') = 'array'
          AND NOT EXISTS (
            SELECT 1 FROM json_each(${alias}.metadata_json, ${SKIP}.origins') skip_origin
             WHERE NOT EXISTS (
               SELECT 1 FROM knowledge_nodes skip_origin_node
                WHERE skip_origin_node.id = (skip_origin.value ->> '$.id')
                  AND skip_origin_node.content_hash IS (skip_origin.value ->> '$.contentHash')
                  AND skip_origin_node.memory_type IS (skip_origin.value ->> '$.memoryType')
                  AND (? ->> ('$."' || skip_origin_node.id || '"')) = (skip_origin.value ->> '$.kind')
             )
          )
        ), 0)`;
}

/**
 * 대상 아님 표시를 쓴다. 한 문장으로 끝나는 json_set 이라 같은 순간 metadata 를 고치는 다른 쓰기를 덮지 않고, 본문이 판정
 * 때 그대로일 때만 쓴다. revision·updated_at 은 바꾸지 않는다.
 */
export function writeConflictScanSkipMark(db: Database, nodeId: number, mark: ConflictScanSkipMark): void {
  db.query(
    `UPDATE knowledge_nodes
        SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.${CONFLICT_SCAN_SKIP_METADATA_KEY}', json(?))
      WHERE id = ? AND content_hash IS ?`,
  ).run(JSON.stringify(mark), nodeId, mark.contentHash);
}
