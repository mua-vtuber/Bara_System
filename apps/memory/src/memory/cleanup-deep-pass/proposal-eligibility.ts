import { cleanupEligibleNodeSql } from "./cleanup-eligibility.ts";

/** Internal SQL aliases only. Keep excluded drafts for history, outside the actionable queue. */
export function cleanupEligibleProposalSql(alias: string): string {
  // Leave malformed historical payloads to each caller's existing validation/error handling.
  const payload = `(CASE WHEN json_valid(${alias}.payload_json) THEN ${alias}.payload_json ELSE '{}' END)`;
  const nodeId = `CAST(${payload} ->> '$.nodeId' AS INTEGER)`;
  const sourceNodeId = `CAST(${payload} ->> '$.sourceNodeId' AS INTEGER)`;
  // 충돌 정리·중복 합치기(단계 F 설계 4.1 — 종류 이름 단일 출처는 cleanup-external/conflict-merge-payload.ts, 이 층은
  // server-internal 을 가져올 수 없어 글자로 적고 memory/same-project.int.test.ts 가 상수와 같은지 본다)는 두 쪽 모두 통과해야 한다.
  const intAt = (field: string) => `CAST(${payload} ->> '$.${field}' AS INTEGER)`;
  return `(CASE
    WHEN ${alias}.kind IN ('entity_register', 'person_link', 'metadata_fill')
      THEN ${cleanupEligibleNodeSql(nodeId)}
    WHEN ${alias}.kind = 'regex_pattern_add'
      THEN ${cleanupEligibleNodeSql(sourceNodeId)}
    WHEN ${alias}.kind = 'conflict_resolve'
      THEN ${cleanupEligibleNodeSql(intAt("leftId"))} AND ${cleanupEligibleNodeSql(intAt("rightId"))}
    WHEN ${alias}.kind = 'memory_merge'
      THEN ${cleanupEligibleNodeSql(intAt("survivorId"))} AND ${cleanupEligibleNodeSql(intAt("mergedId"))}
    WHEN ${alias}.kind = 'lens_draft' THEN NOT EXISTS (
      SELECT 1 FROM json_each(${payload}, '$.fingerprintGuard.evidenceNodeIds') evidence
      WHERE NOT (${cleanupEligibleNodeSql("CAST(evidence.value AS INTEGER)")})
    )
    ELSE 1
  END)`;
}
