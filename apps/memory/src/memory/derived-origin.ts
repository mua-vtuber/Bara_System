/**
 * memory/derived-origin.ts — 파생물(청크·추출 문장·정규식 조각·이미지 설명)에서 원본을 찾는 한 곳
 * (2026-12-08 단계 E 설계 3.2, 판정 R55).
 *
 * 규칙 하나: 계보 엣지(merged_into·parent_of)를 자식 → 부모(source → target)로 걸어 올라가다가, 원본
 * (originNodeSql 을 통과하는 노드)에 닿으면 그 갈래는 거기서 멈춘다. 원본에 닿은 걸음 수가 가장 작은 것을
 * 고르고, 같은 걸음 수에 원본이 여럿이면 가장 작은 id 를 고른다. 원본에 닿지 못하면 원본이 없다(null) —
 * 원본 id 를 지어내지 않는다.
 *
 *   - 긴 글의 추출 문장은 청크 아래에 붙는다(추출 문장 → 청크 → 원본, 두 걸음). 청크는 파생물이라 걷기가
 *     계속된다.
 *   - 흡수로 원본 자신에게도 계보 엣지가 붙을 수 있다(원본 → 다른 원본). 원본에 닿으면 멈추므로 첫 원본이
 *     답이다.
 *   - 순환이 있어도 끝난다: 한 갈래가 이미 지나온 노드로는 다시 가지 않는다(path 칸).
 *
 * TS 함수(resolveDerivedOrigins)와 SQL 조각(originIdSql)은 같은 재귀 질의 조각(originWalkCte·ORIGIN_HIT_FROM)
 * 에서 만든다. 두 곳이 판정을 따로 적으면 index 접기(E1a)와 SQL 필터(E2a)가 다른 원본을 고를 수 있다.
 */

import type { Database } from "bun:sqlite";
import { SHARED_MEMORY_LINEAGE_RELATIONS } from "./shared-memory-contract.ts";
import { derivedKindOf, derivedNodeSql, originNodeSql, type DerivedKind } from "./derived-node.ts";

export interface DerivedOriginLink {
  derivedId: number;
  kind: DerivedKind;
  /** 원본 노드 id. 원본에 닿지 못하면 null. */
  originId: number | null;
}

/** 계보 관계 목록(상수)을 SQL 글자 목록으로. 외부 입력이 아니라 모듈 상수만 들어간다. */
const LINEAGE_RELATIONS_SQL = SHARED_MEMORY_LINEAGE_RELATIONS
  .map((relation) => `'${relation.replaceAll("'", "''")}'`)
  .join(", ");

/** 바깥 질의의 별칭과 겹치지 않게 이 조각 안에서만 쓰는 이름들. */
const WALK = "derived_origin_walk";

/**
 * 걷기 재귀 CTE. seedSql 은 (start_id, node_id, depth, path) 네 칸을 내는 SELECT 다.
 * 확장은 지금 노드가 파생물일 때만 한다 — 원본에 닿은 갈래는 거기서 멈춘다.
 */
function originWalkCte(seedSql: string): string {
  return `WITH RECURSIVE ${WALK}(start_id, node_id, depth, path) AS (
    ${seedSql}
    UNION ALL
    SELECT dow.start_id, doe.target_id, dow.depth + 1, dow.path || doe.target_id || ','
      FROM ${WALK} dow
      JOIN knowledge_nodes doc ON doc.id = dow.node_id
      JOIN knowledge_edges doe ON doe.source_id = dow.node_id AND doe.relation IN (${LINEAGE_RELATIONS_SQL})
     WHERE ${derivedNodeSql("doc")} AND instr(dow.path, ',' || doe.target_id || ',') = 0
  )`;
}

/** 걷기 결과 중 원본에 닿은 행. 고르는 순서는 걸음 수, 그다음 id. */
const ORIGIN_HIT_FROM = `FROM ${WALK} dow JOIN knowledge_nodes don ON don.id = dow.node_id WHERE ${originNodeSql("don")}`;
const ORIGIN_HIT_ORDER = "dow.depth, don.id";

/** 입력 id 묶음(json_each) 전부를 한 번에 걷는 질의. */
const RESOLVE_SQL = `${originWalkCte("SELECT value, value, 0, ',' || value || ',' FROM json_each(?)")}
  SELECT start_id AS derivedId, origin_id AS originId FROM (
    SELECT dow.start_id AS start_id, don.id AS origin_id,
           ROW_NUMBER() OVER (PARTITION BY dow.start_id ORDER BY ${ORIGIN_HIT_ORDER}) AS rn
      ${ORIGIN_HIT_FROM}
  ) WHERE rn = 1`;

const SQL_ALIAS = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 같은 규칙의 SQL 상관 부분질의: alias 행이 원본이면 자기 id, 파생물이면 원본 id, 원본에 닿지 못하면 NULL.
 * alias 는 호출부가 정한 SQL 별칭만 받는다(글자·숫자·밑줄) — 외부 입력을 이어 붙이지 않는다.
 */
export function originIdSql(alias: string): string {
  if (!SQL_ALIAS.test(alias)) {
    throw new Error(`originIdSql: SQL 별칭은 글자·숫자·밑줄만 받는다 (받은 값 ${JSON.stringify(alias)})`);
  }
  const seed = `SELECT ${alias}.id, ${alias}.id, 0, ',' || ${alias}.id || ','`;
  return `(${originWalkCte(seed)} SELECT don.id ${ORIGIN_HIT_FROM} ORDER BY ${ORIGIN_HIT_ORDER} LIMIT 1)`;
}

/**
 * 파생물 노드마다 원본을 찾는다. 원본 노드는 결과에 넣지 않는다(키 = 파생물 id). 파생물이 없으면 질의하지 않는다.
 * 파생물이 여럿이어도 묶음 조회 한 번이다(노드마다 따로 묻지 않는다).
 */
export function resolveDerivedOrigins(
  db: Database,
  nodes: ReadonlyArray<{ id: number; sourceType: string; metadata: Record<string, unknown> }>,
): Map<number, DerivedOriginLink> {
  const links = new Map<number, DerivedOriginLink>();
  for (const node of nodes) {
    const kind = derivedKindOf(node);
    if (kind !== null) links.set(node.id, { derivedId: node.id, kind, originId: null });
  }
  if (links.size === 0) return links;
  const rows = db.query(RESOLVE_SQL).all(JSON.stringify([...links.keys()])) as Array<{
    derivedId: number;
    originId: number;
  }>;
  for (const row of rows) {
    const link = links.get(row.derivedId);
    if (link === undefined) {
      throw new Error(`resolveDerivedOrigins: 묻지 않은 노드 ${row.derivedId} 의 원본이 돌아왔다`);
    }
    link.originId = row.originId;
  }
  return links;
}
