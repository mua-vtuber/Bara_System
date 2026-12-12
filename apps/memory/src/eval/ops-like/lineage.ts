/**
 * eval/ops-like/lineage.ts — 저장된 원본 노드에서 파생 노드(청크·정규식 조각·추출 문장)까지
 * 계보를 따라가 "노드 id → 글 key" 표를 만든다. DB 는 읽기만 한다.
 *
 * 계보 엣지는 자식 → 부모 방향이다(knowledge_edges.source_id = 자식, target_id = 부모, relation 은
 * SHARED_MEMORY_LINEAGE_RELATIONS — test-utils/lineage-invariant.ts 와 같은 규칙). 원본에서 아래로
 * 내려가며 닿는 노드를 모두 그 글의 노드로 센다. 같은 노드에 두 글이 닿으면(글자까지 같은 재저장이
 * 한 노드로 합쳐졌거나 정규식 조각이 기존 노드에 흡수된 경우) key 를 모두 단다.
 */

import type { Database } from "bun:sqlite";
import { SHARED_MEMORY_LINEAGE_RELATIONS } from "../../memory/shared-memory-contract.ts";
import type { NodeAttribution } from "./metrics.ts";

/** 파생 노드 종류 이름. 정해진 셋 밖은 `<source_type>/<relation>/<provenance>` 그대로 적는다. */
const DERIVATION_BY_SOURCE_TYPE: Record<string, string> = {
  document_chunk: "chunk",
  llm_extract: "llm",
};
const REGEX_EDGE_PROVENANCE = "regex";

interface TreeRow {
  root: number;
  node: number;
  relation: string | null;
  edgeProvenance: string | null;
  sourceType: string;
}

function derivationOf(row: TreeRow): string {
  if (row.node === row.root) return "origin";
  if (row.edgeProvenance === REGEX_EDGE_PROVENANCE) return "regex";
  return DERIVATION_BY_SOURCE_TYPE[row.sourceType] ?? `${row.sourceType}/${row.relation}/${row.edgeProvenance}`;
}

/** key → 원본 노드 id 를 받아 노드 id → 글 key·파생 여부 표를 만든다. */
export function buildAttribution(db: Database, originByKey: ReadonlyMap<string, number>): Map<number, NodeAttribution> {
  const keysByRoot = new Map<number, string[]>();
  for (const [key, id] of originByKey) keysByRoot.set(id, [...(keysByRoot.get(id) ?? []), key]);
  const roots = [...keysByRoot.keys()];
  const out = new Map<number, NodeAttribution>();
  if (roots.length === 0) return out;

  const rootMarks = roots.map(() => "?").join(", ");
  const relMarks = SHARED_MEMORY_LINEAGE_RELATIONS.map(() => "?").join(", ");
  // dynamic SQL: placeholder counts follow the root id list and the shared lineage relation list
  const rows = db
    .prepare(
      `WITH RECURSIVE tree(root, node, relation, edge_prov) AS (
         SELECT id, id, NULL, NULL FROM knowledge_nodes WHERE id IN (${rootMarks})
         UNION
         SELECT tree.root, e.source_id, e.relation, e.provenance
           FROM knowledge_edges e JOIN tree ON e.target_id = tree.node
          WHERE e.relation IN (${relMarks}) AND e.source_id <> e.target_id
       )
       SELECT tree.root AS root, tree.node AS node, tree.relation AS relation,
              tree.edge_prov AS edgeProvenance, n.source_type AS sourceType
         FROM tree JOIN knowledge_nodes n ON n.id = tree.node
        ORDER BY tree.node, tree.root`,
    )
    .all(...roots, ...SHARED_MEMORY_LINEAGE_RELATIONS) as TreeRow[];

  const rootSet = new Set(roots);
  for (const row of rows) {
    const keys = keysByRoot.get(row.root)!;
    const existing = out.get(row.node);
    const derived = !rootSet.has(row.node);
    const derivation = derived ? derivationOf(row) : "origin";
    if (!existing) {
      out.set(row.node, { keys: [...keys].sort(), derived, derivation });
      continue;
    }
    existing.keys = [...new Set([...existing.keys, ...keys])].sort();
  }
  return out;
}

/** 파생 종류별 노드 수(원본 제외) — 저장 쪽 관찰값. */
export function countDerivations(attribution: ReadonlyMap<number, NodeAttribution>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const attr of attribution.values()) {
    counts[attr.derivation] = (counts[attr.derivation] ?? 0) + 1;
  }
  return counts;
}
