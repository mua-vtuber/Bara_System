/**
 * memory/conflict-scan-targets.ts — 저장 뒤 문장 단위 충돌 검사(C-3b)의 대상 판정·표지·대상 목록
 * (2026-12-08 단계 C 설계 16.7.4·16.7.6, 판정 R70·R71).
 *
 * 대상 판정은 conflictScanTargetVerdict 한 곳이 정한다(설계 16.7.4 표, 16.10.3 표). 공통 문: 현재 기억(isCurrentMemory)이고
 * 기본 조회에 보이며, 저장 종류가 질문·아이디어가 아니다(C-2 와 같은 판정 — shouldCheckConflict 의 저장 종류 쪽). 그 위에:
 *   - 원본(derivedKindOf === null):
 *     (가) ai_sentences: AI 가 쓴 기록(ai-authored.ts). 재분해 설정(extractor.aiRecords.decompose)이 꺼져 있을 때만 —
 *          켜져 있으면 그 기록의 추출 문장이 (다)로 검사받으므로 원본은 대상이 아니다(decompose_on). 저장 종류(memory_type)는
 *          문으로 쓰지 않는다.
 *     (나) single_claim: AI 기록이 아니고 종류가 fact·preference 이며 isOriginConflictCheckable 참. 재분해 설정과 무관하다
 *          (작업 Cx2 — 재분해는 AI 기록만 다시 나누므로, 켜도 사람 한 문장 메모는 원본이 검사받는다).
 *   - (다) llm_sentence(작업 C-3c): 추출 문장(derivedKindOf === "llm_sentence")이고 종류가 fact·preference. 재분해 설정과
 *     무관하다 — 재분해가 켜져 있으면 AI 기록의 추출 문장이 이 길로 검사받는다. 새 쪽은 그 노드 본문과 저장 벡터이고
 *     엣지·hide·표지는 그 추출 문장에 붙는다. 원본이 이미 맡는 문장은 뺀다(사유 same_as_origin — DB 를 읽어야 해서
 *     conflictScanTargetVerdictInDb 가 더한다): 자기 원본(계보 조상 가운데 원본)이 ai_sentences 대상이면(원본의 문장이
 *     하나하나 판정되므로 그 기록의 옛 추출 문장은 같은 주장을 두 번 판정하게 된다, 작업 Cx2), 또는 claimHash 가 같은
 *     원본이 single_claim 대상이면.
 * 여러 문장 사람 메모는 원본으로는 대상이 아니다 — 그 추출 문장이 (다)로 검사받는다(같은 모순을 두 번 적지 않게).
 * 문장 단위 충돌 판정의 길은 이것 하나뿐이다(16.10.3) — 추출 길과 편집 재검사는 엣지를 쓰지 않고 대기열에 넣기만 한다.
 *
 * 끝난 검사는 원본 metadata 의 conflictScan 표지(ConflictScanMark)로 남는다(설계 16.9.8·16.10.5). 표지의 claimHash 가
 * 지금 본문의 claimHash 와 같고 status 가 complete 면 다시 검사하지 않는다. partial(원본 상한·판정 예산으로 남은 쌍)은
 * 다음 회차에 다시 대상이 되고, ai_blocked(AI 기록 판정 꺼짐으로 보내지 않은 쌍)는 AI 기록 판정이 켜지면 다시 대상이
 * 된다. 본문을 고쳐 주장이 바뀌면 다시 대상이 된다. 표지 칸은 서버만 쓴다(save-input-types.ts SERVER_OWNED_METADATA_KEYS).
 * 표지는 판정 모델을 담지만 다시 검사할지는 모델을 보지 않는다(모델을 바꿔도 전체를 다시 판정하지 않는다).
 */

import type { Database } from "bun:sqlite";
import type { MemoryNode } from "./types.ts";
import { claimHash } from "./claim-text.ts";
import { isOriginConflictCheckable, shouldCheckConflict } from "./conflict-checker.ts";
import { derivedKindOf, originNodeSql } from "./derived-node.ts";
import { aiAuthoredNodeSql } from "./ai-authored.ts";
import { aiAuthoredNodeIds } from "./conflict-sentence-vectors.ts";
import {
  CONFLICT_SCAN_SKIP_METADATA_KEY,
  conflictScanSkipCurrentSql,
  isConflictScanSkipMarkReason,
  writeConflictScanSkipMark,
  type ConflictScanCoveringKind,
  type ConflictScanSkipOrigin,
} from "./conflict-scan-skip.ts";
import { readInputKind } from "./input-kind.ts";
import { originAndAncestorsSync } from "./extractor-internal/origin-lineage.ts";
import { isCurrentMemory, SHARED_MEMORY_DERIVED_SOURCE_TYPES } from "./shared-memory-contract.ts";
import { getMemoryVisibilitySnapshot, type MemoryVisibilitySnapshot } from "./shared-memory-read.ts";
import { nowKst, rowToNode } from "../db/store-internal/helpers.ts";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import { activeSql } from "../db/store-internal/extraction-state-sql.ts";
import { backfillBlockedSql } from "../db/store-internal/backfill-attempts-sql.ts";

/** 서버 관리 칸 — 끝난 문장 단위 충돌 검사의 표지. */
export const CONFLICT_SCAN_METADATA_KEY = "conflictScan";

/** 표지 status 값 — complete 끝남, partial 남은 쌍을 다음 회차에 이어서, ai_blocked AI 기록 판정 꺼짐으로 보내지 않은 쌍이 남음. */
export const CONFLICT_SCAN_MARK_STATUSES = ["complete", "partial", "ai_blocked"] as const;
export type ConflictScanMarkStatus = (typeof CONFLICT_SCAN_MARK_STATUSES)[number];

export interface ConflictScanMark {
  /** 검사한 본문의 claimHash. */
  claimHash: string;
  /** 표지를 쓸 때 노드의 content_hash 열 값(옛 행은 비어 있을 수 있다). 대상 목록 SQL 이 본문이 그대로인 원본을 먼저 뺀다. */
  contentHash: string | null;
  /** 검사를 마친 시각(nowKst 형식). */
  scannedAt: string;
  /** 판정 클라이언트 이름(llm.name). */
  judgeModel: string;
  status: ConflictScanMarkStatus;
  /** 상한·예산으로 아직 판정하지 않은 쌍 수. */
  pendingPairs: number;
  /** AI 기록 판정 꺼짐으로 보내지 않은 쌍 수. */
  aiBlockedPairs: number;
}

export type ConflictScanTargetKind = "ai_sentences" | "single_claim" | "llm_sentence";

/** 대상이 아닌 까닭 — OriginSentenceConflictPlan.skippedReason 과 같은 이름. */
export type ConflictScanSkipReason =
  | "not_found" | "not_current" | "derived" | "question_or_idea" | "decompose_on" | "not_checkable" | "same_as_origin";

/** 추출 문장(llm_sentence)으로 읽히는 source_type 들 — derived-node.ts 의 표에서 뽑는다(대상 목록 SQL 용, 값을 따로 적지 않는다). */
const LLM_SENTENCE_SOURCE_TYPES: readonly string[] = SHARED_MEMORY_DERIVED_SOURCE_TYPES.filter(
  (sourceType) => derivedKindOf({ sourceType, metadata: {} }) === "llm_sentence",
);
if (LLM_SENTENCE_SOURCE_TYPES.length === 0) {
  throw new Error("conflict-scan-targets: derived-node.ts 의 표에 llm_sentence 로 읽히는 source_type 이 없습니다");
}

/** alias 행이 추출 문장이다(SQL 조각). 값은 위 목록에서만 온다 — 외부 입력을 잇지 않는다. */
function llmSentenceNodeSql(alias: string): string {
  return `(${alias}.source_type IN (${LLM_SENTENCE_SOURCE_TYPES.map((t) => `'${t.replaceAll("'", "''")}'`).join(", ")}))`;
}

export interface ConflictScanTargetContext {
  /** AI 가 쓴 기록인가(aiAuthoredNodeSql — 호출부가 id 묶음으로 묻는다). */
  aiAuthored: boolean;
  /** 설정 extractor.aiRecords.decompose 의 지금 값. */
  aiRecordsDecompose: boolean;
  /** 기본 조회에 보이는가(getMemoryVisibilitySnapshot). */
  visible: boolean;
}

/** 표지 칸의 모양이 어긋났다 — 조용히 "표지 없음"으로 읽지 않고 칸 이름과 받은 값으로 멈춘다. */
export class ConflictScanMarkFormatError extends Error {
  constructor(nodeId: number, raw: unknown) {
    super(`memory ${nodeId} 의 metadata.${CONFLICT_SCAN_METADATA_KEY} 모양이 잘못됐습니다: ${JSON.stringify(raw)}`);
    this.name = "ConflictScanMarkFormatError";
  }
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** 노드의 표지. 칸이 없으면 null, 모양이 어긋나면 ConflictScanMarkFormatError. */
export function readConflictScanMark(node: Pick<MemoryNode, "id" | "metadata">): ConflictScanMark | null {
  const raw = node.metadata[CONFLICT_SCAN_METADATA_KEY];
  if (raw === undefined) return null;
  const mark = raw as Partial<ConflictScanMark> | null;
  if (
    typeof mark !== "object" || mark === null
    || typeof mark.claimHash !== "string" || typeof mark.scannedAt !== "string"
    || !(mark.contentHash === null || typeof mark.contentHash === "string")
    || typeof mark.judgeModel !== "string"
    || !(CONFLICT_SCAN_MARK_STATUSES as readonly unknown[]).includes(mark.status)
    || !isCount(mark.pendingPairs) || !isCount(mark.aiBlockedPairs)
  ) {
    throw new ConflictScanMarkFormatError(node.id, raw);
  }
  return {
    claimHash: mark.claimHash,
    contentHash: mark.contentHash,
    scannedAt: mark.scannedAt,
    judgeModel: mark.judgeModel,
    status: mark.status as ConflictScanMarkStatus,
    pendingPairs: mark.pendingPairs,
    aiBlockedPairs: mark.aiBlockedPairs,
  };
}

/** 지금 AI 기록 판정이 켜져 있는가 — ai_blocked 표지가 다시 대상이 되는지 가른다. */
export interface ConflictScanSettleContext {
  aiRecordsJudging: boolean;
}

/** 표지가 지금 본문과 맞고 더 할 판정이 없는가 — 참이면 다시 검사하지 않는다. */
export function isConflictScanMarkCurrent(
  node: Pick<MemoryNode, "id" | "content" | "metadata">,
  ctx: ConflictScanSettleContext,
): boolean {
  const mark = readConflictScanMark(node);
  if (mark === null || mark.claimHash !== claimHash(node.content)) return false;
  return mark.status === "complete" || (mark.status === "ai_blocked" && !ctx.aiRecordsJudging);
}

/**
 * 다시 검사하지 않아도 되는가 — isConflictScanMarkCurrent 가 참일 때만 참. 모양이 어긋난 표지는 거짓으로 보아 대상에 넣는다:
 * 그 원본의 검사(selectOriginSentenceConflicts)가 ConflictScanMarkFormatError 로 실패해 그 원본 하나의 실패로 기록되게 하고,
 * 대상 목록 읽기나 기록 정리 전체가 그 한 줄 때문에 멈추지 않게 하려는 것이다. 그 밖의 오류는 그대로 던진다.
 */
export function isConflictScanSettled(
  node: Pick<MemoryNode, "id" | "content" | "metadata">,
  ctx: ConflictScanSettleContext,
): boolean {
  try {
    return isConflictScanMarkCurrent(node, ctx);
  } catch (error) {
    if (error instanceof ConflictScanMarkFormatError) return false;
    throw error;
  }
}

export type ConflictScanTargetVerdict =
  | { kind: ConflictScanTargetKind; reason: null }
  | { kind: null; reason: ConflictScanSkipReason };

/**
 * 대상 판정 본체(DB 를 읽지 않음) — 대상이면 종류, 아니면 까닭. conflictScanTargetKind 와 계획의 skippedReason 이 이 한
 * 함수를 쓴다. 추출 문장의 같은 주장 겹침(same_as_origin)은 DB 를 읽어야 해서 conflictScanTargetVerdictInDb 가 더한다.
 */
export function conflictScanTargetVerdict(node: MemoryNode, ctx: ConflictScanTargetContext): ConflictScanTargetVerdict {
  const derived = derivedKindOf(node);
  if (derived !== null && derived !== "llm_sentence") return { kind: null, reason: "derived" };
  if (derived === null && ctx.aiRecordsDecompose && ctx.aiAuthored) return { kind: null, reason: "decompose_on" };
  if (!isCurrentMemory(node.metadata) || !ctx.visible) return { kind: null, reason: "not_current" };
  const inputKind = readInputKind(node.metadata);
  // 저장 종류 문은 C-2 의 shouldCheckConflict 와 같은 판정이다 — 종류 칸은 늘 통과하는 fact 를 넣어 저장 종류만 본다.
  if (!shouldCheckConflict("fact", inputKind)) return { kind: null, reason: "question_or_idea" };
  if (derived === "llm_sentence") {
    return shouldCheckConflict(node.memoryType, inputKind)
      ? { kind: "llm_sentence", reason: null }
      : { kind: null, reason: "not_checkable" };
  }
  if (ctx.aiAuthored) return { kind: "ai_sentences", reason: null };
  if (shouldCheckConflict(node.memoryType, inputKind) && isOriginConflictCheckable(node.memoryType, node.content)) {
    return { kind: "single_claim", reason: null };
  }
  return { kind: null, reason: "not_checkable" };
}

/** 이 노드가 저장 뒤 문장 단위 충돌 검사의 대상인가(설계 16.7.4·16.10.3, DB 를 읽지 않는 판정). */
export function conflictScanTargetKind(node: MemoryNode, ctx: ConflictScanTargetContext): ConflictScanTargetKind | null {
  return conflictScanTargetVerdict(node, ctx).kind;
}

type ContentHashedRow = KnowledgeNodeRow & { content_hash: string | null };

/**
 * 원본 행마다 지금 추출 문장을 맡을 수 있는 대상 종류(ai_sentences·single_claim) — 맡을 수 없는 원본은 담지 않는다.
 * 대상 판정 conflictScanTargetKind 한 곳에서 나온다(유효기간·기본 조회 보임·재분해 설정까지 본다). 추출 문장을 원본이
 * 맡는지 정할 때(llmSentenceCoveringOriginsSync)와 대상 아님 표시가 아직 맞는지 정할 때(conflictScanCoveringOriginKindsJson)
 * 가 이 함수를 같이 쓴다 — 두 판정이 다시 어긋나지 않게(작업 Cx3).
 */
function coveringOriginKinds(
  db: Database,
  rows: readonly ContentHashedRow[],
  aiRecordsDecompose: boolean,
  visibility: MemoryVisibilitySnapshot,
): Map<number, { node: MemoryNode; row: ContentHashedRow; kind: ConflictScanCoveringKind }> {
  const kinds = new Map<number, { node: MemoryNode; row: ContentHashedRow; kind: ConflictScanCoveringKind }>();
  if (rows.length === 0) return kinds;
  const aiIds = aiAuthoredNodeIds(db, rows.map((row) => row.id));
  for (const row of rows) {
    const node = rowToNode(row);
    const kind = conflictScanTargetKind(node, {
      aiAuthored: aiIds.has(node.id),
      aiRecordsDecompose,
      visible: visibility.isAllowed(node.id),
    });
    if (kind === "ai_sentences" || kind === "single_claim") kinds.set(node.id, { node, row, kind });
  }
  return kinds;
}

/** 추출 문장을 맡는 원본 하나 — 원본의 content_hash 가 빈 옛 행이면 contentHash 가 null. */
interface CoveringOrigin {
  id: number;
  contentHash: string | null;
  memoryType: string;
  kind: ConflictScanCoveringKind;
}

/**
 * 추출 문장을 원본이 이미 맡는가(설계 16.10.3 같은 주장 겹침, 작업 Cx2 로 넓힘) — 계보 조상 가운데 원본인 노드 중
 * ai_sentences 대상(재분해 꺼짐)인 것, 또는 claimHash 가 같고 single_claim 대상인 것이 맡는다. 맡는 원본이 없으면 null.
 * 원본의 content_hash 가 비어 있어도 판정은 같고, 대상 아님 표시(conflict-scan-skip.ts)만 남기지 않는다(contentHash null).
 */
export function llmSentenceCoveringOriginsSync(
  db: Database,
  node: MemoryNode,
  aiRecordsDecompose: boolean,
): { origins: CoveringOrigin[] } | null {
  const ancestorIds = [...originAndAncestorsSync(db, node.id)].filter((id) => id !== node.id);
  if (ancestorIds.length === 0) return null;
  const rows = db.query(
    `SELECT kn.* FROM knowledge_nodes kn
      WHERE kn.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) AND ${originNodeSql("kn")}`,
  ).all(JSON.stringify(ancestorIds)) as ContentHashedRow[];
  const ownClaim = claimHash(node.content);
  const origins: CoveringOrigin[] = [];
  for (const { node: origin, row, kind } of coveringOriginKinds(db, rows, aiRecordsDecompose, getMemoryVisibilitySnapshot(db)).values()) {
    if (kind === "single_claim" && claimHash(origin.content) !== ownClaim) continue;
    origins.push({ id: origin.id, contentHash: row.content_hash, memoryType: row.memory_type, kind });
  }
  return origins.length === 0 ? null : { origins };
}

/** 대상 아님 표시(conflict-scan-skip.ts)가 가리키는 원본 id 들 — 표시마다 남긴 origins[].id. */
const SKIP_MARK_ORIGIN_ROWS_SQL = `SELECT kn.* FROM knowledge_nodes kn
      WHERE kn.id IN (
        SELECT CAST(skip_origin.value ->> '$.id' AS INTEGER)
          FROM knowledge_nodes marked, json_each(marked.metadata_json, '$.${CONFLICT_SCAN_SKIP_METADATA_KEY}.origins') skip_origin
         WHERE json_valid(marked.metadata_json)
           AND json_type(marked.metadata_json, '$.${CONFLICT_SCAN_SKIP_METADATA_KEY}.origins') = 'array'
           AND skip_origin.type = 'object'
      ) AND ${originNodeSql("kn")}`;

/**
 * conflictScanSkipCurrentSql 의 자리표시자 값 — 대상 아님 표시가 가리키는 원본 가운데 지금 추출 문장을 맡을 수 있는
 * 것과 그 종류의 JSON 객체({"원본 id": "ai_sentences" | "single_claim"}). 원본이 지금 대상인지는 coveringOriginKinds(대상
 * 판정 conflictScanTargetKind)가 정한다 — SQL 에 유효기간·보임 조건을 따로 적지 않는다(작업 Cx3). 원본이 기간 밖으로
 * 나가거나 기본 조회에서 안 보이게 되거나 재분해가 켜지면 여기서 빠지고, 그 원본이 맡던 추출 문장의 표시는 맞지 않게 된다.
 * 맡는지의 나머지 근거(원본과 추출 문장의 본문이 그대로라 주장 겹침이 그대로)는 SQL 이 content_hash 로 맞춰 본다.
 */
export function conflictScanCoveringOriginKindsJson(
  db: Database,
  aiRecordsDecompose: boolean,
  visibility: MemoryVisibilitySnapshot = getMemoryVisibilitySnapshot(db),
): string {
  const rows = db.query(SKIP_MARK_ORIGIN_ROWS_SQL).all() as ContentHashedRow[];
  const kinds: Record<string, ConflictScanCoveringKind> = {};
  for (const [id, { kind }] of coveringOriginKinds(db, rows, aiRecordsDecompose, visibility)) kinds[String(id)] = kind;
  return JSON.stringify(kinds);
}

/** DB 를 읽은 대상 판정과, same_as_origin 이면 맡는 원본들(대상 아님 표시의 근거). */
interface ConflictScanTargetDecision {
  verdict: ConflictScanTargetVerdict;
  covering: ReturnType<typeof llmSentenceCoveringOriginsSync>;
}

function conflictScanTargetDecisionInDb(db: Database, node: MemoryNode, ctx: ConflictScanTargetContext): ConflictScanTargetDecision {
  const verdict = conflictScanTargetVerdict(node, ctx);
  if (verdict.kind !== "llm_sentence") return { verdict, covering: null };
  const covering = llmSentenceCoveringOriginsSync(db, node, ctx.aiRecordsDecompose);
  return covering === null ? { verdict, covering } : { verdict: { kind: null, reason: "same_as_origin" }, covering };
}

/**
 * DB 를 읽는 대상 판정 — conflictScanTargetVerdict 에 원본이 이미 맡는 추출 문장(same_as_origin)을 더한다. 검사 계획
 * (selectOriginSentenceConflicts)과 주기 검사 대상 목록이 쓴다. 대기열 넣기(conflict-scan-queue.ts enqueue)는 DB 를 읽지 않는
 * 판정을 쓰므로 원본이 맡는 추출 문장도 queued 로 받지만, 처리 때 이 판정이 대상 아님으로 돌려 아무것도 쓰지 않는다.
 */
export function conflictScanTargetVerdictInDb(
  db: Database,
  node: MemoryNode,
  ctx: ConflictScanTargetContext,
): ConflictScanTargetVerdict {
  return conflictScanTargetDecisionInDb(db, node, ctx).verdict;
}

/**
 * 대상 아님 판정의 표시(conflict-scan-skip.ts)를 남길 수 있으면 남긴다 — 근거가 행(과 맡는 원본)의 칸으로만 정해지는
 * 사유이고, 행과 맡는 원본의 content_hash 가 모두 있을 때만. 그 밖에는 아무것도 쓰지 않는다(다음 회차가 다시 읽는다).
 */
function markNotTarget(db: Database, row: TargetRow, node: MemoryNode, decision: ConflictScanTargetDecision): void {
  const { verdict, covering } = decision;
  if (verdict.kind !== null || !isConflictScanSkipMarkReason(verdict.reason) || row.content_hash === null) return;
  const origins: ConflictScanSkipOrigin[] = [];
  for (const origin of covering?.origins ?? []) {
    if (origin.contentHash === null) return;
    origins.push({ id: origin.id, contentHash: origin.contentHash, memoryType: origin.memoryType, kind: origin.kind });
  }
  writeConflictScanSkipMark(db, node.id, {
    reason: verdict.reason,
    contentHash: row.content_hash,
    memoryType: row.memory_type,
    inputKind: readInputKind(node.metadata),
    origins,
  });
}

/**
 * 실패 기록의 지문 — claimHash|simLow|judgeModel(설계 16.9.8). 본문 주장·1차 거름 하한·판정 모델이 바뀌면 지난 실패 횟수는
 * 처음부터 다시 센다. 판정기가 없으면 판정 실패도 없으므로 judgeModel 은 늘 판정기 이름이다.
 */
export function conflictScanFingerprint(
  node: Pick<MemoryNode, "content">,
  judge: { simLow: number; judgeModel: string },
): string {
  return `${claimHash(node.content)}|${judge.simLow}|${judge.judgeModel}`;
}

/** 대상 목록을 읽을 때 한 번에 가져오는 행 수 — 대상이 아닌 행을 거른 뒤에도 limit 을 채울 때까지 이어 읽는다. */
const TARGET_SCAN_PAGE_SIZE = 200;

type TargetRow = ContentHashedRow & { ai_authored: number };

/**
 * 표지가 끝나지 않은 원본만 남기는 SQL(설계 16.9.7 "대상 목록 비용", 16.10.5). 표지가 있고 그 contentHash 가 지금
 * content_hash 열과 같으며(본문이 표지 뒤로 안 바뀜, content_hash 가 비지 않음) status 가 complete 이거나 ai_blocked(지금
 * AI 기록 판정이 꺼짐)인 원본은 읽지 않는다. 나머지(표지 없음, contentHash 다름·빔, partial, 켜진 ai_blocked, 모양이 어긋난
 * 표지)는 읽어 JS 가 claimHash 로 판정한다. 칸이 비어 SQL 비교가 NULL 이 되면 COALESCE 로 "끝나지 않음"(읽음)으로 본다 —
 * 모양이 어긋난 표지를 조용히 빼지 않는다. 자리표시자는 AI 기록 판정 켜짐(1/0).
 */
const UNSETTLED_MARK_SQL = `NOT COALESCE((
          json_type(kn.metadata_json, '$.${CONFLICT_SCAN_METADATA_KEY}') = 'object'
          AND kn.content_hash IS NOT NULL
          AND json_extract(kn.metadata_json, '$.${CONFLICT_SCAN_METADATA_KEY}.contentHash') IS kn.content_hash
          AND (json_extract(kn.metadata_json, '$.${CONFLICT_SCAN_METADATA_KEY}.status') = 'complete'
               OR (json_extract(kn.metadata_json, '$.${CONFLICT_SCAN_METADATA_KEY}.status') = 'ai_blocked' AND ? = 0))
        ), 0)`;

/**
 * 주장은 그대로인데 본문 글자만 바뀐(태그·공백 등) 원본 — 다시 판정하지 않고 표지의 contentHash 만 지금 content_hash 로
 * 고친다. 한 문장으로 끝나는 json_set 이라 같은 순간 metadata 를 고치는 다른 쓰기를 덮지 않고, 표지의 claimHash 가 그대로일
 * 때만 쓴다. revision·updated_at 은 바꾸지 않는다.
 */
function refreshMarkContentHash(db: Database, node: MemoryNode): void {
  db.query(
    `UPDATE knowledge_nodes
        SET metadata_json = json_set(metadata_json, '$.${CONFLICT_SCAN_METADATA_KEY}.contentHash', content_hash)
      WHERE id = ? AND content_hash IS NOT NULL
        AND json_extract(metadata_json, '$.${CONFLICT_SCAN_METADATA_KEY}.claimHash') = ?`,
  ).run(node.id, claimHash(node.content));
}

/**
 * 검사할 대상 id(원본과 추출 문장)를 오래된 것부터 limit 개. 백필 실패 기록 표에서 막힌(멈춤 또는 다시 시도 시각 전) 대상은
 * SQL 안에서 뺀다(blockedAt = 설정 시간대 지금 시각 문자열). 끝난 표지는 UNSETTLED_MARK_SQL 이, 근거가 그대로인 대상 아님
 * 표시는 conflictScanSkipCurrentSql 이 SQL 에서 뺀다(맡는 원본이 지금도 대상인지는 회차마다 conflictScanCoveringOriginKindsJson 이
 * 대상 판정으로 정해 넘긴다). 재분해가 켜져 있으면 AI 기록 원본은 대상이 아니므로 SQL 이 읽지 않는다.
 * 나머지 판정(기본 조회·저장 종류·대상 종류·원본이 맡는 추출 문장·표지 claimHash)은 conflictScanTargetVerdict(InDb) 와
 * isConflictScanSettled 로 한다 — 판정을 SQL 에 두 벌 두지 않기 위해서다. 주장이 그대로라 끝난 대상을 만나면 표지의
 * contentHash 만 고치고, 대상이 아닌 기록은 대상 아님 표시를 남겨 다음 회차부터 SQL 이 뺀다(작업 Cx2 — 대상이 아닌 기록을
 * 30분마다 다시 읽고 원본이 맡는 추출 문장마다 계보를 다시 읽던 것을 없앤다).
 */
export function listConflictScanTargetIds(
  db: Database,
  opts: { limit: number; blockedAt: string; aiRecordsDecompose: boolean; aiRecordsJudging: boolean },
): number[] {
  if (opts.limit <= 0) return [];
  const visibility = getMemoryVisibilitySnapshot(db);
  const settle = { aiRecordsJudging: opts.aiRecordsJudging };
  const coveringKindsJson = conflictScanCoveringOriginKindsJson(db, opts.aiRecordsDecompose, visibility);
  const originSql = opts.aiRecordsDecompose
    ? `(${originNodeSql("kn")} AND NOT ${aiAuthoredNodeSql("kn")})`
    : originNodeSql("kn");
  const kindSql = `(${originSql} OR ${llmSentenceNodeSql("kn")})`;
  const page = db.query(
    `SELECT kn.*, CASE WHEN ${aiAuthoredNodeSql("kn")} THEN 1 ELSE 0 END AS ai_authored
       FROM knowledge_nodes kn
      WHERE kn.id > ? AND ${kindSql} AND ${activeSql("kn")}
        AND NOT ${backfillBlockedSql("conflict_scan", "CAST(kn.id AS TEXT)")}
        AND ${UNSETTLED_MARK_SQL}
        AND NOT ${conflictScanSkipCurrentSql("kn")}
      ORDER BY kn.id
      LIMIT ?`,
  );
  const ids: number[] = [];
  let lastId = 0;
  for (;;) {
    const rows = page.all(
      lastId, opts.blockedAt, opts.aiRecordsJudging ? 1 : 0, coveringKindsJson, TARGET_SCAN_PAGE_SIZE,
    ) as TargetRow[];
    for (const row of rows) {
      const node = rowToNode(row);
      const ctx = { aiAuthored: row.ai_authored === 1, aiRecordsDecompose: opts.aiRecordsDecompose, visible: visibility.isAllowed(node.id) };
      const verdict = conflictScanTargetVerdict(node, ctx);
      if (verdict.kind === null) {
        markNotTarget(db, row, node, { verdict, covering: null });
        continue;
      }
      if (isConflictScanSettled(node, settle)) {
        refreshMarkContentHash(db, node);
        continue;
      }
      const decision = conflictScanTargetDecisionInDb(db, node, ctx);
      if (decision.verdict.kind === null) {
        markNotTarget(db, row, node, decision);
        continue;
      }
      ids.push(node.id);
      if (ids.length >= opts.limit) return ids;
    }
    if (rows.length < TARGET_SCAN_PAGE_SIZE) return ids;
    lastId = rows[rows.length - 1]!.id;
  }
}

/** 설정 화면 머리 문구의 두 수 — partial 표지 기록 수, ai_blocked 표지 기록 수(현재 기억인 원본·추출 문장, 설계 16.10.5). */
export function countConflictScanMarkStatuses(db: Database): { partialTargets: number; aiBlockedTargets: number } {
  const row = db.query(
    `SELECT
       SUM(CASE WHEN json_extract(kn.metadata_json, '$.${CONFLICT_SCAN_METADATA_KEY}.status') = 'partial' THEN 1 ELSE 0 END) AS partial_targets,
       SUM(CASE WHEN json_extract(kn.metadata_json, '$.${CONFLICT_SCAN_METADATA_KEY}.status') = 'ai_blocked' THEN 1 ELSE 0 END) AS ai_blocked_targets
       FROM knowledge_nodes kn
      WHERE (${originNodeSql("kn")} OR ${llmSentenceNodeSql("kn")}) AND ${activeSql("kn")}
        AND json_type(kn.metadata_json, '$.${CONFLICT_SCAN_METADATA_KEY}') = 'object'`,
  ).get() as { partial_targets: number | null; ai_blocked_targets: number | null };
  return { partialTargets: row.partial_targets ?? 0, aiBlockedTargets: row.ai_blocked_targets ?? 0 };
}

/**
 * 표지가 끝나지 않은 지금 기억 원본·추출 문장 id(오래된 것부터) — 판정 대기 후보를 SQL 로 먼저 좁힌다. 읽기만 한다(표지·대상
 * 아님 표시를 쓰지 않는다). ai_blocked 표지는 끝난 것으로 본다(aiRecordsJudging:false — conflict-band.ts 의
 * conflictScanPendingIdsSync 와 같은 기준). 대상인지는 호출자가 그 함수로 다시 가른다(판정을 SQL 에 두 벌 두지 않는다).
 */
export function listUnsettledConflictScanCandidateIds(db: Database): number[] {
  const rows = db.query(
    `SELECT kn.id FROM knowledge_nodes kn
      WHERE (${originNodeSql("kn")} OR ${llmSentenceNodeSql("kn")}) AND ${activeSql("kn")} AND ${UNSETTLED_MARK_SQL}
      ORDER BY kn.id`,
  ).all(0) as Array<{ id: number }>;
  return rows.map((row) => row.id);
}

/** 새 표지 값 — 쓰는 쪽(conflict-sentence-scan.ts)이 이 한 함수로 만든다. */
export function buildConflictScanMark(args: {
  claimHash: string;
  contentHash: string | null;
  judgeModel: string;
  pendingPairs: number;
  aiBlockedPairs: number;
}): ConflictScanMark {
  const status: ConflictScanMarkStatus = args.pendingPairs > 0 ? "partial" : args.aiBlockedPairs > 0 ? "ai_blocked" : "complete";
  return { ...args, scannedAt: nowKst(), status };
}
