/**
 * memory/conflict-sentence-scan.ts — 저장 뒤 문장 단위 충돌 검사(2026-12-08 단계 C 설계 16.7.4·16.9.8·16.10, 판정
 * R70·R71·R74·R79·R80, 작업 C-3b).
 *
 * 단계 B 가 AI 기록을 다시 쪼개지 않게 되고(bcef786c) 저장 검사가 여러 문장 원본을 글 전체로 견주지 않게 되면서(16.1)
 * 여러 문장 AI 기록은 어떤 충돌 검사도 받지 않게 됐다. 이 모듈이 그 빈자리를 저장 뒤 백그라운드에서 닫는다. 임베딩은
 * 1차 거름으로만 쓰고, LLM 판정(conflict-judge.ts)이 "모순"이라 한 쌍만 엣지가 된다(16.9.2).
 *
 *   select(읽기만, 쓰기 잠금 밖) — 원본을 읽어 대상을 판정하고(conflict-scan-targets.ts), 새 쪽 글을 정한다.
 *     (가) ai_sentences: 태그를 뗀 본문을 claimSentences 로 나눈 문장 전부를 embedBatch 한 번으로 임베딩한다(노드로
 *          저장하지 않는다). 후보 종류는 보지 않는다(requireSameType:false).
 *     (나) single_claim: 원본 저장 벡터를 그대로 쓴다(임베딩 없음, requireSameType:true).
 *     (다) llm_sentence(작업 C-3c): 추출 문장의 본문과 저장 벡터(임베딩 없음, requireSameType:true). 엣지·hide·표지는 그
 *          추출 문장에 붙는다. 자기 계보에 원본 계보 전체(형제 문장 포함)를 더해 후보에서 뺀다(conflictExclusionLineageSync).
 *     문장마다 findConflictPairCandidates 를 하한(simLow)만 두고 상한 없이 부르고(0.85 이상의 값 바꿈 모순도 판정에
 *     보낸다), (가)(나)는 원본 계보 전체를 후보에서 뺀다. 문장–후보 쌍을 모두 남기고(상대마다 문장별 가장 높은 비교 한 줄), 옛 문장의
 *     "충돌 아님" 기록이 가리는 후보(conflict-scan-dismissals.ts)와 두 쪽 주장이 같은 쌍(같은 claimHash)을 뺀 뒤 돌림
 *     순서(orderConflictJudgePairs)로 줄 세운다.
 *   judge(LLM 만, 쓰기 잠금 밖, DB 에는 결과 기록 표만) — 돌림 순서대로 판정한다. 결과 기록(conflict_judgments)에 있으면
 *     부르지 않고, 판정이 끝날 때마다 바로 쓴다. 한 상대에서 모순이 나오면 그 상대의 나머지는 보지 않는다. 원본 한 번에
 *     실제 호출 CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN 번, 그리고 대기열·주기 공용 예산(ConflictJudgeBudget)까지 쓰고 남은 쌍은
 *     pendingPairs 로 센다. AI 기록 판정이 꺼져 있으면(16.10.6) AI 기록이 낀 쌍은 보내지 않고 aiBlockedPairs 로 센다.
 *     판정기가 없으면 ConflictJudgeUnavailableError.
 *   write(쓰기 잠금 안) — 판정이 모순이라 한 쌍만 writePairEdges 로 엣지를 쓰고(원본 revision·본문 대조는 여기서 한 번,
 *     어긋나면 stale), 같은 잠금 안에서 원본 metadata 에 conflictScan 표지(complete·partial·ai_blocked)를 읽고-합쳐-쓴다.
 *     표지는 writePairEdges 가 돌려준 revisionAfter 와 대조한다. 표지를 쓰지 못하면 오류로 던진다 — 호출부가 실패로
 *     기록한다(16.8.4). 모순이 0 이어도 표지를 쓴다. 표지는 sharedMemory.revision·updated_at 을 바꾸지 않는다.
 *
 * 엣지는 검사받은 원본 → 후보, weight = 그 쌍의 코사인, provenance 'system'. 처리 방식(flag/hide)은 ConflictChecker
 * 설정 그대로다.
 */

import type { SqliteMemoryStore } from "../db/store.ts";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import { rowToNode } from "../db/store-internal/helpers.ts";
import type { Embedder } from "../embedding/types.ts";
import type { ConflictJudgeAiRecordsMode } from "../settings/memory-settings-slots.ts";
import { claimHash, claimSentences } from "./claim-text.ts";
import {
  conflictExclusionLineageSync,
  findConflictPairCandidates,
  type ConflictCandidateHit,
  type ConflictChecker,
} from "./conflict-checker.ts";
import {
  CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN,
  ConflictJudgeUnavailableError,
  conflictJudgeAiRecordsState,
  conflictJudgmentPairKey,
  dropSameClaimPairs,
  orderConflictJudgePairs,
  readConflictJudgment,
  writeConflictJudgment,
  type ConflictJudgeAvailability,
  type ConflictJudgeBudget,
  type ConflictPairJudge,
  type ConflictScanPair,
  type JudgedConflictPair,
} from "./conflict-judge.ts";
import { aiAuthoredNodeIds, createCandidateSentenceVectorSource, type CandidateSentenceVectorSource } from "./conflict-sentence-vectors.ts";
import { lineageDismissedCounterparts } from "./conflict-scan-dismissals.ts";
import {
  CONFLICT_SCAN_METADATA_KEY,
  buildConflictScanMark,
  conflictScanTargetVerdictInDb,
  readConflictScanMark,
  type ConflictScanSkipReason,
  type ConflictScanTargetKind,
} from "./conflict-scan-targets.ts";
import { originWholeLineageSync } from "./extractor-internal/origin-lineage.ts";
import { readSharedMemory } from "./shared-memory-contract.ts";
import { withMemoryMutationLock } from "./shared-memory-mutation-lock.ts";
import { getMemoryVisibilitySnapshot } from "./shared-memory-read.ts";

export interface SentenceConflictScanDeps {
  store: SqliteMemoryStore;
  /** 엣지 쓰기(writePairEdges)와 처리 방식(flag/hide). 후보 고르기는 이 검사기의 띠를 쓰지 않는다(상한 없음). */
  checker: ConflictChecker;
  embedder: Embedder;
  aiRecordsDecompose: () => boolean;
  /** 판정기(필수). judge 가 null 이면 판정을 부를 때 ConflictJudgeUnavailableError. */
  judge: ConflictJudgeAvailability;
  /** 1차 거름 하한 — search.conflictCheckMin 을 푼 값(factory conflictLow 연동). 상한은 두지 않는다. */
  simLow: number;
  /** 설정 llm.extractor.conflictJudgeAiRecords 의 지금 값(판정 때마다 읽는다, 16.10.6). */
  conflictJudgeAiRecords: () => ConflictJudgeAiRecordsMode;
  /** 대기열·주기 검사가 함께 쓰는 판정 예산(16.10.5). */
  budget: ConflictJudgeBudget;
  /** 주지 않으면 이 호출 동안 쓸 공급자를 만든다. 주기 검사는 한 주기 동안 하나를 같이 쓴다. */
  candidateSentences?: CandidateSentenceVectorSource;
}

export interface OriginSentenceConflictPlan {
  originNodeId: number;
  /** null 이면 대상 아님(pairs 빈 배열, 쓰기 때 표지도 쓰지 않는다). */
  target: ConflictScanTargetKind | null;
  skippedReason: ConflictScanSkipReason | null;
  expected: { revision: number; content: string; claimHash: string };
  /** 새 쪽 문장 수. */
  sentences: number;
  /** 판정 전 1차 거름 쌍 — 상한 없음, 같은 claimHash 제외, 돌림 순서(판정 순서). */
  pairs: ConflictScanPair[];
}

export interface JudgedOriginSentenceConflictPlan extends OriginSentenceConflictPlan {
  /** 이번에 LLM 을 불러 판정을 끝낸 쌍 수. */
  judged: number;
  /** 결과 기록에서 찾아 부르지 않은 쌍 수. */
  cachedPairs: number;
  /** 실제 LLM 호출 수(두 순서·다시 묻기 포함). */
  calls: number;
  /** 판정이 모순이라 한 쌍 — 상대마다 하나. */
  contradictions: JudgedConflictPair[];
  judgeModel: string;
  /** 원본 상한·판정 예산으로 아직 판정하지 않은 쌍 수(모순이 나온 상대의 쌍은 세지 않는다). */
  pendingPairs: number;
  /** AI 기록 판정 꺼짐으로 보내지 않은 쌍 수. */
  aiBlockedPairs: number;
  /** 이 원본을 판정하는 동안 공용 예산이 다 됐는가. */
  budgetExhausted: boolean;
}

export interface SentenceConflictScanResult {
  originNodeId: number;
  target: ConflictScanTargetKind | null;
  created: ConflictCandidateHit[];
  marked: boolean;
  stale: boolean;
  judged: number;
  cachedPairs: number;
  calls: number;
  pendingPairs: number;
  aiBlockedPairs: number;
  budgetExhausted: boolean;
}

/** (나) 대상의 저장 벡터가 없다 — 벡터 색인이 원본과 어긋났다. 이 기록 하나의 실패로 센다. */
export class ConflictScanVectorMissingError extends Error {
  constructor(nodeId: number) {
    super(`memory ${nodeId} 의 vec_nodes 줄이 없어 충돌 검사를 할 수 없습니다`);
    this.name = "ConflictScanVectorMissingError";
  }
}

/** 문장 임베딩 수가 문장 수와 다르다. */
export class ConflictScanEmbeddingCountError extends Error {
  constructor(nodeId: number, sentences: number, vectors: number) {
    super(`memory ${nodeId} 문장 임베딩 수가 맞지 않습니다: 문장 ${sentences}개, 벡터 ${vectors}개`);
    this.name = "ConflictScanEmbeddingCountError";
  }
}

/** 엣지는 썼는데 표지를 쓰지 못했다 — 실패로 기록해 같은 기록을 실패 기록 없이 되풀이 검사하지 않게 한다(16.8.4). */
export class ConflictScanMarkWriteError extends Error {
  constructor(nodeId: number, detail: string) {
    super(`memory ${nodeId} 에 충돌 검사 표지를 쓰지 못했습니다: ${detail}`);
    this.name = "ConflictScanMarkWriteError";
  }
}

function skippedPlan(
  originNodeId: number,
  reason: ConflictScanSkipReason,
  expected: OriginSentenceConflictPlan["expected"],
): OriginSentenceConflictPlan {
  return { originNodeId, target: null, skippedReason: reason, expected, sentences: 0, pairs: [] };
}

/** 판정기가 없으면 사유로 멈춘다. */
function requireJudge(deps: SentenceConflictScanDeps): { judge: ConflictPairJudge; model: string } {
  const { judge, model, reason } = deps.judge;
  if (judge === null || model === null) throw new ConflictJudgeUnavailableError(reason ?? "판정기가 없습니다");
  return { judge, model };
}

/** 새 쪽 글과 벡터 — (가) 문장 전부를 한 번에 임베딩, (나) 원본 저장 벡터. */
async function newSideTexts(
  deps: SentenceConflictScanDeps,
  originNodeId: number,
  content: string,
  target: ConflictScanTargetKind,
): Promise<Array<{ text: string; vector: Float32Array }>> {
  if (target === "single_claim" || target === "llm_sentence") {
    const vector = await deps.store.getVectorById(originNodeId);
    if (vector === null) throw new ConflictScanVectorMissingError(originNodeId);
    return [{ text: content, vector }];
  }
  const sentences = claimSentences(content);
  if (sentences.length === 0) return [];
  const vectors = await deps.embedder.embedBatch(sentences);
  if (vectors.length !== sentences.length) {
    throw new ConflictScanEmbeddingCountError(originNodeId, sentences.length, vectors.length);
  }
  return sentences.map((text, index) => ({ text, vector: vectors[index]! }));
}

/** 원본 하나의 1차 거름 쌍 계획 — 읽기만 한다(쓰기 잠금 밖). */
export async function selectOriginSentenceConflicts(
  deps: SentenceConflictScanDeps,
  originNodeId: number,
): Promise<OriginSentenceConflictPlan> {
  const db = deps.store.db;
  const node = await deps.store.getNode(originNodeId);
  if (node === null) return skippedPlan(originNodeId, "not_found", { revision: 0, content: "", claimHash: "" });
  const expected = { revision: readSharedMemory(node.metadata).revision, content: node.content, claimHash: claimHash(node.content) };
  const verdict = conflictScanTargetVerdictInDb(db, node, {
    aiAuthored: aiAuthoredNodeIds(db, [originNodeId]).has(originNodeId),
    aiRecordsDecompose: deps.aiRecordsDecompose(),
    visible: getMemoryVisibilitySnapshot(db).isAllowed(originNodeId),
  });
  if (verdict.kind === null) return skippedPlan(originNodeId, verdict.reason, expected);
  const target = verdict.kind;
  // 표지 모양이 어긋났으면 이 원본 하나의 실패로 멈춘다(ConflictScanMarkFormatError) — 대상 목록은 그런 원본도 넣어 주므로
  // 회차 전체가 멈추지 않고, 이 오류가 백필 실패 기록 표에 남아 대시보드에 보인다.
  readConflictScanMark(node);

  const texts = await newSideTexts(deps, originNodeId, node.content, target);
  const candidateSentences = deps.candidateSentences
    ?? createCandidateSentenceVectorSource({ db, embedder: deps.embedder, aiRecordsDecompose: deps.aiRecordsDecompose });
  // 원본은 자기 계보 전체, 추출 문장은 자기 계보에 원본 계보 전체(형제 문장 포함)를 더해 뺀다(3.3, 판정 R17).
  const excludeNodeIds = target === "llm_sentence"
    ? [...conflictExclusionLineageSync(db, originNodeId, true)]
    : [...originWholeLineageSync(db, originNodeId)];
  // 하한만 둔다 — 하한 이상이면 유사도가 아무리 높아도 판정에 보낸다(16.9.2).
  const band = { simLow: deps.simLow };
  const found: ConflictScanPair[] = [];
  for (const { text, vector } of texts) {
    const pairs = await findConflictPairCandidates(deps.store, {
      newNodeId: originNodeId,
      content: text,
      vector,
      memoryType: node.memoryType,
      projectId: node.projectId,
      excludeNodeIds,
      requireSameType: target !== "ai_sentences",
      candidateSentences,
    }, band, { aiRecordsDecompose: deps.aiRecordsDecompose });
    for (const pair of pairs) found.push({ ...pair, newText: text });
  }
  const dismissed = lineageDismissedCounterparts(db, originNodeId, [...new Set(found.map((pair) => pair.node.id))]);
  const kept = dropSameClaimPairs(found.filter((pair) => !dismissed.has(pair.node.id)));
  return { originNodeId, target, skippedReason: null, expected, sentences: texts.length, pairs: orderConflictJudgePairs(kept) };
}

/**
 * 1차 거름 쌍을 판정한다 — LLM 과 결과 기록 표만 쓰고 노드·엣지에는 쓰지 않는다(쓰기 잠금 밖). 판정기가 없으면
 * ConflictJudgeUnavailableError. 판정 실패(깨짐·잘림·LLM 오류)는 그대로 던진다 — 끝난 쌍은 이미 결과 기록에 있다.
 */
export async function judgeOriginSentenceConflicts(
  deps: SentenceConflictScanDeps,
  plan: OriginSentenceConflictPlan,
): Promise<JudgedOriginSentenceConflictPlan> {
  const { judge, model } = requireJudge(deps);
  const db = deps.store.db;
  const judged: JudgedOriginSentenceConflictPlan = {
    ...plan, judged: 0, cachedPairs: 0, calls: 0, contradictions: [], judgeModel: model,
    pendingPairs: 0, aiBlockedPairs: 0, budgetExhausted: false,
  };
  if (plan.target === null || plan.pairs.length === 0) return judged;

  const aiState = conflictJudgeAiRecordsState(deps.conflictJudgeAiRecords(), deps.judge.provider, deps.aiRecordsDecompose());
  const aiIds = aiState.on ? new Set<number>() : aiAuthoredNodeIds(db, [plan.originNodeId, ...new Set(plan.pairs.map((p) => p.node.id))]);
  const originAi = aiIds.has(plan.originNodeId);
  const resolved = new Set<number>();
  const left: ConflictScanPair[] = [];
  const allowCall = () => {
    if (judged.calls >= CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN) return false;
    if (!deps.budget.tryTake()) {
      judged.budgetExhausted = true;
      return false;
    }
    judged.calls += 1;
    return true;
  };

  for (const pair of plan.pairs) {
    const counterpart = pair.node.id;
    if (resolved.has(counterpart)) continue;
    if (originAi || aiIds.has(counterpart)) {
      judged.aiBlockedPairs += 1;
      continue;
    }
    const pairKey = conflictJudgmentPairKey(pair.newText, pair.matchedText);
    let verdict = readConflictJudgment(db, pairKey, model);
    if (verdict !== null) {
      judged.cachedPairs += 1;
    } else {
      const outcome = await judge({ newText: pair.newText, otherText: pair.matchedText }, allowCall);
      if (outcome.kind === "unjudged") {
        left.push(pair);
        continue;
      }
      verdict = outcome.verdict;
      judged.judged += 1;
      writeConflictJudgment(db, pairKey, model, verdict);
    }
    if (verdict === "contradiction") {
      resolved.add(counterpart);
      judged.contradictions.push({ ...pair, verdict, judgeModel: model });
    }
  }
  judged.pendingPairs = left.filter((pair) => !resolved.has(pair.node.id)).length;
  return judged;
}

/**
 * 표지를 읽고-합쳐-쓴다(쓰기 잠금 안). 원본의 지금 revision 이 writePairEdges 의 revisionAfter 와 같고 본문이 계획과
 * 같을 때만 쓴다 — 아니면 ConflictScanMarkWriteError. 표지의 contentHash 는 그 순간 노드의 content_hash 열 값이다.
 */
function writeMark(
  deps: SentenceConflictScanDeps,
  plan: JudgedOriginSentenceConflictPlan,
  revisionAfter: number,
): void {
  const db = deps.store.db;
  db.transaction(() => {
    const row = db.query("SELECT * FROM knowledge_nodes WHERE id = ?").get(plan.originNodeId) as
      | (KnowledgeNodeRow & { content_hash: string | null })
      | null;
    if (row === null) throw new ConflictScanMarkWriteError(plan.originNodeId, "엣지를 쓴 뒤 원본이 사라졌습니다");
    const current = rowToNode(row);
    const revision = readSharedMemory(current.metadata).revision;
    if (revision !== revisionAfter || current.content !== plan.expected.content) {
      throw new ConflictScanMarkWriteError(
        plan.originNodeId,
        `엣지를 쓴 뒤 원본이 바뀌었습니다(revision ${revisionAfter} 예상, 지금 ${revision}${current.content !== plan.expected.content ? ", 본문 다름" : ""})`,
      );
    }
    const mark = buildConflictScanMark({
      claimHash: plan.expected.claimHash,
      contentHash: row.content_hash,
      judgeModel: plan.judgeModel,
      pendingPairs: plan.pendingPairs,
      aiBlockedPairs: plan.aiBlockedPairs,
    });
    db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...current.metadata, [CONFLICT_SCAN_METADATA_KEY]: mark }), plan.originNodeId);
  })();
}

/** 판정 결과대로 모순 쌍의 엣지와 표지를 쓴다. */
export async function writeOriginSentenceConflicts(
  deps: SentenceConflictScanDeps,
  plan: JudgedOriginSentenceConflictPlan,
): Promise<SentenceConflictScanResult> {
  const base = {
    originNodeId: plan.originNodeId, target: plan.target, judged: plan.judged, cachedPairs: plan.cachedPairs,
    calls: plan.calls, pendingPairs: plan.pendingPairs, aiBlockedPairs: plan.aiBlockedPairs, budgetExhausted: plan.budgetExhausted,
  };
  if (plan.target === null) return { ...base, created: [], marked: false, stale: false };
  return withMemoryMutationLock(deps.store, async () => {
    // 고르기와 쓰기 사이에 "충돌 아님"이 기록됐을 수 있다 — 계보 너머 기록을 쓰기 직전에 다시 본다(16.8.5).
    const dismissed = lineageDismissedCounterparts(deps.store.db, plan.originNodeId, plan.contradictions.map((pair) => pair.node.id));
    const kept = plan.contradictions.filter((pair) => !dismissed.has(pair.node.id));
    const written = await deps.checker.writePairEdges(
      plan.originNodeId,
      { revision: plan.expected.revision, content: plan.expected.content },
      kept,
    );
    if (written.stale) return { ...base, created: [], marked: false, stale: true };
    writeMark(deps, plan, written.revisionAfter);
    return { ...base, created: written.hits, marked: true, stale: false };
  });
}

/** select → judge → write. 저장 직후 대기열과 주기 검사가 부른다. 판정기가 없으면 임베딩 전에 멈춘다. */
export async function scanOriginSentenceConflicts(
  deps: SentenceConflictScanDeps,
  originNodeId: number,
): Promise<SentenceConflictScanResult> {
  requireJudge(deps);
  const plan = await selectOriginSentenceConflicts(deps, originNodeId);
  return writeOriginSentenceConflicts(deps, await judgeOriginSentenceConflicts(deps, plan));
}
