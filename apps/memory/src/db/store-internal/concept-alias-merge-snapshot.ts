/**
 * store-internal/concept-alias-merge-snapshot.ts — 별칭 합치기 직전 상태 기록(2026-12-08 단계 F 설계 8.6, 작업 F2f).
 *
 * 대시보드 "합치기"는 원천 개념 행을 지우고, 외래 키 연쇄 삭제로 그 별칭 제안 행까지 사라지게 한다.
 * 되돌릴 근거를 남기려고 합치기 트랜잭션 안에서 아래를 기존 정리 저널(cleanup_proposal_item_journal)에 쓴다:
 *   proposal_id = 별칭 제안 id(casug_…), item_key = 'alias_merge', status = 'applied', detail = 스냅샷 JSON.
 *
 * 순서(같은 트랜잭션):
 *   1. beginAliasMergeSnapshot — 지우기·옮기기 전에 원천·대상 개념 행 전 칸, 두 개념의 concept_vec(원천은
 *      concept_siglip_vec 도), 제안 행 전 칸, 합치기가 만질 엣지 행 전부(ALIAS_MERGE_TOUCHED_TABLES)를 읽어
 *      저널에 'captured' 단계로 쓴다.
 *   2. (합치기 본체가 별칭·사용 수·엣지 옮기기·원천 삭제를 한다)
 *   3. completeAliasMergeSnapshot — 지켜본 행을 rowid 로 다시 읽어 "옮긴 행"(키가 바뀜)과 "지운 행"(사라짐)으로
 *      나누고, 대상 개념의 합친 직후 행을 더해 저널 detail 을 'complete' 단계로 바꾼다.
 * UPDATE 는 rowid 를 바꾸지 않고 합치기는 엣지를 새로 넣지 않으므로 rowid 비교가 정확하다.
 *
 * 벡터는 4096바이트 BLOB(float32 1024개)이라 base64 글자로 담는다. 엣지·개념 행에는 BLOB 칸이 없다 —
 * 있으면 JSON 에 담을 수 없으므로 칸 이름을 적은 오류로 멈춘다.
 */

import type { Database } from "bun:sqlite";
import { inIdBatches, sqlPlaceholders } from "./id-batches.ts";
import { ALIAS_MERGE_TOUCHED_TABLES } from "./concept-merge-query.ts";

/** 합치기 기록의 저널 item_key. */
export const ALIAS_MERGE_JOURNAL_KEY = "alias_merge";
/** 되돌리기 기록의 저널 item_key. */
export const ALIAS_MERGE_UNDO_JOURNAL_KEY = "alias_merge_undo";
/** 스냅샷 JSON 형식 판. 읽는 쪽은 이 값이 아니면 멈춘다. */
export const ALIAS_MERGE_SNAPSHOT_VERSION = 1;

/** SQLite 행 한 줄(BLOB 없음). */
export type SnapshotRow = Record<string, string | number | null>;

/** 개념 행과 그 벡터. vec·siglipVec 는 base64, 없으면 null. */
export interface SnapshotConcept {
  rowid: number;
  row: SnapshotRow;
  vec: string | null;
  siglipVec: string | null;
}

/** 합치기가 키를 바꾼 엣지 행: before = 합치기 전 전 칸, afterKey = 합친 뒤 키 칸. */
export interface SnapshotMovedRow {
  table: string;
  before: SnapshotRow;
  afterKey: SnapshotRow;
}

/** 합치기가 지운 행(겹친 엣지·자기 루프·연쇄 삭제) 전 칸. */
export interface SnapshotDeletedRow {
  table: string;
  row: SnapshotRow;
}

export interface AliasMergeSnapshot {
  version: number;
  phase: "captured" | "complete";
  suggestionId: string;
  /** 합치기 전 제안 행 전 칸(합친 제안 자신). */
  suggestion: SnapshotRow;
  source: SnapshotConcept;
  targetBefore: SnapshotConcept;
  /** 대상 개념의 합친 직후 행 전 칸('complete' 단계에서만). */
  targetAfter: SnapshotRow | null;
  /** 'captured' 단계: 합치기가 만질 수 있는 엣지 행 전 칸(합치기 전). 'complete' 단계에서는 빈 배열. */
  watched: SnapshotDeletedRow[];
  moved: SnapshotMovedRow[];
  /** 합친 제안 행은 suggestion 칸에만 두고 여기에는 넣지 않는다. */
  deleted: SnapshotDeletedRow[];
  mergedAt: string;
}

/** 같은 제안 id 의 합치기 기록이 이미 있다(한 번 합치고 되돌린 제안을 다시 합치려 함). */
export class AliasMergeAlreadyJournaledError extends Error {
  override readonly name = "AliasMergeAlreadyJournaledError";
  constructor(readonly suggestionId: string) {
    super(
      `별칭 제안 ${suggestionId} 는 이미 합친 기록(cleanup_proposal_item_journal item_key=${ALIAS_MERGE_JOURNAL_KEY})이 있어 ` +
        "같은 제안으로 다시 합칠 수 없습니다",
    );
  }
}

/** begin 이 complete 에 넘기는 진행 중 기록. */
export interface AliasMergeCapture {
  snapshot: AliasMergeSnapshot;
  targetConceptId: string;
  watched: Map<string, Map<number, SnapshotRow>>;
}

const ROWID_ALIAS = "__rowid";

function toSnapshotRow(table: string, raw: Record<string, unknown>): SnapshotRow {
  const out: SnapshotRow = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === ROWID_ALIAS) continue;
    if (value === null || typeof value === "string" || typeof value === "number") {
      out[key] = value;
      continue;
    }
    throw new Error(`별칭 합치기 스냅샷: ${table}.${key} 칸 값(${typeof value})은 저널 JSON 에 담을 수 없습니다`);
  }
  return out;
}

export function encodeVector(blob: Uint8Array): string {
  return Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength).toString("base64");
}

export function decodeVector(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}

function readVector(db: Database, table: "concept_vec" | "concept_siglip_vec", rowid: number): string | null {
  const row = db.query(`SELECT embedding FROM ${table} WHERE concept_rowid = ?`).get(rowid) as
    | { embedding: Uint8Array }
    | null;
  return row ? encodeVector(row.embedding) : null;
}

function readConcept(db: Database, conceptId: string, label: string): SnapshotConcept {
  const raw = db.query(`SELECT rowid AS ${ROWID_ALIAS}, * FROM concept_nodes WHERE concept_id = ?`).get(conceptId) as
    | Record<string, unknown>
    | null;
  if (!raw) throw new Error(`별칭 합치기 스냅샷: ${label} 개념 ${conceptId} 가 concept_nodes 에 없습니다`);
  const rowid = raw[ROWID_ALIAS] as number;
  return {
    rowid,
    row: toSnapshotRow("concept_nodes", raw),
    vec: readVector(db, "concept_vec", rowid),
    siglipVec: readVector(db, "concept_siglip_vec", rowid),
  };
}

function writeJournal(db: Database, snapshot: AliasMergeSnapshot, insert: boolean): void {
  const detail = JSON.stringify(snapshot);
  if (insert) {
    db.query(
      `INSERT INTO cleanup_proposal_item_journal (proposal_id, item_key, status, detail)
       VALUES (?, ?, 'applied', ?)`,
    ).run(snapshot.suggestionId, ALIAS_MERGE_JOURNAL_KEY, detail);
    return;
  }
  db.query(
    `UPDATE cleanup_proposal_item_journal SET detail = ?
     WHERE proposal_id = ? AND item_key = ?`,
  ).run(detail, snapshot.suggestionId, ALIAS_MERGE_JOURNAL_KEY);
}

/**
 * 합치기 직전 상태를 읽어 저널에 'captured' 단계로 쓴다. 합치기 트랜잭션 안, 첫 쓰기보다 먼저 부른다.
 * 같은 제안 id 의 합치기 기록이 이미 있으면 AliasMergeAlreadyJournaledError.
 */
export function beginAliasMergeSnapshot(
  db: Database,
  args: { suggestionId: string; targetConceptId: string; sourceConceptId: string; now: string },
): AliasMergeCapture {
  const existing = db.query(
    "SELECT 1 FROM cleanup_proposal_item_journal WHERE proposal_id = ? AND item_key = ?",
  ).get(args.suggestionId, ALIAS_MERGE_JOURNAL_KEY);
  if (existing) throw new AliasMergeAlreadyJournaledError(args.suggestionId);

  const suggestionRaw = db.query("SELECT * FROM concept_alias_suggestions WHERE suggestion_id = ?").get(
    args.suggestionId,
  ) as Record<string, unknown> | null;
  if (!suggestionRaw) {
    throw new Error(`별칭 합치기 스냅샷: 제안 ${args.suggestionId} 가 concept_alias_suggestions 에 없습니다`);
  }

  const watched = new Map<string, Map<number, SnapshotRow>>();
  for (const spec of ALIAS_MERGE_TOUCHED_TABLES) {
    const rows = db
      .query(`SELECT rowid AS ${ROWID_ALIAS}, * FROM ${spec.table} WHERE ${spec.watchWhere}`)
      .all(...spec.watchParams(args.sourceConceptId, args.targetConceptId)) as Array<Record<string, unknown>>;
    const byRowid = new Map<number, SnapshotRow>();
    for (const raw of rows) byRowid.set(raw[ROWID_ALIAS] as number, toSnapshotRow(spec.table, raw));
    watched.set(spec.table, byRowid);
  }

  const snapshot: AliasMergeSnapshot = {
    version: ALIAS_MERGE_SNAPSHOT_VERSION,
    phase: "captured",
    suggestionId: args.suggestionId,
    suggestion: toSnapshotRow("concept_alias_suggestions", suggestionRaw),
    source: readConcept(db, args.sourceConceptId, "원천"),
    targetBefore: readConcept(db, args.targetConceptId, "대상"),
    targetAfter: null,
    watched: [...watched.entries()].flatMap(([table, rows]) =>
      [...rows.values()].map((row) => ({ table, row })),
    ),
    moved: [],
    deleted: [],
    mergedAt: args.now,
  };
  writeJournal(db, snapshot, true);
  return { snapshot, targetConceptId: args.targetConceptId, watched };
}

/**
 * 합치기 본체가 끝난 뒤(같은 트랜잭션, 원천 삭제 다음) 지켜본 행을 옮긴 행·지운 행으로 나누고 대상 개념의
 * 합친 직후 행을 더해 저널을 'complete' 단계로 바꾼다.
 */
export function completeAliasMergeSnapshot(db: Database, capture: AliasMergeCapture): AliasMergeSnapshot {
  const { snapshot } = capture;
  const moved: SnapshotMovedRow[] = [];
  const deleted: SnapshotDeletedRow[] = [];
  for (const spec of ALIAS_MERGE_TOUCHED_TABLES) {
    const before = capture.watched.get(spec.table);
    if (!before || before.size === 0) continue;
    const after = new Map<number, Record<string, unknown>>();
    for (const batch of inIdBatches([...before.keys()])) {
      const rows = db
        // dynamic SQL: placeholder count varies, keep prepare()
        .prepare(`SELECT rowid AS ${ROWID_ALIAS}, * FROM ${spec.table} WHERE rowid IN (${sqlPlaceholders(batch.length)})`)
        .all(...batch) as Array<Record<string, unknown>>;
      for (const raw of rows) after.set(raw[ROWID_ALIAS] as number, raw);
    }
    for (const [rowid, beforeRow] of before) {
      const afterRaw = after.get(rowid);
      if (!afterRaw) {
        if (spec.table === "concept_alias_suggestions" && beforeRow.suggestion_id === snapshot.suggestionId) continue;
        deleted.push({ table: spec.table, row: beforeRow });
        continue;
      }
      const afterKey: SnapshotRow = {};
      let keyChanged = false;
      for (const column of spec.keyColumns) {
        const value = afterRaw[column] as string | number | null;
        afterKey[column] = value;
        if (value !== beforeRow[column]) keyChanged = true;
      }
      if (keyChanged) moved.push({ table: spec.table, before: beforeRow, afterKey });
    }
  }
  const targetAfterRaw = db.query("SELECT * FROM concept_nodes WHERE concept_id = ?").get(capture.targetConceptId) as
    | Record<string, unknown>
    | null;
  if (!targetAfterRaw) {
    throw new Error(`별칭 합치기 스냅샷: 합친 뒤 대상 개념 ${capture.targetConceptId} 가 concept_nodes 에 없습니다`);
  }
  const complete: AliasMergeSnapshot = {
    ...snapshot,
    phase: "complete",
    targetAfter: toSnapshotRow("concept_nodes", targetAfterRaw),
    watched: [],
    moved,
    deleted,
  };
  writeJournal(db, complete, false);
  return complete;
}

/** 저널 detail 을 스냅샷으로 읽는다. 형식 판이 다르거나 'complete' 가 아니면 제안 id 를 적은 오류. */
export function parseAliasMergeSnapshot(suggestionId: string, detail: string | null): AliasMergeSnapshot {
  if (detail === null) throw new Error(`별칭 합치기 기록 ${suggestionId} 의 detail 이 비어 있습니다`);
  const parsed = JSON.parse(detail) as AliasMergeSnapshot;
  if (parsed.version !== ALIAS_MERGE_SNAPSHOT_VERSION) {
    throw new Error(`별칭 합치기 기록 ${suggestionId} 의 형식 판 ${String(parsed.version)} 을 읽을 수 없습니다`);
  }
  if (parsed.phase !== "complete" || parsed.targetAfter === null) {
    throw new Error(`별칭 합치기 기록 ${suggestionId} 가 끝까지 쓰이지 않았습니다(phase=${String(parsed.phase)})`);
  }
  return parsed;
}
