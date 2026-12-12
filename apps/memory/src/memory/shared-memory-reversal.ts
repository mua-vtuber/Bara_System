/**
 * memory/shared-memory-reversal.ts — 정리 제안 적용을 되돌리는 전용 역함수(2026-12-08 단계 F 설계 4.3, 판정 R59·R71).
 *
 * 적용 때 변경 함수(*Recorded)가 돌려준 바뀐 것 기록(SharedMemoryChangeSet)만 근거로 삼아 거꾸로 돌린다. 내용을 다시
 * 쓰는 길(mutate)을 지나지 않으므로 대체된 기억 수정 거부·철회된 기억 수정 거부에 걸리지 않는다. MCP 에 내놓지 않는다
 * (memory/events/layering.test.ts 가 mcp/ 의 import 를 막는다).
 *
 * 실행 조건(한 트랜잭션 안에서 먼저 본다): 기록의 모든 노드가 지금 status·revision·metadata_json 셋 다 적용 직후 값과
 * 같고(메타데이터는 글자 그대로), 넣은 행이 아직 있고, 지운 행의 키가 아직 없고, 고친 행이 적용 직후 값과 같다. 하나라도
 * 다르면 아무것도 바꾸지 않고 SharedMemoryReversalStaleError(CLEANUP_UNDO_STALE, 바뀐 기억 번호).
 *
 * 되돌리는 일: 노드 메타데이터를 적용 전 값으로 쓰되 sharedMemory.revision 만 적용 직후 + 1 로 올린다(R71 R-H1 — revision 은
 * 내려가지 않는다). updated_at 은 되돌린 시각. 넣은 행은 지우고, 지운 행은 전 칸 그대로(요약 행은 rowid 까지) 다시 넣고,
 * 고친 행은 적용 전 값으로. memory_revisions 에 한 줄(revision_type 'manual', edit_source 'cleanup_undo'),
 * memory_mutations 에 재생 표지 한 줄. 기록 표 두 개의 옛 줄은 지우지 않는다.
 */
import { createHash } from "node:crypto";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { SqliteMemoryStore } from "../db/store.ts";
import { nowKst } from "../db/store-internal/helpers.ts";
import { readSharedMemory } from "./shared-memory-contract.ts";
import type { SharedMemoryChangeSet } from "./shared-memory-change-set.ts";
import { withMemoryMutationLock } from "./shared-memory-mutation-lock.ts";

/** memory_revisions.edit_source 값 — 정리 제안 되돌리기. */
export const CLEANUP_UNDO_EDIT_SOURCE = "cleanup_undo";
export const CLEANUP_UNDO_STALE_CODE = "CLEANUP_UNDO_STALE";

/**
 * 기록에 나올 수 있는 표와, 행이 "있는가"를 가릴 키 묶음. 어느 키 묶음으로든 같은 행이 있으면 있는 것으로 본다
 * (지운 엣지를 다시 넣을 때 id 도, (source_id, target_id, relation) 고유 키도 비어 있어야 한다).
 */
const ROW_TABLE_KEYS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  knowledge_edges: [["id"], ["source_id", "target_id", "relation"]],
  chunk_summaries: [["rowid"], ["summary_id"]],
  relation_summaries: [["rowid"], ["summary_id"]],
  chunk_summary_vec: [["summary_rowid"]],
  relation_summary_vec: [["summary_rowid"]],
  concept_edges: [["source_concept_id", "target_concept_id", "relation"]],
  documents: [["document_id"]],
};
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export class SharedMemoryReversalError extends Error {
  constructor(message: string) {
    super(`shared memory reversal: ${message}`);
    this.name = "SharedMemoryReversalError";
  }
}

/** 적용 뒤 무엇인가 바뀌어 되돌릴 수 없다 — 아무것도 바꾸지 않았다. */
export class SharedMemoryReversalStaleError extends Error {
  readonly code = CLEANUP_UNDO_STALE_CODE;
  constructor(readonly changedNodeIds: number[], readonly staleRows: Array<{ table: string; reason: string }>) {
    super(changedNodeIds.length > 0
      ? `적용 뒤 바뀐 기억이 있어 되돌리지 않았습니다: ${changedNodeIds.map((id) => `#${id}`).join(", ")}`
      : `적용 뒤 바뀐 연결·요약 행이 있어 되돌리지 않았습니다: ${staleRows.map((row) => `${row.table}(${row.reason})`).join(", ")}`);
    this.name = "SharedMemoryReversalStaleError";
  }
}

export interface ReverseSharedMemoryOptions {
  actor: string;
  /** memory_revisions.reason — 예: "정리 제안 <id> 되돌리기". */
  reason: string;
  /** memory_mutations.request_id — 예: "cleanup-undo:<proposalId>". 같은 값으로 다시 부르면 재생한다. */
  requestId: string;
  /** memory_revisions·memory_mutations 줄을 매달 기억(제안의 대상 기억). */
  nodeId: number;
}

export interface ReverseSharedMemoryResult {
  replayed: boolean;
  revertedNodeIds: number[];
  removedRows: number;
  reinsertedRows: number;
  restoredRows: number;
}

// ── 기록 직렬화 — 벡터 칸(Uint8Array)을 JSON 저장(저널)에서 잃지 않게 ─────────────

const BYTES_TAG = "$bytes";

/** 저널에 담을 JSON 글. Uint8Array 칸은 {"$bytes": base64} 로 바꾼다. */
export function serializeChangeSet(changeSet: SharedMemoryChangeSet): string {
  return JSON.stringify(changeSet, (_key, value: unknown) =>
    value instanceof Uint8Array ? { [BYTES_TAG]: Buffer.from(value).toString("base64") } : value);
}

/** serializeChangeSet 의 반대. 모양이 어긋나면 이름 붙은 오류. */
export function parseChangeSet(value: unknown): SharedMemoryChangeSet {
  const revived = JSON.parse(JSON.stringify(value), (_key, v: unknown) => {
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const entries = Object.keys(v as Record<string, unknown>);
      const bytes = (v as Record<string, unknown>)[BYTES_TAG];
      if (entries.length === 1 && typeof bytes === "string") return new Uint8Array(Buffer.from(bytes, "base64"));
    }
    return v;
  }) as Partial<SharedMemoryChangeSet> | null;
  if (revived === null || typeof revived !== "object" || !Array.isArray(revived.nodes) || !Array.isArray(revived.insertedRows)
    || !Array.isArray(revived.deletedRows) || !Array.isArray(revived.updatedRows)) {
    throw new SharedMemoryReversalError("change record is missing nodes/insertedRows/deletedRows/updatedRows");
  }
  return revived as SharedMemoryChangeSet;
}

// ── 행 도우미 ─────────────────────────────────────────────────────────────────

function tableKeys(table: string): readonly (readonly string[])[] {
  const keys = ROW_TABLE_KEYS[table];
  if (keys === undefined) throw new SharedMemoryReversalError(`table ${table} cannot be reversed`);
  return keys;
}

function columns(row: Record<string, unknown>): string[] {
  const names = Object.keys(row);
  for (const name of names) if (!IDENTIFIER.test(name)) throw new SharedMemoryReversalError(`bad column name ${name}`);
  return names;
}

function bind(value: unknown): SQLQueryBindings {
  if (value === undefined) throw new SharedMemoryReversalError("record holds an undefined column value");
  return value as SQLQueryBindings;
}

/** 키 칸 조건 — 빈 값은 IS NULL 로, 나머지는 = 로(sqlite-vec 가상 표는 기본 키 = 비교만 받는다). 자리표시자 순서는 names. */
function whereKey(key: Record<string, unknown>, names: readonly string[]): string {
  return names.map((n) => (key[n] === null ? `${n} IS ?` : `${n} = ?`)).join(" AND ");
}

function rowExists(db: Database, table: string, key: Record<string, unknown>): boolean {
  const names = columns(key);
  // dynamic SQL: table·column names are checked against ROW_TABLE_KEYS·IDENTIFIER above
  return db.prepare(`SELECT 1 FROM ${table} WHERE ${whereKey(key, names)} LIMIT 1`)
    .get(...names.map((n) => bind(key[n]))) !== null;
}

/** 지운 행이 지금 키 묶음 하나로라도 다시 있는가. */
function deletedRowPresent(db: Database, table: string, row: Record<string, unknown>): boolean {
  return tableKeys(table).some((keySet) => {
    if (!keySet.every((k) => Object.hasOwn(row, k))) return false;
    return rowExists(db, table, Object.fromEntries(keySet.map((k) => [k, row[k]])));
  });
}

function currentColumns(db: Database, table: string, key: Record<string, unknown>, wanted: string[]): Record<string, unknown> | null {
  const names = columns(key);
  const select = wanted.filter((n) => IDENTIFIER.test(n));
  if (select.length !== wanted.length) throw new SharedMemoryReversalError("bad column name in updated row");
  // dynamic SQL: names checked above
  return db.prepare(`SELECT ${select.join(", ")} FROM ${table} WHERE ${whereKey(key, names)}`)
    .get(...names.map((n) => bind(key[n]))) as Record<string, unknown> | null;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Uint8Array && b instanceof Uint8Array) return Buffer.from(a).equals(Buffer.from(b));
  return a === b;
}

/** 적용 전 메타데이터에 revision 만 적용 직후 + 1 로 올린 글. sharedMemory 칸이 없던 노드는 { revision } 만 둔다(기본값과 같은 뜻). */
function restoredMetadata(id: number, beforeJson: string, afterRevision: number): string {
  const metadata = JSON.parse(beforeJson) as Record<string, unknown>;
  const shared = metadata.sharedMemory;
  if (shared !== undefined && (shared === null || typeof shared !== "object" || Array.isArray(shared))) {
    throw new SharedMemoryReversalError(`node ${id} had a sharedMemory value that is not an object; its revision cannot be raised`);
  }
  return JSON.stringify({ ...metadata, sharedMemory: { ...(shared as Record<string, unknown> | undefined), revision: afterRevision + 1 } });
}

// ── 본체 ─────────────────────────────────────────────────────────────────────

/** 실행 조건 검사 — 다르면 SharedMemoryReversalStaleError. */
function assertUnchangedSinceApply(db: Database, changeSet: SharedMemoryChangeSet): void {
  const changedNodeIds: number[] = [];
  const staleRows: Array<{ table: string; reason: string }> = [];
  const selectNode = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?");
  for (const node of changeSet.nodes) {
    const row = selectNode.get(node.id) as { metadata_json: string } | null;
    if (row === null) { changedNodeIds.push(node.id); continue; }
    const state = readSharedMemory(JSON.parse(row.metadata_json) as Record<string, unknown>);
    if (row.metadata_json !== node.after.metadataJson || state.status !== node.after.status || state.revision !== node.after.revision) {
      changedNodeIds.push(node.id);
    }
  }
  for (const inserted of changeSet.insertedRows) {
    tableKeys(inserted.table);
    if (!rowExists(db, inserted.table, inserted.key)) staleRows.push({ table: inserted.table, reason: "inserted row is gone" });
  }
  for (const deleted of changeSet.deletedRows) {
    if (deletedRowPresent(db, deleted.table, deleted.row)) staleRows.push({ table: deleted.table, reason: "deleted row is back" });
  }
  for (const updated of changeSet.updatedRows) {
    tableKeys(updated.table);
    const now = currentColumns(db, updated.table, updated.key, Object.keys(updated.after));
    if (now === null || Object.keys(updated.after).some((k) => !sameValue(now[k], updated.after[k]))) {
      staleRows.push({ table: updated.table, reason: "updated row changed again" });
    }
  }
  if (changedNodeIds.length > 0 || staleRows.length > 0) {
    throw new SharedMemoryReversalStaleError([...new Set(changedNodeIds)].sort((a, b) => a - b), staleRows);
  }
}

/**
 * 바뀐 것 기록을 거꾸로 돌린다 — 자기 트랜잭션 하나(호출자 트랜잭션 안이면 저장점). 쓰기 잠금·검색 캐시 키·이벤트는
 * reverseSharedMemoryChanges 가 맡는다. 같은 requestId 로 이미 되돌렸으면 아무것도 바꾸지 않고 replayed:true.
 */
export function reverseSharedMemoryChangesSync(
  db: Database, changeSet: SharedMemoryChangeSet, options: ReverseSharedMemoryOptions,
): ReverseSharedMemoryResult {
  if (changeSet.nodes.length === 0) throw new SharedMemoryReversalError("change record has no node to reverse");
  const payloadHash = createHash("sha256").update(serializeChangeSet(changeSet)).digest("hex");
  return db.transaction((): ReverseSharedMemoryResult => {
    const saved = db.query("SELECT actor, payload_hash, result_json FROM memory_mutations WHERE request_id = ?")
      .get(options.requestId) as { actor: string; payload_hash: string; result_json: string } | null;
    if (saved !== null) {
      if (saved.actor !== options.actor || saved.payload_hash !== payloadHash) {
        throw new SharedMemoryReversalError(`requestId ${options.requestId} was already used for another change`);
      }
      return { ...(JSON.parse(saved.result_json) as ReverseSharedMemoryResult), replayed: true };
    }
    assertUnchangedSinceApply(db, changeSet);
    const now = nowKst();
    let removedRows = 0;
    for (const inserted of changeSet.insertedRows) {
      const names = columns(inserted.key);
      // dynamic SQL: table checked by tableKeys in assertUnchangedSinceApply, columns by IDENTIFIER
      removedRows += db.prepare(`DELETE FROM ${inserted.table} WHERE ${whereKey(inserted.key, names)}`)
        .run(...names.map((n) => bind(inserted.key[n]))).changes;
    }
    for (const deleted of changeSet.deletedRows) {
      const names = columns(deleted.row);
      // dynamic SQL: same checks; rowid is listed explicitly so summary rows reconnect to their vector rows
      db.prepare(`INSERT INTO ${deleted.table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
        .run(...names.map((n) => bind(deleted.row[n])));
    }
    for (const updated of changeSet.updatedRows) {
      const sets = columns(updated.before);
      const keys = columns(updated.key);
      // dynamic SQL: same checks
      db.prepare(`UPDATE ${updated.table} SET ${sets.map((n) => `${n} = ?`).join(", ")} WHERE ${whereKey(updated.key, keys)}`)
        .run(...sets.map((n) => bind(updated.before[n])), ...keys.map((n) => bind(updated.key[n])));
    }
    const writeNode = db.query("UPDATE knowledge_nodes SET metadata_json = ?, updated_at = ? WHERE id = ?");
    for (const node of changeSet.nodes) {
      writeNode.run(restoredMetadata(node.id, node.before.metadataJson, node.after.revision), now, node.id);
    }
    const anchor = db.query("SELECT content FROM knowledge_nodes WHERE id = ?").get(options.nodeId) as { content: string } | null;
    if (anchor === null) throw new SharedMemoryReversalError(`anchor memory ${options.nodeId} not found`);
    db.query(`INSERT INTO memory_revisions
      (old_node_id, new_node_id, revision_type, reason, old_content, new_content, editor, edit_source, created_at)
      VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?)`)
      .run(options.nodeId, options.nodeId, options.reason, anchor.content, anchor.content, options.actor, CLEANUP_UNDO_EDIT_SOURCE, now);
    const result: ReverseSharedMemoryResult = {
      replayed: false,
      revertedNodeIds: changeSet.nodes.map((node) => node.id),
      removedRows,
      reinsertedRows: changeSet.deletedRows.length,
      restoredRows: changeSet.updatedRows.length,
    };
    db.query(`INSERT INTO memory_mutations (request_id, node_id, actor, payload_hash, result_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(options.requestId, options.nodeId, options.actor, payloadHash, JSON.stringify(result), now);
    return result;
  })();
}

/**
 * 쓰기 잠금 + 한 트랜잭션 + 뒤에 검색 캐시 키(bumpDbRevision)·자동 정리 신호(node-edited). onReversed 는 같은 트랜잭션
 * 안에서 부른다(정리 제안 저널·상태를 되돌리기와 함께 커밋하려고). 재생이어도 부른다.
 */
export async function reverseSharedMemoryChanges(
  store: SqliteMemoryStore,
  args: ReverseSharedMemoryOptions & { changeSet: SharedMemoryChangeSet; onReversed?: (db: Database, result: ReverseSharedMemoryResult) => void },
): Promise<ReverseSharedMemoryResult> {
  return withMemoryMutationLock(store, async () => {
    const db = store.db;
    const result = db.transaction(() => {
      const reversed = reverseSharedMemoryChangesSync(db, args.changeSet, args);
      args.onReversed?.(db, reversed);
      return reversed;
    })();
    if (!result.replayed) {
      store.nodeRepo.bumpDbRevision();
      store.nodeRepo.autoCleanupTrigger?.emit("node-edited");
    }
    return result;
  });
}
