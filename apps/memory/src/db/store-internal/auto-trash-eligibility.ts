/**
 * store-internal/auto-trash-eligibility.ts — 자동 휴지통 후보 묶음에 "AI 프로젝트 기억의 파생물은 뺀다"는
 * 규칙(cleanupEligibleNodeSql, 2026-11-13 규칙)을 SQL 로 한 번에 거는 조회(단계 D 설계 11.3).
 *
 * 노드마다 따로 묻지 않고 id 를 500개씩 묶어 묻는다. 읽기만 한다.
 */

import type { Database } from "bun:sqlite";
import { cleanupEligibleNodeSql } from "../../memory/cleanup-deep-pass/cleanup-eligibility.ts";
import { inIdBatches, sqlPlaceholders } from "./id-batches.ts";

/** ids 중 현재 DB 에서 정리 대상으로 쓸 수 있는 id(계보 조상이 AI 프로젝트 기억이 아닌 것), 오름차순. 없는 id 는 빠진다. */
export function filterAutoTrashEligibleIdsSync(db: Database, ids: readonly number[]): number[] {
  const out: number[] = [];
  for (const batch of inIdBatches([...new Set(ids)])) {
    const rows = db
      .query(
        `SELECT kn.id AS id FROM knowledge_nodes kn
          WHERE kn.id IN (${sqlPlaceholders(batch.length)})
            AND ${cleanupEligibleNodeSql("kn.id")}
          ORDER BY kn.id`,
      )
      .all(...batch) as Array<{ id: number }>;
    for (const row of rows) out.push(row.id);
  }
  return out.sort((a, b) => a - b);
}
