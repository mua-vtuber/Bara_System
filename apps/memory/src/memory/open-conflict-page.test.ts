/**
 * open-conflict-page.test.ts — 열린 충돌 쌍 목록(2026-12-08 단계 C 설계 6.2·6.4·6.6, 작업 C-5).
 *
 * 실제 SQLite(:memory:, 마이그레이션 전체). 목록 조회는 임베딩을 쓰지 않으므로 노드·엣지를 SQL 로 직접 넣는다.
 * 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../db/migrations.ts";
import {
  InvalidOpenConflictCursor, InvalidOpenConflictLimit, OPEN_CONFLICT_PAGE_LIMIT_DEFAULT, listOpenConflictPage,
} from "./open-conflict-page.ts";

let db: Database;
beforeEach(() => { db = openMemoryDatabase(":memory:"); });
afterEach(() => db.close());

const excerpt = (content: string) => `[${content}]`;

function addNode(content: string, opts: { metadata?: Record<string, unknown>; projectId?: string; author?: string } = {}): number {
  const row = db.query(`INSERT INTO knowledge_nodes (content, author, project_id, metadata_json, created_at)
    VALUES (?, ?, ?, ?, '2026-12-01 09:00:00') RETURNING id`)
    .get(content, opts.author ?? "writer-a", opts.projectId ?? null, JSON.stringify(opts.metadata ?? {})) as { id: number };
  return row.id;
}

function addEdge(sourceId: number, targetId: number, weight: number, createdAt: string): void {
  db.query(`INSERT INTO knowledge_edges (source_id, target_id, relation, provenance, source_node_id, weight, created_at)
    VALUES (?, ?, 'contradicts', 'system', ?, ?, ?)`).run(sourceId, targetId, sourceId, weight, createdAt);
}

test("양방향 엣지 쌍은 한 줄, 높은 유사도", () => {
  const a = addNode("가상 언덕 빵집은 화요일에 쉰다");
  const b = addNode("가상 언덕 빵집은 화요일에도 연다", { metadata: { sharedMemory: { status: "disputed", revision: 1 } } });
  addEdge(b, a, 0.62, "2026-12-02 10:00:00");
  addEdge(a, b, 0.71, "2026-12-02 11:00:00");
  const page = listOpenConflictPage(db, { limit: 20, excerpt });
  expect(page.total).toBe(1);
  expect(page.nextCursor).toBeNull();
  expect(page.items).toEqual([{
    left: { id: a, excerpt: "[가상 언덕 빵집은 화요일에 쉰다]", createdAt: "2026-12-01 09:00:00", status: "active", revision: 0, author: "writer-a", projectId: null },
    right: { id: b, excerpt: "[가상 언덕 빵집은 화요일에도 연다]", createdAt: "2026-12-01 09:00:00", status: "disputed", revision: 1, author: "writer-a", projectId: null },
    similarity: 0.71, detectedAt: "2026-12-02 11:00:00",
  }]);
});

test("기간 끝난 쪽·시작 전인 쪽·해소된 쪽이 있는 쌍은 안 나온다", () => {
  const a = addNode("가상 호수 매표소는 아홉 시에 연다");
  const expired = addNode("가상 호수 매표소는 열 시에 연다", { metadata: { sharedMemory: { status: "active", revision: 0, validUntil: "2026-01-01T00:00:00+09:00" } } });
  const future = addNode("가상 호수 매표소는 여덟 시에 연다", { metadata: { sharedMemory: { status: "active", revision: 0, validFrom: "2099-01-01T00:00:00+09:00" } } });
  const retracted = addNode("가상 호수 매표소는 일곱 시에 연다", { metadata: { sharedMemory: { status: "retracted", revision: 1 } } });
  for (const other of [expired, future, retracted]) addEdge(other, a, 0.7, "2026-12-02 10:00:00");
  expect(listOpenConflictPage(db, { limit: 20, excerpt })).toEqual({ items: [], nextCursor: null, total: 0 });
});

test("detectedAt 내림차순·엣지 id 로 끊어 쪽을 넘기고, 잘못된 cursor·limit 은 이름 붙은 오류", () => {
  const ids: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const a = addNode(`가상 골목 시장 ${i}호 가게는 월요일에 쉰다`);
    const b = addNode(`가상 골목 시장 ${i}호 가게는 월요일에도 연다`);
    addEdge(b, a, 0.6, i < 3 ? "2026-12-03 10:00:00" : `2026-12-0${i + 1} 10:00:00`);
    ids.push(a);
  }
  const first = listOpenConflictPage(db, { limit: 2, excerpt });
  expect(first.total).toBe(5);
  expect(first.items.map((item) => item.left.id)).toEqual([ids[4]!, ids[3]!]);
  const second = listOpenConflictPage(db, { limit: 2, cursor: first.nextCursor!, excerpt });
  expect(second.items.map((item) => item.left.id)).toEqual([ids[2]!, ids[1]!]);
  const third = listOpenConflictPage(db, { limit: 2, cursor: second.nextCursor!, excerpt });
  expect(third.items.map((item) => item.left.id)).toEqual([ids[0]!]);
  expect(third.nextCursor).toBeNull();
  for (const bad of ["not base64!", Buffer.from(JSON.stringify({ at: "", id: 1 })).toString("base64url"), ""]) {
    expect(() => listOpenConflictPage(db, { limit: 2, cursor: bad, excerpt })).toThrow(InvalidOpenConflictCursor);
  }
  for (const limit of [0, 101, 1.5]) {
    expect(() => listOpenConflictPage(db, { limit, excerpt })).toThrow(InvalidOpenConflictLimit);
  }
});

test("프로젝트 값을 주면 한쪽이라도 그 프로젝트인 쌍만", () => {
  const p1 = addNode("가상 정원 모임은 둘째 주에 연다", { projectId: "prj_garden" });
  const p2 = addNode("가상 정원 모임은 셋째 주에 연다", { projectId: "prj_garden" });
  const q1 = addNode("가상 연못 모임은 첫째 주에 연다", { projectId: "prj_pond" });
  const q2 = addNode("가상 연못 모임은 넷째 주에 연다");
  addEdge(p2, p1, 0.7, "2026-12-02 10:00:00");
  addEdge(q2, q1, 0.7, "2026-12-02 10:00:00");
  expect(listOpenConflictPage(db, { limit: 20, projectIds: ["prj_garden"], excerpt }).items.map((i) => i.left.id)).toEqual([p1]);
  expect(listOpenConflictPage(db, { limit: 20, projectIds: ["prj_pond"], excerpt }).items.map((i) => i.left.id)).toEqual([q1]);
  expect(listOpenConflictPage(db, { limit: 20, projectIds: [], excerpt }).total).toBe(0);
});

test("쌍 500개에서 첫 쪽(20개) 조회는 SQL 두 번으로 끝난다", () => {
  for (let i = 0; i < 500; i += 1) {
    const a = addNode(`가상 마을 ${i}번지 텃밭은 봄에 갈아엎는다`);
    const b = addNode(`가상 마을 ${i}번지 텃밭은 가을에 갈아엎는다`);
    addEdge(b, a, 0.55 + (i % 30) / 100, `2026-12-0${1 + (i % 8)} ${String(10 + (i % 12)).padStart(2, "0")}:00:00`);
  }
  let statements = 0;
  const originalPrepare = db.prepare.bind(db);
  const originalQuery = db.query.bind(db);
  db.prepare = ((sql: string) => { statements += 1; return originalPrepare(sql); }) as typeof db.prepare;
  db.query = ((sql: string) => { statements += 1; return originalQuery(sql); }) as typeof db.query;
  const started = performance.now();
  const page = listOpenConflictPage(db, { limit: OPEN_CONFLICT_PAGE_LIMIT_DEFAULT, excerpt });
  const elapsedMs = performance.now() - started;
  db.prepare = originalPrepare;
  db.query = originalQuery;
  expect(page.total).toBe(500);
  expect(page.items).toHaveLength(20);
  expect(statements).toBe(2);
  console.info(`open-conflict-page: pairs=500 limit=20 statements=${statements} elapsedMs=${elapsedMs.toFixed(1)}`);
});
