import { createHash } from "node:crypto";
import type { SqliteMemoryStore } from "../db/store.ts";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import { nowKst, rowToNode } from "../db/store-internal/helpers.ts";
import type { MemoryNode } from "./types.ts";
import {
  readSharedMemory, isCurrentMemory, isLineageInvalidated, sharedMemorySchema, type SharedMemoryState,
} from "./shared-memory-contract.ts";
import { SharedMemoryMutationError } from "./shared-memory-mutation-error.ts";
import { invalidateSharedMemoryDerivatives } from "./shared-memory-invalidation.ts";
import { toNfc } from "./nfc.ts";
import { nodeEmbeddingText } from "./node-embedding-text.ts";
import { withMemoryMutationLock } from "./shared-memory-mutation-lock.ts";
import { readMemoryVisibility } from "./shared-memory-read.ts";
import { listOpenConflicts } from "./open-conflicts.ts";
import { conflictCounterpartIdsSync, reconcileDisputedSync } from "./conflict-status.ts";
import {
  SharedMemoryChangeRecorder, type SharedMemoryChangeCommitHook, type SharedMemoryChangeSet,
} from "./shared-memory-change-set.ts";
import { isSameProjectSync } from "./same-project.ts";

export { SharedMemoryMutationError } from "./shared-memory-mutation-error.ts";
export type { SharedMemoryMutationErrorCode } from "./shared-memory-mutation-error.ts";

export interface SharedMemoryMutationArgs {
  nodeId: number;
  expectedRevision: number;
  requestId: string;
  actor: string;
  reason?: string;
}
/**
 * 2026-12-08 단계 C 설계 7.2 — validFrom·validUntil: 안 주면(undefined) 그대로, null 이면 그 칸을 지우고, 문자열이면
 * 시간대가 붙은 ISO 시각(sharedMemorySchema 의 validFrom·validUntil 과 같은 규칙)으로 바꾼다. 고친 뒤의 두 칸이
 * validFrom >= validUntil 이면 INVALID_INPUT.
 */
export interface UpdateSharedMemoryArgs extends SharedMemoryMutationArgs {
  content: string; validFrom?: string | null; validUntil?: string | null;
}
export interface SupersedeSharedMemoryArgs extends SharedMemoryMutationArgs { replacementId: number }
export interface SharedMemoryMutationResult {
  node: MemoryNode;
  revision: number;
  affectedNodeIds: number[];
  replayed: boolean;
  /**
   * WP-B1-10(B1-08R Minor 2) — supersede 로 채택된 기억에 아직 해소되지 않은 충돌 상대가
   * 남아 있으면 그 id 목록. 예: N 이 A·B 둘과 contradicts 로 이어져 있을 때
   * supersede_memory(A -> N) 로 N 을 채택해도 N-B 관계는 여전히 열려 있다 — 호출자(AI)가
   * 이 칸으로 남은 확인이 있음을 사용자에게 전할 수 있다. supersede 가 아니거나 남은 충돌이
   * 없으면 빈 배열.
   */
  openConflicts: number[];
}
/**
 * 내부판 철회·대체의 반환(단계 C 작업 C-4, 단계 F 설계 4.3). changes 는 이 변경이 실제로 쓴 행의 기록이고, 재생
 * (result.replayed)이면 아무것도 쓰지 않았으므로 null 이다. 공개 함수는 result 만 넘긴다 — MCP·REST 응답에 기록이
 * 새지 않게.
 */
export interface RecordedSharedMemoryMutation {
  result: SharedMemoryMutationResult;
  changes: SharedMemoryChangeSet | null;
}
type Operation = "update" | "retract" | "supersede";
type MutationInput = SharedMemoryMutationArgs & {
  content?: string; replacementId?: number; validFrom?: string | null; validUntil?: string | null;
};
type ValidityField = "validFrom" | "validUntil";
const VALIDITY_FIELDS: readonly ValidityField[] = ["validFrom", "validUntil"];

function validateValidity(args: MutationInput, operation: Operation): void {
  for (const field of VALIDITY_FIELDS) {
    const value = args[field];
    if (value === undefined) continue;
    if (operation !== "update") {
      throw new SharedMemoryMutationError("INVALID_INPUT", `${field} can only be changed by update`, args.nodeId);
    }
    if (value !== null && !sharedMemorySchema.shape[field].safeParse(value).success) {
      throw new SharedMemoryMutationError("INVALID_INPUT", `${field} must be an ISO 8601 date-time with a time zone offset, or null to clear it`, args.nodeId);
    }
  }
}

/** 고친 뒤의 유효기간 — 안 준 칸은 지금 값을 둔다. validFrom >= validUntil 이면 INVALID_INPUT(저장된 모양이 깨지지 않게). */
function applyValidity(state: SharedMemoryState, args: MutationInput): SharedMemoryState {
  const next: SharedMemoryState = { ...state };
  for (const field of VALIDITY_FIELDS) {
    const value = args[field];
    if (value === null) delete next[field];
    else if (value !== undefined) next[field] = value;
  }
  if (next.validFrom !== undefined && next.validUntil !== undefined && Date.parse(next.validFrom) >= Date.parse(next.validUntil)) {
    throw new SharedMemoryMutationError("INVALID_INPUT", "validUntil must be after validFrom", args.nodeId);
  }
  return next;
}

function validate(args: MutationInput, operation: Operation): void {
  if (!Number.isSafeInteger(args.nodeId) || args.nodeId <= 0 ||
      !Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 0 ||
      typeof args.requestId !== "string" || !args.requestId.trim() || args.requestId.length > 200 ||
      typeof args.actor !== "string" || !args.actor.trim() || args.actor.length > 200 ||
      (args.reason !== undefined && typeof args.reason !== "string")) {
    throw new SharedMemoryMutationError("INVALID_INPUT", "nodeId, expectedRevision, requestId and actor are required");
  }
  if (operation === "update" && (typeof args.content !== "string" || !args.content.trim())) {
    throw new SharedMemoryMutationError("INVALID_INPUT", "content must be a non-empty string", args.nodeId);
  }
  if (operation === "supersede" && (!Number.isSafeInteger(args.replacementId) || args.replacementId! <= 0 || args.replacementId === args.nodeId)) {
    throw new SharedMemoryMutationError("INVALID_INPUT", "replacementId must identify another memory", args.nodeId);
  }
  validateValidity(args, operation);
}

function readNode(store: SqliteMemoryStore, id: number): MemoryNode {
  const row = store.db.query("SELECT * FROM knowledge_nodes WHERE id = ?").get(id) as KnowledgeNodeRow | null;
  if (!row) throw new SharedMemoryMutationError("NOT_FOUND", `memory ${id} not found`, id);
  return rowToNode(row);
}

function replay(
  store: SqliteMemoryStore, args: MutationInput, hash: string, operation: Operation,
): SharedMemoryMutationResult | null {
  const row = store.db.query("SELECT actor, payload_hash, result_json FROM memory_mutations WHERE request_id = ?")
    .get(args.requestId) as { actor: string; payload_hash: string; result_json: string } | null;
  if (!row) return null;
  if (row.actor !== args.actor || row.payload_hash !== hash) {
    throw new SharedMemoryMutationError("CONFLICT", "requestId was already used for another mutation", args.nodeId);
  }
  const saved = JSON.parse(row.result_json) as SharedMemoryMutationResult;
  // openConflicts 는 "지금" 남은 열린 충돌이라 저장된 값을 그대로 재생하면 거짓이 될 수 있다
  // (재생 뒤 다른 mutation 이 또 다른 상대를 새로 열거나 닫았을 수 있다). supersede 재생이면
  // 채택된 기억(args.replacementId)의 현재 상태를 다시 계산한다 — 이 트랜잭션(또는 그 밖)의
  // 최신 DB 상태를 그대로 읽으므로 저장 시점 값보다 정직하다. supersede 가 아니면 애초에
  // 이 칸이 항상 빈 배열이었다(mutate 참고).
  const openConflicts = operation === "supersede"
    ? listOpenConflicts(store.db, [args.replacementId!]).get(args.replacementId!) ?? []
    : [];
  return { ...saved, openConflicts, replayed: true };
}

/**
 * 충돌 후보 채택(SL-3). 대체 기억이 disputed 이면, 충돌 검사가 이 대상과의 충돌로 표시한
 * 후보(대체 기억 -> 대상 contradicts 엣지)일 때만 active 로 되돌리고(revision+1) true 를
 * 돌려준다 — 사용자가 확인한 충돌을 supersede 한 번으로 해소한다. 다른 이유로 disputed 인
 * 기억(다른 기억과의 충돌 후보, 형식이 깨진 sharedMemory)은 대체 기억이 될 수 없다.
 * disputed 가 아니면 아무것도 하지 않는다. 호출자의 변경 트랜잭션 안에서 부른다.
 */
function adoptDisputedReplacement(
  store: SqliteMemoryStore, nodeId: number, replacementId: number, recorder: SharedMemoryChangeRecorder | undefined,
): boolean {
  const replacement = readNode(store, replacementId);
  const state = readSharedMemory(replacement.metadata);
  if (state.status !== "disputed") return false;
  const linked = store.db.query(`SELECT 1 FROM knowledge_edges
    WHERE source_id = ? AND target_id = ? AND relation = 'contradicts' LIMIT 1`).get(replacementId, nodeId);
  if (!linked || !sharedMemorySchema.safeParse(replacement.metadata.sharedMemory).success) {
    throw new SharedMemoryMutationError("INVALID_INPUT",
      `disputed replacement ${replacementId} is not a conflict candidate of memory ${nodeId}; ` +
        "only a disputed memory linked to it by a contradicts edge can replace it", nodeId);
  }
  recorder?.captureNodeBefore(store.db, replacementId);
  store.db.query("UPDATE knowledge_nodes SET metadata_json = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify({ ...replacement.metadata, sharedMemory: { ...state, status: "active", revision: state.revision + 1 } }),
      nowKst(), replacementId);
  return true;
}

function validateReplacement(store: SqliteMemoryStore, node: MemoryNode, replacementId: number): void {
  const replacement = readNode(store, replacementId);
  const visibleIds = readMemoryVisibility(store).allowedIds;
  if (visibleIds && !visibleIds.has(node.id)) {
    throw new SharedMemoryMutationError("INVALID_INPUT", "only a current memory can be replaced", node.id);
  }
  // 2026-12-08 단계 F 설계 4.4(R60) — 옛 글자값과 prj_ 번호도 같은 프로젝트로 본다(저장 쪽 묶음 규칙 한 벌).
  if (!isSameProjectSync(store, node.projectId, replacement.projectId) || (visibleIds && !visibleIds.has(replacementId))) {
    throw new SharedMemoryMutationError("INVALID_INPUT", "replacement must be current and in the same project", node.id);
  }
  // Edges point replacement -> old. Adding replacementId -> node.id must not
  // close an existing path node.id -> replacementId, including legacy edges.
  const cycle = store.db.query(`WITH RECURSIVE descendants(id) AS (
    SELECT target_id FROM knowledge_edges WHERE source_id = ? AND relation = 'supersedes'
    UNION SELECT e.target_id FROM knowledge_edges e JOIN descendants d ON e.source_id = d.id WHERE e.relation = 'supersedes'
  ) SELECT 1 FROM descendants WHERE id = ? LIMIT 1`).get(node.id, replacementId);
  if (cycle) throw new SharedMemoryMutationError("INVALID_INPUT", "replacement would create a cycle", node.id);
}

/**
 * recorder 는 retract·supersede 에서만 받는다(내부판 *Recorded). 주면 이 트랜잭션이 쓴 노드·행을 모으고, 마지막 노드
 * 쓰기 뒤에 finish 한다. 재생이면 finish 하지 않는다. onCommitting 은 recorder 와 함께만 받고, 원장 줄(memory_mutations)을
 * 쓴 뒤 같은 트랜잭션 안에서 부른다(판정 R111 Jx2-1). 재생이면 부르지 않는다.
 */
async function mutate(
  store: SqliteMemoryStore, input: MutationInput, operation: Operation, recorder?: SharedMemoryChangeRecorder,
  onCommitting?: SharedMemoryChangeCommitHook,
): Promise<SharedMemoryMutationResult> {
  if (recorder !== undefined && operation === "update") {
    throw new Error("shared memory mutation: change records are only collected for retract and supersede");
  }
  if (onCommitting !== undefined && recorder === undefined) {
    throw new Error("shared memory mutation: onCommitting needs a change recorder (retract and supersede only)");
  }
  validate(input, operation);
  const args = { ...input, ...(operation === "update" ? { content: toNfc(input.content!) } : {}) };
  const hash = createHash("sha256").update(JSON.stringify({
    operation, nodeId: args.nodeId, expectedRevision: args.expectedRevision,
    actor: args.actor, content: args.content ?? null, replacementId: args.replacementId ?? null,
    reason: args.reason ?? null,
    // 유효기간 칸은 준 때만 넣는다 — 본문만 고치는 기존 요청의 해시가 바뀌면 배포 전에 쓴 requestId 의 재시도가
    // CONFLICT 로 거절된다.
    ...(args.validFrom !== undefined ? { validFrom: args.validFrom } : {}),
    ...(args.validUntil !== undefined ? { validUntil: args.validUntil } : {}),
  })).digest("hex");
  const saved = replay(store, args, hash, operation);
  if (saved) return saved;
  // Reject missing nodes before embedding, but re-read and CAS after it. There
  // are no awaits between the authoritative read and ledger commit below.
  readNode(store, args.nodeId);
  const vector = operation === "update" ? await store.embedder.embed(nodeEmbeddingText(args.content!)) : undefined;
  const result = store.db.transaction((): SharedMemoryMutationResult => {
    const retried = replay(store, args, hash, operation);
    if (retried) return retried;
    const old = readNode(store, args.nodeId);
    const state = readSharedMemory(old.metadata);
    if (state.revision !== args.expectedRevision) {
      throw new SharedMemoryMutationError("CONFLICT", "memory changed since it was read", args.nodeId, state.revision);
    }
    if (state.status === "superseded") {
      throw new SharedMemoryMutationError("INVALID_INPUT", "superseded memory is historical; change its replacement instead", args.nodeId);
    }
    // 2026-12-08 단계 C 설계 7.3 — 철회된 기억(직접 철회와 계보 무효화 isLineageInvalidated 둘 다)은 고쳐서 되살리지
    // 않는다. 되돌리기는 단계 F 의 전용 역함수가 mutate 를 거치지 않고 한다(판정 R59), 그래서 이 거부는 update
    // 갈래에만 둔다.
    if (operation === "update" && (state.status === "retracted" || isLineageInvalidated(state))) {
      throw new SharedMemoryMutationError("INVALID_INPUT", "retracted memory cannot be edited", args.nodeId);
    }
    // 유효기간은 본문을 쓰기 전에 검사한다(어긋나면 아무것도 쓰지 않는다).
    const baseState = operation === "update" ? applyValidity(state, args) : state;
    let adoptedReplacement = false;
    if (operation === "supersede") {
      if (!isCurrentMemory(old.metadata)) throw new SharedMemoryMutationError("INVALID_INPUT", "only a current memory can be replaced", args.nodeId);
      // 채택한 충돌 후보는 active 가 된 뒤 아래 가시성·같은 프로젝트 검사를 똑같이 받는다.
      // 검사에 걸리면 트랜잭션이 채택까지 되돌린다.
      adoptedReplacement = adoptDisputedReplacement(store, old.id, args.replacementId!, recorder);
      validateReplacement(store, old, args.replacementId!);
    }
    let node = old;
    let affectedNodeIds: number[] | undefined;
    if (operation === "update") {
      if (node.sourceType === "document" || node.sourceType === "image_asset") {
        throw new SharedMemoryMutationError("INVALID_INPUT", "edit derived text instead of an asset node", node.id);
      }
      const edited = store.nodeRepo.editNodeContentPrepared({
        nodeId: args.nodeId, content: args.content!, expectedRevision: args.expectedRevision,
        editor: args.actor, editSource: "shared_memory", reason: args.reason,
      }, vector!)!;
      node = edited.node;
      affectedNodeIds = edited.affectedNodeIds;
    }
    // 2026-12-08 단계 C 설계 7.3 — update 는 지금 상태(active·disputed)를 그대로 둔다. 예전에는 disputed 를 조용히
    // active 로 바꿨다. 충돌 후보를 푸는 길은 "충돌 아님"·대체·철회다.
    const nextState: SharedMemoryState = {
      ...baseState, revision: state.revision + 1,
      status: operation === "retract" ? "retracted" : operation === "supersede" ? "superseded" : state.status,
    };
    // The client's own decision replaces a lineage invalidation record (invalidatedBy and its revision row).
    delete nextState.invalidatedBy;
    delete nextState.invalidatedByRevision;
    delete nextState.supersededBy;
    if (operation === "supersede") nextState.supersededBy = args.replacementId;
    recorder?.captureNodeBefore(store.db, node.id);
    store.db.query("UPDATE knowledge_nodes SET metadata_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ ...node.metadata, sharedMemory: nextState }), nowKst(), node.id);
    if (operation === "supersede") {
      const inserted = store.db.query(`INSERT OR IGNORE INTO knowledge_edges
        (source_id, target_id, relation, provenance, source_node_id, weight, created_at)
        VALUES (?, ?, 'supersedes', 'user_input', ?, 1, ?)`)
        .run(args.replacementId!, node.id, args.replacementId!, nowKst());
      if (inserted.changes > 0) {
        recorder?.noteInsertedRow("knowledge_edges", { source_id: args.replacementId!, target_id: node.id, relation: "supersedes" });
      }
    }
    // An update's revision row is written by editNodeContentPrepared, which also invalidated its derivatives.
    let revisionId: number | undefined;
    if (operation !== "update") {
      const revisionRow = store.db.query(`INSERT INTO memory_revisions
        (old_node_id, new_node_id, revision_type, reason, old_content, new_content, editor, edit_source, created_at)
        VALUES (?, ?, 'manual', ?, ?, ?, ?, 'shared_memory', ?)
        RETURNING id`)
        .get(node.id, args.replacementId ?? node.id, args.reason ?? operation, old.content,
          operation === "supersede" ? readNode(store, args.replacementId!).content : old.content, args.actor, nowKst()) as { id: number };
      revisionId = revisionRow.id;
    }
    // WP-B1-20U 설계 17.7 — 철회한 파생에 이 철회·대체의 이력 행 id 를 적는다(update 는 위 편집이 적었다).
    affectedNodeIds ??= [node.id, ...invalidateSharedMemoryDerivatives(store.db, old, revisionId, { actor: args.actor, recorder })];
    if (adoptedReplacement) affectedNodeIds.push(args.replacementId!);
    if (operation === "supersede" && readMemoryVisibility(store).allowedIds?.has(args.replacementId!) === false) {
      throw new SharedMemoryMutationError("INVALID_INPUT", "replacement depends on the source being replaced", node.id);
    }
    // 2026-12-08 단계 C 설계 5.3 — 철회·대체로 사라진 쪽의 충돌 상대가 주인 없는 disputed 로 남지 않게 같은 트랜잭션에서
    // 다시 판정한다(대상·연쇄 철회·채택된 대체 기억의 상대). 편집(update)은 editNodeContentPrepared 의 연쇄 철회가 맡는다.
    if (operation !== "update") {
      reconcileDisputedSync(store.db, conflictCounterpartIdsSync(store.db, affectedNodeIds), args.actor, undefined, recorder);
      recorder?.finish(store.db);
    } else if (args.validFrom !== undefined || args.validUntil !== undefined) {
      // 유효기간을 고쳐 이 기억이 기간 밖으로 나가면 더는 열린 충돌의 한쪽이 아니다 — 이 기억 때문에만 "확인 필요"였던
      // 상대를 같은 트랜잭션에서 다시 판정해 풀어 준다(작업 Cx2). 기간 안으로 돌아와도 상대를 다시 disputed 로 만들지 않는다.
      reconcileDisputedSync(store.db, conflictCounterpartIdsSync(store.db, [node.id]), args.actor);
    }
    // WP-B1-10(B1-08R Minor 2) — 채택된 대체 기억(args.replacementId)이 다른 옛 기억과도
    // contradicts 로 남아 있으면 그 id 를 회신에 실어 호출자가 사용자에게 남은 확인을
    // 알릴 수 있게 한다. 이 트랜잭션 안의 최신 쓰기(위 UPDATE 들)를 그대로 본다.
    const openConflicts = operation === "supersede"
      ? listOpenConflicts(store.db, [args.replacementId!]).get(args.replacementId!) ?? []
      : [];
    const committed: SharedMemoryMutationResult = {
      node: readNode(store, node.id), revision: nextState.revision, affectedNodeIds, replayed: false,
      openConflicts,
    };
    store.db.query(`INSERT INTO memory_mutations (request_id, node_id, actor, payload_hash, result_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(args.requestId, node.id, args.actor, hash, JSON.stringify(committed), nowKst());
    if (onCommitting !== undefined) onCommitting(store.db, recorder!.changeSet());
    return committed;
  })();
  if (!result.replayed) {
    store.nodeRepo.bumpDbRevision();
    store.nodeRepo.autoCleanupTrigger?.emit("node-edited");
  }
  return result;
}

export function updateSharedMemory(store: SqliteMemoryStore, args: UpdateSharedMemoryArgs): Promise<SharedMemoryMutationResult> {
  return withMemoryMutationLock(store, () => mutate(store, args, "update"));
}
export async function retractSharedMemory(store: SqliteMemoryStore, args: SharedMemoryMutationArgs): Promise<SharedMemoryMutationResult> {
  return (await retractSharedMemoryRecorded(store, args)).result;
}
export async function supersedeSharedMemory(store: SqliteMemoryStore, args: SupersedeSharedMemoryArgs): Promise<SharedMemoryMutationResult> {
  return (await supersedeSharedMemoryRecorded(store, args)).result;
}

/** 내부판 철회·대체의 선택 칸. onCommitting 은 변경과 같은 트랜잭션 안에서 불린다(SharedMemoryChangeCommitHook). */
export interface RecordedMutationOptions { onCommitting?: SharedMemoryChangeCommitHook }

async function recorded(
  store: SqliteMemoryStore, args: MutationInput, operation: "retract" | "supersede", options: RecordedMutationOptions = {},
): Promise<RecordedSharedMemoryMutation> {
  return withMemoryMutationLock(store, async () => {
    const recorder = new SharedMemoryChangeRecorder();
    const result = await mutate(store, args, operation, recorder, options.onCommitting);
    return { result, changes: result.replayed ? null : recorder.changeSet() };
  });
}
/** 내부판 철회 — 단계 F 정리 제안 승인이 되돌리기 근거로 쓴다. MCP·REST 에 내놓지 않는다. */
export function retractSharedMemoryRecorded(
  store: SqliteMemoryStore, args: SharedMemoryMutationArgs, options?: RecordedMutationOptions,
): Promise<RecordedSharedMemoryMutation> {
  return recorded(store, args, "retract", options);
}
/** 내부판 대체 — 단계 F 정리 제안 승인이 되돌리기 근거로 쓴다. MCP·REST 에 내놓지 않는다. */
export function supersedeSharedMemoryRecorded(
  store: SqliteMemoryStore, args: SupersedeSharedMemoryArgs, options?: RecordedMutationOptions,
): Promise<RecordedSharedMemoryMutation> {
  return recorded(store, args, "supersede", options);
}
