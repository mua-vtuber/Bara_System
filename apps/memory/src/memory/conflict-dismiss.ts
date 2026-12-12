/**
 * memory/conflict-dismiss.ts — "충돌 아님" 기록을 쓰는 쪽(2026-12-08 단계 C 설계 6.2·6.3, 16.8.6, 작업 C-5).
 *
 * 사용자가 충돌 후보로 묶인 두 기억을 "충돌 아님"으로 닫으면:
 *   1. 두 노드 각자의 metadata.conflictDismissals 에 서로를 가리키는 기록을 남긴다(두 쪽의 지금 본문 claimHash).
 *      같은 상대의 옛 기록은 새 기록으로 바꾼다. 읽는 쪽 규칙은 conflict-dismissal.ts(isDismissedPair)다.
 *   2. 두 노드 사이의 contradicts 엣지를 양쪽 방향 모두 지운다.
 *   3. 두 쪽의 "확인 필요"(disputed)를 다시 판정한다(reconcileDisputedSync).
 * 공유 기억 revision 은 바꾸지 않는다 — 주장이 바뀐 것이 아니라 다른 클라이언트의 expectedRevision 을 깨지 않는다.
 * 검색 캐시가 옛 표시를 돌려주지 않게 DB 개정 번호(bumpDbRevision)는 올린다.
 *
 * 기록 쓰기 구현은 recordConflictDismissalSync 하나다. 공개 dismissConflict 와 내부판 dismissConflictRecorded 는
 * "엣지가 있어야 한다"(없으면 CONFLICT_NOT_FOUND)를 확인한 뒤 이 함수로 기록을 쓴다. 엣지 없는 기록은 단계 F 의 내부
 * 쓰임(transferConflictStateSync)만의 뜻이다. 두 내부 함수(record·transfer)는 REST·MCP 에 내놓지 않는다.
 */
import type { Database } from "bun:sqlite";
import type { SqliteMemoryStore } from "../db/store.ts";
import { nowKst } from "../db/store-internal/helpers.ts";
import { inIdBatches, sqlPlaceholders } from "../db/store-internal/id-batches.ts";
import { claimHash } from "./claim-text.ts";
import {
  CONFLICT_DISMISSALS_METADATA_KEY, isDismissedPair, readConflictDismissals, type ConflictDismissal,
} from "./conflict-dismissal.ts";
import { reconcileDisputedSync } from "./conflict-status.ts";
import { originWholeLineageSync } from "./extractor-internal/origin-lineage.ts";
import { isOpenConflictParty } from "./open-conflicts.ts";
import {
  SharedMemoryChangeRecorder, type SharedMemoryChangeCommitHook, type SharedMemoryChangeSet,
} from "./shared-memory-change-set.ts";
import { withMemoryMutationLock } from "./shared-memory-mutation-lock.ts";

/** "충돌 아님" 사유 글의 최대 길이 — REST·MCP 입력 검사가 같은 값을 쓴다. */
export const CONFLICT_DISMISS_REASON_MAX = 2000;
/** 행위자 이름의 최대 길이 — 철회·대체(shared-memory-mutations.ts validate)와 같은 상한. */
const ACTOR_MAX = 200;

export type ConflictDismissErrorCode = "INVALID_INPUT" | "NOT_FOUND" | "CONFLICT_NOT_FOUND";

/** "충돌 아님" 요청이 받아들여지지 않은 이유. REST 는 400·404, MCP 는 같은 code 로 돌려준다. */
export class ConflictDismissError extends Error {
  override readonly name = "ConflictDismissError";
  constructor(readonly code: ConflictDismissErrorCode, message: string, readonly nodeId?: number) {
    super(message);
  }
}

/** 기록 옮기기·엣지 없는 기록이 호출자 트랜잭션 밖에서 불렸다 — 되돌릴 단위가 없어 쓰지 않는다. */
export class ConflictStateTransferOutsideTransactionError extends Error {
  override readonly name = "ConflictStateTransferOutsideTransactionError";
  constructor(fn: string) {
    super(`${fn} 는 호출자가 연 트랜잭션 안에서만 부를 수 있습니다(db.inTransaction 거짓)`);
  }
}

export interface DismissConflictArgs { aId: number; bId: number; actor: string; reason?: string }
export interface DismissConflictResult { pair: [number, number]; alreadyDismissed: boolean; reconciledNodeIds: number[] }
/** 내부판 반환 — changes 는 이 호출이 실제로 바꾼 행의 기록(아무것도 안 바꿨으면 빈 기록). */
export interface RecordedConflictDismissal { result: DismissConflictResult; changes: SharedMemoryChangeSet }

export interface RecordConflictDismissalArgs { aId: number; bId: number; actor: string; reason?: string; at?: string }

export interface ConflictStateTransferArgs {
  /** 옮겨 오는 노드(곧 휴지통으로 갈 옛 파생 문장). */
  fromNodeId: number;
  /** 옮겨 갈 노드(원본, 또는 같은 주장의 새 문장). */
  toNodeId: number;
  actor: string;
  /** 기록 시각. 기본 nowKst(). */
  at?: string;
}
export type ConflictStateTransferSkipReason = "counterpart_gone" | "counterpart_not_open" | "self_or_lineage" | "hash_stale";
export interface ConflictStateTransferResult {
  /** to 와 상대 양쪽에 새로 쓴 "충돌 아님" 기록 쌍 수. */
  dismissalsWritten: number;
  /** 끝을 to 로 옮긴 열린 contradicts 엣지 수. */
  edgesMoved: number;
  /** to 에 같은 쌍 엣지가 이미 있어 하나로 합친 수. */
  edgesMerged: number;
  skipped: Array<{ otherId: number; reason: ConflictStateTransferSkipReason }>;
}

interface NodeRow { id: number; content: string; metadata_json: string }
interface EdgeRow {
  id: number; source_id: number; target_id: number; relation: string; provenance: string;
  source_node_id: number | null; weight: number; created_at: string;
}

function parseMetadata(row: NodeRow): Record<string, unknown> {
  return JSON.parse(row.metadata_json) as Record<string, unknown>;
}

function dismissalSide(row: NodeRow) {
  return { id: row.id, content: row.content, metadata: parseMetadata(row) };
}

function requireTransaction(db: Database, fn: string): void {
  if (!db.inTransaction) throw new ConflictStateTransferOutsideTransactionError(fn);
}

function readNodeRows(db: Database, ids: readonly number[]): Map<number, NodeRow> {
  const rows = new Map<number, NodeRow>();
  for (const batch of inIdBatches([...new Set(ids)])) {
    // dynamic SQL: placeholder count varies, keep prepare()
    const found = db.prepare(`SELECT id, content, metadata_json FROM knowledge_nodes WHERE id IN (${sqlPlaceholders(batch.length)})`)
      .all(...batch) as NodeRow[];
    for (const row of found) rows.set(row.id, row);
  }
  return rows;
}

function requireNodeRow(rows: Map<number, NodeRow>, id: number): NodeRow {
  const row = rows.get(id);
  if (row === undefined) throw new ConflictDismissError("NOT_FOUND", `memory ${id} not found`, id);
  return row;
}

/** self 의 기록 목록에서 otherId 의 옛 기록을 빼고 새 기록을 더해 쓴다. 쓰기 전 값은 수집기에 남긴다. */
function writeDismissal(db: Database, self: NodeRow, record: ConflictDismissal, changes?: SharedMemoryChangeRecorder): void {
  const metadata = parseMetadata(self);
  const kept = readConflictDismissals(metadata).filter((existing) => existing.otherId !== record.otherId);
  changes?.captureNodeBefore(db, self.id);
  db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...metadata, [CONFLICT_DISMISSALS_METADATA_KEY]: [...kept, record] }), self.id);
}

/**
 * 엣지가 없어도 두 노드 metadata 에 서로를 가리키는 "충돌 아님" 기록을 지금 본문의 claimHash 로 쓴다. 이미 지금 본문
 * 기준으로 유효한 기록이 있으면(isDismissedPair) 쓰지 않고 alreadyDismissed:true. 엣지를 지우지 않고, 재판정하지
 * 않으며, 공유 기억 revision 을 바꾸지 않는다. 자기 트랜잭션을 열지 않고 쓰기 잠금도 잡지 않는다 — 호출자 트랜잭션
 * 밖이면 ConflictStateTransferOutsideTransactionError. 검색 캐시 키(bumpDbRevision)는 호출자가 트랜잭션 뒤에 올린다.
 */
export function recordConflictDismissalSync(
  db: Database, args: RecordConflictDismissalArgs, changes?: SharedMemoryChangeRecorder,
): { alreadyDismissed: boolean } {
  requireTransaction(db, "recordConflictDismissalSync");
  if (args.aId === args.bId) {
    throw new ConflictDismissError("INVALID_INPUT", "a memory cannot be dismissed as conflicting with itself", args.aId);
  }
  const rows = readNodeRows(db, [args.aId, args.bId]);
  const a = requireNodeRow(rows, args.aId);
  const b = requireNodeRow(rows, args.bId);
  if (isDismissedPair(dismissalSide(a), dismissalSide(b))) return { alreadyDismissed: true };
  const dismissedAt = args.at ?? nowKst();
  const aHash = claimHash(a.content);
  const bHash = claimHash(b.content);
  const extra = args.reason === undefined ? {} : { reason: args.reason };
  writeDismissal(db, a, { otherId: b.id, selfClaimHash: aHash, otherClaimHash: bHash, dismissedAt, actor: args.actor, ...extra }, changes);
  writeDismissal(db, b, { otherId: a.id, selfClaimHash: bHash, otherClaimHash: aHash, dismissedAt, actor: args.actor, ...extra }, changes);
  return { alreadyDismissed: false };
}

function validateDismissArgs(args: DismissConflictArgs): void {
  if (!Number.isSafeInteger(args.aId) || args.aId <= 0 || !Number.isSafeInteger(args.bId) || args.bId <= 0) {
    throw new ConflictDismissError("INVALID_INPUT", "aId and bId must be positive integers");
  }
  if (args.aId === args.bId) throw new ConflictDismissError("INVALID_INPUT", "aId and bId must identify two different memories", args.aId);
  if (typeof args.actor !== "string" || !args.actor.trim() || args.actor.length > ACTOR_MAX) {
    throw new ConflictDismissError("INVALID_INPUT", "actor is required");
  }
  if (args.reason !== undefined && (typeof args.reason !== "string" || args.reason.length > CONFLICT_DISMISS_REASON_MAX)) {
    throw new ConflictDismissError("INVALID_INPUT", `reason must be a string of at most ${CONFLICT_DISMISS_REASON_MAX} characters`);
  }
}

const PAIR_EDGE_WHERE = "relation = 'contradicts' AND ((source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?))";

/**
 * 내부판 "충돌 아님"(단계 F 의 정리 제안 승인이 되돌리기 근거로 쓴다). 규칙은 설계 6.3:
 *   - 두 노드 사이에 어느 방향으로든 contradicts 엣지가 있으면 기록 쓰기(recordConflictDismissalSync) → 두 방향 엣지
 *     삭제 → reconcileDisputedSync([a, b]) → bumpDbRevision.
 *   - 엣지가 없고 지금 본문 기준으로 유효한 기록이 있으면 alreadyDismissed:true, 아무것도 바꾸지 않는다(changes 는 빈 기록).
 *   - 엣지도 기록도 없으면 CONFLICT_NOT_FOUND.
 * 전체가 쓰기 잠금 한 번, 트랜잭션 한 번이다. options.onCommitting 은 두 갈래(기록 씀·이미 기록됨) 모두 그 트랜잭션 안
 * 마지막에 부른다(판정 R111 Jx2-1 — 정리 제안 저널·상태를 같이 커밋). 던지면 기록·엣지 삭제까지 되돌아간다.
 */
export async function dismissConflictRecorded(
  store: SqliteMemoryStore, args: DismissConflictArgs, options: { onCommitting?: SharedMemoryChangeCommitHook } = {},
): Promise<RecordedConflictDismissal> {
  validateDismissArgs(args);
  return withMemoryMutationLock(store, async () => {
    const db = store.db;
    const recorder = new SharedMemoryChangeRecorder();
    const pair: [number, number] = args.aId < args.bId ? [args.aId, args.bId] : [args.bId, args.aId];
    const result = db.transaction((): DismissConflictResult => {
      const rows = readNodeRows(db, pair);
      const a = requireNodeRow(rows, args.aId);
      const b = requireNodeRow(rows, args.bId);
      const params = [args.aId, args.bId, args.bId, args.aId];
      const edgeCount = (db.query(`SELECT COUNT(*) AS n FROM knowledge_edges WHERE ${PAIR_EDGE_WHERE}`).get(...params) as { n: number }).n;
      if (edgeCount === 0) {
        if (!isDismissedPair(dismissalSide(a), dismissalSide(b))) {
          throw new ConflictDismissError("CONFLICT_NOT_FOUND", `memories ${pair[0]} and ${pair[1]} are not flagged as conflicting`, args.aId);
        }
        const unchanged = recorder.finish(db);
        options.onCommitting?.(db, unchanged);
        return { pair, alreadyDismissed: true, reconciledNodeIds: [] };
      }
      recordConflictDismissalSync(db, {
        aId: args.aId, bId: args.bId, actor: args.actor, ...(args.reason === undefined ? {} : { reason: args.reason }),
      }, recorder);
      recorder.captureDeletedRows(db, "knowledge_edges", PAIR_EDGE_WHERE, params);
      db.query(`DELETE FROM knowledge_edges WHERE ${PAIR_EDGE_WHERE}`).run(...params);
      const reconciledNodeIds = reconcileDisputedSync(db, pair, args.actor, undefined, recorder);
      const changes = recorder.finish(db); // 훅이 없어도 반드시 부른다(?. 뒤 인자는 훅이 없으면 평가되지 않는다)
      options.onCommitting?.(db, changes);
      return { pair, alreadyDismissed: false, reconciledNodeIds };
    })();
    if (!result.alreadyDismissed) store.nodeRepo.bumpDbRevision();
    return { result, changes: recorder.changeSet() };
  });
}

/** "충돌 아님" — REST `POST /conflicts/dismiss` 와 MCP `dismiss_conflict` 가 부른다. 기록(changes)은 내놓지 않는다. */
export async function dismissConflict(store: SqliteMemoryStore, args: DismissConflictArgs): Promise<DismissConflictResult> {
  return (await dismissConflictRecorded(store, args)).result;
}

/** 다른 노드의 기록 가운데 nodeId 를 가리키는 것이 있는 노드 id(질의 한 번). */
function nodesPointingTo(db: Database, nodeId: number): number[] {
  const rows = db.query(
    `SELECT n.id FROM knowledge_nodes n
     WHERE n.id <> ? AND json_type(n.metadata_json, '$.${CONFLICT_DISMISSALS_METADATA_KEY}') = 'array'
       AND EXISTS (SELECT 1 FROM json_each(n.metadata_json, '$.${CONFLICT_DISMISSALS_METADATA_KEY}') d
                   WHERE json_extract(d.value, '$.otherId') = ?)`,
  ).all(nodeId, nodeId) as Array<{ id: number }>;
  return rows.map((row) => row.id);
}

/**
 * from 의 "충돌 아님" 기록과 열린 contradicts 엣지를 to 로 옮긴다(설계 16.8.6, 단계 F 의 F1a 가 옛 파생 문장을 휴지통으로
 * 옮기는 확정 트랜잭션 안에서 부른다).
 *   1. from 에 붙은 기록과 다른 노드에서 from 을 가리키는 기록 가운데 지금 유효한 것(isDismissedPair(from, X), X 가 있음)마다
 *      recordConflictDismissalSync(to, X). X 가 to 자신이거나 to 의 계보면 self_or_lineage, 해시가 낡았으면 hash_stale,
 *      X 가 사라졌으면 counterpart_gone 으로 건너뛴다.
 *   2. from 이 한쪽 끝인 contradicts 엣지 가운데 상대 Y 가 열린 것마다 같은 방향·weight·provenance·created_at 으로 끝을
 *      to 로 바꾼 엣지를 INSERT OR IGNORE 하고 옛 엣지를 지운다(무시되면 합친 것). Y 가 to 또는 to 의 계보면 옮기지 않고
 *      지운다(self_or_lineage). (to, Y) 가 이미 "충돌 아님"이면 옮기지 않고 지운다. 열리지 않은 상대의 엣지는 그대로 둔다
 *      (counterpart_not_open).
 *   3. 상태는 바꾸지 않는다. from 의 기록은 지우지 않는다(휴지통에서 되살리면 그대로 돌아온다).
 * 자기 트랜잭션을 열지 않고 쓰기 잠금도 잡지 않는다. 호출자 트랜잭션 밖이면 ConflictStateTransferOutsideTransactionError.
 * bumpDbRevision 은 호출자가 트랜잭션 뒤에 한다.
 */
export function transferConflictStateSync(
  db: Database, args: ConflictStateTransferArgs, changes?: SharedMemoryChangeRecorder,
): ConflictStateTransferResult {
  requireTransaction(db, "transferConflictStateSync");
  if (args.fromNodeId === args.toNodeId) {
    throw new ConflictDismissError("INVALID_INPUT", "fromNodeId and toNodeId must be different memories", args.fromNodeId);
  }
  const at = args.at ?? nowKst();
  const ends = readNodeRows(db, [args.fromNodeId, args.toNodeId]);
  const from = requireNodeRow(ends, args.fromNodeId);
  requireNodeRow(ends, args.toNodeId);
  const toLineage = originWholeLineageSync(db, args.toNodeId);
  const result: ConflictStateTransferResult = { dismissalsWritten: 0, edgesMoved: 0, edgesMerged: 0, skipped: [] };

  // 1. "충돌 아님" 기록
  const fromSide = dismissalSide(from);
  const dismissalOthers = new Set<number>([
    ...readConflictDismissals(fromSide.metadata).map((record) => record.otherId),
    ...nodesPointingTo(db, from.id),
  ]);
  dismissalOthers.delete(from.id);
  const others = readNodeRows(db, [...dismissalOthers]);
  for (const otherId of [...dismissalOthers].sort((x, y) => x - y)) {
    const other = others.get(otherId);
    if (other === undefined) { result.skipped.push({ otherId, reason: "counterpart_gone" }); continue; }
    if (toLineage.has(otherId)) { result.skipped.push({ otherId, reason: "self_or_lineage" }); continue; }
    if (!isDismissedPair(fromSide, dismissalSide(other))) { result.skipped.push({ otherId, reason: "hash_stale" }); continue; }
    const written = recordConflictDismissalSync(db, { aId: args.toNodeId, bId: otherId, actor: args.actor, at }, changes);
    if (!written.alreadyDismissed) result.dismissalsWritten += 1;
  }

  // 2. 열린 contradicts 엣지
  const edges = db.query(
    `SELECT id, source_id, target_id, relation, provenance, source_node_id, weight, created_at FROM knowledge_edges
     WHERE relation = 'contradicts' AND (source_id = ? OR target_id = ?) AND source_id <> target_id ORDER BY id`,
  ).all(from.id, from.id) as EdgeRow[];
  if (edges.length > 0) {
    const counterparts = readNodeRows(db, [...edges.map((e) => (e.source_id === from.id ? e.target_id : e.source_id)), args.toNodeId]);
    const toSide = dismissalSide(requireNodeRow(counterparts, args.toNodeId));
    const atMs = Date.now();
    const insertEdge = db.query(
      `INSERT OR IGNORE INTO knowledge_edges (source_id, target_id, relation, provenance, source_node_id, weight, created_at)
       VALUES (?, ?, 'contradicts', ?, ?, ?, ?)`,
    );
    for (const edge of edges) {
      const otherId = edge.source_id === from.id ? edge.target_id : edge.source_id;
      const other = requireNodeRow(counterparts, otherId);
      if (!isOpenConflictParty(other.metadata_json, atMs)) { result.skipped.push({ otherId, reason: "counterpart_not_open" }); continue; }
      changes?.captureDeletedRows(db, "knowledge_edges", "id = ?", [edge.id]);
      db.query("DELETE FROM knowledge_edges WHERE id = ?").run(edge.id);
      if (toLineage.has(otherId)) { result.skipped.push({ otherId, reason: "self_or_lineage" }); continue; }
      if (isDismissedPair(toSide, dismissalSide(other))) continue;
      const sourceId = edge.source_id === from.id ? args.toNodeId : edge.source_id;
      const targetId = edge.target_id === from.id ? args.toNodeId : edge.target_id;
      const sourceNodeId = edge.source_node_id === from.id ? args.toNodeId : edge.source_node_id;
      const inserted = insertEdge.run(sourceId, targetId, edge.provenance, sourceNodeId, edge.weight, edge.created_at);
      if (inserted.changes > 0) {
        changes?.noteInsertedRow("knowledge_edges", { source_id: sourceId, target_id: targetId, relation: "contradicts" });
        result.edgesMoved += 1;
      } else {
        result.edgesMerged += 1;
      }
    }
  }
  return result;
}
