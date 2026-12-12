/**
 * memory/concept-alias-undo.ts — 별칭 합치기 되돌리기와 합친 기록 목록(2026-12-08 단계 F 설계 8.6, 작업 F2f).
 *
 * 대시보드 "합치기"가 정리 저널(item_key='alias_merge')에 남긴 합치기 직전 상태
 * (db/store-internal/concept-alias-merge-snapshot.ts)로 합치기를 되돌린다.
 *
 * 되돌리기는 한 트랜잭션이고, 아래가 모두 맞을 때만 한다(R59 원칙 — 하나라도 다르면 아무것도 바꾸지 않고 거절):
 *   - 대상 개념이 합친 직후 상태와 같다(updated_at 을 뺀 전 칸 — 별칭·사용 수·역할 표지 포함).
 *   - 합치기가 옮긴 엣지가 아직 대상을 가리킨다(합친 뒤 키의 행이 있다).
 *   - 원천 개념의 이름·id 가 다시 쓰이지 않았다(name UNIQUE).
 *   - 합치기가 지운 행을 다시 넣을 자리가 비어 있고, 그 행의 부모 행(글·항목·개념)이 살아 있다.
 * 되돌리는 일: 원천 개념 행·벡터 다시 넣기 → 대상 개념 행·벡터를 합치기 전 값으로 → 옮긴 엣지의 끝을 원천으로
 * → 지운 행 다시 넣기 → 합친 제안 행을 상태 'rejected' 로 다시 넣기(사용자가 합치기를 무른 것, 설계 13장 Q1)
 * → 저널 item_key='alias_merge_undo'. 트랜잭션 뒤 bumpDbRevision.
 *
 * REST 전용(전체 권한 토큰만). MCP 에 내놓지 않는다.
 */
import type { Database } from "bun:sqlite";
import type { SqliteMemoryStore } from "../db/store.ts";
import { nowKst } from "../db/store-internal/helpers.ts";
import { ALIAS_MERGE_TOUCHED_TABLES, type AliasMergeTouchedTable } from "../db/store-internal/concept-merge-query.ts";
import {
  ALIAS_MERGE_JOURNAL_KEY,
  ALIAS_MERGE_UNDO_JOURNAL_KEY,
  decodeVector,
  parseAliasMergeSnapshot,
  type AliasMergeSnapshot,
  type SnapshotConcept,
  type SnapshotRow,
} from "../db/store-internal/concept-alias-merge-snapshot.ts";

export type ConceptAliasUndoErrorCode = "NOT_FOUND" | "NO_SNAPSHOT" | "ALREADY_UNDONE" | "STATE_CHANGED";

/** 되돌리기를 하지 않은 이유. REST 는 NOT_FOUND 를 404, 나머지를 409 로 돌려준다. */
export class ConceptAliasUndoError extends Error {
  override readonly name = "ConceptAliasUndoError";
  constructor(
    readonly code: ConceptAliasUndoErrorCode,
    message: string,
    readonly changedConceptNames: string[] = [],
    readonly changedEdgeCount = 0,
  ) {
    super(message);
  }
}

export interface ConceptAliasUndoResult {
  suggestionId: string;
  sourceConceptId: string;
  sourceConceptName: string;
  targetConceptId: string;
  targetConceptName: string;
  /** 끝을 원천으로 되돌린 엣지 수. */
  revertedEdges: number;
  /** 다시 넣은 행 수(지웠던 엣지·연쇄 삭제된 행). 합친 제안 행은 세지 않는다. */
  reinsertedRows: number;
}

/** 합친 기록 한 건. undoable=false 는 이 기능 전에 합쳐 스냅샷이 없는 제안이다. */
export interface ConceptAliasMergeEntry {
  suggestionId: string;
  sourceConceptName: string;
  targetConceptName: string;
  cosine: number | null;
  mergedAt: string | null;
  undoable: boolean;
}

const KEEP_ON_COMPARE = new Set(["updated_at"]);

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function keyWhere(spec: AliasMergeTouchedTable): string {
  return spec.keyColumns.map((column) => `${quoteIdent(column)} = ?`).join(" AND ");
}

function keyValues(spec: AliasMergeTouchedTable, row: SnapshotRow): Array<string | number | null> {
  return spec.keyColumns.map((column) => {
    if (!(column in row)) throw new Error(`별칭 합치기 기록의 ${spec.table} 행에 키 칸 ${column} 이 없습니다`);
    return row[column]!;
  });
}

function tableSpec(table: string): AliasMergeTouchedTable {
  const spec = ALIAS_MERGE_TOUCHED_TABLES.find((candidate) => candidate.table === table);
  if (!spec) throw new Error(`별칭 합치기 기록에 알 수 없는 표 ${table} 이 있습니다`);
  return spec;
}

function rowExists(db: Database, spec: AliasMergeTouchedTable, row: SnapshotRow): boolean {
  return db.query(`SELECT 1 FROM ${spec.table} WHERE ${keyWhere(spec)}`).get(...keyValues(spec, row)) !== null;
}

function parentsAlive(db: Database, spec: AliasMergeTouchedTable, row: SnapshotRow, sourceConceptId: string): boolean {
  return spec.parents.every((parent) => {
    const value = row[parent.column];
    if (value === null || value === undefined) return true;
    if (parent.refTable === "concept_nodes" && value === sourceConceptId) return true;
    return db.query(`SELECT 1 FROM ${parent.refTable} WHERE ${quoteIdent(parent.refColumn)} = ?`).get(value) !== null;
  });
}

function insertRow(db: Database, table: string, row: SnapshotRow, rowid?: number): number {
  const columns = Object.keys(row);
  const names = (rowid === undefined ? columns : ["rowid", ...columns]).map(quoteIdent).join(", ");
  const values = rowid === undefined ? columns.map((c) => row[c]!) : [rowid, ...columns.map((c) => row[c]!)];
  const result = db
    // dynamic SQL: column list varies by table, keep prepare()
    .prepare(`INSERT INTO ${table} (${names}) VALUES (${values.map(() => "?").join(", ")})`)
    .run(...values);
  return Number(result.lastInsertRowid);
}

function sameConceptState(current: SnapshotRow, expected: SnapshotRow): boolean {
  const columns = new Set([...Object.keys(current), ...Object.keys(expected)]);
  for (const column of columns) {
    if (KEEP_ON_COMPARE.has(column)) continue;
    if (current[column] !== expected[column]) return false;
  }
  return true;
}

function readJournal(db: Database, suggestionId: string, itemKey: string): { detail: string | null } | null {
  return db.query(
    "SELECT detail FROM cleanup_proposal_item_journal WHERE proposal_id = ? AND item_key = ?",
  ).get(suggestionId, itemKey) as { detail: string | null } | null;
}

/** 실행 조건을 모두 본다. 다른 것이 있으면 바뀐 개념 이름과 엣지 수를 담아 STATE_CHANGED. */
function assertUndoable(db: Database, snapshot: AliasMergeSnapshot): void {
  const sourceId = snapshot.source.row.concept_id as string;
  const sourceName = snapshot.source.row.name as string;
  const targetId = snapshot.targetBefore.row.concept_id as string;
  const changedNames: string[] = [];

  const targetNow = db.query("SELECT * FROM concept_nodes WHERE concept_id = ?").get(targetId) as SnapshotRow | null;
  if (!targetNow || !sameConceptState(targetNow, snapshot.targetAfter!)) {
    changedNames.push((targetNow?.name ?? snapshot.targetAfter!.name) as string);
  }
  const sourceTaken = db.query("SELECT 1 FROM concept_nodes WHERE concept_id = ? OR name = ?").get(sourceId, sourceName);
  if (sourceTaken !== null) changedNames.push(sourceName);

  let changedEdges = 0;
  for (const moved of snapshot.moved) {
    if (!rowExists(db, tableSpec(moved.table), moved.afterKey)) changedEdges += 1;
  }
  const reinsert = [...snapshot.deleted, { table: "concept_alias_suggestions", row: snapshot.suggestion }];
  for (const item of reinsert) {
    const spec = tableSpec(item.table);
    if (rowExists(db, spec, item.row) || !parentsAlive(db, spec, item.row, sourceId)) changedEdges += 1;
  }

  if (changedNames.length > 0 || changedEdges > 0) {
    throw new ConceptAliasUndoError(
      "STATE_CHANGED",
      `합친 뒤 바뀐 것이 있어 되돌리지 않았습니다(바뀐 개념: ${changedNames.join(", ") || "없음"}, ` +
        `바뀐 엣지·행: ${changedEdges}개)`,
      changedNames,
      changedEdges,
    );
  }
}

function writeVector(db: Database, table: "concept_vec" | "concept_siglip_vec", rowid: number, b64: string | null): void {
  db.run(`DELETE FROM ${table} WHERE concept_rowid = ?`, [rowid]);
  if (b64 !== null) db.run(`INSERT INTO ${table}(concept_rowid, embedding) VALUES (?, ?)`, [rowid, decodeVector(b64)]);
}

function restoreSource(db: Database, source: SnapshotConcept): void {
  const rowidFree = db.query("SELECT 1 FROM concept_nodes WHERE rowid = ?").get(source.rowid) === null;
  const rowid = insertRow(db, "concept_nodes", source.row, rowidFree ? source.rowid : undefined);
  writeVector(db, "concept_vec", rowid, source.vec);
  writeVector(db, "concept_siglip_vec", rowid, source.siglipVec);
}

function restoreTarget(db: Database, target: SnapshotConcept): void {
  const columns = Object.keys(target.row).filter((column) => column !== "concept_id");
  db
    // dynamic SQL: column list comes from the snapshot row, keep prepare()
    .prepare(`UPDATE concept_nodes SET ${columns.map((c) => `${quoteIdent(c)} = ?`).join(", ")} WHERE concept_id = ?`)
    .run(...columns.map((c) => target.row[c]!), target.row.concept_id!);
  const rowid = (db.query("SELECT rowid FROM concept_nodes WHERE concept_id = ?").get(target.row.concept_id!) as {
    rowid: number;
  }).rowid;
  writeVector(db, "concept_vec", rowid, target.vec);
}

/**
 * 별칭 합치기 한 건을 되돌린다. suggestionId 는 합친 별칭 제안 id(casug_…), actor 는 되돌린 사람(토큰 신원).
 * 되돌리지 않으면 ConceptAliasUndoError(NOT_FOUND / NO_SNAPSHOT / ALREADY_UNDONE / STATE_CHANGED).
 */
export function undoConceptAliasMerge(
  store: SqliteMemoryStore,
  suggestionId: string,
  actor: string,
): ConceptAliasUndoResult {
  const db = store.db;
  const result = db.transaction((): ConceptAliasUndoResult => {
    const journal = readJournal(db, suggestionId, ALIAS_MERGE_JOURNAL_KEY);
    if (!journal) {
      const legacy = db.query(
        "SELECT 1 FROM concept_alias_suggestions WHERE suggestion_id = ? AND status = 'merged'",
      ).get(suggestionId);
      if (legacy) {
        throw new ConceptAliasUndoError(
          "NO_SNAPSHOT", `별칭 제안 ${suggestionId} 는 되돌리기 기능 전에 합쳐 합치기 직전 기록이 없습니다`,
        );
      }
      throw new ConceptAliasUndoError("NOT_FOUND", `별칭 합치기 기록을 찾을 수 없습니다: ${suggestionId}`);
    }
    if (readJournal(db, suggestionId, ALIAS_MERGE_UNDO_JOURNAL_KEY)) {
      throw new ConceptAliasUndoError("ALREADY_UNDONE", `별칭 합치기 ${suggestionId} 는 이미 되돌렸습니다`);
    }
    const snapshot = parseAliasMergeSnapshot(suggestionId, journal.detail);
    assertUndoable(db, snapshot);

    const now = nowKst();
    restoreSource(db, snapshot.source);
    restoreTarget(db, snapshot.targetBefore);
    for (const moved of snapshot.moved) {
      const spec = tableSpec(moved.table);
      const setColumns = spec.keyColumns.map((column) => `${quoteIdent(column)} = ?`).join(", ");
      db.query(`UPDATE ${spec.table} SET ${setColumns} WHERE ${keyWhere(spec)}`)
        .run(...keyValues(spec, moved.before), ...keyValues(spec, moved.afterKey));
    }
    for (const item of snapshot.deleted) insertRow(db, tableSpec(item.table).table, item.row);
    insertRow(db, "concept_alias_suggestions", { ...snapshot.suggestion, status: "rejected", resolved_at: now });

    const outcome: ConceptAliasUndoResult = {
      suggestionId,
      sourceConceptId: snapshot.source.row.concept_id as string,
      sourceConceptName: snapshot.source.row.name as string,
      targetConceptId: snapshot.targetBefore.row.concept_id as string,
      targetConceptName: snapshot.targetBefore.row.name as string,
      revertedEdges: snapshot.moved.length,
      reinsertedRows: snapshot.deleted.length,
    };
    db.query(
      `INSERT INTO cleanup_proposal_item_journal (proposal_id, item_key, status, detail)
       VALUES (?, ?, 'applied', ?)`,
    ).run(suggestionId, ALIAS_MERGE_UNDO_JOURNAL_KEY, JSON.stringify({ ...outcome, actor, undoneAt: now }));
    return outcome;
  })();
  store.nodeRepo.bumpDbRevision();
  return result;
}

/**
 * 되돌리지 않은 합친 기록 목록(최근 합친 순). 저널의 alias_merge 가운데 alias_merge_undo 가 없는 것은
 * undoable=true, 저널 기록 없이 상태만 'merged' 인 옛 제안은 undoable=false 로 덧붙인다.
 * 스냅샷 JSON 전체(벡터 포함)를 풀지 않고 필요한 칸만 SQL 로 읽는다.
 */
export function listConceptAliasMerges(store: SqliteMemoryStore): ConceptAliasMergeEntry[] {
  const db = store.db;
  const merged = db.query(
    `SELECT j.proposal_id AS suggestion_id,
            json_extract(j.detail, '$.source.row.name') AS source_name,
            json_extract(j.detail, '$.targetBefore.row.name') AS target_name,
            json_extract(j.detail, '$.suggestion.cosine') AS cosine,
            json_extract(j.detail, '$.mergedAt') AS merged_at
     FROM cleanup_proposal_item_journal j
     WHERE j.item_key = ?
       AND NOT EXISTS (SELECT 1 FROM cleanup_proposal_item_journal u
                       WHERE u.proposal_id = j.proposal_id AND u.item_key = ?)
     ORDER BY merged_at DESC, j.proposal_id`,
  ).all(ALIAS_MERGE_JOURNAL_KEY, ALIAS_MERGE_UNDO_JOURNAL_KEY) as Array<{
    suggestion_id: string; source_name: string; target_name: string; cosine: number | null; merged_at: string | null;
  }>;
  const legacy = db.query(
    `SELECT s.suggestion_id, s.cosine, s.resolved_at,
            COALESCE(n.name, '') AS source_name, COALESCE(c.name, '') AS target_name
     FROM concept_alias_suggestions s
     LEFT JOIN concept_nodes n ON n.concept_id = s.new_concept_id
     LEFT JOIN concept_nodes c ON c.concept_id = s.candidate_concept_id
     WHERE s.status = 'merged'
       AND NOT EXISTS (SELECT 1 FROM cleanup_proposal_item_journal j
                       WHERE j.proposal_id = s.suggestion_id AND j.item_key = ?)
     ORDER BY s.resolved_at DESC, s.suggestion_id`,
  ).all(ALIAS_MERGE_JOURNAL_KEY) as Array<{
    suggestion_id: string; cosine: number; resolved_at: string | null; source_name: string; target_name: string;
  }>;
  return [
    ...merged.map((row) => ({
      suggestionId: row.suggestion_id, sourceConceptName: row.source_name, targetConceptName: row.target_name,
      cosine: row.cosine, mergedAt: row.merged_at, undoable: true,
    })),
    ...legacy.map((row) => ({
      suggestionId: row.suggestion_id, sourceConceptName: row.source_name, targetConceptName: row.target_name,
      cosine: row.cosine, mergedAt: row.resolved_at, undoable: false,
    })),
  ];
}
