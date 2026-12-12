/**
 * memory/shared-memory-change-set.ts — 철회·대체 한 번이 실제로 바꾼 것의 기록(2026-12-08 단계 C 작업 C-4, 단계 F 설계 4.3).
 *
 * 단계 F 의 정리 제안 되돌리기(reverseSharedMemoryChangesSync)는 이 기록 하나만 근거로 삼는다. 그래서 기록은
 * 트랜잭션 안에서 실제로 쓴 행으로만 만든다:
 *   - nodes: 메타데이터를 쓴 노드마다 쓰기 직전 값(before)과, 트랜잭션 안 마지막 노드 쓰기 뒤에 다시 읽은 값(after).
 *     대상·adoptDisputedReplacement 로 상태가 바뀐 대체 기억·연쇄 철회된 파생물·계보에서 떼어 내며 extractedTo 를 고친
 *     노드·재판정으로 확인 필요가 풀린 기억이 모두 들어간다.
 *   - insertedRows: 새로 넣은 행의 표와 키(supersedes 엣지 등). memory_revisions·memory_mutations 행은 넣지 않는다 —
 *     되돌리기가 이력과 재생 장부를 지우면 안 된다(판정 R71 R-M2).
 *   - deletedRows: 지우기 직전에 읽은 행 전 칸(계보 엣지, chunk_summaries·relation_summaries 와 그 벡터 짝 표,
 *     concept_edges 의 llm_relation). 요약 행은 벡터 짝과 이어 주는 rowid 칸을 함께 담는다.
 *   - updatedRows: 노드가 아닌 표의 칸 변경(documents.has_summary) — 실제로 값이 바뀐 행만.
 *
 * 수집기(SharedMemoryChangeRecorder)를 넘기지 않으면 변경 함수는 아무것도 모으지 않는다(구현은 한 벌).
 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import { rowToNode } from "../db/store-internal/helpers.ts";
import { inIdBatches, sqlPlaceholders } from "../db/store-internal/id-batches.ts";
import { readSharedMemory } from "./shared-memory-contract.ts";

export interface SharedMemoryNodeChange {
  id: number;
  /** 이 트랜잭션에서 처음 쓰기 직전의 값. knowledge_nodes.updated_at 은 빈 칸일 수 있다. */
  before: { metadataJson: string; updatedAt: string | null };
  /** 트랜잭션 안 마지막 노드 쓰기 뒤에 읽은 값. 되돌리기는 지금 값이 이것과 글자 그대로 같을 때만 한다. */
  after: { status: string; revision: number; metadataJson: string };
}

export interface SharedMemoryChangeSet {
  nodes: SharedMemoryNodeChange[];
  insertedRows: Array<{ table: string; key: Record<string, unknown> }>;
  deletedRows: Array<{ table: string; row: Record<string, unknown> }>;
  updatedRows: Array<{ table: string; key: Record<string, unknown>; before: Record<string, unknown>; after: Record<string, unknown> }>;
}

/**
 * 변경 함수(*Recorded)가 자기 트랜잭션을 커밋하기 직전, 같은 트랜잭션 안에서 부르는 갈고리(판정 R111 Jx2-1).
 * 정리 제안 승인이 저널 줄·제안 상태를 기억 변경과 함께 커밋하려고 쓴다 — 갈고리가 던지면 기억 변경까지 되돌아간다.
 * 재생(이미 적용된 requestId)이면 아무것도 쓰지 않았으므로 부르지 않는다.
 */
export type SharedMemoryChangeCommitHook = (db: Database, changes: SharedMemoryChangeSet) => void;

/** 요약 표와 그 벡터 짝 표. 요약 행을 지우면 삭제 트리거가 summary_rowid 가 같은 벡터 행을 지운다. */
const SUMMARY_VECTOR_TABLES = {
  chunk_summaries: "chunk_summary_vec",
  relation_summaries: "relation_summary_vec",
} as const;
export type SummaryTable = keyof typeof SUMMARY_VECTOR_TABLES;

/** 기록 대상이 아닌 표 — 되돌리기가 이력과 재생 장부를 지우지 않게(판정 R71 R-M2). */
const UNRECORDED_TABLES: ReadonlySet<string> = new Set(["memory_revisions", "memory_mutations"]);

export class SharedMemoryChangeRecordError extends Error {
  constructor(message: string) {
    super(`shared memory change record: ${message}`);
    this.name = "SharedMemoryChangeRecordError";
  }
}

/**
 * 변경 함수에 넘기는 수집기. 쓰기 직전에 before 를, 마지막 노드 쓰기 뒤에 finish 로 after 를 모은다.
 * 한 번의 철회·대체에 하나씩 만든다.
 */
export class SharedMemoryChangeRecorder {
  private readonly before = new Map<number, SharedMemoryNodeChange["before"]>();
  private readonly inserted: SharedMemoryChangeSet["insertedRows"] = [];
  private readonly deleted: SharedMemoryChangeSet["deletedRows"] = [];
  private readonly updated: SharedMemoryChangeSet["updatedRows"] = [];
  private finished: SharedMemoryChangeSet | null = null;

  /** 이미 읽어 둔 행으로 쓰기 직전 값을 남긴다. 같은 노드를 두 번 쓰면 처음 값만 남는다. */
  noteNodeBefore(id: number, before: SharedMemoryNodeChange["before"]): void {
    if (!this.before.has(id)) this.before.set(id, before);
  }

  /** 쓰기 직전 값을 DB 에서 읽어 남긴다. 노드가 없으면 오류 — 쓰려는 노드는 있어야 한다. */
  captureNodeBefore(db: Database, id: number): void {
    if (this.before.has(id)) return;
    const row = db.query("SELECT metadata_json, updated_at FROM knowledge_nodes WHERE id = ?")
      .get(id) as { metadata_json: string; updated_at: string | null } | null;
    if (row === null) throw new SharedMemoryChangeRecordError(`node ${id} to be written does not exist`);
    this.before.set(id, { metadataJson: row.metadata_json, updatedAt: row.updated_at ?? null });
  }

  noteInsertedRow(table: string, key: Record<string, unknown>): void {
    if (UNRECORDED_TABLES.has(table)) throw new SharedMemoryChangeRecordError(`${table} rows are never recorded`);
    this.inserted.push({ table, key });
  }

  noteUpdatedRow(table: string, key: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>): void {
    this.updated.push({ table, key, before, after });
  }

  /** 지우기 직전에 같은 조건으로 읽은 행 전 칸을 남긴다. where·params 는 지우는 DELETE 와 같아야 한다. */
  captureDeletedRows(db: Database, table: string, where: string, params: SQLQueryBindings[]): void {
    // dynamic SQL: table·where 는 호출하는 코드의 리터럴이다(HTTP 입력 아님)
    const rows = db.prepare(`SELECT * FROM ${table} WHERE ${where}`).all(...params) as Array<Record<string, unknown>>;
    for (const row of rows) this.deleted.push({ table, row });
  }

  /**
   * 요약 행을 지우기 직전에 읽어 남긴다 — 요약 행 전 칸에 rowid 를 더하고, 삭제 트리거가 함께 지울 벡터 짝 행
   * (summary_rowid·embedding)도 남긴다.
   */
  captureDeletedSummaries(db: Database, table: SummaryTable, where: string, params: SQLQueryBindings[]): void {
    // dynamic SQL: table·where 는 호출하는 코드의 리터럴이다(HTTP 입력 아님)
    const rows = db.prepare(`SELECT rowid AS rowid, * FROM ${table} WHERE ${where}`)
      .all(...params) as Array<Record<string, unknown> & { rowid: number }>;
    const vectorTable = SUMMARY_VECTOR_TABLES[table];
    const selectVector = db.prepare(`SELECT summary_rowid, embedding FROM ${vectorTable} WHERE summary_rowid = ?`);
    for (const row of rows) {
      this.deleted.push({ table, row });
      const vector = selectVector.get(row.rowid) as Record<string, unknown> | null;
      if (vector !== null) this.deleted.push({ table: vectorTable, row: vector });
    }
  }

  /**
   * 트랜잭션 안, 마지막 노드 쓰기 뒤에 부른다. before 를 남긴 노드마다 지금 값을 묶음으로 읽어 after 를 채운다.
   * 남긴 노드가 사라졌으면 오류 — 철회·대체는 노드를 지우지 않는다.
   */
  finish(db: Database): SharedMemoryChangeSet {
    const ids = [...this.before.keys()].sort((a, b) => a - b);
    const rows = new Map<number, KnowledgeNodeRow>();
    for (const batch of inIdBatches(ids)) {
      // dynamic SQL: placeholder count varies, keep prepare()
      const found = db.prepare(`SELECT * FROM knowledge_nodes WHERE id IN (${sqlPlaceholders(batch.length)})`)
        .all(...batch) as KnowledgeNodeRow[];
      for (const row of found) rows.set(row.id, row);
    }
    const nodes = ids.map((id): SharedMemoryNodeChange => {
      const row = rows.get(id);
      if (row === undefined) throw new SharedMemoryChangeRecordError(`recorded node ${id} disappeared before the change finished`);
      const state = readSharedMemory(rowToNode(row).metadata);
      return {
        id,
        before: this.before.get(id)!,
        after: { status: state.status, revision: state.revision, metadataJson: row.metadata_json },
      };
    });
    this.finished = { nodes, insertedRows: [...this.inserted], deletedRows: [...this.deleted], updatedRows: [...this.updated] };
    return this.finished;
  }

  /** finish 가 만든 기록. 아직 부르지 않았으면 오류(재생처럼 아무것도 쓰지 않은 변경은 호출자가 null 로 다룬다). */
  changeSet(): SharedMemoryChangeSet {
    if (this.finished === null) throw new SharedMemoryChangeRecordError("finish() was not called inside the change transaction");
    return this.finished;
  }
}
