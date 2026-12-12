/**
 * memory/open-conflict-page.ts — 열린 충돌 쌍 목록 조회(2026-12-08 단계 C 설계 6.2·6.4, 작업 C-5).
 *
 * 대시보드 열린 충돌 화면(C-7)과 REST `GET /conflicts` 가 쓴다. 규칙:
 *   - 쌍은 (작은 id, 큰 id)로 한 번만 센다. 양방향 엣지가 다 있으면 높은 유사도(weight)의 엣지 하나를 쓴다
 *     (같으면 먼저 생긴 엣지 id).
 *   - 양쪽 다 열린 상태인 쌍만(open-conflicts.ts 의 열린 충돌 판정과 같은 규칙: active·disputed 이고 유효기간 안).
 *   - 정렬: 고른 엣지의 created_at(detectedAt) 내림차순, 같으면 엣지 id 내림차순. 쪽 넘김 표시(cursor)는 마지막 항목의
 *     { at, id } 를 base64url JSON 으로 담는다(휴지통 목록 archive-page.ts 와 같은 관례). 앞 쪽이 바뀌어도 읽지 않은
 *     항목이 밀리지 않는다.
 *   - projectIds 를 주면 두 기억 가운데 한쪽이라도 그 프로젝트 값에 든 쌍만.
 *
 * 질의 수는 쌍 수와 무관하게 두 번이다: (1) contradicts 엣지와 두 끝 노드의 상태 칸을 한 번에 읽고, (2) 이번 쪽에 실을
 * 노드의 본문·작성자를 한 번에 읽는다.
 *
 * 발췌 글은 호출자가 주는 excerpt 함수로 만든다 — 120자 자르기는 server-internal 의 truncateExcerpt 한 곳에 있고, 이
 * 파일(memory/)은 server-internal 을 가져올 수 없기 때문이다(계층 규율, memory/events/layering.test.ts).
 */
import type { Database } from "bun:sqlite";
import { inIdBatches, sqlPlaceholders } from "../db/store-internal/id-batches.ts";
import { readSharedMemory } from "./shared-memory-contract.ts";
import { isOpenConflictParty } from "./open-conflicts.ts";

/** 한 쪽의 기본 항목 수. */
export const OPEN_CONFLICT_PAGE_LIMIT_DEFAULT = 20;
/** 한 쪽의 최대 항목 수. */
export const OPEN_CONFLICT_PAGE_LIMIT_MAX = 100;
/** cursor 글자 수 상한 — 그보다 긴 값은 이 서버가 만든 것이 아니다. */
const CURSOR_MAX_CHARS = 500;
const CURSOR_AT_MAX_CHARS = 64;

export interface OpenConflictSide {
  id: number; excerpt: string; createdAt: string; status: "active" | "disputed";
  revision: number; author: string; projectId: string | null;
}
export interface OpenConflictPageItem { left: OpenConflictSide; right: OpenConflictSide; similarity: number; detectedAt: string }
export interface OpenConflictPage { items: OpenConflictPageItem[]; nextCursor: string | null; total: number }

export interface OpenConflictPageOptions {
  limit: number;
  cursor?: string;
  /** 프로젝트 범위의 저장 값들(읽기 범위 해석기 resolveMemoryReadScope 의 projectIds). 없으면 거르지 않는다. */
  projectIds?: readonly string[];
  /** 유효기간을 잴 시각. 기본 지금. */
  at?: Date;
  /** 본문 → 화면용 발췌. */
  excerpt: (content: string) => string;
}

/** 이 서버가 만든 것이 아닌 cursor. REST 는 400 으로 답한다. */
export class InvalidOpenConflictCursor extends Error {
  override readonly name = "InvalidOpenConflictCursor";
  constructor() { super("충돌 목록 조회 위치(cursor)가 올바르지 않습니다. 목록을 새로 불러오세요."); }
}

/** limit 이 1 이상 OPEN_CONFLICT_PAGE_LIMIT_MAX 이하의 정수가 아니다. */
export class InvalidOpenConflictLimit extends Error {
  override readonly name = "InvalidOpenConflictLimit";
  constructor(value: unknown) {
    super(`limit 은 1 이상 ${OPEN_CONFLICT_PAGE_LIMIT_MAX} 이하의 정수여야 합니다(받은 값: ${String(value)})`);
  }
}

interface PageCursor { at: string; id: number }

function decodeCursor(value: string): PageCursor {
  try {
    if (value.length === 0 || value.length > CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof decoded.at !== "string" || decoded.at.length === 0 || decoded.at.length > CURSOR_AT_MAX_CHARS ||
        !Number.isSafeInteger(decoded.id) || (decoded.id as number) < 1) throw new Error();
    return { at: decoded.at, id: decoded.id as number };
  } catch {
    throw new InvalidOpenConflictCursor();
  }
}

function encodeCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

/** limit 검사 — 라우트가 받은 값과 직접 호출이 같은 규칙을 쓴다. */
export function assertOpenConflictLimit(limit: unknown): asserts limit is number {
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > OPEN_CONFLICT_PAGE_LIMIT_MAX) {
    throw new InvalidOpenConflictLimit(limit);
  }
}

interface EdgeStateRow {
  id: number; source_id: number; target_id: number; weight: number; created_at: string;
  s_meta: string; t_meta: string;
}
interface SideRow { id: number; content: string; created_at: string; author: string | null; project_id: string | null; metadata_json: string }
interface ChosenPair { edgeId: number; left: number; right: number; similarity: number; detectedAt: string }

/** 이번 쪽을 고른다 — 쌍마다 한 줄, 열린 쌍만, detectedAt·엣지 id 내림차순. */
function chooseOpenPairs(rows: readonly EdgeStateRow[], at: number): ChosenPair[] {
  const byPair = new Map<string, ChosenPair>();
  for (const row of rows) {
    if (!isOpenConflictParty(row.s_meta, at) || !isOpenConflictParty(row.t_meta, at)) continue;
    const left = Math.min(row.source_id, row.target_id);
    const right = Math.max(row.source_id, row.target_id);
    const key = `${left}:${right}`;
    const current = byPair.get(key);
    if (current !== undefined &&
        (current.similarity > row.weight || (current.similarity === row.weight && current.edgeId < row.id))) continue;
    byPair.set(key, { edgeId: row.id, left, right, similarity: row.weight, detectedAt: row.created_at });
  }
  return [...byPair.values()].sort((a, b) =>
    (a.detectedAt < b.detectedAt ? 1 : a.detectedAt > b.detectedAt ? -1 : 0) || b.edgeId - a.edgeId);
}

function toSide(row: SideRow, excerpt: (content: string) => string): OpenConflictSide {
  const state = readSharedMemory(JSON.parse(row.metadata_json) as Record<string, unknown>);
  if (state.status !== "active" && state.status !== "disputed") {
    throw new Error(`open-conflict-page: 열린 쌍으로 고른 기억 ${row.id} 의 상태가 ${state.status} 입니다`);
  }
  return {
    id: row.id, excerpt: excerpt(row.content), createdAt: row.created_at, status: state.status,
    revision: state.revision, author: row.author ?? "", projectId: row.project_id,
  };
}

/** 열린 충돌 쌍 한 쪽. 잘못된 cursor 는 InvalidOpenConflictCursor, 잘못된 limit 은 InvalidOpenConflictLimit. */
export function listOpenConflictPage(db: Database, opts: OpenConflictPageOptions): OpenConflictPage {
  assertOpenConflictLimit(opts.limit);
  const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor);
  const at = (opts.at ?? new Date()).getTime();
  const params: string[] = [];
  let projectClause = "";
  if (opts.projectIds !== undefined) {
    if (opts.projectIds.length === 0) return { items: [], nextCursor: null, total: 0 };
    const list = sqlPlaceholders(opts.projectIds.length);
    projectClause = ` AND (s.project_id IN (${list}) OR t.project_id IN (${list}))`;
    params.push(...opts.projectIds, ...opts.projectIds);
  }
  // dynamic SQL: project placeholder count varies, keep prepare()
  const rows = db.prepare(
    `SELECT e.id, e.source_id, e.target_id, e.weight, e.created_at, s.metadata_json AS s_meta, t.metadata_json AS t_meta
     FROM knowledge_edges e
     JOIN knowledge_nodes s ON s.id = e.source_id
     JOIN knowledge_nodes t ON t.id = e.target_id
     WHERE e.relation = 'contradicts' AND e.source_id <> e.target_id${projectClause}`,
  ).all(...params) as EdgeStateRow[];
  const pairs = chooseOpenPairs(rows, at);
  const after = cursor === null ? pairs : pairs.filter((pair) =>
    pair.detectedAt < cursor.at || (pair.detectedAt === cursor.at && pair.edgeId < cursor.id));
  const page = after.slice(0, opts.limit);
  const sides = new Map<number, SideRow>();
  for (const batch of inIdBatches([...new Set(page.flatMap((pair) => [pair.left, pair.right]))])) {
    // dynamic SQL: placeholder count varies, keep prepare()
    const found = db.prepare(
      `SELECT id, content, created_at, author, project_id, metadata_json FROM knowledge_nodes WHERE id IN (${sqlPlaceholders(batch.length)})`,
    ).all(...batch) as SideRow[];
    for (const row of found) sides.set(row.id, row);
  }
  const side = (id: number): OpenConflictSide => {
    const row = sides.get(id);
    if (row === undefined) throw new Error(`open-conflict-page: 같은 조회 안에서 기억 ${id} 를 다시 읽지 못했습니다`);
    return toSide(row, opts.excerpt);
  };
  const items = page.map((pair): OpenConflictPageItem => ({
    left: side(pair.left), right: side(pair.right), similarity: pair.similarity, detectedAt: pair.detectedAt,
  }));
  const last = page.at(-1);
  return {
    items,
    total: pairs.length,
    nextCursor: after.length > opts.limit && last !== undefined ? encodeCursor({ at: last.detectedAt, id: last.edgeId }) : null,
  };
}
