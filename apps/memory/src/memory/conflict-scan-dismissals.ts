/**
 * memory/conflict-scan-dismissals.ts — 저장 뒤 문장 단위 충돌 검사(C-3b)가 계보 너머의 "충돌 아님" 기록을 보는 우회
 * (2026-12-08 단계 C 설계 16.8.5, 판정 R74 C-M5).
 *
 * 배포 전 사용자가 옛 AI 추출 문장 S 와 상대 X 를 "충돌 아님"으로 처리했다면 그 기록은 S 와 X 의 id 로 남아 있다.
 * C-3b 는 S 대신 원본 A 에 엣지를 붙이므로 A–X 를 isDismissedPair 로는 거를 수 없다. 그래서 원본과 그 살아 있는 계보
 * (S 포함) 가운데 한 노드 L 과, 후보 X 와 그 살아 있는 계보 가운데 한 노드 M 이 isDismissedPair(L, M) 참이면(해시는 두
 * 노드의 지금 본문 — C-2 규칙 그대로) 원본–X 쌍을 건너뛴다. S·X 본문이 바뀌거나 S 가 사라지면 이 우회도 끝난다.
 *
 * 계보 읽기는 원본과 후보 전부를 한 번의 재귀 질의로, 노드 읽기도 한 번의 질의로 한다(후보 수만큼 질의를 되풀이하지
 * 않는다). 계보의 뜻은 originWholeLineageSync 와 같다 — 자신·계보 엣지를 따라 닿는 조상·자신의 자손.
 */

import type { Database } from "bun:sqlite";
import { SHARED_MEMORY_LINEAGE_RELATIONS } from "./shared-memory-contract.ts";
import { isDismissedPair, readConflictDismissals } from "./conflict-dismissal.ts";

const RELATIONS_SQL = SHARED_MEMORY_LINEAGE_RELATIONS.map(() => "?").join(", ");

/** 뿌리 id 묶음(JSON 배열) 각각의 계보 — (root, id) 쌍. 위로는 자신과 조상, 아래로는 자손. */
const BATCH_LINEAGE_SQL = `WITH RECURSIVE
  roots(id) AS (SELECT CAST(value AS INTEGER) FROM json_each(?)),
  up(root, id) AS (
    SELECT id, id FROM roots
    UNION SELECT up.root, e.target_id FROM knowledge_edges e JOIN up ON e.source_id = up.id
      WHERE e.relation IN (${RELATIONS_SQL})
  ),
  down(root, id) AS (
    SELECT r.id, e.source_id FROM roots r JOIN knowledge_edges e ON e.target_id = r.id
      WHERE e.relation IN (${RELATIONS_SQL})
    UNION SELECT down.root, e.source_id FROM knowledge_edges e JOIN down ON e.target_id = down.id
      WHERE e.relation IN (${RELATIONS_SQL})
  )
  SELECT root, id FROM up UNION SELECT root, id FROM down`;

interface LineageNode {
  id: number;
  content: string;
  metadata: Record<string, unknown>;
}

function readLineages(db: Database, roots: readonly number[]): Map<number, Set<number>> {
  const rows = db.query(BATCH_LINEAGE_SQL).all(
    JSON.stringify(roots),
    ...SHARED_MEMORY_LINEAGE_RELATIONS, ...SHARED_MEMORY_LINEAGE_RELATIONS, ...SHARED_MEMORY_LINEAGE_RELATIONS,
  ) as Array<{ root: number; id: number }>;
  const byRoot = new Map<number, Set<number>>(roots.map((root) => [root, new Set([root])]));
  for (const row of rows) byRoot.get(row.root)?.add(row.id);
  return byRoot;
}

/** 살아 있는(knowledge_nodes 에 있는) 노드만. metadata_json 을 읽지 못하면 그 노드 id 와 함께 멈춘다. */
function readLivingNodes(db: Database, ids: readonly number[]): Map<number, LineageNode> {
  const nodes = new Map<number, LineageNode>();
  if (ids.length === 0) return nodes;
  const rows = db.query(
    "SELECT kn.id AS id, kn.content AS content, kn.metadata_json AS metadata_json FROM knowledge_nodes kn WHERE kn.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))",
  ).all(JSON.stringify(ids)) as Array<{ id: number; content: string; metadata_json: string | null }>;
  for (const row of rows) {
    let metadata: Record<string, unknown>;
    try {
      metadata = row.metadata_json === null ? {} : JSON.parse(row.metadata_json) as Record<string, unknown>;
    } catch (error) {
      throw new Error(`memory ${row.id} 의 metadata_json 을 읽지 못해 "충돌 아님" 기록을 확인할 수 없습니다`, { cause: error });
    }
    nodes.set(row.id, { id: row.id, content: row.content, metadata });
  }
  return nodes;
}

/** from 쪽 노드들의 기록 가운데 to 계보 안의 노드를 가리키고 지금 본문 해시로 유효한 것이 있는가. */
function dismissedAcross(from: readonly LineageNode[], to: ReadonlySet<number>, nodes: ReadonlyMap<number, LineageNode>): boolean {
  for (const node of from) {
    for (const record of readConflictDismissals(node.metadata)) {
      if (!to.has(record.otherId)) continue;
      const other = nodes.get(record.otherId);
      if (other !== undefined && isDismissedPair(node, other)) return true;
    }
  }
  return false;
}

/**
 * candidateIds 가운데, 원본 계보의 한 노드와 그 후보 계보의 한 노드 사이에 지금 유효한 "충돌 아님" 기록이 있는 후보 id.
 */
export function lineageDismissedCounterparts(
  db: Database,
  originNodeId: number,
  candidateIds: readonly number[],
): Set<number> {
  const dismissed = new Set<number>();
  if (candidateIds.length === 0) return dismissed;
  const lineages = readLineages(db, [originNodeId, ...candidateIds]);
  const allIds = new Set<number>();
  for (const ids of lineages.values()) for (const id of ids) allIds.add(id);
  const nodes = readLivingNodes(db, [...allIds]);
  const living = (ids: ReadonlySet<number>) => [...ids].map((id) => nodes.get(id)).filter((n): n is LineageNode => n !== undefined);

  const originLineage = lineages.get(originNodeId)!;
  const originNodes = living(originLineage);
  for (const candidateId of candidateIds) {
    const candidateLineage = lineages.get(candidateId)!;
    if (dismissedAcross(originNodes, candidateLineage, nodes) || dismissedAcross(living(candidateLineage), originLineage, nodes)) {
      dismissed.add(candidateId);
    }
  }
  return dismissed;
}
