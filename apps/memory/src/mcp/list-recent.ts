/**
 * mcp/list-recent.ts — list_recent 가 돌려줄 기억을 고르는 한 곳(2026-12-08 단계 E 설계 5장).
 *
 * 두 갈래:
 *   - 기본: 저장 시각 내림차순으로 훑으며 원본만, 보기·종류·상태 조건을 통과한 것을 limit 개 모은다.
 *   - openConflicts: 열린 충돌 쌍(listOpenConflictPage — 열림 판정의 유일한 출처)을 앞에서부터 펼쳐
 *     양쪽 id 를 중복 없이 limit 개 모은다. 같은 보기·종류·상태 조건을 겹쳐 건다. 충돌의 한쪽이
 *     disputed 일 수 있어(hide 방식) 이 갈래는 보기를 includeInactive 로 넓혀 읽는다. 열린 쌍의 양쪽은
 *     active·disputed 뿐이지만, 파생물을 원본으로 올리고 보기를 넓혀 읽으므로 올린 원본이 superseded 등
 *     다른 상태일 수 있다(그 경우도 요청한 상태 조건을 통과하면 실린다).
 *
 * 충돌 쌍의 한쪽이 파생물(추출 문장 등)이면 그 파생물의 원본을 올려 원본 id 로 싣는다 — get_memory 가 자식의
 * 충돌을 원본에 올려 보이는 것(listOriginMarks)과 같은 판정이다. 원본에 닿지 못한 파생물은 올릴 곳이 없어 싣지 않는다.
 *
 * 종류는 원본 자신의 inputKind 로 본다(list_recent 는 원본만 보이므로 파생물 계보를 걷지 않는다).
 * 값 없는 옛 데이터는 어느 종류에도 안 든다. 상태는 노드 자신의 공유 기억 상태다.
 */

import type { Database } from "bun:sqlite";
import { rowToNode } from "../db/store-internal/helpers.ts";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import { originNodeSql } from "../memory/derived-node.ts";
import { resolveDerivedOrigins } from "../memory/derived-origin.ts";
import { readInputKind, type InputKind } from "../memory/input-kind.ts";
import { listOpenConflictPage } from "../memory/open-conflict-page.ts";
import { listOpenConflicts, listOriginMarks } from "../memory/open-conflicts.ts";
import { readMemoryVisibility } from "../memory/shared-memory-read.ts";
import {
  readSharedMemoryForNode,
  type ResolvedMemoryScope,
  type SharedMemoryStatus,
} from "../memory/shared-memory-contract.ts";
import type { SqliteMemoryStore } from "../db/store.ts";
import type { MemoryNode } from "../memory/types.ts";

export interface RecentSelection {
  limit: number;
  scope: ResolvedMemoryScope | undefined;
  /** 호출자가 준 includeInactive. 상태 목록이 보기를 넓히는 것은 이 함수가 더한다. */
  includeInactive: boolean | undefined;
  inputKinds: readonly InputKind[] | undefined;
  statuses: readonly SharedMemoryStatus[] | undefined;
  openConflicts: boolean;
}

export interface RecentResult {
  memories: MemoryNode[];
  /** openConflicts 갈래에서만: 기억 id → 열린 충돌 상대 id(get_memory 의 conflicts 와 같은 판정). */
  conflicts: Map<number, number[]> | undefined;
}

/** 이 노드가 종류·상태 조건을 통과하는가. */
function passesFilters(node: MemoryNode, sel: RecentSelection): boolean {
  if (sel.inputKinds !== undefined) {
    const kind = readInputKind(node.metadata);
    if (kind === null || !sel.inputKinds.includes(kind)) return false;
  }
  if (sel.statuses !== undefined && !sel.statuses.includes(readSharedMemoryForNode(node).status)) return false;
  return true;
}

function effectiveIncludeInactive(sel: RecentSelection): boolean {
  return sel.includeInactive === true ||
    sel.openConflicts ||
    sel.statuses?.some((status) => status !== "active") === true;
}

export function selectRecentMemories(store: SqliteMemoryStore, sel: RecentSelection): RecentResult {
  const includeInactive = effectiveIncludeInactive(sel);
  const visible = readMemoryVisibility(store, sel.scope, includeInactive).allowedIds;
  const db = store.getRawDb();
  const admit = (node: MemoryNode): boolean =>
    (visible === undefined || visible.has(node.id)) && passesFilters(node, sel);

  if (!sel.openConflicts) {
    const rows = db.query(`SELECT n.* FROM knowledge_nodes AS n
      WHERE ${originNodeSql("n")}
      ORDER BY n.created_at DESC, n.id DESC`).iterate() as Iterable<KnowledgeNodeRow>;
    const memories: MemoryNode[] = [];
    for (const row of rows) {
      const node = rowToNode(row);
      if (!admit(node)) continue;
      memories.push(node);
      if (memories.length >= sel.limit) break;
    }
    return { memories, conflicts: undefined };
  }

  const ordered = collectConflictMembers(db, sel, admit);
  return { memories: ordered, conflicts: conflictPartnersOf(db, ordered.map((node) => node.id)) };
}

/**
 * 원본별 열린 충돌 상대 id — get_memory 와 같은 두 갈래의 합이다: 원본 자신의 contradicts 엣지(listOpenConflicts),
 * 그 원본에서 추출된 자식·청크의 충돌(listOriginMarks.openConflicts). 중복은 한 번만 싣는다.
 */
function conflictPartnersOf(db: Database, originIds: readonly number[]): Map<number, number[]> {
  const own = listOpenConflicts(db, originIds);
  const lifted = listOriginMarks(db, originIds);
  const merged = new Map<number, number[]>();
  for (const id of originIds) {
    const partners = new Set<number>([...(own.get(id) ?? []), ...(lifted.get(id)?.openConflicts ?? [])]);
    partners.delete(id);
    merged.set(id, [...partners]);
  }
  return merged;
}

/** 열린 충돌 쌍을 앞에서부터 펼쳐, 쌍의 각 쪽을 원본으로 올린 뒤 조건을 통과하는 원본을 중복 없이 limit 개 모은다. */
function collectConflictMembers(
  db: Database,
  sel: RecentSelection,
  admit: (node: MemoryNode) => boolean,
): MemoryNode[] {
  const memories: MemoryNode[] = [];
  const seenSides = new Set<number>();
  const seenOrigins = new Set<number>();
  const projectIds = sel.scope?.projectIds ?? undefined;
  let cursor: string | undefined;
  while (memories.length < sel.limit) {
    const page = listOpenConflictPage(db, {
      limit: Math.min(sel.limit, 100),
      excerpt: () => "",
      ...(cursor !== undefined ? { cursor } : {}),
      ...(projectIds !== undefined ? { projectIds } : {}),
    });
    const sideIds: number[] = [];
    for (const item of page.items) {
      for (const id of [item.left.id, item.right.id]) {
        if (!seenSides.has(id)) { seenSides.add(id); sideIds.push(id); }
      }
    }
    const originOfSide = originIdsOfSides(db, sideIds);
    const wanted: number[] = [];
    for (const sideId of sideIds) {
      const originId = originOfSide.get(sideId);
      if (originId === undefined || seenOrigins.has(originId)) continue;
      seenOrigins.add(originId);
      wanted.push(originId);
    }
    const rows = rowsById(db, wanted);
    for (const id of wanted) {
      const row = rows.get(id);
      if (row === undefined) continue;
      const node = rowToNode(row);
      if (!admit(node)) continue;
      memories.push(node);
      if (memories.length >= sel.limit) break;
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return memories;
}

/** 충돌 쌍의 각 쪽 id → 그 쪽이 가리키는 원본 id(원본이면 자기 자신). 원본에 닿지 못한 파생물은 맵에 없다. */
function originIdsOfSides(db: Database, sideIds: readonly number[]): Map<number, number> {
  const result = new Map<number, number>();
  const nodes = [...rowsById(db, sideIds).values()].map(rowToNode);
  const links = resolveDerivedOrigins(db, nodes);
  for (const node of nodes) {
    const link = links.get(node.id);
    if (link === undefined) result.set(node.id, node.id);
    else if (link.originId !== null) result.set(node.id, link.originId);
  }
  return result;
}

/** id 묶음의 행을 한 번에 읽는다. */
function rowsById(db: Database, ids: readonly number[]): Map<number, KnowledgeNodeRow> {
  if (ids.length === 0) return new Map();
  const rows = db.query(`SELECT n.* FROM knowledge_nodes AS n WHERE n.id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(ids)) as KnowledgeNodeRow[];
  return new Map(rows.map((row) => [row.id, row]));
}
