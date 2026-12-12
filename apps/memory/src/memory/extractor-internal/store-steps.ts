/**
 * store-steps.ts — 추출 결과 저장을 세 단계로 나눈 본체(2026-12-08 단계 F 설계 3.4, 작업 F1a).
 *
 *   1. 준비(planExtractionStore, 비동기, 쓰지 않음): 항목 임베딩(항목마다 embed), 자기 주장 판정, 유사 흡수 대상 고르기,
 *      새 노드 metadata 만들기. 쓰기 잠금 밖에서도 부를 수 있다 — DB 를 읽기만 한다.
 *   2. 넣기(insertExtractionPlanSync, 동기): 흡수 또는 새 행 넣기. 호출자가 db.transaction 안에서 부르고, 커밋 뒤
 *      새로 넣은 노드마다 emitRawMemoryAdded 를 부른다. 그래서 파생물 다시 만들기가 새 것 넣기와 옛 것 휴지통 옮기기를
 *      한 트랜잭션에 묶을 수 있다.
 *   3. 뒷일(finishExtractionPlan, 비동기): 지금 추출기가 삽입 뒤에 하던 일 — 개념 언급 연결, 작성자 사람 연결, 명시 메타
 *      적용, 새 문장을 저장 뒤 충돌 검사 대기열에 넣기(C-3c — 추출 길은 충돌 판정·엣지 쓰기를 하지 않는다), 자동 정리 신호.
 *
 * 지금 추출·백필 경로(MemoryExtractor.storeExtraction)와 다시 만들기가 같은 세 함수를 지난다(구현 한 벌).
 *
 * 나누기 전에는 항목마다 임베딩 → 흡수 판정 → 넣기를 차례로 해서, 뒤 항목의 흡수 판정이 앞 항목이 방금 넣은 노드를
 * 벡터 검색으로 보았다. 넣기를 뒤로 미루면 그 노드가 아직 DB 에 없으므로, 준비 단계가 같은 트랜잭션에서 먼저 넣을 노드
 * (같은 계획의 앞 항목과 plannedSiblings)를 유사 흡수 대상으로 함께 본다. 같은 입력이라 작성자·프로젝트가 같고 계보
 * 무효화가 아니므로 DB 후보와 같은 규칙(유사도 duplicateSim 이상, 더 가까운 쪽)으로 고른다.
 */

import type { SqliteMemoryStore } from "../../db/store.ts";
import type { Embedder } from "../../embedding/types.ts";
import { cosineSimilarity, distanceToSimilarity } from "../../embedding/vector-utils.ts";
import type { AutoCleanupTriggerHandle } from "../auto-cleanup-trigger.ts";
import { autoLinkMentions } from "../auto-mention.ts";
import { highSimilarityRoute, type ConflictScanEnqueuer } from "../conflict-checker.ts";
import { EXTRACTOR_DEDUP_CANDIDATES, MEMORY_LLM_CONFIDENCE } from "../constants.ts";
import { contentHash } from "../content-hash.ts";
import { nodeEmbeddingText } from "../node-embedding-text.ts";
import { personBlockSetOf } from "../extraction-context.ts";
import { applyExtractedMetadata } from "../metadata-apply.ts";
import type { NodeProvenance } from "../node-sources/source-ref.ts";
import { linkAuthorPerson } from "../person-link.ts";
import { isLineageInvalidated, readSharedMemory } from "../shared-memory-contract.ts";
import {
  buildChildMetadata,
  normalizeExtractedPersonCandidates,
  type ExtractInput,
  type ExtractedItem,
  type ExtractionStoreResult,
} from "./contract.ts";
import { countFilteredOut } from "./parse.ts";

/** 저장 세 단계가 쓰는 추출기의 부품. */
export interface ExtractionStoreContext {
  readonly store: SqliteMemoryStore;
  readonly embedder: Embedder;
  readonly duplicateSim: number;
  readonly llmName: string;
  readonly conflictScan: ConflictScanEnqueuer;
  readonly autoCleanupTrigger: AutoCleanupTriggerHandle | undefined;
}

/** 추출 원문 — 자기 주장 판정(설계 3.6.1)에 쓴다. id null = 아직 넣지 않은 새 청크(다시 만들기의 재청크). */
export interface ExtractionOriginRef {
  readonly id: number | null;
  /** 원문 본문의 정확-중복 키(content-hash.ts, NFC + trim). */
  readonly contentHash: string;
}

/** 같은 트랜잭션에서 넣을 노드 한 자리 — 넣기 단계가 nodeId 를 채운다. */
export interface PlannedNodeSlot {
  readonly content: string;
  readonly vector: Float32Array;
  nodeId: number | null;
}

/** 준비 단계가 정한 항목 하나의 갈래. */
export type PlannedExtractionEntry =
  | { readonly kind: "self_claim" }
  | { readonly kind: "absorb"; readonly targetId: number }
  | { readonly kind: "absorb_planned"; readonly target: PlannedNodeSlot }
  | {
    readonly kind: "insert";
    readonly item: ExtractedItem;
    readonly slot: PlannedNodeSlot;
    readonly metadata: Record<string, unknown>;
  };

/** 준비 단계 결과 — DB 에 아무것도 쓰지 않고 만든다. */
export interface ExtractionStorePlan {
  /** 프로젝트를 정규화한 저장 입력. */
  readonly input: ExtractInput;
  /** LLM 이 본 입력(metadata 적용 잠금·차단 이름을 여기서 읽는다). */
  readonly llmInput: ExtractInput;
  readonly now: Date;
  readonly rawResponse: string;
  readonly items: ExtractedItem[];
  readonly filteredOutCount: number;
  readonly entries: readonly PlannedExtractionEntry[];
}

export interface PlanExtractionStoreOptions {
  readonly origin: ExtractionOriginRef | null;
  /** 흡수 대상에서 뺄 노드(다시 만들기가 곧 휴지통으로 옮길 이 단위의 옛 파생물). */
  readonly excludedNodeIds?: ReadonlySet<number>;
  /** 이 계획보다 먼저 같은 트랜잭션에서 넣을 노드 — 유사 흡수 대상으로 함께 본다. */
  readonly plannedSiblings?: readonly PlannedNodeSlot[];
}

/** 넣기 단계 결과의 저장 항목 하나 — 뒷일이 이 노드에 언급·사람·메타를 붙인다. */
export interface StoredExtractionEntry {
  readonly nodeId: number;
  /** 같은 본문의 기존 노드로 흡수됐다(content_hash). 새 주장이 아니라 충돌 검사 대기열에 넣지 않는다. */
  readonly reused: boolean;
  readonly item: ExtractedItem;
  readonly metadata: Record<string, unknown>;
}

export interface ExtractionInsertOutcome {
  readonly storedNodeIds: number[];
  readonly bumpedNodeIds: number[];
  readonly selfClaimNodeIds: number[];
  readonly stored: StoredExtractionEntry[];
  /** 이번에 새 행으로 넣은 노드(흡수 제외) — 호출자가 커밋 뒤 이 수만큼 emitRawMemoryAdded 를 부른다. */
  readonly insertedNodeIds: number[];
}

export interface InsertExtractionPlanArgs {
  /** 자식이 붙는 곳(계보 또는 직접 출처) — 새 청크의 id 가 정해진 뒤 만들 수 있게 넣기 때 받는다. */
  readonly childProvenance: NodeProvenance;
  /** 추출 원문 id(자기 주장 기록용). 계보 없는 저장이면 null. */
  readonly originId: number | null;
  /** 같은 본문 흡수 대상에서도 뺄 노드. */
  readonly excludedNodeIds?: readonly number[];
}

export interface FinishExtractionPlanOptions {
  /**
   * 노드 하나의 뒷일이 실패했을 때 부른다. 주면 그 노드를 건너뛰고 다음 노드를 계속하고(다시 만들기는 작업 상태 failures
   * 에 노드 id 와 함께 적는다), 주지 않으면 지금 추출 경로처럼 그대로 던진다.
   */
  readonly onNodeError?: (nodeId: number, error: unknown) => void;
}

export interface DedupCandidate { readonly nodeId: number; readonly similarity: number }

/**
 * dedup 대상 노드를 고른다 — author/project 스코프 반영(M6·2026-06-26 D 단계).
 *
 * top-K 후보 중 같은 author·project 인 가장 가까운(임계 이상) 후보만 dedup 대상으로 고른다. newAuthor 가 비면 옛 전역
 * top-1 동작이다. 같은 author 판정은 conflict-checker 의 highSimilarityRoute 가 단일 출처다. 계보 무효화로 철회된 파생
 * 기억은 흡수 대상이 아니다(SL-2) — 사용자가 직접 철회·대체한 기억은 계속 흡수해 거둔 주장을 되살리지 않는다.
 * excluded 에 든 노드(다시 만들기의 옛 파생물)는 보지 않는다.
 */
export async function findDedupTarget(
  ctx: ExtractionStoreContext,
  vector: Float32Array,
  newAuthor: string,
  newProjectId: string | null,
  excluded: ReadonlySet<number> | undefined,
): Promise<DedupCandidate | null> {
  const candidates = await ctx.store.searchByVectorRaw(vector, EXTRACTOR_DEDUP_CANDIDATES);
  // candidates 는 거리 오름차순(가까운 순)이라 처음 맞는 후보가 가장 가깝다.
  for (const cand of candidates) {
    const similarity = distanceToSimilarity(cand.distance);
    // 거리 오름차순이라 여기부터는 전부 임계 미만 — 더 볼 필요 없다.
    if (similarity < ctx.duplicateSim) break;
    if (excluded?.has(cand.nodeId)) continue;
    const node = await ctx.store.getNode(cand.nodeId);
    if (!node || isLineageInvalidated(readSharedMemory(node.metadata))) continue;
    if (highSimilarityRoute(newAuthor, node.author) === "duplicate" &&
        (!newAuthor || node.projectId === newProjectId)) {
      return { nodeId: cand.nodeId, similarity };
    }
  }
  return null;
}

/** 먼저 넣을 노드 가운데 임계 이상 가장 가까운 자리. */
function closestPlannedSlot(
  vector: Float32Array,
  slots: readonly PlannedNodeSlot[],
  duplicateSim: number,
): { slot: PlannedNodeSlot; similarity: number } | null {
  let best: { slot: PlannedNodeSlot; similarity: number } | null = null;
  for (const slot of slots) {
    const similarity = cosineSimilarity(vector, slot.vector);
    if (similarity < duplicateSim) continue;
    if (best === null || similarity > best.similarity) best = { slot, similarity };
  }
  return best;
}

/**
 * 1. 준비 — 임베딩·자기 주장 판정·흡수 대상 고르기·metadata 만들기. DB 에 쓰지 않는다.
 * input 은 저장할 입력(프로젝트 정규화가 끝난 값), llmInput 은 LLM 이 본 입력이다.
 */
export async function planExtractionStore(
  ctx: ExtractionStoreContext,
  prepared: { now: Date; items: ExtractedItem[]; rawResponse: string },
  input: ExtractInput,
  llmInput: ExtractInput,
  options: PlanExtractionStoreOptions,
): Promise<ExtractionStorePlan> {
  const { now, items, rawResponse } = prepared;
  // 항목마다 따로 임베딩한다(embedBatch 아님). 묶어 보내면 길이를 맞추는 채움(padding) 때문에 벡터가 따로 만든 것과
  // 소수 셋째 자리에서 달라져, 따로 임베딩해 저장된 같은 본문 노드와의 유사도가 1 아래로 내려가 높은 흡수 임계(0.999)를
  // 놓친다(나누기 전 동작과 어긋난다 — memories-edit.independent-save 시험으로 확인).
  const vectors: Float32Array[] = [];
  // 저장 벡터와 같은 규칙의 글(태그를 뗀 본문, 단계 H3 node-embedding-text.ts)로 만든다 — 흡수 비교 상대도 그 규칙이다.
  for (const item of items) vectors.push(await ctx.embedder.embed(nodeEmbeddingText(item.content)));
  const projectId = input.projectId ?? null;
  const author = input.author ?? "";
  const origin = options.origin;
  const earlier: PlannedNodeSlot[] = [...(options.plannedSiblings ?? [])];
  const entries: PlannedExtractionEntry[] = [];
  const blocked = personBlockSetOf({
    blockedPersonNames: llmInput.context?.blockedPersonNames,
    explicitPersonNames: llmInput.context?.explicitMetadata.persons,
  });

  for (const [index, item] of items.entries()) {
    const vector = vectors[index]!;
    // 자기 주장 규칙(설계 3.6.1) — 추출 원문과 같은 본문, 또는 유사 흡수 대상이 원문 자신이면 원문의 주장이다. 원문에
    // 흡수하지 않고(자식·엣지·언급·출처 모두 그대로) 자기 주장으로만 남긴다.
    if (origin !== null && contentHash(item.content) === origin.contentHash) {
      entries.push({ kind: "self_claim" });
      continue;
    }
    const fromDb = await findDedupTarget(ctx, vector, author, projectId, options.excludedNodeIds);
    const fromPlan = closestPlannedSlot(vector, earlier, ctx.duplicateSim);
    if (fromPlan !== null && (fromDb === null || fromPlan.similarity > fromDb.similarity)) {
      entries.push({ kind: "absorb_planned", target: fromPlan.slot });
      continue;
    }
    if (fromDb !== null) {
      entries.push(origin !== null && fromDb.nodeId === origin.id
        ? { kind: "self_claim" }
        : { kind: "absorb", targetId: fromDb.nodeId });
      continue;
    }
    // 새 노드 — buildChildMetadata 가 패스스루 + extractor 고유 키(source/llm/platform/protectUntil/derivedRule)를 합산.
    const metadata = buildChildMetadata(item, input, ctx.llmName);
    // 막힌 이름 집합은 뒷일의 applyExtractedMetadata 에 넘기는 값과 같다(설계 4.2).
    const personCandidates = normalizeExtractedPersonCandidates(item.person, blocked);
    if (personCandidates.length > 0) metadata.personCandidates = personCandidates;
    const slot: PlannedNodeSlot = { content: item.content, vector, nodeId: null };
    earlier.push(slot);
    entries.push({ kind: "insert", item, slot, metadata });
  }

  return {
    input, llmInput, now, rawResponse, items,
    filteredOutCount: countFilteredOut(rawResponse, items),
    entries,
  };
}

/**
 * 2. 넣기 — 호출자의 db.transaction 안에서 부른다(동기). 흡수는 재언급 신호와 이 입력의 출처를, 새 노드는 행·벡터·FTS·
 * 계보 엣지(또는 출처 행)를 같은 트랜잭션에 남긴다. emitRawMemoryAdded 는 커밋 뒤 호출자가 insertedNodeIds 수만큼 부른다.
 */
export function insertExtractionPlanSync(
  store: SqliteMemoryStore,
  plan: ExtractionStorePlan,
  args: InsertExtractionPlanArgs,
): ExtractionInsertOutcome {
  const outcome: ExtractionInsertOutcome = {
    storedNodeIds: [], bumpedNodeIds: [], selfClaimNodeIds: [], stored: [], insertedNodeIds: [],
  };
  const excluded = args.excludedNodeIds ?? [];
  for (const entry of plan.entries) {
    switch (entry.kind) {
      case "self_claim":
        if (args.originId === null) {
          throw new Error("storeExtraction: 자기 주장 항목이 있는데 추출 원문 id 가 없다");
        }
        if (!outcome.selfClaimNodeIds.includes(args.originId)) outcome.selfClaimNodeIds.push(args.originId);
        break;
      case "absorb":
        // 추출 자식의 흡수 — 계보면 언급 +1 과 흡수한 노드 → 계보 부모 엣지, 직접 출처면 그 출처 행(설계 3.6).
        store.nodeRepo.absorbInputSync(entry.targetId, args.childProvenance);
        outcome.bumpedNodeIds.push(entry.targetId);
        break;
      case "absorb_planned": {
        const targetId = entry.target.nodeId;
        if (targetId === null) {
          throw new Error("storeExtraction: 먼저 넣을 노드가 아직 들어가지 않았다(넣는 순서가 어긋났다)");
        }
        store.nodeRepo.absorbInputSync(targetId, args.childProvenance);
        outcome.bumpedNodeIds.push(targetId);
        break;
      }
      case "insert": {
        // reused = 정규화 후 같은 본문의 기존 노드로 흡수됨(content_hash, 작성 AI 무관). 계보 엣지·출처 행은 저장소가
        // 노드 쓰기와 같은 트랜잭션에서 남긴다.
        const { id, reused } = store.nodeRepo.addNodeWithVectorSync({
          content: entry.item.content,
          memoryType: entry.item.memoryType,
          sourceType: "llm_extract",
          importance: entry.item.importance,
          confidence: MEMORY_LLM_CONFIDENCE,
          platform: plan.input.platform ?? "",
          author: plan.input.author ?? "",
          metadata: entry.metadata,
          embedding: entry.slot.vector,
          project_id: plan.input.projectId ?? null,
          provenance: args.childProvenance,
        }, excluded);
        entry.slot.nodeId = id;
        outcome.storedNodeIds.push(id);
        outcome.stored.push({ nodeId: id, reused, item: entry.item, metadata: entry.metadata });
        if (!reused) outcome.insertedNodeIds.push(id);
        break;
      }
    }
  }
  return outcome;
}

/** 저장 항목 하나의 뒷일 — 지금 추출기가 삽입 뒤에 하던 순서 그대로. */
async function finishStoredEntry(
  ctx: ExtractionStoreContext,
  plan: ExtractionStorePlan,
  entry: StoredExtractionEntry,
): Promise<void> {
  const { input, llmInput } = plan;
  // 자동 mentions — 본문이 기존 개념 노드를 언급하면 즉시 엣지(spec 4.2 + auto-mention.ts).
  await autoLinkMentions(ctx.store, { id: entry.nodeId, content: entry.item.content });
  // 작성자 사람 개념 upsert + mentions (spec 4.6 + person-link.ts). input.author + metadata.user_id 둘 다 있을 때만.
  await linkAuthorPerson(ctx.store, {
    nodeId: entry.nodeId,
    author: input.author,
    platform: input.platform || (typeof input.metadata?.source === "string" ? input.metadata.source : undefined),
    metadata: entry.metadata,
  });
  // Phase 7 Task 4 — 명시 메타 자동 적용(장소 분류 태그 / 언급 사람 mentions 엣지 / 이벤트 날짜 event_at). 내부에서
  // 분기별 try/catch 로 격리 — 한 항목 실패가 노드 저장·다른 메타를 막지 않는다.
  await applyExtractedMetadata(ctx.store, {
    nodeId: entry.nodeId,
    item: entry.item,
    now: plan.now,
    locks: llmInput.context?.lockedFields,
    blockedPersonNames: llmInput.context?.blockedPersonNames,
    explicitPersonNames: llmInput.context?.explicitMetadata.persons,
  });
}

/**
 * 3. 뒷일 — 커밋 뒤에 부른다. 항목마다 언급·사람·명시 메타를 붙이고, 새 주장(흡수 아님)을 충돌 검사 대기열에 넣고,
 * 새 노드가 있으면 자동 정리 신호를 보낸다.
 */
export async function finishExtractionPlan(
  ctx: ExtractionStoreContext,
  plan: ExtractionStorePlan,
  outcome: ExtractionInsertOutcome,
  options: FinishExtractionPlanOptions = {},
): Promise<ExtractionStoreResult> {
  const newNodeIds: number[] = [];
  for (const entry of outcome.stored) {
    try {
      await finishStoredEntry(ctx, plan, entry);
    } catch (error) {
      if (options.onNodeError === undefined) throw error;
      options.onNodeError(entry.nodeId, error);
    }
    // 같은 본문 흡수로 기존 노드를 돌려받았으면(reused) 새 주장이 아니다(WP-B1-09R) — 대기열에 넣지 않는다.
    if (!entry.reused) newNodeIds.push(entry.nodeId);
  }

  // 충돌 판정은 저장 뒤 대기열 한 길에서만 돈다(16.10.3) — 추출 길은 엣지를 쓰지 않는다. 형제 문장까지 모두 저장한 뒤에
  // 넣어 대기열의 계보 제외가 이번 추출의 형제를 모두 본다. 대기열이 받지 못해도(판정기 없음·멈추는 중·AI 기록 판정
  // 꺼짐) 표지가 없는 추출 문장은 주기 검사가 집으므로, 추출 결과에는 실제로 넣은 수만 싣는다.
  let conflictScanQueued = 0;
  for (const nodeId of newNodeIds) {
    if (ctx.conflictScan.enqueue(nodeId).status === "queued") conflictScanQueued += 1;
  }

  // Phase 5.7.3 W3 — atomic 메모리 작성 신호. 저장 노드 0건이면 송출 X(bump 만 = 데이터 변동 0). trigger 미주입 시 no-op.
  if (outcome.storedNodeIds.length > 0) ctx.autoCleanupTrigger?.emit("atomic-memory-added");

  return {
    storedNodeIds: outcome.storedNodeIds,
    bumpedNodeIds: outcome.bumpedNodeIds,
    selfClaimNodeIds: outcome.selfClaimNodeIds,
    filteredOutCount: plan.filteredOutCount,
    conflictScanQueued,
    llmRawResponse: plan.rawResponse.slice(0, 4000),
    items: plan.items,
  };
}
