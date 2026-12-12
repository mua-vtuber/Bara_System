/**
 * memory/derived-rebuild/run.ts — 파생물 다시 만들기 단위 실행과 작업 한 번(2026-12-08 단계 F 설계 3.4·3.4a·3.5, 작업 F1a).
 *
 * 한 단위마다(판정 R63):
 *   1. 준비(잠금 밖, 쓰지 않음) — 단위·원본을 다시 읽고(본문, sharedMemory.revision), 재청크면 새 청크를 나누고, LLM 결과를
 *      받고(백필과 같은 입력), 정규식 조각 후보를 만들고, 임베딩을 미리 계산하고(새 청크는 embedBatch — writeOriginChunksAtomic
 *      과 같다, 새 파생물은 저장 통로처럼 항목마다 embed), 추출기의 흡수 판정을 이 단위의 옛 파생물을 빼고 한다(추출기 저장
 *      세 단계의 준비 — store-steps.ts).
 *   2. 확정(withMemoryMutationLock 안 한 db.transaction) — 본문·revision 재확인(다르면 버림, 원장 기록 없음) → (a) 새 청크·
 *      조각·문장 넣기 → (a') 옮길 옛 노드마다 transferConflictStateSync(같은 claimHash 의 새 노드, 없으면 단위 노드) →
 *      (b) StatsRepository.trashNodesSync(oldIds, "selected_only") → (c) 원장 완료 표지. 하나라도 던지면 전체가 되돌아간다.
 *   3. 뒷일(트랜잭션 뒤) — 추출기 뒷일(언급·사람·명시 메타·충돌 검사 대기열 넣기). 실패는 작업 상태 failures 에 노드 id 와 함께.
 *
 * 실패 분류(설계 3.5): LLM 일시 오류 → retryable_failure(상한 cleanupDeepPass.reliability.maxAttemptsPerTarget, 상한 뒤
 * terminal_failure). 같은 입력이면 같은 결과인 실패(출력 한도 잘림, 임베딩 차원 불일치, 확정 단계의 제약 위반이 아닌 DB
 * 오류) → 바로 terminal_failure. 모델 설정·인증 오류와 응답 없음(단위 탓이 아닌 실패) → 원장에 쓰지 않고 회로 차단만 센다.
 * 확정 단계의 제약 위반(SQLITE_CONSTRAINT)은 그 순간의 다른 행 때문에 날 수 있어 일시 실패처럼 세고, 상한에서 멈춘다.
 * 준비 때 고른 흡수 대상이 확정 전에 사라진 경우(DerivedRebuildAbsorbTargetGoneError)도 같은 까닭으로 retryable 이다.
 * 사용자가 철회·대체한 자손이 옛 노드 아래에 있어 휴지통 옮기기가 막힐 단위는 계획 단계(plan.ts)가 미리 뺀다. 계획(준비) 뒤
 * 사용자가 옮길 노드를 철회·대체하면 잠금 안 재확인(userWithdrawnAmong)이 그 단위를 같은 이름 붙은 사유로 건너뛴다 — 넣지도
 * 옮기지도 않고 원장에도 쓰지 않는다(실패가 아니다, 판정 R98 F1ay). 다음 계획은 그 노드를 옮길 목록에서 뺀다.
 */

import type { SqliteMemoryStore } from "../../db/store.ts";
import type { AddNodeArgs } from "../../db/store-internal/args-types.ts";
import { nowKst } from "../../db/store-internal/helpers.ts";
import { classifyBackfillFailure } from "../backfill-attempts/classify.ts";
import { backfillExtractInput, backfillReferenceTime } from "../backfill-extraction.ts";
import { claimHash } from "../claim-text.ts";
import {
  getStageResult,
  recordStageRetryable,
  recordStageSuccess,
  recordStageTerminal,
} from "../cleanup-deep-pass/stage-results-ledger.ts";
import { transferConflictStateSync, type ConflictStateTransferSkipReason } from "../conflict-dismiss.ts";
import { contentHash } from "../content-hash.ts";
import { DERIVED_RULE_VERSION } from "../derived-node.ts";
import { buildExtractionContext } from "../extraction-context.ts";
import {
  finishExtractionPlan,
  insertExtractionPlanSync,
  originExtractionLineage,
  type ExtractionInsertOutcome,
  type ExtractionStorePlan,
  type MemoryExtractor,
  type PlannedNodeSlot,
} from "../extractor.ts";
import { extractedChildProvenance } from "../extractor-internal/contract.ts";
import type { NodeProvenance } from "../node-sources/source-ref.ts";
import { toNfc } from "../nfc.ts";
import { nodeEmbeddingText } from "../node-embedding-text.ts";
import { chunkNodeArgs, chunkProvenance, chunkSourceFromOrigin } from "../origin-chunks.ts";
import { isCurrentMemory, isLineageInvalidated, readSharedMemory } from "../shared-memory-contract.ts";
import { withMemoryMutationLock, withMemoryWriteActivity } from "../shared-memory-mutation-lock.ts";
import { parseTags } from "../tag-extractor.ts";
import type { MemoryNode } from "../types.ts";
import {
  countExclusions,
  DERIVED_REBUILD_STAGE,
  derivedRebuildFingerprint,
  planDerivedRebuild,
  type DerivedRebuildConfig,
  type DerivedRebuildExclusionCount,
  type DerivedRebuildExclusionReason,
  type DerivedRebuildMode,
  type DerivedRebuildUnit,
  userWithdrawnAmong,
} from "./plan.ts";

/** "충돌 아님" 기록·옮긴 엣지에 남는 행위자 이름. */
export const DERIVED_REBUILD_ACTOR = "derived-rebuild";

/** mode=all 인데 추출 모델(또는 켜진 정규식 추출기)이 없다 — 설정 키 이름만 싣는다(값은 싣지 않는다). REST 는 503. */
export class DerivedRebuildExtractorUnavailableError extends Error {
  readonly missingKey: string;
  constructor(missingKey: string) {
    super(`파생물 다시 만들기를 시작하지 않음 — ${missingKey} 가 준비되지 않아 새 파생물을 만들 수 없다(지우기만 하려면 mode=ai_clear_only)`);
    this.name = "DerivedRebuildExtractorUnavailableError";
    this.missingKey = missingKey;
  }
}

/** 옛 것을 휴지통으로 옮기면 남는 노드가 마지막 부모를 잃는다(사용자가 거둔 파생물이 옛 청크 아래에 있다) — 단위를 되돌린다. */
export class DerivedRebuildTrashBlockedError extends Error {
  constructor(unitId: number, blockedIds: readonly number[]) {
    super(`단위 ${unitId}: 옛 노드 ${blockedIds.join(", ")} 을(를) 옮기면 남는 노드가 마지막 부모를 잃어 옮기지 않았다(트랜잭션 되돌림)`);
    this.name = "DerivedRebuildTrashBlockedError";
  }
}

/**
 * 준비 단계가 고른 흡수 대상이 확정 전에 사라졌거나 계보 무효화되었다(판정 R97-3). 그 순간의 다른 쓰기 때문이라 다음
 * 실행이 다시 준비하면 다른 대상을 고르거나 새 노드로 넣는다 — retryable 로 센다.
 */
export class DerivedRebuildAbsorbTargetGoneError extends Error {
  constructor(unitId: number, goneIds: readonly number[]) {
    super(`단위 ${unitId}: 준비 때 고른 흡수 대상 ${goneIds.join(", ")} 이(가) 확정 전에 사라졌거나 계보 무효화되어 넣지 않았다(다음 실행에서 다시 준비)`);
    this.name = "DerivedRebuildAbsorbTargetGoneError";
  }
}

/** 새 청크·새 파생물 임베딩의 차원이 저장소와 다르다 — 같은 입력이면 같은 결과라 바로 멈춘다. */
class DerivedRebuildEmbeddingDimensionError extends Error {
  constructor(unitId: number, got: number, expected: number) {
    super(`단위 ${unitId}: 임베딩 차원이 다르다(${got}, 기대 ${expected})`);
    this.name = "DerivedRebuildEmbeddingDimensionError";
  }
}

/** LLM 호출 단계에서 난 실패 — 백필 분류로 나눈다. */
class LlmPhaseFailure extends Error {
  constructor(readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "LlmPhaseFailure";
  }
}

/** 확정 트랜잭션 안에서 난 실패. */
class CommitPhaseFailure extends Error {
  constructor(readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "CommitPhaseFailure";
  }
}

/** 정규식 조각 하나 — 노드 인자(출처 칸 제외)와 출처. */
export interface RegexFragmentSpec {
  readonly args: AddNodeArgs;
  readonly provenance: NodeProvenance;
}

/** 정규식 조각 만들기 — 라우트가 저장 통로와 같은 함수로 만들어 넘긴다(memory/ 는 server-internal 을 읽지 않는다). */
export type RegexFragmentBuilder = (origin: MemoryNode) => RegexFragmentSpec[];

export interface DerivedRebuildReliability {
  readonly maxAttemptsPerTarget: number;
  readonly circuitBreakerThreshold: number;
}

export interface DerivedRebuildDeps {
  readonly store: SqliteMemoryStore;
  /** 추출기 — mode=ai_clear_only 처럼 새 문장을 만들지 않는 단위만 돌 때는 없어도 된다. */
  readonly extractor: MemoryExtractor | undefined;
  /** 정규식 조각 만들기 — 설정에서 정규식 추출이 꺼져 있으면 null(저장 통로도 조각을 만들지 않는다). */
  readonly regexFragments: RegexFragmentBuilder | null;
  readonly config: DerivedRebuildConfig;
  readonly reliability: DerivedRebuildReliability;
}

export interface ConflictTransferTotals {
  dismissalsWritten: number;
  edgesMoved: number;
  edgesMerged: number;
  skipped: Record<ConflictStateTransferSkipReason, number>;
}

export function emptyTransferTotals(): ConflictTransferTotals {
  return {
    dismissalsWritten: 0, edgesMoved: 0, edgesMerged: 0,
    skipped: { counterpart_gone: 0, counterpart_not_open: 0, self_or_lineage: 0, hash_stale: 0 },
  };
}

export type DerivedRebuildUnitOutcome =
  | { kind: "completed"; insertedNodeIds: number[]; trashedNodeIds: number[]; transfer: ConflictTransferTotals;
      afterFailures: Array<{ nodeId: number; reason: string }> }
  | { kind: "discarded"; reason: string }
  /** 확정 직전 재확인에서 이름 붙은 사유로 건너뜀(R98 F1ay) — nodeIds 는 사유가 된 노드(오름차순). 원장에 쓰지 않는다. */
  | { kind: "excluded"; reason: DerivedRebuildExclusionReason; nodeIds: number[] }
  | { kind: "failed"; failure: "retryable" | "terminal" | "breaker"; reason: string };

interface NewChunk { args: AddNodeArgs; content: string; vector: Float32Array; nodeId: number | null }
interface NewFragment { spec: RegexFragmentSpec; content: string; slot: PlannedNodeSlot }
/** 추출 한 번 — 대상이 기존 노드(원본·청크)면 id, 새 청크면 그 자리. plan 이 null 이면 본문이 비어 LLM 을 부르지 않았다. */
interface UnitExtraction { target: { existingId: number } | { chunk: NewChunk }; plan: ExtractionStorePlan | null }

interface PreparedUnit {
  readonly unit: DerivedRebuildUnit;
  readonly unitContent: string;
  readonly unitRevision: number;
  readonly originContent: string;
  readonly originRevision: number;
  readonly fingerprint: string;
  readonly newChunks: NewChunk[];
  readonly fragments: NewFragment[];
  readonly extractions: UnitExtraction[];
}

function requireDimension(store: SqliteMemoryStore, unitId: number, vectors: readonly Float32Array[]): void {
  for (const vector of vectors) {
    if (vector.length !== store.embedder.dimension) {
      throw new DerivedRebuildEmbeddingDimensionError(unitId, vector.length, store.embedder.dimension);
    }
  }
}

async function embedAll(store: SqliteMemoryStore, unitId: number, contents: string[]): Promise<Float32Array[]> {
  if (contents.length === 0) return [];
  const vectors = await store.embedder.embedBatch(contents.map(nodeEmbeddingText));
  if (vectors.length !== contents.length) {
    throw new Error(`단위 ${unitId}: 임베딩 수가 다르다(${vectors.length}/${contents.length})`);
  }
  requireDimension(store, unitId, vectors);
  return vectors;
}

/** 단위 노드에서 살아 있는 청크가 있는가(청크 있는 원본은 원본 본문을 추출하지 않는다). */
function hasActiveChunk(store: SqliteMemoryStore, originId: number): boolean {
  const state = store.nodeRepo.getOriginChunkState(originId);
  if (state === null) throw new Error(`원본 ${originId} 의 청크 상태를 읽지 못했다`);
  return state.activeChunk;
}

/** 본문 하나를 백필과 같은 입력으로 LLM 에 보내고 추출기 저장 준비까지 한다. 본문이 태그뿐이면 null. */
async function prepareExtraction(
  deps: DerivedRebuildDeps,
  text: string,
  node: Pick<MemoryNode, "author" | "platform" | "metadata" | "projectId">,
  now: Date,
  origin: { id: number | null; contentHash: string },
  excluded: ReadonlySet<number>,
  siblings: readonly PlannedNodeSlot[],
): Promise<ExtractionStorePlan | null> {
  const extractor = deps.extractor;
  if (extractor === undefined) throw new DerivedRebuildExtractorUnavailableError("llm.extractor");
  const llmInputText = parseTags(text).cleanContent;
  if (llmInputText.trim().length === 0) return null;
  const context = await buildExtractionContext(deps.store, text, llmInputText);
  const input = backfillExtractInput(node, llmInputText, context);
  let prepared;
  try {
    prepared = await extractor.prepareExtraction(input, { now });
  } catch (error) {
    throw new LlmPhaseFailure(error);
  }
  return extractor.planStore(prepared, input, { origin, excludedNodeIds: excluded, plannedSiblings: siblings });
}

/** 계획의 새 노드 자리 — 다음 계획이 유사 흡수 대상으로 본다. */
function insertSlotsOf(plan: ExtractionStorePlan | null): PlannedNodeSlot[] {
  if (plan === null) return [];
  return plan.entries.flatMap((entry) => (entry.kind === "insert" ? [entry.slot] : []));
}

async function prepareUnit(deps: DerivedRebuildDeps, unit: DerivedRebuildUnit): Promise<PreparedUnit | string> {
  const { store } = deps;
  const origin = await store.getNode(unit.originId);
  if (origin === null) return "원본이 없다";
  if (!isCurrentMemory(origin.metadata)) return "원본이 현재 기억이 아니다";
  const unitNode = unit.unitId === origin.id ? origin : await store.getNode(unit.unitId);
  if (unitNode === null) return "단위 노드가 없다";
  if (!isCurrentMemory(unitNode.metadata)) return "단위 노드가 현재 기억이 아니다";
  const excluded = new Set(unit.oldIds);
  const fingerprint = derivedRebuildFingerprint(unitNode.content, deps.config);
  const newChunks: NewChunk[] = [];
  const fragments: NewFragment[] = [];
  const extractions: UnitExtraction[] = [];

  if (unit.kind === "rechunk") {
    const argsList = chunkNodeArgs(chunkSourceFromOrigin(origin, deps.config.chunking), origin.id);
    if (argsList.length === 0) throw new Error(`원본 ${origin.id}: 본문을 나눈 청크가 0개다`);
    const contents = argsList.map((args) => toNfc(args.content));
    const vectors = await embedAll(store, unit.unitId, contents);
    argsList.forEach((args, index) => newChunks.push({ args, content: contents[index]!, vector: vectors[index]!, nodeId: null }));
  }

  if (!unit.clearOnly && unit.kind !== "chunk" && deps.regexFragments !== null) {
    const specs = deps.regexFragments(origin);
    const contents = specs.map((spec) => toNfc(spec.args.content));
    // 저장 통로(addNode)처럼 조각마다 따로 임베딩한다 — 묶음 임베딩은 채움 때문에 벡터가 조금 달라진다(store-steps.ts).
    const vectors: Float32Array[] = [];
    for (const content of contents) vectors.push(await store.embedder.embed(nodeEmbeddingText(content)));
    requireDimension(store, unit.unitId, vectors);
    specs.forEach((spec, index) => fragments.push({
      spec, content: contents[index]!, slot: { content: contents[index]!, vector: vectors[index]!, nodeId: null },
    }));
  }

  if (!unit.clearOnly) {
    let siblings: PlannedNodeSlot[] = fragments.map((fragment) => fragment.slot);
    if (unit.kind === "rechunk") {
      const now = backfillReferenceTime(origin);
      for (const chunk of newChunks) {
        const node = { author: origin.author, platform: origin.platform, metadata: chunk.args.metadata ?? {}, projectId: origin.projectId };
        const plan = await prepareExtraction(
          deps, chunk.content, node, now, { id: null, contentHash: contentHash(chunk.content) }, excluded, siblings,
        );
        extractions.push({ target: { chunk }, plan });
        siblings = [...siblings, ...insertSlotsOf(plan)];
      }
    } else if (unit.kind === "chunk" || !hasActiveChunk(store, origin.id)) {
      const plan = await prepareExtraction(
        deps, unitNode.content, unitNode, backfillReferenceTime(unitNode),
        { id: unitNode.id, contentHash: contentHash(unitNode.content) }, excluded, siblings,
      );
      extractions.push({ target: { existingId: unitNode.id }, plan });
    }
  }

  return {
    unit, unitContent: unitNode.content, unitRevision: readSharedMemory(unitNode.metadata).revision,
    originContent: origin.content, originRevision: readSharedMemory(origin.metadata).revision,
    fingerprint, newChunks, fragments, extractions,
  };
}

/** 잠금 안 재확인 — 준비 뒤 단위·원본이 바뀌었으면 버릴 이유. */
async function staleReason(store: SqliteMemoryStore, prepared: PreparedUnit): Promise<string | null> {
  const { unit } = prepared;
  const origin = await store.getNode(unit.originId);
  const unitNode = unit.unitId === unit.originId ? origin : await store.getNode(unit.unitId);
  if (origin === null || unitNode === null) return "준비 뒤 단위 노드나 원본이 지워졌다";
  if (unitNode.content !== prepared.unitContent || origin.content !== prepared.originContent) return "준비 뒤 본문이 바뀌었다";
  const unitRevision = readSharedMemory(unitNode.metadata).revision;
  const originRevision = readSharedMemory(origin.metadata).revision;
  if (unitRevision !== prepared.unitRevision || originRevision !== prepared.originRevision) {
    return `준비 뒤 sharedMemory.revision 이 바뀌었다(${prepared.unitRevision}/${prepared.originRevision} → ${unitRevision}/${originRevision})`;
  }
  if (!isCurrentMemory(origin.metadata) || !isCurrentMemory(unitNode.metadata)) return "준비 뒤 현재 기억이 아니게 되었다";
  return null;
}

/** 잠금 안 재확인 — 준비 때 고른 흡수 대상(기존 노드) 가운데 지금 없거나 계보 무효화된 것(오름차순). */
async function goneAbsorbTargets(store: SqliteMemoryStore, prepared: PreparedUnit): Promise<number[]> {
  const targetIds = new Set<number>();
  for (const extraction of prepared.extractions) {
    for (const entry of extraction.plan?.entries ?? []) if (entry.kind === "absorb") targetIds.add(entry.targetId);
  }
  const gone: number[] = [];
  for (const id of [...targetIds].sort((a, b) => a - b)) {
    const node = await store.getNode(id);
    if (node === null || isLineageInvalidated(readSharedMemory(node.metadata))) gone.push(id);
  }
  return gone;
}

/** 잠금 안 재확인에서 옮길 노드 가운데 사용자가 철회·대체한 것을 찾았다 — 확정하지 않는다. */
interface WithdrawnBeforeCommit { readonly withdrawnNodeIds: number[] }

interface CommitResult {
  insertedNodeIds: number[];
  trashedNodeIds: number[];
  stored: Array<{ plan: ExtractionStorePlan; outcome: ExtractionInsertOutcome }>;
  transfer: ConflictTransferTotals;
}

/** 2. 확정 — 호출자가 잠금을 쥐고 부른다. 한 트랜잭션. */
function commitUnitSync(store: SqliteMemoryStore, prepared: PreparedUnit): CommitResult {
  const { unit } = prepared;
  const db = store.getRawDb();
  return db.transaction((): CommitResult => {
    const inserted: number[] = [];
    const claimTargets = new Map<string, number>();
    const noteNew = (id: number, content: string) => {
      inserted.push(id);
      const key = claimHash(content);
      const prior = claimTargets.get(key);
      if (prior === undefined || id < prior) claimTargets.set(key, id);
    };
    // (a) 새 청크 — writeOriginChunksAtomic 과 같은 넣기.
    for (const chunk of prepared.newChunks) {
      chunk.nodeId = store.nodeRepo.insertNodeWithVecSync(
        { ...chunk.args, provenance: chunkProvenance(unit.originId) }, chunk.content, contentHash(chunk.content), chunk.vector,
      );
      inserted.push(chunk.nodeId);
    }
    if (prepared.newChunks.length > 0) {
      const state = store.nodeRepo.getOriginChunkState(unit.originId);
      if (state?.pending) store.nodeRepo.clearExtractionPending(unit.originId);
    }
    // (a) 새 정규식 조각 — 저장 통로와 같은 흡수 규칙, 옛 파생물은 흡수 대상에서 뺀다.
    for (const fragment of prepared.fragments) {
      const { id, reused } = store.nodeRepo.addNodeWithVectorSync(
        { ...fragment.spec.args, provenance: fragment.spec.provenance, embedding: fragment.slot.vector }, unit.oldIds,
      );
      fragment.slot.nodeId = id;
      if (!reused) noteNew(id, fragment.content);
    }
    // (a) 새 LLM 문장 — 추출기 저장의 넣기 단계 그대로.
    const stored: CommitResult["stored"] = [];
    for (const extraction of prepared.extractions) {
      const targetId = "existingId" in extraction.target ? extraction.target.existingId : extraction.target.chunk.nodeId;
      if (targetId === null) throw new Error(`단위 ${unit.unitId}: 새 청크 id 가 정해지기 전에 추출 결과를 넣으려 했다`);
      if (extraction.plan === null) {
        if ("chunk" in extraction.target) store.nodeRepo.markNodeExtractedSync(targetId, []);
        continue;
      }
      const outcome = insertExtractionPlanSync(store, extraction.plan, {
        childProvenance: extractedChildProvenance({ lineage: originExtractionLineage(targetId) }),
        originId: targetId,
        excludedNodeIds: unit.oldIds,
      });
      for (const entry of outcome.stored) if (!entry.reused) noteNew(entry.nodeId, entry.item.content);
      if ("chunk" in extraction.target) store.nodeRepo.markNodeExtractedSync(targetId, outcome.storedNodeIds);
      stored.push({ plan: extraction.plan, outcome });
    }
    // (a') 옛 노드의 충돌 상태를 새 자리로 — 같은 claimHash 의 새 노드(가장 작은 id), 없으면 단위 노드.
    const oldRows = db.query(
      "SELECT id, content FROM knowledge_nodes WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
    ).all(JSON.stringify(unit.oldIds)) as Array<{ id: number; content: string }>;
    const transfer = emptyTransferTotals();
    const at = nowKst();
    for (const row of oldRows) {
      const toNodeId = claimTargets.get(claimHash(row.content)) ?? unit.unitId;
      const result = transferConflictStateSync(db, { fromNodeId: row.id, toNodeId, actor: DERIVED_REBUILD_ACTOR, at });
      transfer.dismissalsWritten += result.dismissalsWritten;
      transfer.edgesMoved += result.edgesMoved;
      transfer.edgesMerged += result.edgesMerged;
      for (const skip of result.skipped) transfer.skipped[skip.reason] += 1;
    }
    // (b) 옛 것을 휴지통으로(고른 노드만, 30일 무손실).
    const trash = store.statsRepo.trashNodesSync(oldRows.map((row) => row.id), "selected_only");
    if (trash.blockedIds.length > 0) throw new DerivedRebuildTrashBlockedError(unit.unitId, trash.blockedIds);
    // (c) 원장 완료 표지.
    recordStageSuccess(db, {
      stage: DERIVED_REBUILD_STAGE, targetKey: String(unit.unitId), inputFingerprint: prepared.fingerprint,
      stageVersion: DERIVED_RULE_VERSION, noop: inserted.length === 0,
    });
    return { insertedNodeIds: inserted, trashedNodeIds: trash.movedIds, stored, transfer };
  })();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** SQLite 제약 위반인가 — bun:sqlite SQLiteError 의 code(SQLITE_CONSTRAINT…). */
function isConstraintViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT");
}

/** 실패를 세 갈래로 — retryable(시도 수에 셈), terminal(바로 멈춤), breaker(원장에 쓰지 않고 회로 차단만). */
function classifyUnitFailure(error: unknown): "retryable" | "terminal" | "breaker" {
  if (error instanceof LlmPhaseFailure) {
    const verdict = classifyBackfillFailure(error.original);
    if (verdict.klass === "terminal") return "terminal";
    if (verdict.klass === "stop_cycle") return "breaker";
    return "retryable";
  }
  if (error instanceof DerivedRebuildExtractorUnavailableError) return "breaker";
  if (error instanceof DerivedRebuildAbsorbTargetGoneError) return "retryable";
  if (error instanceof CommitPhaseFailure) return isConstraintViolation(error.original) ? "retryable" : "terminal";
  if (error instanceof DerivedRebuildEmbeddingDimensionError || error instanceof DerivedRebuildTrashBlockedError) {
    return "terminal";
  }
  return "retryable";
}

/** 실패를 원장에 남긴다 — retryable 은 같은 지문의 시도 수를 이어 세고 상한에서 terminal, breaker 는 쓰지 않는다. */
function recordFailure(
  deps: DerivedRebuildDeps,
  unit: DerivedRebuildUnit,
  fingerprint: string,
  failure: "retryable" | "terminal" | "breaker",
  reason: string,
): "retryable" | "terminal" | "breaker" {
  if (failure === "breaker") return failure;
  const db = deps.store.getRawDb();
  const base = { stage: DERIVED_REBUILD_STAGE, targetKey: String(unit.unitId), inputFingerprint: fingerprint, stageVersion: DERIVED_RULE_VERSION };
  if (failure === "retryable") {
    const prior = getStageResult(db, DERIVED_REBUILD_STAGE, String(unit.unitId));
    const attemptCount = prior !== null && prior.status === "retryable_failure" && prior.inputFingerprint === fingerprint
      ? prior.attemptCount + 1 : 1;
    if (attemptCount < deps.reliability.maxAttemptsPerTarget) {
      recordStageRetryable(db, { ...base, nextRetryAt: nowKst(), lastError: `retryable: ${reason}`, attemptCount });
      return "retryable";
    }
  }
  recordStageTerminal(db, { ...base, lastError: `terminal: ${reason}` });
  return "terminal";
}

/**
 * 한 단위를 준비 → 확정 → 뒷일 순서로 돈다. 준비·확정의 실패는 옛 것을 그대로 두고 원장에 분류해 남긴다.
 */
export async function runDerivedRebuildUnit(
  deps: DerivedRebuildDeps,
  unit: DerivedRebuildUnit,
): Promise<DerivedRebuildUnitOutcome> {
  const { store } = deps;
  let prepared: PreparedUnit | string | null = null;
  let committed: CommitResult | WithdrawnBeforeCommit | string;
  try {
    committed = await withMemoryWriteActivity(store, async () => {
      prepared = await prepareUnit(deps, unit);
      const ready = prepared;
      if (typeof ready === "string") return ready;
      return withMemoryMutationLock(store, async () => {
        const stale = await staleReason(store, ready);
        if (stale !== null) return stale;
        // 준비 뒤 사용자가 옮길 노드를 철회·대체했으면 휴지통으로 보내지 않는다 — 잠금을 쥔 채 확정까지 기다림 없이 이어진다.
        const withdrawn = userWithdrawnAmong(store.getRawDb(), unit.oldIds);
        if (withdrawn.length > 0) return { withdrawnNodeIds: withdrawn } satisfies WithdrawnBeforeCommit;
        const gone = await goneAbsorbTargets(store, ready);
        if (gone.length > 0) throw new DerivedRebuildAbsorbTargetGoneError(unit.unitId, gone);
        try {
          return commitUnitSync(store, ready);
        } catch (error) {
          throw new CommitPhaseFailure(error);
        }
      });
    });
  } catch (error) {
    // 준비를 마쳤으면 그때 읽은 본문의 지문, 준비 도중 실패면 지금 본문의 지문으로 원장에 남긴다.
    const ready = prepared as PreparedUnit | string | null;
    const fingerprint = ready !== null && typeof ready !== "string"
      ? ready.fingerprint
      : derivedRebuildFingerprint((await store.getNode(unit.unitId))?.content ?? "", deps.config);
    const reason = errorText(error);
    return { kind: "failed", failure: recordFailure(deps, unit, fingerprint, classifyUnitFailure(error), reason), reason };
  }
  if (typeof committed === "string") return { kind: "discarded", reason: committed };
  if ("withdrawnNodeIds" in committed) {
    return { kind: "excluded", reason: "user_withdrawn_descendant", nodeIds: committed.withdrawnNodeIds };
  }

  // 커밋 뒤 신호 — 새 노드 1개당 raw-memory-added 1회, 휴지통 이동·충돌 상태 옮기기는 검색 캐시 키를 올린다.
  for (const _id of committed.insertedNodeIds) store.nodeRepo.emitRawMemoryAdded();
  if (committed.trashedNodeIds.length > 0) store.nodeRepo.bumpDbRevision();

  // 3. 뒷일 — 추출기 뒷일과 같은 경로. 실패는 노드 id 와 함께 모은다.
  const afterFailures: Array<{ nodeId: number; reason: string }> = [];
  for (const { plan, outcome } of committed.stored) {
    if (deps.extractor === undefined) throw new DerivedRebuildExtractorUnavailableError("llm.extractor");
    try {
      await finishExtractionPlan(deps.extractor.storeContext, plan, outcome, {
        onNodeError: (nodeId, error) => afterFailures.push({ nodeId, reason: errorText(error) }),
      });
    } catch (error) {
      afterFailures.push({ nodeId: outcome.storedNodeIds[0] ?? unit.unitId, reason: errorText(error) });
    }
  }
  return {
    kind: "completed", insertedNodeIds: committed.insertedNodeIds, trashedNodeIds: committed.trashedNodeIds,
    transfer: committed.transfer, afterFailures,
  };
}

/** GET /api/maintenance/derived-rebuild/runs/:jobId 응답(설계 3.6 + 충돌 상태 옮기기 수치·버린 단위 수). */
export interface DerivedRebuildJobStatus {
  jobId: string;
  mode: DerivedRebuildMode;
  state: "running" | "completed" | "failed";
  processed: number;
  rebuilt: number;
  clearedOnly: number;
  rechunked: number;
  discarded: number;
  failures: Array<{ unitId: number; reason: string }>;
  stopReason: string | null;
  transfer: ConflictTransferTotals;
  /**
   * 이름 붙은 사유로 뺀 단위(사유별) — 계획 단계에서 뺀 것(판정 R97-2)과 확정 직전 재확인에서 건너뛴 것(R98 F1ay, processed 에는
   * 센다)을 합쳐 싣는다. 실패가 아니다.
   */
  excluded: DerivedRebuildExclusionCount[];
}

export function newDerivedRebuildJobStatus(jobId: string, mode: DerivedRebuildMode): DerivedRebuildJobStatus {
  return {
    jobId, mode, state: "running", processed: 0, rebuilt: 0, clearedOnly: 0, rechunked: 0, discarded: 0,
    failures: [], stopReason: null, transfer: emptyTransferTotals(), excluded: countExclusions([]),
  };
}

function addTransfer(into: ConflictTransferTotals, from: ConflictTransferTotals): void {
  into.dismissalsWritten += from.dismissalsWritten;
  into.edgesMoved += from.edgesMoved;
  into.edgesMerged += from.edgesMerged;
  for (const reason of Object.keys(from.skipped) as ConflictStateTransferSkipReason[]) {
    into.skipped[reason] += from.skipped[reason];
  }
}

/**
 * 작업 한 번 — 단위를 고르고 순서대로 돈다(한 번에 하나). status 를 제자리에서 고친다(라우트가 같은 객체를 읽는다).
 * 단위 탓이 아닌 실패가 circuitBreakerThreshold 번 이어지면 멈춘다. mode=all 인데 추출 모델이 없으면 시작 전에 던진다.
 */
export async function runDerivedRebuildJob(
  deps: DerivedRebuildDeps,
  mode: DerivedRebuildMode,
  maxUnits: number | undefined,
  status: DerivedRebuildJobStatus,
): Promise<void> {
  if (mode === "all" && deps.extractor === undefined) throw new DerivedRebuildExtractorUnavailableError("llm.extractor");
  const plan = planDerivedRebuild(deps.store.getRawDb(), mode, deps.config);
  status.excluded = countExclusions(plan.excluded);
  const units = maxUnits === undefined ? plan.units : plan.units.slice(0, maxUnits);
  let consecutiveBreaker = 0;
  for (const unit of units) {
    const outcome = await runDerivedRebuildUnit(deps, unit);
    status.processed += 1;
    if (outcome.kind === "discarded") {
      status.discarded += 1;
      consecutiveBreaker = 0;
      continue;
    }
    if (outcome.kind === "excluded") {
      const entry = status.excluded.find((count) => count.reason === outcome.reason);
      if (entry === undefined) throw new Error(`파생물 다시 만들기: 작업 상태에 제외 사유 ${outcome.reason} 칸이 없다`);
      entry.units += 1;
      entry.unitIds.push(unit.unitId);
      consecutiveBreaker = 0;
      continue;
    }
    if (outcome.kind === "failed") {
      status.failures.push({ unitId: unit.unitId, reason: `${outcome.failure}: ${outcome.reason}` });
      consecutiveBreaker = outcome.failure === "breaker" ? consecutiveBreaker + 1 : 0;
      if (consecutiveBreaker >= deps.reliability.circuitBreakerThreshold) {
        status.stopReason = `회로 차단 — 단위 탓이 아닌 실패(모델 설정·인증·응답 없음)가 ${consecutiveBreaker}번 이어져 멈췄다: ${outcome.reason}`;
        status.state = "failed";
        return;
      }
      continue;
    }
    consecutiveBreaker = 0;
    if (unit.clearOnly) status.clearedOnly += 1;
    else status.rebuilt += 1;
    if (unit.kind === "rechunk") status.rechunked += 1;
    addTransfer(status.transfer, outcome.transfer);
    for (const failure of outcome.afterFailures) {
      status.failures.push({ unitId: unit.unitId, reason: `뒷일 실패(노드 ${failure.nodeId}): ${failure.reason}` });
    }
  }
  status.state = "completed";
}
