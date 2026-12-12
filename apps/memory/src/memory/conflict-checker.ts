/**
 * Conflict detection for memory nodes.
 *
 * Similarity identifies candidates, not truth. A new ambiguous assertion is
 * linked with contradicts; prior assertions are retained. 처리 방식(설정 search.conflictMode)이
 * "flag"(기본)면 엣지만 남기고 새 기억은 active 로 둔다. "hide" 면 새 기억을 disputed 로 바꾼다.
 * Authoritative replacement is only performed by explicit shared-memory mutations.
 *
 * 판정은 셋으로 나뉜다(단계 C 16.7.3·16.9·16.10, 판정 R79·R80): 쓰지 않는 후보 고르기(findConflictPairCandidates·
 * findPairs) → LLM 판정(conflict-judge.ts) → 엣지 쓰기(writePairEdges). 임베딩 유사도는 1차 거름일 뿐이라 하한(simLow)만
 * 보고 상한은 두지 않는다. 엣지 쓰기는 판정이 "모순"이라 한 쌍(JudgedConflictPair)만 받는다 — 판정을 건너뛴 길이 형
 * 검사에서 걸린다. 문장 단위 충돌 판정의 길은 저장 뒤 대기열(conflict-scan-queue.ts) 하나뿐이고(16.10.3), 추출 길과
 * 편집 재검사(recheckAfterEdit)는 엣지를 쓰지 않고 그 대기열에 노드를 넣기만 한다(작업 C-3c). 같은 원문의 형제 문장과
 * 문장↔자기 원문은 비교하지 않고(호출자가 계보 전체를 제외로 넘긴다), "충돌 아님"으로 기록된 쌍(conflict-dismissal.ts)과
 * 질문·아이디어로 저장된 글은 후보가 아니다.
 *
 * Port of backend/app/services/memory/conflict_checker.py. Embeddings are
 * now sourced from vec_nodes via the store rather than carried inline on
 * MemoryNode rows.
 *
 * 비교 대상은 같은 "주장의 주체"(conflictSubjectKey)·프로젝트·기억 종류다. 작성 AI(author)는
 * 주체가 아니다 — MCP 저장의 author 는 토큰 adapterId 라 AI 마다 달라, 같은 사용자에 대한
 * Claude 의 기록과 Codex 의 기록이 서로 비교되지 않던 문제(SL-4)를 막는다.
 *
 * 처리 방식 hide 의 숨김은 새 쪽과 상대의 author 가 둘 다 비어 있지 않고 같을 때만 한다(16.10.7) — 다른 작성자의 글이
 * 소유자 기억을 숨기지 못하게. 다르거나 한쪽이 비면 flag 처럼 엣지만 남긴다.
 */

import type { Database } from "bun:sqlite";
import type { ConflictScanEnqueueResult, ConflictScanQueue } from "./conflict-scan-queue.ts";
import type { JudgedConflictPair } from "./conflict-judge.ts";
import { CONFLICT_MODES, type ConflictMode } from "../settings/memory-settings-types.ts";
import { cosineSimilarity } from "../embedding/vector-utils.ts";
import type { EdgeRelation, MemoryNode, MemoryType } from "./types.ts";
import type { SqliteMemoryStore } from "../db/store.ts";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import { nowKst, rowToNode } from "../db/store-internal/helpers.ts";
import { readSharedMemory, isCurrentMemory, REGEX_EDGE_PROVENANCE } from "./shared-memory-contract.ts";
import { withMemoryMutationLock } from "./shared-memory-mutation-lock.ts";
import { readMemoryVisibility } from "./shared-memory-read.ts";
import type { MemoryVisibilityCheck } from "./extraction-visibility.ts";
import { normalizeProjectId } from "./project-scope.ts";
import { contentHash } from "./content-hash.ts";
import { originAndAncestorsSync, originWholeLineageSync } from "./extractor-internal/origin-lineage.ts";
import { isSingleClaimText } from "./claim-text.ts";
import { isDismissedPair } from "./conflict-dismissal.ts";
import { aiAuthoredNodeIds, type CandidateSentenceVectorSource } from "./conflict-sentence-vectors.ts";
import { derivedKindOf, originNodeSql } from "./derived-node.ts";
import { readInputKind, type InputKind } from "./input-kind.ts";

/**
 * 충돌 후보로 쓸 FTS 상위 건수의 상한(설계 17.5, D19). 같은 계보(excludeNodeIds)와 새 노드 자신을 거른 뒤
 * 앞에서 이만큼만 후보로 쓴다. FTS 에 맡기는 창은 이 값에 제외 수를 더해 넓힌다(check) — 제외 대상이 상위를
 * 채워도 거른 뒤 이 건수가 남도록.
 */
export const CONFLICT_FTS_CANDIDATE_LIMIT = 10;

/** Memory types the conflict checker considers. Others are skipped. */
const CONFLICT_ELIGIBLE_TYPES: ReadonlySet<string> = new Set<MemoryType>([
  "fact",
  "preference",
]);

/**
 * 고유사도 쌍의 처리 경로 — 추출 중복 흡수(MemoryExtractor.findDedupTarget)가 쓰는 작성 AI 판정의 단일 출처.
 *
 * - "duplicate": 새 기억에 작성 AI 가 없거나 기존 기억과 같은 작성 AI — 같은 AI 가 같은 말을
 *   다시 남긴 것으로 보고 중복 흡수에 맡긴다.
 * - "conflict": 작성 AI 가 다름 — 흡수하지 않는다(남의 기록으로 흡수하면 새 AI 의 주장이 사라진다). 흡수되지 않은
 *   쌍은 저장 뒤 충돌 판정(상한 없는 1차 거름 + LLM 판정)이 본다.
 *
 * 유사도 임계(duplicateSim)는 호출처가 가진다. 이 함수는 "누구의 몫인가"만 정한다.
 */
export type HighSimilarityRoute = "duplicate" | "conflict";

export function highSimilarityRoute(
  newAuthor: string,
  existingAuthor: string,
): HighSimilarityRoute {
  return newAuthor === "" || newAuthor === existingAuthor ? "duplicate" : "conflict";
}

/**
 * Pure: 같은 주체·프로젝트·기억 종류로 이미 걸러진 한 쌍이 1차 거름을 지나 판정에 갈 쌍인가(16.9.2).
 *
 * - 유사도 simLow 미만: 무관한 글 — 아니다.
 * - simLow 이상: 상한 없이 판정에 보낸다(0.85 이상의 값만 바뀐 모순도 판정을 거친다). 작성 AI 는 보지 않는다.
 * - 정규화(contentHash — NFC + 앞뒤 trim, 정확-중복 흡수 키와 같은 규칙) 후 같은 본문은 같은 주장이라 쌍이 아니다.
 */
export function isConflictPair(pair: {
  similarity: number;
  simLow: number;
  newContent: string;
  existingContent: string;
}): boolean {
  if (pair.similarity < pair.simLow) return false;
  return contentHash(pair.newContent) !== contentHash(pair.existingContent);
}

/** 소유자 본인에 대한 기억의 충돌 주체 키 — metadata.user_id 가 없는 기억. */
export const OWNER_CONFLICT_SUBJECT = "owner";

/**
 * Pure: 이 기억이 누구에 대한 주장인가(충돌 비교 단위).
 *
 * - metadata.user_id 가 있으면 `user:<id>` — Discord 봇처럼 다른 사람의 발언을 중계한 기억.
 *   서로 다른 사람의 선호·사실은 충돌 후보가 아니다.
 * - 없으면(빈 문자열 포함) OWNER_CONFLICT_SUBJECT — AI·Pet·대시보드가 기록한 사용자 본인의 기억.
 *   어느 AI 가 기록했든(author) 같은 주체로 비교한다.
 *
 * 문자열 user_id 는 앞뒤 공백을 뺀다. 문자열이 아닌 값(숫자 ID 등)도 누군가를 가리키는 값이라
 * 소유자와 섞지 않고 그 값(JSON)을 주체로 쓴다 — 다른 사람의 주장이 소유자 기억과 비교돼
 * disputed 가 되는 일을 막는다.
 *
 * 알려진 한계: 소유자가 Discord 에 직접 쓴 글은 user_id 가 소유자 Discord ID 라 `owner` 기억과
 * 비교되지 않는다 — 코어는 소유자의 Discord ID 를 모른다(봇 설정 ownerUserId 에만 있다).
 */
export function conflictSubjectKey(node: { metadata: Record<string, unknown> }): string {
  const userId = node.metadata.user_id;
  const id = userId === undefined || userId === null ? ""
    : typeof userId === "string" ? userId.trim() : JSON.stringify(userId);
  return id === "" ? OWNER_CONFLICT_SUBJECT : `user:${id}`;
}

/**
 * 충돌 비교에서 빼는 저장 종류(단계 C 3.3, 판정 R16) — 질문·아이디어는 사실 주장이 아니다. 새 쪽 문
 * (shouldCheckConflict)과 후보 거르기가 이 판정 하나를 함께 쓴다.
 */
const CONFLICT_EXEMPT_INPUT_KINDS: ReadonlySet<InputKind> = new Set(["question", "idea"]);

function isConflictExemptInputKind(inputKind: InputKind | null): boolean {
  return inputKind !== null && CONFLICT_EXEMPT_INPUT_KINDS.has(inputKind);
}

/**
 * Pure: 이 기억을 새 쪽으로 충돌 검사할 것인가 — 종류가 fact·preference 이고 저장 종류가 질문·아이디어가
 * 아닐 때. 작성자 조건은 없다(단계 C 3.4 — SL-4 뒤 작성자는 비교 단위가 아니다).
 */
export function shouldCheckConflict(memoryType: string, inputKind: InputKind | null): boolean {
  return CONFLICT_ELIGIBLE_TYPES.has(memoryType) && !isConflictExemptInputKind(inputKind);
}

/**
 * Pure: 원본 글 전체를 비교의 새 쪽으로 써도 되는가(단계 C 16.1, 판정 R21). 1차 거름 하한은 한 문장
 * 주장끼리 맞춘 값이라, 여러 문장 글 전체의 유사도는 "주제가 비슷하다"는 뜻일 뿐이다. 선호이거나 태그를 뗀
 * 본문이 한 문장일 때만 참. 파생물(추출 문장 등)을 새 쪽으로 쓰는 검사와 후보(옛 쪽)에는 쓰지 않는다.
 */
export function isOriginConflictCheckable(memoryType: string, content: string): boolean {
  return memoryType === "preference" || isSingleClaimText(content);
}

/** 운영 조립에서 재분해 설정 읽기 함수를 빠뜨렸다 — "꺼짐"으로 짐작하지 않고 멈춘다(단계 C 16.8.1). */
export class ConflictCheckerAiRecordsDecomposeMissingError extends Error {
  constructor() {
    super(
      "ConflictCheckerOptions.aiRecordsDecompose 가 없습니다 — 설정 extractor.aiRecords.decompose 를 모르면 " +
        "AI 기록 원본 후보를 어떻게 거를지 정할 수 없습니다(ConflictChecker 생성 인자에 넘기세요)",
    );
    this.name = "ConflictCheckerAiRecordsDecomposeMissingError";
  }
}

/** allowedIds 가 undefined 면 모든 행이 허용이다(readMemoryVisibility 계약). */
function visibleIn(allowedIds: ReadonlySet<number> | undefined): (id: number) => boolean {
  return allowedIds === undefined ? () => true : (id) => allowedIds.has(id);
}

/** 새로 만든 contradicts 엣지의 상대 — 유사도는 엣지의 weight 다. */
export interface ConflictCandidateHit {
  nodeId: number;
  similarity: number;
}

/** 충돌 쌍으로 판정된 후보(쓰지 않은 상태). */
export interface ConflictPairCandidate {
  /** 후보(옛 쪽). 문장 펼침으로 견줬어도 엣지는 이 노드에 붙는다. */
  node: MemoryNode;
  /** 띠에 든 비교 가운데 가장 높은 값 = 엣지 weight. */
  similarity: number;
  /** 띠에 든 가장 높은 비교의 후보 쪽 글(문장 또는 원본 본문). 시험·보고용. */
  matchedText: string;
}

export interface FindConflictPairArgs {
  /** 새 쪽 기억(검사받는 노드). 문장 검사면 원본 id. */
  newNodeId: number;
  /** 새 쪽 글 — FTS 질의와 isConflictPair 의 본문 비교에 쓴다(문장 검사면 그 문장). */
  content: string;
  /** content 의 벡터. */
  vector: Float32Array;
  /** 새 쪽 종류 — requireSameType 이 참일 때 후보 거르기에 쓴다. AI 기록 원본 후보는 종류를 보지 않는다(16.8.1). */
  memoryType: string;
  projectId?: string | null;
  /**
   * 후보에서 뺄 노드 id — 호출자가 "충돌 후보가 될 수 없다"고 정한 상대(같은 글의 계보, 이미 확정된 대체 상대).
   * 미전달 = 제외 없음.
   */
  excludeNodeIds?: readonly number[];
  /**
   * 후보의 기본 조회 허용 판정을 호출자가 넘길 때 쓴다(SL-8 의 보기 계약). 운영 경로(저장 뒤 대기열)는 넘기지 않아
   * 현재 스냅샷으로 판정한다(작업 C-3c 로 추출 저장이 이 칸을 쓰지 않게 됐다).
   */
  visibility?: MemoryVisibilityCheck;
  /** 기본 참. 거짓이면 후보 종류는 CONFLICT_ELIGIBLE_TYPES(fact·preference) 안이기만 하면 된다. */
  requireSameType?: boolean;
  /** 주면 여러 문장 AI 원본 후보를 문장으로 펼쳐 견준다(16.7.3). */
  candidateSentences?: CandidateSentenceVectorSource;
}

/** 후보 고르기의 정책 — 1차 거름 하한(상한 없음)과 재분해 설정 읽기. */
interface PairPolicy {
  simLow: number;
  aiRecordsDecompose: (() => boolean) | undefined;
}

/** 시험용 읽기 계수기(ConflictChecker.readCounts). 자유 함수 호출은 세지 않는다. */
interface ReadCounter {
  vectorReads: number;
  edgeReads: number;
}

/** 추출 자식 -> 원문으로 가는 엣지의 관계. */
const ORIGIN_EDGE_RELATION: EdgeRelation = "merged_into";

/**
 * WP-B1-20T T6(설계 5.11, D13) — 충돌 쌍으로 판정된 후보들 사이에서 가려질 원문의 id.
 *
 * 자식 C 와 그 원문 O 가 둘 다 쌍일 때만 O 를 뺀다. C 가 O 본문에서 뽑힌 더 구체적인 현재 주장이라,
 * 새 기억 N 이 O 와 C 둘 다에 contradicts 로 이어져 C 만 supersede 해도 N-O 가 해소되지 않은 채 남는
 * 사례(B1-10S 선택 (i))를 막는다. O 만 쌍이면(C 는 다른 주장) 뺄 이유가 없다 — 실제 충돌이라 잇는다.
 * 엣지 provenance 가 regex 인 쌍(원자 -> 원문)은 보지 않는다: 원자와 원문이 둘 다 쌍이면 둘 다 잇는다.
 * 자기 자신으로 가는 엣지는 원문 관계가 아니라 건너뛴다.
 *
 * 일괄 질의 1회. 쌍이 둘 미만이면 비교할 쌍이 없어 질의하지 않는다.
 */
function withoutHiddenOrigins<P extends ConflictPairCandidate>(
  db: Database,
  pairs: readonly P[],
  counter: ReadCounter | null,
): P[] {
  if (pairs.length < 2) return [...pairs];
  if (counter) counter.edgeReads += 1;
  const pairIds = pairs.map((p) => p.node.id);
  const placeholders = pairIds.map(() => "?").join(", ");
  const rows = db
    // dynamic SQL: placeholder count varies, keep prepare()
    .prepare(
      `SELECT DISTINCT target_id FROM knowledge_edges
       WHERE relation = ? AND provenance <> ? AND source_id <> target_id
         AND source_id IN (${placeholders}) AND target_id IN (${placeholders})`,
    )
    .all(ORIGIN_EDGE_RELATION, REGEX_EDGE_PROVENANCE, ...pairIds, ...pairIds) as Array<{ target_id: number }>;
  if (rows.length === 0) return [...pairs];
  const originIds = new Set(rows.map((row) => row.target_id));
  return pairs.filter((p) => !originIds.has(p.node.id));
}

/** 새 쪽 기억 — 검사 대상이 아니면(없음·현재 기억 아님) null. */
async function readInputNode(store: SqliteMemoryStore, newNodeId: number): Promise<MemoryNode | null> {
  const node = await store.getNode(newNodeId);
  if (!node) return null;
  const status = readSharedMemory(node.metadata).status;
  return status === "active" || status === "disputed" ? node : null;
}

/**
 * 충돌 후보에서 뺄 계보 — 노드 자신의 계보 전체(조상·자손)에, 파생물이면 조상 가운데 원본인 것마다 그 원본의 계보
 * 전체(형제 문장 포함)를 더한다(단계 C 3.3, 판정 R17). 저장 뒤 검사가 추출 문장(llm_sentence)을 새 쪽으로 볼 때 쓴다 —
 * 같은 원문의 형제 문장·자기 원문과 비교하지 않게.
 */
export function conflictExclusionLineageSync(db: Database, nodeId: number, derived: boolean): Set<number> {
  const ids = new Set(originWholeLineageSync(db, nodeId));
  if (!derived) return ids;
  const ancestors = [...originAndAncestorsSync(db, nodeId)].filter((id) => id !== nodeId);
  if (ancestors.length === 0) return ids;
  const origins = db
    // dynamic SQL: placeholder count varies, keep prepare()
    .prepare(`SELECT kn.id AS id FROM knowledge_nodes kn
      WHERE kn.id IN (${ancestors.map(() => "?").join(", ")}) AND ${originNodeSql("kn")}`)
    .all(...ancestors) as Array<{ id: number }>;
  for (const origin of origins) {
    for (const id of originWholeLineageSync(db, origin.id)) ids.add(id);
  }
  return ids;
}

/**
 * 후보 고르기 본체 — DB 에 쓰지 않는다.
 *
 * FTS 창 = 후보 상한 + 제외 수(설계 17.5). 제외(계보·새 노드 자신)를 거른 뒤 앞에서 상한 건만 후보로 쓰고,
 * 같은 주체 키·같은 프로젝트·종류 규칙·기본 조회 허용·현재 기억·원문 보존 아님·질문/아이디어 아님·
 * "충돌 아님" 아님으로 거른다. 벡터를 한 번에 읽어 isConflictPair(하한만)로 쌍을 가르고(펼침이 있으면 문장마다
 * 견준다), 쌍들 사이에서 원문 가리기 규칙을 적용한다.
 */
async function selectConflictPairs(
  store: SqliteMemoryStore,
  inputNode: MemoryNode,
  args: FindConflictPairArgs,
  policy: PairPolicy,
  counter: ReadCounter | null,
): Promise<ConflictPairCandidate[]> {
  const projectId = normalizeProjectId(args.projectId);
  const excluded = new Set(args.excludeNodeIds ?? []);
  const excludedCount = excluded.size + (excluded.has(args.newNodeId) ? 0 : 1);
  const ftsResults = await store.ftsSearch(args.content, CONFLICT_FTS_CANDIDATE_LIMIT + excludedCount);
  const candidateIds = ftsResults
    .map(([nid]) => nid)
    .filter((nid) => nid !== args.newNodeId && !excluded.has(nid))
    .slice(0, CONFLICT_FTS_CANDIDATE_LIMIT);
  if (candidateIds.length === 0) return [];

  const candidates = await store.getNodesByIds(candidateIds);
  const subject = conflictSubjectKey(inputNode);
  const isVisible = args.visibility !== undefined
    ? (id: number) => args.visibility!.isAllowed(id)
    : visibleIn(readMemoryVisibility(store).allowedIds);
  const scoped = candidates.filter(
    (c) =>
      conflictSubjectKey(c) === subject &&
      c.projectId === projectId &&
      isVisible(c.id) &&
      isCurrentMemory(c.metadata) &&
      // 원문 보존 노드(preservedRaw=true)는 자식이 그 원문에서 분해돼 나왔으므로 비슷한 게 당연하다.
      c.metadata.preservedRaw !== true &&
      !isConflictExemptInputKind(readInputKind(c.metadata)) &&
      !isDismissedPair(inputNode, c),
  );
  if (scoped.length === 0) return [];

  const requireSameType = args.requireSameType ?? true;
  const passesTypeRule = (c: MemoryNode) =>
    requireSameType ? c.memoryType === args.memoryType : CONFLICT_ELIGIBLE_TYPES.has(c.memoryType);
  // AI 기록 여부는 종류 규칙을 못 넘은 원본 후보와 펼침에만 필요하다 — 필요할 때만 후보 묶음으로 한 번 묻는다.
  const askAi = scoped.filter((c) =>
    derivedKindOf(c) === null && (args.candidateSentences !== undefined || !passesTypeRule(c)));
  const aiIds = aiAuthoredNodeIds(store.db, askAi.map((c) => c.id));
  const decompose = () => {
    if (policy.aiRecordsDecompose === undefined) throw new ConflictCheckerAiRecordsDecomposeMissingError();
    return policy.aiRecordsDecompose();
  };
  // AI 기록 원본 후보는 재분해가 꺼져 있으면 저장 종류를 보지 않는다(16.8.1, C-M1).
  const prefiltered = scoped.filter((c) => passesTypeRule(c) || (aiIds.has(c.id) && !decompose()));
  if (prefiltered.length === 0) return [];

  if (counter) counter.vectorReads += 1;
  const vectors = await store.getVectorsByIds(prefiltered.map((c) => c.id));

  const pairs: ConflictPairCandidate[] = [];
  for (const candidate of prefiltered) {
    const candVec = vectors.get(candidate.id);
    if (!candVec) continue;
    const comparisons: Array<{ text: string; vector: Float32Array }> = [{ text: candidate.content, vector: candVec }];
    if (args.candidateSentences !== undefined) {
      const sentences = await args.candidateSentences.sentencesOf(candidate, { aiAuthored: aiIds.has(candidate.id) });
      if (sentences !== null) comparisons.push(...sentences);
    }
    let best: { similarity: number; text: string } | null = null;
    for (const comparison of comparisons) {
      const similarity = cosineSimilarity(args.vector, comparison.vector);
      if (!isConflictPair({
        similarity, simLow: policy.simLow, newContent: args.content, existingContent: comparison.text,
      })) continue;
      if (best === null || similarity > best.similarity) best = { similarity, text: comparison.text };
    }
    if (best !== null) pairs.push({ node: candidate, similarity: best.similarity, matchedText: best.text });
  }
  return withoutHiddenOrigins(store.db, pairs, counter);
}

/**
 * 충돌 쌍 후보 고르기(쓰지 않음, 단계 C 16.7.3) — 판정 전 1차 거름. 새 쪽 문(종류·질문/아이디어·여러 문장 원본)은
 * 보지 않는다 — 그 문은 저장 뒤 검사의 대상 판정(conflict-scan-targets.ts)이 본다. 새 쪽 기억이 없거나 현재 기억이
 * 아니면 빈 목록. options.aiRecordsDecompose 가 없는데 AI 기록 원본 후보의 종류 판단이 필요하면 이름 붙은 오류로 멈춘다.
 */
export async function findConflictPairCandidates(
  store: SqliteMemoryStore,
  args: FindConflictPairArgs,
  band: { simLow: number },
  options: { aiRecordsDecompose?: () => boolean } = {},
): Promise<ConflictPairCandidate[]> {
  const inputNode = await readInputNode(store, args.newNodeId);
  if (inputNode === null) return [];
  return selectConflictPairs(store, inputNode, args, { simLow: band.simLow, aiRecordsDecompose: options.aiRecordsDecompose }, null);
}

/** 저장 뒤 충돌 검사 대기열의 넣기 쪽 — 추출기와 편집 재검사가 받는다(작업 C-3c). 운영은 ConflictScanQueue 그 자체. */
export type ConflictScanEnqueuer = Pick<ConflictScanQueue, "enqueue">;

/** 편집 재검사의 결과 — 대기열 넣기 결과와, 편집 응답 warnings 에 실을 줄(꺼짐·실패일 때만). */
export interface ConflictRecheckOutcome {
  status: ConflictScanEnqueueResult["status"];
  warning: string | null;
}

/**
 * 본문을 고친 기억의 충돌 재검사(작업 C-3c, 설계 16.10.3) — 새 엣지를 쓰지 않고 고친 노드(원본이든 추출 문장이든)를
 * 저장 뒤 충돌 검사 대기열에 넣는다. 본문이 바뀌면 표지(conflictScan)의 claimHash 가 어긋나므로 대기열이 받지 못해도
 * 주기 검사가 다시 집는다. 대상이 아니면(여러 문장 사람 원본 등) skipped. 판정기가 없거나 AI 기록 판정이 꺼졌으면
 * disabled 와 그 사유, 대기열이 멈추는 중이면 failed 와 그 사유를 warning 으로 돌려준다(대기열의 경고 문장 그대로).
 * 기존 엣지(contradicts·supersedes)는 지우지 않는다.
 */
export function recheckAfterEdit(conflictScan: ConflictScanEnqueuer, nodeId: number): ConflictRecheckOutcome {
  const result = conflictScan.enqueue(nodeId);
  return {
    status: result.status,
    warning: result.status === "disabled" || result.status === "failed" ? result.warning : null,
  };
}

/** hide 에서 숨겨도 되는가 — 두 쪽 author 가 둘 다 비어 있지 않고 같을 때만(16.10.7). */
function sameNonEmptyAuthor(a: string, b: string): boolean {
  return a !== "" && a === b;
}

export interface ConflictCheckerOptions {
  /**
   * 충돌 1차 거름 하한(이 값 이상이면 판정에 보낸다, 상한 없음). 반드시 넘긴다 — 운영은 server 가 search.conflictCheckMin 을
   * 푼 값(기본은 embedding/factory.ts 의 conflictLow 맵 값)을, 시험은 test-utils 의 TEST_CONFLICT_SIM_LOW(같은 맵 값)를 준다.
   * 맵 밖에 기본 숫자를 두지 않는다(단계 H2, 판정 R108-4).
   */
  simLow: number;
  /**
   * 충돌 후보 처리 방식. 미전달 시 CONFLICT_MODES[0]("flag") — 엣지만 남긴다. "hide" 는 새 쪽을 disputed 로 바꾸되,
   * 두 쪽 author 가 비어 있지 않고 같을 때만이다(16.10.7).
   */
  mode?: ConflictMode;
  /**
   * 설정 extractor.aiRecords.decompose 의 지금 값(호출 시점에 읽는다, 단계 C 16.8.1). AI 기록 원본 후보의
   * 종류 거르기와 후보 문장 펼침이 쓴다. 없는데 그 판단이 필요하면 ConflictCheckerAiRecordsDecomposeMissingError.
   */
  aiRecordsDecompose?: () => boolean;
}

/** writePairEdges 의 결과. stale 이면 쓰기 전 대조가 어긋나 아무것도 쓰지 않았다. */
export interface ConflictPairWriteResult {
  hits: ConflictCandidateHit[];
  /** 쓰기를 마친 뒤 새 쪽 노드의 revision(hide 면 자기가 올린 값). stale 이고 노드가 없으면 expected.revision. */
  revisionAfter: number;
  stale: boolean;
}

export class ConflictChecker {
  private readonly simLow: number;
  private readonly mode: ConflictMode;
  private readonly aiRecordsDecompose: (() => boolean) | undefined;
  private readonly counter: ReadCounter = { vectorReads: 0, edgeReads: 0 };

  constructor(
    private readonly store: SqliteMemoryStore,
    opts: ConflictCheckerOptions,
  ) {
    this.simLow = opts.simLow;
    this.mode = opts.mode ?? CONFLICT_MODES[0];
    this.aiRecordsDecompose = opts.aiRecordsDecompose;
  }

  /**
   * 테스트 전용 계수기 — 운영 코드는 읽지 않는다. 이 검사기가 지금까지 한 읽기 횟수(누적)이며, findPairs() 한 번이
   * 후보 벡터 일괄 읽기와 쌍 사이 계보 엣지 일괄 읽기를 각각 몇 번 하는지 호출 전후 값의 차로 고정하는 데 쓴다
   * (설계 5.11 — 후보 수와 무관하게 벡터 1회, 쌍이 둘 이상일 때만 엣지 1회. 설계 17.5 — 제외 수가 늘어도 같다).
   */
  get readCounts(): { vectorReads: number; edgeReads: number } {
    return { ...this.counter };
  }

  /** 설정 extractor.aiRecords.decompose 의 지금 값. 생성 인자에 없으면 이름 붙은 오류. */
  readAiRecordsDecompose(): boolean {
    if (this.aiRecordsDecompose === undefined) throw new ConflictCheckerAiRecordsDecomposeMissingError();
    return this.aiRecordsDecompose();
  }

  private policy(): PairPolicy {
    return { simLow: this.simLow, aiRecordsDecompose: this.aiRecordsDecompose };
  }

  /** 후보 고르기(쓰지 않음, 판정 전 1차 거름) — findConflictPairCandidates 에 이 검사기의 하한과 재분해 설정을 넣어 부른다. */
  async findPairs(args: FindConflictPairArgs): Promise<ConflictPairCandidate[]> {
    const inputNode = await readInputNode(this.store, args.newNodeId);
    if (inputNode === null) return [];
    return selectConflictPairs(this.store, inputNode, args, this.policy(), this.counter);
  }

  /**
   * 엣지 쓰기 — 판정이 "모순"이라 한 쌍(JudgedConflictPair)만 받는다(16.9.4). 새 쪽의 revision·본문을 expected 와
   * 쓰기 전에 한 번 대조하고(어긋나면 stale, 아무것도 쓰지 않는다), 쌍마다 상대가 아직 현재 기억이고 "충돌 아님"이
   * 아닌지 다시 본 뒤 contradicts(새→후보, weight=유사도)를 INSERT OR IGNORE 한다. flag 는 엣지만. hide 는 두 쪽 author 가
   * 비어 있지 않고 같은 엣지마다 새 쪽 disputed·revision+1·memory_revisions "충돌 후보" 줄 — 작성자가 다르거나 비면 그
   * 엣지는 flag 처럼 엣지만 남긴다(16.10.7). 넘겨받은 쌍들 사이에 원문 가리기 규칙을 다시 적용한다(여러 문장 검사가 모은
   * 쌍에도 같은 규칙이 걸리게).
   */
  async writePairEdges(
    newNodeId: number,
    expected: { revision: number; content: string },
    pairs: readonly JudgedConflictPair[],
  ): Promise<ConflictPairWriteResult> {
    return withMemoryMutationLock(this.store, async () =>
      this.writeEdges(newNodeId, expected, withoutHiddenOrigins(this.store.db, pairs, null)));
  }

  /** 엣지 쓰기 본체 — 쓰기 잠금 안에서 부른다. 한 트랜잭션. */
  private writeEdges(
    newNodeId: number,
    expected: { revision: number; content: string },
    pairs: readonly JudgedConflictPair[],
  ): ConflictPairWriteResult {
    const db = this.store.db;
    const readRow = (id: number) =>
      db.query("SELECT * FROM knowledge_nodes WHERE id = ?").get(id) as KnowledgeNodeRow | null;
    const result = db.transaction((): ConflictPairWriteResult => {
      const row = readRow(newNodeId);
      if (!row) return { hits: [], revisionAfter: expected.revision, stale: true };
      const current = rowToNode(row);
      const state = readSharedMemory(current.metadata);
      if (state.revision !== expected.revision || current.content !== expected.content) {
        return { hits: [], revisionAfter: state.revision, stale: true };
      }
      const hits: ConflictCandidateHit[] = [];
      let revision = state.revision;
      let hidden = 0;
      for (const { node: candidate, similarity } of pairs) {
        const targetRow = readRow(candidate.id);
        if (!targetRow) continue;
        const target = rowToNode(targetRow);
        if (!isCurrentMemory(target.metadata) || isDismissedPair(current, target)) continue;
        const inserted = db.query(`INSERT OR IGNORE INTO knowledge_edges
          (source_id, target_id, relation, provenance, source_node_id, weight, created_at)
          VALUES (?, ?, 'contradicts', 'system', ?, ?, ?)`)
          .run(newNodeId, candidate.id, newNodeId, similarity, nowKst());
        if (!inserted.changes) continue;
        hits.push({ nodeId: candidate.id, similarity });
        if (this.mode === "hide" && sameNonEmptyAuthor(current.author, target.author)) {
          hidden += 1;
          revision += 1;
          db.query(`INSERT INTO memory_revisions
            (old_node_id, new_node_id, revision_type, reason, similarity_score, created_at)
            VALUES (?, ?, 'manual', ?, ?, ?)`)
            .run(candidate.id, newNodeId, `충돌 후보: 유사 ${similarity.toFixed(2)} — 명시적 확인 필요`, similarity, nowKst());
        }
      }
      if (hidden > 0) {
        db.query("UPDATE knowledge_nodes SET metadata_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify({ ...current.metadata, sharedMemory: { ...state, status: "disputed", revision } }), nowKst(), newNodeId);
      }
      return { hits, revisionAfter: revision, stale: false };
    })();
    for (let i = 0; i < result.hits.length; i++) this.store.nodeRepo.bumpDbRevision();
    return result;
  }
}
