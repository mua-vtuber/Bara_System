/**
 * conflict-merge-candidate-query.ts — 충돌 정리·중복 합치기 후보 조회(2026-12-08 단계 F 설계 5.3·5.4, 판정 R60·R67·R71·R80).
 *
 * 충돌 정리(conflict_resolve): 열린 contradicts 엣지가 있는 쌍만 후보다(R71 — 엣지 없는 의심 쌍은 찾지 않는다). 원천은
 * C 의 listOpenConflictPage 이고, 공용 훑기 도우미(collectCandidatesKeyset)로 쪽마다 거른 뒤 자른다. 거르기: 두 쪽 정리
 * 대상(cleanupEligibleNodeSql), 같은 프로젝트(isSameProjectSync), "충돌 아님" 기록 없음(isDismissedPair), 같은 쌍의 제안이
 * pending·applied·rejected 로 있으면 뺌(숨은 pending 포함 — 설계 8.7, needs_revision·undone 은 원장 지문에 맡긴다, M4),
 * 결과 원장(filterCandidatesByLedger).
 *
 * 중복 합치기(memory_merge): 원본만·지금 기억만·정리 대상만, 원본 id 순(바뀌지 않는 키 — 거르기가 벡터 검색이라 비동기, M5).
 * 원본 A 의 저장 벡터로 같은 프로젝트 묶음의 원본을 찾고(searchOriginsByVectorInProjects) isSameProjectSync 로 한 번 더
 * 거른다. 유사도 하한은 호출자가 넘기는 mergeSim(resolveConflictBand 가 푼 값, R67 M2) — 이 파일에 수치를 두지 않는다.
 * 쌍의 한쪽이라도 살아 있는 청크가 있으면 뺀다(저장 벡터가 앞부분만 본 것이라서, R71 R-M3). 두 계보 사이에 열린 충돌이
 * 있거나 판정 대기면 뺀다(conflictMergeBlockSync, R80).
 *
 * 훑기 이어가기(M6): 원장 단계 memory_merge_scan 에 원본마다 표시한다. 원본에서 나온 쌍이 전부 처리됐을 때만(쌍 원장이
 * 완료·무산출·최종 실패로 같은 지문이거나 막는 제안이 있을 때) 표시한다. 판정 대기·열린 충돌로 빠진 쌍, 재시도 대기 중인 쌍,
 * 이번에 후보로 낸 쌍은 처리 전이라 그 원본은 표시하지 않고 다음 회차에 다시 검색한다.
 *
 * 이 층(memory/)은 server-internal 을 가져오지 못한다 — 제안 종류 이름은 호출자가 proposalKind 로 넘긴다.
 * 이 파일의 어느 경로도 기억을 바꾸지 않는다(쓰는 것은 결과 원장의 훑기 표시뿐).
 */
import type { Database } from "bun:sqlite";
import type { SqliteMemoryStore } from "../../db/store.ts";
import { inIdBatches, sqlPlaceholders } from "../../db/store-internal/id-batches.ts";
import { cosineSimilarity } from "../../embedding/vector-utils.ts";
import { claimHash } from "../claim-text.ts";
import { conflictMergeBlockSync, type ConflictMergeBlock } from "../conflict-band.ts";
import { isDismissedPair } from "../conflict-dismissal.ts";
import { originNodeSql } from "../derived-node.ts";
import { listOpenConflictPage, OPEN_CONFLICT_PAGE_LIMIT_MAX, type OpenConflictPageItem } from "../open-conflict-page.ts";
import { isOpenConflictParty } from "../open-conflicts.ts";
import { projectGroupForWriteSync } from "../project-scope-resolver.ts";
import { isSameProjectSync } from "../same-project.ts";
import { isCurrentMemory, readSharedMemory } from "../shared-memory-contract.ts";
import { collectCandidatesKeyset, type ScanCursor, type ScanRow } from "./candidate-scan.ts";
import { cleanupEligibleNodeSql } from "./cleanup-eligibility.ts";
import {
  conflictResolveFingerprint, memoryMergeFingerprint, memoryMergeScanFingerprint, type CleanupStage,
} from "./stage-fingerprint.ts";
import { filterCandidatesByLedger, getStageResult, isCandidateExcluded, recordStageSuccess, type CandidateProbe } from "./stage-results-ledger.ts";

/** 원장 단계 값(설계 5.1·5.4). cleanup_stage_results.stage 에 CHECK 가 없어 마이그레이션 없이 쓴다. */
export const CONFLICT_RESOLVE_LEDGER_STAGE: CleanupStage = "conflict_resolve";
export const MEMORY_MERGE_LEDGER_STAGE: CleanupStage = "memory_merge";
export const MEMORY_MERGE_SCAN_LEDGER_STAGE: CleanupStage = "memory_merge_scan";

/** 원본 하나가 찾는 이웃 원본 수(설계 5.4). 검색 결과에는 자기 자신이 들어 있어 k 는 이 값 + 1 로 묻는다. */
export const DUPLICATE_MERGE_NEIGHBORS = 5;

/** 같은 쌍의 새 제안을 막는 제안 상태(판정 R67 M4). needs_revision·undone 은 원장 지문에 맡긴다. */
export const PAIR_BLOCKING_PROPOSAL_STATUSES = ["pending", "applied", "rejected"] as const;

/** 쌍을 "처리됨"으로 보는 원장 상태 — 같은 지문·버전일 때. 재시도 대기(retryable_failure)는 아직 처리 전이다. */
const PROCESSED_LEDGER_STATUSES: ReadonlySet<string> = new Set(["completed", "completed_noop", "terminal_failure"]);

/** 쌍 열쇠 — 작은 id ":" 큰 id(F1c 의 pairKeyFor 와 같은 규칙, server-internal/cleanup-external/conflict-resolve-candidates.int.test.ts 가 같은지 본다). */
export function pairKeyOf(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** 쌍 열쇠를 [작은 id, 큰 id] 로 되돌린다. 이 규칙으로 만든 열쇠가 아니면 null. */
export function parsePairKey(key: string): [number, number] | null {
  const match = /^([1-9][0-9]*):([1-9][0-9]*)$/.exec(key);
  if (match === null) return null;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a >= b) return null;
  return [a, b];
}

/** 후보의 한쪽 — 정리 AI 가 판정에 쓰는 재료. */
export interface PairSide {
  id: number;
  content: string;
  createdAt: string;
  revision: number;
  projectId: string | null;
}

export interface ConflictResolveCandidate extends CandidateProbe {
  pairKey: string;
  /** 작은 id 쪽. */
  left: PairSide;
  /** 큰 id 쪽. */
  right: PairSide;
  /** 고른 contradicts 엣지의 weight(충돌 검사가 잰 유사도). */
  similarity: number;
  detectedAt: string;
}

export interface DuplicateMergeCandidate extends CandidateProbe {
  pairKey: string;
  left: PairSide;
  right: PairSide;
  /** 저장 벡터 cosine 유사도(1 - vec0 거리). */
  similarity: number;
}

interface NodeFacts extends PairSide {
  metadataJson: string;
  metadata: Record<string, unknown>;
  eligible: boolean;
  origin: boolean;
}

interface NodeFactsRow {
  id: number; content: string; created_at: string; project_id: string | null; metadata_json: string;
  eligible: number; origin: number;
}

/** id 들의 본문·상태·정리 대상·원본 여부를 한 번에 읽는다. 없는 id 는 결과에 없다. */
function readNodeFacts(db: Database, ids: readonly number[]): Map<number, NodeFacts> {
  const facts = new Map<number, NodeFacts>();
  for (const batch of inIdBatches([...new Set(ids)])) {
    // dynamic SQL: placeholder count varies, keep prepare()
    const rows = db.prepare(
      `SELECT kn.id, kn.content, kn.created_at, kn.project_id, kn.metadata_json,
              (${cleanupEligibleNodeSql("kn.id")}) AS eligible, (${originNodeSql("kn")}) AS origin
         FROM knowledge_nodes kn WHERE kn.id IN (${sqlPlaceholders(batch.length)})`,
    ).all(...batch) as NodeFactsRow[];
    for (const row of rows) {
      const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
      facts.set(row.id, {
        id: row.id, content: row.content, createdAt: row.created_at, projectId: row.project_id,
        revision: readSharedMemory(metadata).revision, metadataJson: row.metadata_json, metadata,
        eligible: row.eligible === 1, origin: row.origin === 1,
      });
    }
  }
  return facts;
}

function sideOf(facts: NodeFacts): PairSide {
  return { id: facts.id, content: facts.content, createdAt: facts.createdAt, revision: facts.revision, projectId: facts.projectId };
}

/** 같은 쌍의 새 제안을 막는 제안(숨은 pending 포함 — 정리 대상 검사를 걸지 않는다, 설계 8.7)이 있는 쌍 열쇠. */
export function blockingProposalPairKeys(db: Database, proposalKind: string, keys: readonly string[]): Set<string> {
  const found = new Set<string>();
  const statuses = PAIR_BLOCKING_PROPOSAL_STATUSES;
  for (const batch of inIdBatches([...new Set(keys)])) {
    // dynamic SQL: placeholder count varies, keep prepare()
    const rows = db.prepare(
      `SELECT payload_json ->> '$.pairKey' AS pair_key FROM cleanup_proposals
        WHERE kind = ? AND status IN (${sqlPlaceholders(statuses.length)}) AND json_valid(payload_json)
          AND (payload_json ->> '$.pairKey') IN (${sqlPlaceholders(batch.length)})`,
    ).all(proposalKind, ...statuses, ...batch) as Array<{ pair_key: string }>;
    for (const row of rows) found.add(row.pair_key);
  }
  return found;
}

function conflictFingerprintOf(left: PairSide, right: PairSide): string {
  return conflictResolveFingerprint({
    left: { content: left.content, revision: left.revision, claimHash: claimHash(left.content) },
    right: { content: right.content, revision: right.revision, claimHash: claimHash(right.content) },
  });
}

function mergeFingerprintOf(left: PairSide, right: PairSide): string {
  return memoryMergeFingerprint({
    left: { content: left.content, revision: left.revision },
    right: { content: right.content, revision: right.revision },
  });
}

// ── 충돌 정리 ─────────────────────────────────────────────────────────────

export interface FindConflictResolveArgs {
  store: SqliteMemoryStore;
  stageVersion: number;
  limit: number;
  /** 같은 쌍 제안 검사에 쓰는 제안 종류(conflict_resolve) — 단일 출처는 server-internal 쪽이라 호출자가 넘긴다. */
  proposalKind: string;
  /** 유효기간을 잴 시각. 기본 지금. */
  at?: Date;
}

type ConflictScanRow = ScanRow & { item: OpenConflictPageItem };

function acceptConflictItems(args: FindConflictResolveArgs, items: readonly OpenConflictPageItem[]): ConflictResolveCandidate[] {
  const db = args.store.getRawDb();
  const facts = readNodeFacts(db, items.flatMap((item) => [item.left.id, item.right.id]));
  const kept: ConflictResolveCandidate[] = [];
  for (const item of items) {
    const left = facts.get(item.left.id);
    const right = facts.get(item.right.id);
    // 같은 동기 실행 안에서 방금 고른 쌍이라 사라질 수 없다 — 사라졌으면 숨기지 않고 멈춘다.
    if (left === undefined || right === undefined) {
      throw new Error(`충돌 정리 후보: 열린 충돌 쌍 ${item.left.id}:${item.right.id} 의 기억을 같은 조회 안에서 다시 읽지 못했습니다`);
    }
    if (!left.eligible || !right.eligible) continue;
    if (!isSameProjectSync(args.store, left.projectId, right.projectId)) continue;
    if (isDismissedPair(left, right)) continue;
    const pairKey = pairKeyOf(left.id, right.id);
    kept.push({
      pairKey, targetKey: pairKey, stageVersion: args.stageVersion,
      inputFingerprint: conflictFingerprintOf(left, right),
      left: sideOf(left), right: sideOf(right), similarity: item.similarity, detectedAt: item.detectedAt,
    });
  }
  const blocked = blockingProposalPairKeys(db, args.proposalKind, kept.map((c) => c.pairKey));
  return filterCandidatesByLedger(db, CONFLICT_RESOLVE_LEDGER_STAGE, kept.filter((c) => !blocked.has(c.pairKey)));
}

/**
 * 충돌 정리 후보(설계 5.3). 순서는 C 의 열린 충돌 목록 순서(발견 시각 내림차순, 같으면 엣지 번호 내림차순)다. 쪽은
 * listOpenConflictPage 의 cursor 로 넘긴다 — 공용 훑기 도우미의 커서(마지막으로 읽은 행)를 그 쪽이 돌려준 cursor 와 잇는다.
 */
export function findConflictResolveCandidates(args: FindConflictResolveArgs): ConflictResolveCandidate[] {
  const db = args.store.getRawDb();
  const at = args.at ?? new Date();
  const nextOpaque = new Map<string, string | null>();
  const cursorKey = (cursor: ScanCursor): string => `${cursor.id}\u001f${String(cursor.sortValue)}`;
  return collectCandidatesKeyset<ConflictScanRow, ConflictResolveCandidate>({
    sortKind: "immutable",
    limit: args.limit,
    pageSize: OPEN_CONFLICT_PAGE_LIMIT_MAX,
    fetchPage: (cursor, pageSize) => {
      let opaque: string | undefined;
      if (cursor !== null) {
        const next = nextOpaque.get(cursorKey(cursor));
        if (next === undefined) throw new Error(`충돌 정리 후보: 훑기 커서 ${cursorKey(cursor)} 에 이어 읽을 쪽 표시가 없습니다`);
        if (next === null) return [];
        opaque = next;
      }
      const page = listOpenConflictPage(db, { limit: pageSize, at, excerpt: (content) => content, ...(opaque === undefined ? {} : { cursor: opaque }) });
      const rows: ConflictScanRow[] = page.items.map((item) => ({
        id: item.left.id, sortValue: `${item.detectedAt}\u001f${pairKeyOf(item.left.id, item.right.id)}`, item,
      }));
      const last = rows.at(-1);
      if (last !== undefined) nextOpaque.set(cursorKey(last), page.nextCursor);
      return rows;
    },
    accept: (rows) => acceptConflictItems(args, rows.map((row) => row.item)),
  });
}

/** 두 기억 사이에 contradicts 엣지가 있는가(방향 무관). */
function hasContradictsEdge(db: Database, a: number, b: number): boolean {
  return db.query(`SELECT 1 FROM knowledge_edges WHERE relation = 'contradicts'
    AND ((source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?)) LIMIT 1`).get(a, b, b, a) !== null;
}

/** 쌍 열쇠가 가리키는 두 기억(작은 id 쪽 먼저). 하나라도 없으면 null. */
export function readPairSides(store: SqliteMemoryStore, pairKey: string): { left: PairSide; right: PairSide } | null {
  const ids = parsePairKey(pairKey);
  if (ids === null) return null;
  const facts = readNodeFacts(store.getRawDb(), ids);
  const left = facts.get(ids[0]);
  const right = facts.get(ids[1]);
  return left === undefined || right === undefined ? null : { left: sideOf(left), right: sideOf(right) };
}

/**
 * 충돌 정리 후보의 지금 지문(제출·무산출 신고의 대조 재료). 두 기억이 있고, 정리 대상이고, 둘 다 열린 충돌 당사자이고,
 * 둘 사이 contradicts 엣지가 아직 있을 때만 지문을 돌려준다. 아니면 null(호출부가 "대상 부재"로 옮긴다).
 */
export function recomputeConflictResolveFingerprint(store: SqliteMemoryStore, pairKey: string, at: Date = new Date()): string | null {
  const ids = parsePairKey(pairKey);
  if (ids === null) return null;
  const db = store.getRawDb();
  const facts = readNodeFacts(db, ids);
  const left = facts.get(ids[0]);
  const right = facts.get(ids[1]);
  if (left === undefined || right === undefined || !left.eligible || !right.eligible) return null;
  const time = at.getTime();
  if (!isOpenConflictParty(left.metadataJson, time) || !isOpenConflictParty(right.metadataJson, time)) return null;
  if (!hasContradictsEdge(db, left.id, right.id)) return null;
  return conflictFingerprintOf(left, right);
}

// ── 중복 합치기 ───────────────────────────────────────────────────────────

export interface FindDuplicateMergeArgs {
  store: SqliteMemoryStore;
  /** memory_merge 계약 버전 — 쌍 원장과 훑기 표시(memory_merge_scan)가 같은 버전을 쓴다(지시문을 고치면 함께 다시 훑는다). */
  stageVersion: number;
  limit: number;
  /** 중복 합치기 하한 — resolveConflictBand(...).mergeSim(R67 M2). */
  mergeSim: number;
  /** 같은 쌍 제안 검사에 쓰는 제안 종류(memory_merge). */
  proposalKind: string;
  /** 설정 extractor.aiRecords.decompose 의 지금 값 — 판정 대기 판정(conflictMergeBlockSync)이 쓴다. */
  aiRecordsDecompose: boolean;
  /**
   * true 면 훑기 표시(memory_merge_scan)를 쓰지 않고 읽기만 한다 — 회차 dryRun 용(판정 R100). 후보 목록은 같고,
   * stats.markedOrigins 는 0 으로 남는다. 빠지면 지금처럼 다 처리된 원본에 표시를 쓴다.
   */
  readOnly?: boolean;
  at?: Date;
}

/** 한 번의 훑기에서 센 수 — 보고·시험용(검색 수가 "바뀐 원본 + 처리 안 된 쌍이 남은 원본"인지 본다). */
export interface DuplicateMergeScanStats {
  /** 정리 대상·지금 기억인 원본 가운데 훑기 표시가 없어 이번에 본 원본 수. */
  scannedOrigins: number;
  /** 벡터 검색을 한 원본 수. */
  searchedOrigins: number;
  /** 살아 있는 청크가 있어 검색하지 않은 원본 수(R71 R-M3). */
  chunkedOrigins: number;
  /** 저장 벡터가 없어 검색하지 못한 원본 수. */
  noVectorOrigins: number;
  /** 쌍이 전부 처리돼 이번에 훑기 표시를 쓴 원본 수. */
  markedOrigins: number;
  /** 열린 충돌·판정 대기로 이번 회차에서 뺀 쌍 수(R80). */
  blockedPairs: number;
  /** blockedPairs 가운데 충돌 판정 대기(conflict_scan_pending)로 뺀 쌍 수 — 판정 AI 꺼짐 알림이 싣는다(R110). */
  scanPendingPairs: number;
}

export interface DuplicateMergeScanResult {
  candidates: DuplicateMergeCandidate[];
  stats: DuplicateMergeScanStats;
}

type PairState =
  | { kind: "processed" }
  | { kind: "waiting" }
  | { kind: "blocked"; reason: Extract<ConflictMergeBlock, { blocked: true }>["reason"] }
  | { kind: "candidate"; candidate: DuplicateMergeCandidate };

interface OriginScanRow extends ScanRow {
  content: string; created_at: string; project_id: string | null; metadata_json: string;
}

function classifyPair(args: FindDuplicateMergeArgs, a: NodeFacts, b: NodeFacts, similarity: number): PairState {
  const db = args.store.getRawDb();
  const [left, right] = a.id < b.id ? [a, b] : [b, a];
  const pairKey = pairKeyOf(left.id, right.id);
  if (blockingProposalPairKeys(db, args.proposalKind, [pairKey]).size > 0) return { kind: "processed" };
  const probe: CandidateProbe = { targetKey: pairKey, inputFingerprint: mergeFingerprintOf(left, right), stageVersion: args.stageVersion };
  const ledger = getStageResult(db, MEMORY_MERGE_LEDGER_STAGE, pairKey);
  if (ledger !== null && ledger.inputFingerprint === probe.inputFingerprint && ledger.stageVersion === probe.stageVersion
    && PROCESSED_LEDGER_STATUSES.has(ledger.status)) return { kind: "processed" };
  if (isCandidateExcluded(db, MEMORY_MERGE_LEDGER_STAGE, probe)) return { kind: "waiting" };
  const block = conflictMergeBlockSync(db, left.id, right.id, { aiRecordsDecompose: args.aiRecordsDecompose });
  if (block.blocked) return { kind: "blocked", reason: block.reason };
  return { kind: "candidate", candidate: { ...probe, pairKey, left: sideOf(left), right: sideOf(right), similarity } };
}

/**
 * 중복 합치기 후보(설계 5.4). 원본 id 순으로 쪽을 읽고, 쪽 안에서는 원본을 하나씩 검색하다 후보가 limit 에 이르면 멈춘다
 * (남은 원본은 표시하지 않아 다음 회차에 본다).
 */
export async function findDuplicateMergeCandidates(args: FindDuplicateMergeArgs): Promise<DuplicateMergeScanResult> {
  const { store } = args;
  const db = store.getRawDb();
  const at = args.at ?? new Date();
  const stats: DuplicateMergeScanStats = {
    scannedOrigins: 0, searchedOrigins: 0, chunkedOrigins: 0, noVectorOrigins: 0, markedOrigins: 0, blockedPairs: 0,
    scanPendingPairs: 0,
  };
  const pairStates = new Map<string, PairState>();
  const emitted = new Set<string>();
  const projectGroups = new Map<string, readonly string[]>();
  const groupOf = (projectId: string | null): readonly string[] | null => {
    if (projectId === null) return null;
    let group = projectGroups.get(projectId);
    if (group === undefined) {
      group = projectGroupForWriteSync(store, { kind: "value", value: projectId }).projectIds;
      projectGroups.set(projectId, group);
    }
    return group;
  };

  const acceptOrigins = async (rows: readonly OriginScanRow[]): Promise<DuplicateMergeCandidate[]> => {
    const out: DuplicateMergeCandidate[] = [];
    const current = rows.filter((row) => isCurrentMemory(JSON.parse(row.metadata_json) as Record<string, unknown>, at));
    const probes = current.map((row) => {
      const revision = readSharedMemory(JSON.parse(row.metadata_json) as Record<string, unknown>).revision;
      return { row, targetKey: String(row.id), stageVersion: args.stageVersion, inputFingerprint: memoryMergeScanFingerprint({ content: row.content, revision }) };
    });
    const toScan = filterCandidatesByLedger(db, MEMORY_MERGE_SCAN_LEDGER_STAGE, probes);
    stats.scannedOrigins += toScan.length;
    const chunked = store.nodeRepo.listOriginsWithActiveChunks(toScan.map((p) => p.row.id));
    stats.chunkedOrigins += chunked.size;
    const searchable = toScan.filter((p) => !chunked.has(p.row.id));
    const vectors = await store.getVectorsByIds(searchable.map((p) => p.row.id));
    for (const probe of searchable) {
      if (emitted.size >= args.limit) break;
      const origin = probe.row;
      const vector = vectors.get(origin.id);
      if (vector === undefined) {
        stats.noVectorOrigins += 1;
        continue;
      }
      const hits = await store.searchOriginsByVectorInProjects(vector, DUPLICATE_MERGE_NEIGHBORS + 1, groupOf(origin.project_id));
      stats.searchedOrigins += 1;
      const near = hits.filter((hit) => hit.nodeId !== origin.id && 1 - hit.distance >= args.mergeSim);
      const facts = readNodeFacts(db, [origin.id, ...near.map((hit) => hit.nodeId)]);
      const self = facts.get(origin.id);
      if (self === undefined) continue; // 검색하는 사이 지워진 원본 — 이번에 처리할 것이 없다(표시도 하지 않는다)
      const nearChunked = store.nodeRepo.listOriginsWithActiveChunks(near.map((hit) => hit.nodeId));
      let allProcessed = true;
      for (const hit of near) {
        const other = facts.get(hit.nodeId);
        if (other === undefined || !other.origin || !other.eligible || nearChunked.has(other.id)) continue;
        if (!isCurrentMemory(other.metadata, at) || !isSameProjectSync(store, self.projectId, other.projectId)) continue;
        const pairKey = pairKeyOf(self.id, other.id);
        let state = pairStates.get(pairKey);
        if (state === undefined) {
          state = classifyPair(args, self, other, 1 - hit.distance);
          if (state.kind === "blocked") {
            stats.blockedPairs += 1;
            if (state.reason === "conflict_scan_pending") stats.scanPendingPairs += 1;
          }
          pairStates.set(pairKey, state);
        }
        if (state.kind !== "processed") allProcessed = false;
        if (state.kind === "candidate" && !emitted.has(pairKey)) {
          emitted.add(pairKey);
          out.push(state.candidate);
        }
      }
      if (allProcessed && args.readOnly !== true) {
        recordStageSuccess(db, {
          stage: MEMORY_MERGE_SCAN_LEDGER_STAGE, targetKey: probe.targetKey, inputFingerprint: probe.inputFingerprint,
          stageVersion: probe.stageVersion, noop: true,
        });
        stats.markedOrigins += 1;
      }
    }
    return out;
  };

  const candidates = await collectCandidatesKeyset<OriginScanRow, DuplicateMergeCandidate>({
    sortKind: "immutable",
    limit: args.limit,
    fetchPage: (cursor, pageSize) => db.query(
      `SELECT kn.id, kn.id AS sortValue, kn.content, kn.created_at, kn.project_id, kn.metadata_json FROM knowledge_nodes kn
        WHERE ${originNodeSql("kn")} AND ${cleanupEligibleNodeSql("kn.id")} AND kn.id > ? ORDER BY kn.id LIMIT ?`,
    ).all(cursor === null ? 0 : cursor.id, pageSize) as OriginScanRow[],
    acceptAsync: acceptOrigins,
  });
  return { candidates, stats };
}

/**
 * 중복 합치기 후보의 지금 지문. 두 기억이 있고, 원본이고, 정리 대상이고, 지금 기억이고, 청크가 없고, 같은 프로젝트일 때만
 * 지문을 돌려준다. 아니면 null.
 */
export function recomputeDuplicateMergeFingerprint(store: SqliteMemoryStore, pairKey: string, at: Date = new Date()): string | null {
  const ids = parsePairKey(pairKey);
  if (ids === null) return null;
  const facts = readNodeFacts(store.getRawDb(), ids);
  const left = facts.get(ids[0]);
  const right = facts.get(ids[1]);
  if (left === undefined || right === undefined) return null;
  for (const side of [left, right]) {
    if (!side.origin || !side.eligible || !isCurrentMemory(side.metadata, at)) return null;
  }
  if (store.nodeRepo.listOriginsWithActiveChunks(ids).size > 0) return null;
  if (!isSameProjectSync(store, left.projectId, right.projectId)) return null;
  return mergeFingerprintOf(left, right);
}

/** 두 원본의 저장 벡터 cosine 유사도. 저장 벡터가 없으면 그 번호를 적은 오류(조용히 0 으로 두지 않는다). */
export async function storedPairSimilarity(store: SqliteMemoryStore, a: number, b: number): Promise<number> {
  const vectors = await store.getVectorsByIds([a, b]);
  const va = vectors.get(a);
  const vb = vectors.get(b);
  const missing = [va === undefined ? a : null, vb === undefined ? b : null].filter((id) => id !== null);
  if (va === undefined || vb === undefined) throw new Error(`중복 합치기: 저장 벡터가 없는 기억 ${missing.join(", ")} — 유사도를 잴 수 없습니다`);
  return cosineSimilarity(va, vb);
}
