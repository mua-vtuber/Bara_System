/**
 * conflict-status.test.ts — 충돌 상대가 사라진 뒤 disputed 다시 판정(2026-12-08 단계 C 설계 5.3·5.4, 작업 C-4).
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3(복원이 다시 임베딩한다) + 실제 저장소 함수(trashNodes·deleteNode·restoreArchived·
 * retract·supersede). 충돌 엣지와 disputed 상태는 옛 동작(hide)이 남긴 모양 그대로 직접 넣는다. 가짜 객체 없음.
 * 글은 모두 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import {
  CONFLICT_RECONCILE_ACTORS, CONFLICT_RECONCILE_EDIT_SOURCE, CONFLICT_RECONCILE_REASON,
  conflictCounterpartIdsSync, reconcileDisputedSync,
} from "./conflict-status.ts";
import { retractSharedMemory, supersedeSharedMemory } from "./shared-memory-mutations.ts";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => { db = openMemoryDatabase(":memory:"); store = new SqliteMemoryStore(db, embedder); });
afterEach(() => db.close());

const ACTOR = "client-tester";
const DISPUTED = { sharedMemory: { status: "disputed", revision: 1 } };

async function contradicts(sourceId: number, targetId: number): Promise<void> {
  await store.addEdge({ sourceId, targetId, relation: "contradicts", provenance: "system", sourceNodeId: sourceId, weight: 0.7 });
}

/** hide 가 남긴 모양 — 옛 쪽 active, 새 쪽 disputed, 새 쪽 -> 옛 쪽 contradicts. */
async function hidePair(older = "가상 섬 도서관은 월요일에 쉰다", newer = "가상 섬 도서관은 월요일에도 연다") {
  const prior = await store.addNode({ content: older });
  const disputed = await store.addNode({ content: newer, metadata: DISPUTED });
  await contradicts(disputed, prior);
  return { prior, disputed };
}

async function sharedState(id: number) {
  return (await store.getNode(id))!.metadata.sharedMemory as Record<string, unknown>;
}

function reconcileRows(id: number) {
  return db.query(`SELECT reason, editor, edit_source, revision_type FROM memory_revisions
    WHERE old_node_id = ? AND edit_source = ?`).all(id, CONFLICT_RECONCILE_EDIT_SOURCE) as Array<Record<string, string>>;
}

describe("상대가 사라지는 사건 뒤 재판정", () => {
  test("상대가 휴지통으로 가면 disputed 가 풀린다", async () => {
    const { prior, disputed } = await hidePair();
    const moved = await store.trashNodes([prior], "cascade");
    expect(moved.movedIds).toEqual([prior]);
    expect(await sharedState(disputed)).toMatchObject({ status: "active", revision: 2 });
    expect(reconcileRows(disputed)).toEqual([{
      reason: CONFLICT_RECONCILE_REASON, editor: CONFLICT_RECONCILE_ACTORS.trash,
      edit_source: CONFLICT_RECONCILE_EDIT_SOURCE, revision_type: "manual",
    }]);
  });

  test("열린 상대가 하나 남으면 그대로", async () => {
    const { prior, disputed } = await hidePair();
    const other = await store.addNode({ content: "가상 섬 도서관은 월요일 오전만 연다" });
    await contradicts(disputed, other);
    await store.trashNodes([prior], "cascade");
    expect(await sharedState(disputed)).toEqual({ status: "disputed", revision: 1 });
    expect(reconcileRows(disputed)).toEqual([]);
  });

  test("상대가 철회되면 풀린다", async () => {
    const { prior, disputed } = await hidePair();
    await retractSharedMemory(store, { nodeId: prior, expectedRevision: 0, requestId: "retract-prior", actor: ACTOR });
    expect(await sharedState(disputed)).toMatchObject({ status: "active", revision: 2 });
    expect(reconcileRows(disputed)).toEqual([expect.objectContaining({ editor: ACTOR })]);
  });

  test("상대가 대체되면 풀린다", async () => {
    const { prior, disputed } = await hidePair();
    const replacement = await store.addNode({ content: "가상 섬 도서관은 이제 화요일에 쉰다" });
    await supersedeSharedMemory(store, { nodeId: prior, replacementId: replacement, expectedRevision: 0, requestId: "supersede-prior", actor: ACTOR });
    expect(await sharedState(disputed)).toMatchObject({ status: "active", revision: 2 });
    expect(reconcileRows(disputed)).toEqual([expect.objectContaining({ editor: ACTOR })]);
  });

  test("영구 삭제도 같다", async () => {
    const { prior, disputed } = await hidePair();
    expect(await store.deleteNode(prior)).not.toBeNull();
    expect(await sharedState(disputed)).toMatchObject({ status: "active", revision: 2 });
    expect(reconcileRows(disputed)).toEqual([expect.objectContaining({ editor: CONFLICT_RECONCILE_ACTORS.permanentDelete })]);
  });

  test("상대 기간이 끝났으면 재판정에서 풀린다", async () => {
    const prior = await store.addNode({ content: "가상 정류장은 밤 열 시까지 운행한다",
      metadata: { sharedMemory: { validUntil: "2020-01-01T00:00:00Z" } } });
    const disputed = await store.addNode({ content: "가상 정류장은 자정까지 운행한다", metadata: DISPUTED });
    await contradicts(disputed, prior);
    expect(db.transaction(() => reconcileDisputedSync(db, [disputed], ACTOR))()).toEqual([disputed]);
    expect(await sharedState(disputed)).toMatchObject({ status: "active", revision: 2 });
  });

  test("시작 전인 상대도 열린 상대가 아니다", async () => {
    const prior = await store.addNode({ content: "가상 정류장은 새벽 다섯 시에 첫차가 있다",
      metadata: { sharedMemory: { validFrom: "2999-01-01T00:00:00Z" } } });
    const disputed = await store.addNode({ content: "가상 정류장은 새벽 여섯 시에 첫차가 있다", metadata: DISPUTED });
    await contradicts(disputed, prior);
    expect(reconcileDisputedSync(db, [disputed], ACTOR)).toEqual([disputed]);
  });

  test("되살린 기억의 옛 disputed 는 풀린다", async () => {
    const { disputed } = await hidePair();
    await store.trashNodes([disputed], "cascade");
    const restored = await store.restoreArchived(disputed, ACTOR);
    expect(restored).not.toBeNull();
    expect(await sharedState(disputed)).toMatchObject({ status: "active", revision: 2 });
    expect(reconcileRows(disputed)).toEqual([expect.objectContaining({ editor: ACTOR })]);
    expect(db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts'").get()).toEqual({ n: 0 });
  });

  test("복원은 sharedMemory 밖의 메타데이터 칸(충돌 아님 기록 자리 포함)을 그대로 되돌린다", async () => {
    const extra = { conflictDismissals: [{ counterpartId: 999, claimHash: "fixture" }], tags: ["가상"] };
    const id = await store.addNode({ content: "가상 호수는 겨울에 언다", metadata: { ...extra, ...DISPUTED } });
    await store.trashNodes([id], "cascade");
    await store.restoreArchived(id, ACTOR);
    const metadata = (await store.getNode(id))!.metadata;
    expect(metadata).toMatchObject(extra);
    expect(metadata.sharedMemory).toEqual({ status: "active", revision: 2 });
  });
});

describe("재판정이 건드리지 않는 것", () => {
  test("형식이 깨진 sharedMemory 와 sharedMemory 가 없는 노드는 그대로 둔다", async () => {
    const prior = await store.addNode({ content: "가상 공방은 목요일에 문을 연다" });
    const broken = await store.addNode({ content: "가상 공방은 목요일에 문을 닫는다", metadata: { sharedMemory: { status: "bogus" } } });
    const legacy = await store.addNode({ content: "가상 공방은 목요일 저녁에만 연다" });
    await contradicts(broken, prior);
    await contradicts(legacy, prior);
    const before = db.query("SELECT id, metadata_json, updated_at FROM knowledge_nodes WHERE id IN (?, ?) ORDER BY id").all(broken, legacy);
    await store.trashNodes([prior], "cascade");
    expect(db.query("SELECT id, metadata_json, updated_at FROM knowledge_nodes WHERE id IN (?, ?) ORDER BY id").all(broken, legacy)).toEqual(before);
    expect(reconcileDisputedSync(db, [broken, legacy], ACTOR)).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM memory_revisions").get()).toEqual({ n: 0 });
  });

  test("들어오는 엣지(내가 옛 쪽)만 있는 disputed 는 상대가 남아 있어도 열린 상대가 없다고 본다", async () => {
    // 재판정은 나가는 contradicts(새 쪽 -> 옛 쪽)만 본다(설계 5.3). 들어오는 엣지는 다른 쪽이 숨겨진 근거다.
    const newer = await store.addNode({ content: "가상 공원 분수는 여름에만 켠다" });
    const olderDisputed = await store.addNode({ content: "가상 공원 분수는 일 년 내내 켠다", metadata: DISPUTED });
    await contradicts(newer, olderDisputed);
    expect(reconcileDisputedSync(db, [olderDisputed], ACTOR)).toEqual([olderDisputed]);
  });

  test("재판정이 실패하면 휴지통 이동 전체가 되돌려지고 원인이 그대로 간다", async () => {
    const { prior, disputed } = await hidePair();
    db.run(`CREATE TRIGGER fail_reconcile BEFORE INSERT ON memory_revisions
      WHEN NEW.edit_source = '${CONFLICT_RECONCILE_EDIT_SOURCE}' BEGIN SELECT RAISE(ABORT, 'reconcile revision refused'); END`);
    await expect(store.trashNodes([prior], "cascade")).rejects.toThrow("reconcile revision refused");
    expect(await store.getNode(prior)).not.toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM knowledge_nodes_archive").get()).toEqual({ n: 0 });
    expect(await sharedState(disputed)).toEqual({ status: "disputed", revision: 1 });
    expect(db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts'").get()).toEqual({ n: 1 });
  });
});

describe("conflictCounterpartIdsSync", () => {
  test("어느 방향이든 상대를 모으고 입력 id 는 뺀다", async () => {
    const a = await store.addNode({ content: "가상 항구의 배는 아침에 떠난다" });
    const b = await store.addNode({ content: "가상 항구의 배는 저녁에 떠난다" });
    const c = await store.addNode({ content: "가상 항구의 배는 낮에 떠난다" });
    await contradicts(b, a);
    await contradicts(a, c);
    await contradicts(b, c);
    expect(conflictCounterpartIdsSync(db, [a])).toEqual([b, c]);
    expect(conflictCounterpartIdsSync(db, [a, b])).toEqual([c]);
    expect(conflictCounterpartIdsSync(db, [])).toEqual([]);
  });
});

// ── 건수와 무관한 질의 수(주 세션 조건) ──────────────────────────────────────────

/** 실제 Database 의 prepare·query 가 만든 문장의 실행(run·all·get·values·iterate) 수를 센다. */
function countStatementExecutions<T>(target: Database, work: () => T): { result: T; executions: number } {
  let executions = 0;
  const executing = new Set(["run", "all", "get", "values", "iterate"]);
  const wrap = <S extends object>(statement: S): S => new Proxy(statement, {
    get(inner, prop) {
      const value = Reflect.get(inner, prop, inner) as unknown;
      if (typeof value !== "function") return value;
      if (typeof prop === "string" && executing.has(prop)) {
        return (...args: unknown[]) => { executions += 1; return (value as (...a: unknown[]) => unknown).apply(inner, args); };
      }
      return (value as (...a: unknown[]) => unknown).bind(inner);
    },
  });
  const prepare = target.prepare;
  const query = target.query;
  target.prepare = ((sql: string) => wrap(prepare.call(target, sql))) as typeof target.prepare;
  target.query = ((sql: string) => wrap(query.call(target, sql))) as typeof target.query;
  try {
    const result = work();
    return { result, executions };
  } finally {
    target.prepare = prepare;
    target.query = query;
  }
}

/** 옛 쪽 count 개와 그 각각을 가리키는 disputed 새 쪽 count 개를 SQL 로 넣는다(임베딩이 필요 없는 재판정 시험). */
function seedHidePairs(target: Database, count: number): { priors: number[]; disputed: number[] } {
  const priors: number[] = [];
  const disputed: number[] = [];
  const insertNode = target.query("INSERT INTO knowledge_nodes (content, metadata_json) VALUES (?, ?) RETURNING id");
  const insertEdge = target.query(`INSERT INTO knowledge_edges (source_id, target_id, relation, provenance, source_node_id, weight)
    VALUES (?, ?, 'contradicts', 'system', ?, 0.7)`);
  target.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const prior = (insertNode.get(`가상 마을 ${i} 번 가게는 일요일에 쉰다`, "{}") as { id: number }).id;
      const newer = (insertNode.get(`가상 마을 ${i} 번 가게는 일요일에도 연다`, JSON.stringify(DISPUTED)) as { id: number }).id;
      insertEdge.run(newer, prior, newer);
      priors.push(prior);
      disputed.push(newer);
    }
  })();
  return { priors, disputed };
}

function reconcileExecutions(count: number): { executions: number; released: number } {
  const local = openMemoryDatabase(":memory:");
  try {
    const { priors } = seedHidePairs(local, count);
    // 상대를 한 번에 철회 상태로 바꿔(질의 1회, 세지 않음) 재판정이 모두 풀게 한다.
    local.run(`UPDATE knowledge_nodes SET metadata_json = json_object('sharedMemory', json_object('status', 'retracted', 'revision', 1))
      WHERE id IN (${priors.join(", ")})`);
    const { result, executions } = countStatementExecutions(local, () => {
      const counterparts = conflictCounterpartIdsSync(local, priors);
      return reconcileDisputedSync(local, counterparts, ACTOR);
    });
    return { executions, released: result.length };
  } finally {
    local.close();
  }
}

describe("일괄 휴지통의 재판정 질의 수", () => {
  test("상대 찾기와 재판정의 SQL 실행 수는 노드 수에 비례하지 않는다(20개와 200개가 같다)", () => {
    const small = reconcileExecutions(20);
    const large = reconcileExecutions(200);
    expect(small.released).toBe(20);
    expect(large.released).toBe(200);
    expect(large.executions).toBe(small.executions);
    console.log(`[C-4 질의 수] 노드 20개: SQL 실행 ${small.executions}회 / 노드 200개: SQL 실행 ${large.executions}회`);
  });

  test("노드 200개를 한 번에 휴지통으로 보내면 상대 200개가 한 트랜잭션에서 풀린다", async () => {
    const { priors, disputed } = seedHidePairs(db, 200);
    const started = performance.now();
    const moved = await store.trashNodes(priors, "selected_only");
    const elapsedMs = performance.now() - started;
    expect(moved.movedIds).toHaveLength(200);
    const statuses = db.query(`SELECT json_extract(metadata_json, '$.sharedMemory.status') AS status, COUNT(*) AS n
      FROM knowledge_nodes WHERE id IN (${disputed.join(", ")}) GROUP BY status`).all();
    expect(statuses).toEqual([{ status: "active", n: 200 }]);
    expect(db.query("SELECT COUNT(*) AS n FROM memory_revisions WHERE edit_source = ?").get(CONFLICT_RECONCILE_EDIT_SOURCE)).toEqual({ n: 200 });
    console.log(`[C-4 시간] 노드 200개 휴지통 이동 + 재판정: ${elapsedMs.toFixed(1)}ms`);
  });
});
