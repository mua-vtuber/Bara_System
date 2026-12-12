/**
 * memory/ops-repair/items.ts — 운영 데이터 수리 도구의 항목 목록·형·공통 상수(2026-12-08 단계 I, 작업 I1).
 *
 * 단계 B~H 는 앞으로 저장되는 글의 규칙을 고쳤다. 운영 DB 에는 옛 규칙으로 만들어진 행이 남아 있어, 이 도구가 항목마다
 * "대상 판정(읽기)"과 "적용(쓰기)"을 나눠 미리 보여 주고 사용자가 확인한 것만 바꾼다. 대상 판정은 DB 상태로 정해지므로
 * 적용 뒤 다시 미리 보면 0건이다(되풀이 안전).
 *
 * 항목 이름·순서·오류 코드·감싸 두는 키·행위자 이름은 이 파일 한 곳이다. 순서는 권장 실행 순서다(파생물 다시 만들기
 * F1a 는 별도 REST 도구라 이 목록에 없고, 실행 절차에서 2번과 4번 사이에 부른다).
 */

import type { Database } from "bun:sqlite";
import type { SqliteMemoryStore } from "../../db/store.ts";

export const OPS_REPAIR_ITEMS = [
  "invalid_metadata",
  "numeric_tag_concepts",
  "origin_input_kind",
  "derived_inherit",
  "llm_extract_stale_keys",
  "person_candidates_refilter",
  "old_rule_place_date",
  "disputed_cleanup",
  "trashed_chunk_restore",
  "vector_integrity",
  "reembed_all",
  "conflict_judgments_prune",
  "preference_review",
  "empty_projects",
  "report_fragment_only_origins",
  "report_stored_duplicates",
] as const;
export type OpsRepairItemName = (typeof OPS_REPAIR_ITEMS)[number];

export function isOpsRepairItemName(value: string): value is OpsRepairItemName {
  return (OPS_REPAIR_ITEMS as readonly string[]).includes(value);
}

/** 깨진 metadata 를 다른 항목보다 먼저 고쳐야 하는 항목 — 다른 항목의 SQL 이 깨진 JSON 행에서 멈춘다. */
export const OPS_REPAIR_FIRST_ITEM: OpsRepairItemName = "invalid_metadata";

/** 응답·오류의 코드. 라우트·실행 흐름·파생물 다시 만들기의 백업 확인이 이 값을 쓴다. */
export const OPS_REPAIR_ERROR_CODES = {
  STALE: "OPS_REPAIR_STALE",
  INVALID_METADATA_FIRST: "OPS_REPAIR_INVALID_METADATA_FIRST",
  BUSY: "OPS_REPAIR_BUSY",
  IDS_OUT_OF_PREVIEW: "OPS_REPAIR_IDS_OUT_OF_PREVIEW",
  IDS_NOT_ACCEPTED: "OPS_REPAIR_IDS_NOT_ACCEPTED",
  IDS_REQUIRED: "OPS_REPAIR_IDS_REQUIRED",
  FINGERPRINT_REQUIRED: "OPS_REPAIR_FINGERPRINT_REQUIRED",
  NOT_EXECUTABLE: "OPS_REPAIR_NOT_EXECUTABLE",
  CHOICES_NOT_ACCEPTED: "OPS_REPAIR_CHOICES_NOT_ACCEPTED",
  CHOICES_INVALID: "OPS_REPAIR_CHOICES_INVALID",
  PARTIAL_FAILURE: "OPS_REPAIR_PARTIAL_FAILURE",
  BACKUP_UNAVAILABLE: "OPS_REPAIR_BACKUP_UNAVAILABLE",
  BACKUP_DISABLED: "OPS_REPAIR_BACKUP_DISABLED",
  BACKUP_BUSY: "OPS_REPAIR_BACKUP_BUSY",
  BACKUP_STOPPING: "OPS_REPAIR_BACKUP_STOPPING",
  BACKUP_FAILED: "OPS_REPAIR_BACKUP_FAILED",
} as const;
export type OpsRepairErrorCode = (typeof OPS_REPAIR_ERROR_CODES)[keyof typeof OPS_REPAIR_ERROR_CODES];

/** 깨진 metadata 원래 글자를 감싸 두는 키. */
export const INVALID_METADATA_RAW_KEY = "invalidMetadataRaw";
/** 수리 도구가 남기는 수정 이력·되살리기의 행위자 이름. */
export const OPS_REPAIR_ACTOR = "system:ops-repair";
/** 이미지 노드 source_type — 글 벡터(vec_nodes)가 설계상 없다(image-asset.ts). */
export const IMAGE_ASSET_SOURCE_TYPE = "image_asset";
/** 문서 청크 source_type. */
export const DOCUMENT_CHUNK_SOURCE_TYPE = "document_chunk";
/** LLM 추출 문장 source_type. */
export const LLM_EXTRACT_SOURCE_TYPE = "llm_extract";
/** 다시 임베딩할 때 한 번에 잠금 밖에서 계산하는 행 수 — 잠금을 오래 쥐지 않고, 멈춰도 그 묶음까지만 잃는다. */
export const OPS_REPAIR_EMBED_BATCH = 16;

export type OpsRepairTargetId = number | string;

/** 미리보기의 대상 한 줄 — "지금 값 → 바꿀 값". */
export interface OpsRepairTarget {
  id: OpsRepairTargetId;
  current: unknown;
  next: unknown;
  /** 고르기 전에 사람이 볼 경고(겹치는 청크 등). */
  warning?: string;
}

export interface OpsRepairSkip {
  id: OpsRepairTargetId;
  reason: string;
  /**
   * 근거가 없어 건너뛴 번호에 사람이 고를 수 있는 값(예: 분류 태그가 가리키는 종류들). 고를 값을 받는 항목
   * (acceptsChoices)에서만 있고, 실행 요청의 choices 로 번호마다 이 가운데 하나를 고르면 그 값으로 바뀐다.
   */
  candidates?: readonly string[];
}

/** 항목 미리보기 본체(이름·지문은 실행 흐름이 붙인다). */
export interface OpsRepairPreviewBody {
  targets: OpsRepairTarget[];
  skipped: OpsRepairSkip[];
  /** 항목별 덧붙임(남는 disputed 목록, 근거에서 빠지는 건수 등). */
  notes: Record<string, unknown>;
}

export interface OpsRepairPreview extends OpsRepairPreviewBody {
  item: OpsRepairItemName;
  /** 대상 수. 깨진 metadata 가 남아 계산하지 못했으면 null(blocked 에 이유). */
  count: number | null;
  /** 계산하지 못한 이유 — 깨진 metadata 가 남아 이 항목의 SQL 이 그 행에서 멈춘다. */
  blocked: { code: OpsRepairErrorCode; message: string } | null;
  selectable: boolean;
  /** 건너뛴 번호의 후보 값을 실행 요청 choices 로 받는 항목인가. */
  acceptsChoices: boolean;
  executable: boolean;
  /** 실행할 수 없는 항목이면 그 이유. */
  notExecutableReason: string | null;
  fingerprint: string;
}

export interface OpsRepairApplyResult {
  changed: OpsRepairTargetId[];
  skipped: OpsRepairSkip[];
  notes?: Record<string, unknown>;
}

/** 파생물 프로젝트 맞추기 대상 한 줄(server-internal/save-input-project.ts 의 listDerivedProjectAlignment 결과). */
export interface DerivedProjectMismatchRow {
  derivedId: number;
  projectId: string | null;
  originProjectId: string | null;
  originIds: number[];
}

/**
 * 수리 항목이 쓰는 의존. embed 는 글 임베딩 함수(운영은 store.embedder.embed).
 * 파생물 프로젝트 맞추기 부품은 server-internal 에 있어(memory 층은 server-internal 을 import 하지 않는다 —
 * memory/events/layering.test.ts) 라우트가 함수로 넘긴다.
 */
export interface OpsRepairContext {
  store: SqliteMemoryStore;
  db: Database;
  embed: (text: string) => Promise<Float32Array>;
  listDerivedProjectAlignment: (db: Database) => { mismatched: DerivedProjectMismatchRow[]; shared: number[] };
  alignDerivedProjectsToOrigin: (
    store: SqliteMemoryStore,
    originIds: readonly number[],
  ) => Promise<{ aligned: number[]; skippedShared: number[] }>;
}

export interface OpsRepairItemDef {
  name: OpsRepairItemName;
  /** 사용자가 고른 번호(ids)만 바꾸는 항목. */
  selectable: boolean;
  /**
   * 건너뛴 번호 가운데 후보(candidates)가 있는 것을 사람이 번호마다 골라 바꿀 수 있는 항목. 실행 흐름이 고른 값을
   * { id, current: null, next: 고른 값 } 대상으로 바꿔 apply 에 함께 넘긴다.
   */
  acceptsChoices?: boolean;
  /** 실행할 수 없는 항목이면 이유(읽기 전용 보고, 적용 경로 없음). null 이면 실행 가능. */
  notExecutableReason: string | null;
  /**
   * 적용이 임베딩을 계산한다 — 실행 흐름이 쓰기 잠금 밖에서 부르고, 항목이 행마다 잠금 안에서 본문을 다시 확인한다.
   * 거짓이면 실행 흐름이 쓰기 잠금 안에서 미리보기를 다시 계산해 지문을 견준 뒤 적용한다.
   */
  embeds: boolean;
  preview(ctx: OpsRepairContext): Promise<OpsRepairPreviewBody>;
  apply?(ctx: OpsRepairContext, targets: readonly OpsRepairTarget[]): Promise<OpsRepairApplyResult>;
}

/** 적용이 중간에 멈췄을 때 — 이미 바뀐 번호와 남은 번호를 싣는다. 다시 실행하면 남은 것만 대상이 된다. */
export class OpsRepairPartialError extends Error {
  constructor(
    message: string,
    readonly changed: readonly OpsRepairTargetId[],
    readonly remaining: readonly OpsRepairTargetId[],
  ) {
    super(message);
    this.name = "OpsRepairPartialError";
  }
}

/**
 * 적용이 쓰려던 행이 미리보기 뒤 바뀌어(지울 행이 0행 등) 아무것도 바꾸지 않고 멈췄을 때(판정 R112 Jx4-4). 던지는 쪽은
 * 그 트랜잭션을 되돌린 상태다. 실행 흐름은 409 STALE 과 그 번호(ids)로 답한다 — 새 미리보기로 다시 실행하면 된다.
 */
export class OpsRepairTargetChangedError extends Error {
  constructor(
    message: string,
    readonly ids: readonly OpsRepairTargetId[],
  ) {
    super(message);
    this.name = "OpsRepairTargetChangedError";
  }
}

/** SQL 글자 상수(작은따옴표 이스케이프). */
export function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** metadata_json 을 객체로 읽는다. 깨진 JSON 은 invalid_metadata 항목이 먼저 고치므로 여기서는 번호를 밝혀 멈춘다. */
export function parseMetadataOf(id: OpsRepairTargetId, raw: string | null): Record<string, unknown> {
  if (raw === null) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`ops-repair: 노드 ${id} 의 metadata_json 이 객체가 아니다`);
  }
  return parsed as Record<string, unknown>;
}
