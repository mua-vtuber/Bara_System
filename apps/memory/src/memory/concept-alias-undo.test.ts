/**
 * memory/concept-alias-undo.test.ts — 별칭 합치기 되돌리기(단계 F 설계 8.6, 작업 F2f) 통합 검증.
 *
 * 실 SQLite(:memory:) + sqlite-vec + 실 bge-m3 + 실 SqliteMemoryStore. mock 없음.
 * '자동차' ↔ 'automobile' 은 실 bge-m3 에서 별칭 임계 이상이라(concept-repository.test.ts 선례) 두 번째 개념을
 * 만들면 별칭 제안이 자연 발생한다. 엣지·항목·다른 제안 행은 표에 직접 넣는 시험 자료다.
 *
 * 검증:
 *   1. 합치기 → 되돌리기 뒤 두 개념 행·벡터·FTS·엣지 다섯 표·연쇄 삭제된 행이 합치기 전과 같다(제안 상태만 rejected).
 *   2. 합친 뒤 대상에 별칭을 더 붙이면 STATE_CHANGED(아무것도 안 바꿈).
 *   3. 두 번 되돌리기 → 두 번째는 ALREADY_UNDONE.
 *   4. 원천 이름이 다시 쓰였거나 옮긴 엣지가 사라졌으면 STATE_CHANGED.
 *   5. 기록 없는 id 는 NOT_FOUND, 저널 없이 merged 인 옛 제안은 NO_SNAPSHOT, 목록에는 undoable=false.
 *   6. 되돌린 제안을 다시 합치면 AliasMergeAlreadyJournaledError.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { AliasMergeAlreadyJournaledError } from "../db/store-internal/concept-alias-merge-snapshot.ts";
import { ConceptAliasUndoError, listConceptAliasMerges, undoConceptAliasMerge } from "./concept-alias-undo.ts";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => db.close());

const DUMP_TABLES = [
  "node_concept_edges", "concept_edges", "hierarchy_edges", "entity_relation_edges", "entity_concept_edges",
] as const;

function toPlain(value: unknown): unknown {
  return value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value;
}

function rows(sql: string): string[] {
  const all = db.query(sql).all() as Array<Record<string, unknown>>;
  return all
    .map((row) => JSON.stringify(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, toPlain(v)]))))
    .sort();
}

/** 합치기가 만지는 모든 표의 내용(제안 표는 따로). */
function dump(): Record<string, string[]> {
  const out: Record<string, string[]> = {
    concept_nodes: rows("SELECT rowid AS r, * FROM concept_nodes"),
    concept_vec: rows("SELECT concept_rowid, embedding FROM concept_vec"),
    concept_siglip_vec: rows("SELECT concept_rowid, embedding FROM concept_siglip_vec"),
    concept_nodes_fts: rows("SELECT rowid AS r, concept_id, text FROM concept_nodes_fts"),
    concept_nodes_uni: rows("SELECT rowid AS r, concept_id, text FROM concept_nodes_uni"),
  };
  for (const table of DUMP_TABLES) out[table] = rows(`SELECT * FROM ${table}`);
  return out;
}

function suggestions(): Array<Record<string, unknown>> {
  return db.query("SELECT * FROM concept_alias_suggestions ORDER BY suggestion_id").all() as Array<Record<string, unknown>>;
}

interface Seeded {
  targetId: string;
  sourceId: string;
  suggestionId: string;
  nodeA: number;
  nodeB: number;
}

/** 별칭 제안 한 건과, 합치기가 옮기거나 지울 행을 표마다 하나 이상 만든다. */
async function seed(): Promise<Seeded> {
  const targetId = await store.findOrCreateTagConcept("자동차");
  const sourceId = await store.findOrCreateTagConcept("automobile");
  const other = await store.findOrCreateConcept("탈것 분류값", { isClassificationValue: true });
  const pending = (await store.listAliasSuggestions("pending")).find((s) => s.newConceptId === sourceId);
  if (!pending) throw new Error("시험 준비: automobile → 자동차 별칭 제안이 생기지 않았습니다");

  db.query("INSERT INTO knowledge_nodes (content) VALUES ('시험 글 하나')").run();
  const nodeA = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
  db.query("INSERT INTO knowledge_nodes (content) VALUES ('시험 글 둘')").run();
  const nodeB = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
  // node A: 원천에만 붙음(옮겨짐). node B: 원천·대상 둘 다 같은 역할(겹쳐서 지워짐).
  await store.addNodeConceptEdge(nodeA, sourceId, "tag", "user_input", nodeA);
  await store.addNodeConceptEdge(nodeB, sourceId, "tag", "user_input", nodeB);
  await store.addNodeConceptEdge(nodeB, targetId, "tag", "user_input", nodeB);

  const insertConceptEdge = db.query(
    `INSERT INTO concept_edges (source_concept_id, target_concept_id, relation, provenance, weight)
     VALUES (?, ?, ?, 'system', ?)`,
  );
  insertConceptEdge.run(sourceId, other, "parent_of", 0.4); // 옮겨짐
  insertConceptEdge.run(other, sourceId, "related", 0.5); // (other, 대상, related) 와 겹쳐 지워짐
  insertConceptEdge.run(other, targetId, "related", 0.6); // 그대로 남음
  insertConceptEdge.run(sourceId, targetId, "parent_of", 0.7); // 자기 루프가 되어 지워짐

  const insertHierarchy = db.query(
    `INSERT INTO hierarchy_edges (source_type, source_id, target_type, target_id, relation, provenance, weight)
     VALUES ('concept', ?, 'concept', ?, 'parent_of', 'system', 0.9)`,
  );
  insertHierarchy.run(other, sourceId); // 옮겨짐
  insertHierarchy.run(targetId, sourceId); // 자기 루프가 되어 지워짐
  db.query(
    `INSERT INTO entity_relation_edges (source_type, source_id, target_type, target_id, relation, provenance)
     VALUES ('person', 'psn_test', 'concept', ?, 'mentions', 'system')`,
  ).run(sourceId); // 옮겨짐

  db.query("INSERT INTO entities (entity_id, type_name, name) VALUES ('ent_test', 'place', '시험 장소')").run();
  db.query(
    `INSERT INTO entity_concept_edges (entity_id, concept_id, role, provenance) VALUES ('ent_test', ?, 'tag', 'system')`,
  ).run(sourceId); // 연쇄 삭제

  // 원천을 가리키는 다른 제안(연쇄 삭제).
  db.query(
    `INSERT INTO concept_alias_suggestions (suggestion_id, new_concept_id, candidate_concept_id, cosine, status, created_at)
     VALUES ('casug_other_test', ?, ?, 0.71, 'pending', '2026-12-01 10:00:00')`,
  ).run(other, sourceId);

  // 원천의 SigLIP 벡터(시험 자료) — 트리거로 지워졌다가 되살아나야 한다.
  const siglip = new Float32Array(768);
  for (let i = 0; i < siglip.length; i++) siglip[i] = ((i % 7) - 3) / 10;
  const sourceRowid = (db.query("SELECT rowid FROM concept_nodes WHERE concept_id = ?").get(sourceId) as { rowid: number }).rowid;
  db.query("INSERT INTO concept_siglip_vec (concept_rowid, embedding) VALUES (?, ?)").run(sourceRowid, siglip);

  return { targetId, sourceId, suggestionId: pending.suggestionId, nodeA, nodeB };
}

function expectUndoError(fn: () => unknown, code: string): ConceptAliasUndoError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ConceptAliasUndoError);
    expect((e as ConceptAliasUndoError).code).toBe(code as ConceptAliasUndoError["code"]);
    return e as ConceptAliasUndoError;
  }
  throw new Error(`ConceptAliasUndoError(${code}) 가 나지 않았습니다`);
}

describe("undoConceptAliasMerge — 합치기 → 되돌리기", () => {
  test("두 개념·벡터·FTS·엣지·연쇄 삭제 행이 합치기 전과 같다(제안 상태만 rejected)", async () => {
    const s = await seed();
    const before = dump();
    const suggestionsBefore = suggestions();
    expect(suggestionsBefore.map((r) => r.suggestion_id)).toContain("casug_other_test");

    await store.resolveAliasSuggestion(s.suggestionId, "merged");
    expect(await store.getConcept(s.sourceId)).toBeNull();
    expect(suggestions().some((r) => r.suggestion_id === s.suggestionId)).toBe(false);
    const journal = db.query(
      "SELECT status, detail FROM cleanup_proposal_item_journal WHERE proposal_id = ? AND item_key = 'alias_merge'",
    ).get(s.suggestionId) as { status: string; detail: string };
    expect(journal.status).toBe("applied");
    const snap = JSON.parse(journal.detail) as {
      phase: string; watched: unknown[]; moved: Array<{ table: string }>; deleted: Array<{ table: string; row: Record<string, unknown> }>;
      source: { vec: string | null; siglipVec: string | null }; targetBefore: { vec: string | null }; suggestion: { status: string };
    };
    expect(snap.phase).toBe("complete");
    expect(snap.watched).toEqual([]);
    expect(snap.suggestion.status).toBe("pending");
    expect(snap.source.vec).not.toBeNull();
    expect(snap.source.siglipVec).not.toBeNull();
    expect(snap.targetBefore.vec).not.toBeNull();
    expect(snap.moved.map((m) => m.table).sort()).toEqual(
      ["concept_edges", "entity_relation_edges", "hierarchy_edges", "node_concept_edges"],
    );
    expect(snap.deleted.map((d) => d.table).sort()).toEqual(
      ["concept_alias_suggestions", "concept_edges", "concept_edges", "entity_concept_edges", "hierarchy_edges", "node_concept_edges"],
    );
    expect(listConceptAliasMerges(store)).toEqual([
      expect.objectContaining({ suggestionId: s.suggestionId, sourceConceptName: "automobile", targetConceptName: "자동차", undoable: true }),
    ]);

    const revisionBefore = store.nodeRepo.getDbRevision();
    const result = undoConceptAliasMerge(store, s.suggestionId, "dashboard-test");
    expect(store.nodeRepo.getDbRevision()).toBeGreaterThan(revisionBefore);
    expect(result).toMatchObject({ sourceConceptId: s.sourceId, targetConceptId: s.targetId });
    expect(result.revertedEdges).toBeGreaterThan(0);
    expect(result.reinsertedRows).toBeGreaterThan(0);

    expect(dump()).toEqual(before);
    const after = suggestions();
    expect(after.length).toBe(suggestionsBefore.length);
    for (const row of suggestionsBefore) {
      const restored = after.find((r) => r.suggestion_id === row.suggestion_id)!;
      if (row.suggestion_id === s.suggestionId) {
        const normalized: Record<string, unknown> = { ...restored, status: row.status, resolved_at: row.resolved_at };
        expect(normalized).toEqual(row);
        expect(restored.status).toBe("rejected");
        expect(restored.resolved_at).not.toBeNull();
      } else {
        expect(restored).toEqual(row);
      }
    }
    const undoJournal = db.query(
      "SELECT status, detail FROM cleanup_proposal_item_journal WHERE proposal_id = ? AND item_key = 'alias_merge_undo'",
    ).get(s.suggestionId) as { status: string; detail: string };
    expect(undoJournal.status).toBe("applied");
    expect(JSON.parse(undoJournal.detail).actor).toBe("dashboard-test");
    expect(listConceptAliasMerges(store)).toEqual([]);
  });

  test("합친 뒤 대상에 별칭을 더 붙이면 STATE_CHANGED, 아무것도 바꾸지 않는다", async () => {
    const s = await seed();
    await store.resolveAliasSuggestion(s.suggestionId, "merged");
    await store.addConceptAlias(s.targetId, "자가용");
    const snapshot = dump();
    const err = expectUndoError(() => undoConceptAliasMerge(store, s.suggestionId, "t"), "STATE_CHANGED");
    expect(err.changedConceptNames).toEqual(["자동차"]);
    expect(err.changedEdgeCount).toBe(0);
    expect(dump()).toEqual(snapshot);
    expect(db.query("SELECT 1 FROM cleanup_proposal_item_journal WHERE item_key = 'alias_merge_undo'").get()).toBeNull();
  });

  test("두 번 되돌리기 → 두 번째는 ALREADY_UNDONE", async () => {
    const s = await seed();
    await store.resolveAliasSuggestion(s.suggestionId, "merged");
    undoConceptAliasMerge(store, s.suggestionId, "t");
    const snapshot = dump();
    expectUndoError(() => undoConceptAliasMerge(store, s.suggestionId, "t"), "ALREADY_UNDONE");
    expect(dump()).toEqual(snapshot);
  });

  test("원천 이름이 다시 쓰였으면 STATE_CHANGED(그 이름)", async () => {
    const s = await seed();
    await store.resolveAliasSuggestion(s.suggestionId, "merged");
    await store.findOrCreateConcept("automobile", { isTag: true });
    const err = expectUndoError(() => undoConceptAliasMerge(store, s.suggestionId, "t"), "STATE_CHANGED");
    expect(err.changedConceptNames).toContain("automobile");
  });

  test("옮긴 엣지가 사라졌으면 STATE_CHANGED(엣지 수 1)", async () => {
    const s = await seed();
    await store.resolveAliasSuggestion(s.suggestionId, "merged");
    db.query("DELETE FROM node_concept_edges WHERE node_id = ? AND concept_id = ?").run(s.nodeA, s.targetId);
    const err = expectUndoError(() => undoConceptAliasMerge(store, s.suggestionId, "t"), "STATE_CHANGED");
    expect(err.changedConceptNames).toEqual([]);
    expect(err.changedEdgeCount).toBe(1);
  });

  test("기록 없는 id 는 NOT_FOUND, 저널 없이 merged 인 옛 제안은 NO_SNAPSHOT·목록에 undoable=false", async () => {
    expectUndoError(() => undoConceptAliasMerge(store, "casug_missing", "t"), "NOT_FOUND");
    // 뜻이 먼 두 개념(별칭 제안이 자동으로 생기지 않음)에 옛 merged 제안 행을 직접 넣는다.
    const a = await store.findOrCreateTagConcept("김치");
    const b = await store.findOrCreateTagConcept("만년필");
    expect(suggestions()).toEqual([]);
    db.query(
      `INSERT INTO concept_alias_suggestions (suggestion_id, new_concept_id, candidate_concept_id, cosine, status, created_at, resolved_at)
       VALUES ('casug_legacy_test', ?, ?, 0.9, 'merged', '2026-11-01 09:00:00', '2026-11-02 09:00:00')`,
    ).run(b, a);
    expectUndoError(() => undoConceptAliasMerge(store, "casug_legacy_test", "t"), "NO_SNAPSHOT");
    expect(listConceptAliasMerges(store)).toEqual([
      expect.objectContaining({ suggestionId: "casug_legacy_test", undoable: false, sourceConceptName: "만년필" }),
    ]);
  });

  test("되돌린 제안을 다시 합치면 AliasMergeAlreadyJournaledError, 개념은 그대로", async () => {
    const s = await seed();
    await store.resolveAliasSuggestion(s.suggestionId, "merged");
    undoConceptAliasMerge(store, s.suggestionId, "t");
    await expect(store.resolveAliasSuggestion(s.suggestionId, "merged")).rejects.toBeInstanceOf(
      AliasMergeAlreadyJournaledError,
    );
    expect(await store.getConcept(s.sourceId)).not.toBeNull();
  });
});
