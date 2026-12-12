/**
 * memory/ops-repair/item-derived.ts — 파생물이 원본의 종류·프로젝트를 따르게 맞추기(단계 I, 작업 I1, 항목 derived_inherit).
 *
 * 대상: 살아 있는 파생물(청크·정규식 조각·LLM 문장·정리 AI 일정 노드 — derivedNodeSql) 중
 *   (가) inputKind 가 원본과 다르거나 없다 — 계보로 닿는 살아 있는 원본들의 inputKind 가 하나(값 있음)일 때만 맞춘다.
 *   (나) project_id 가 원본과 다르다 — doctor 의 derivedProjectMismatch 와 같은 목록(listDerivedProjectAlignment)이고,
 *        적용은 alignDerivedProjectsToOrigin(원본 번호들) 그대로다. 원본들의 프로젝트가 서로 다른 공유 파생물은 바꾸지 않고
 *        번호를 싣는다(판정 R33).
 * 원본의 종류가 아직 없으면(origin_input_kind 를 먼저 돌려야 한다) 그 파생물은 건너뛰고 이유를 싣는다.
 * 종류는 한 트랜잭션으로 먼저 커밋하고 프로젝트는 그 뒤 따로 맞춘다 — 프로젝트 맞추기가 실패하면 종류를 바꾼 번호(changed)와
 * 프로젝트를 못 맞춘 번호(remaining)를 OpsRepairPartialError 로 싣는다(판정 R111 Jx2-4). 다시 실행하면 남은 것만 대상이다.
 */

import { derivedNodeSql, originNodeSql } from "../derived-node.ts";
import { INPUT_KIND_METADATA_KEY, inputKindSql } from "../input-kind.ts";
import { SHARED_MEMORY_LINEAGE_RELATIONS } from "../shared-memory-contract.ts";
import {
  OpsRepairPartialError,
  type OpsRepairApplyResult,
  type OpsRepairContext,
  type OpsRepairItemDef,
  type OpsRepairPreviewBody,
  type OpsRepairSkip,
  type OpsRepairTarget,
} from "./items.ts";

interface DerivedKindRow {
  derived_id: number;
  derived_kind: string | null;
  origin_kind: string | null;
  single: number;
}

/** 파생물마다 계보로 닿는 살아 있는 원본들의 inputKind(하나인지와 그 값). */
function derivedOriginKinds(ctx: OpsRepairContext): DerivedKindRow[] {
  const marks = SHARED_MEMORY_LINEAGE_RELATIONS.map(() => "?").join(", ");
  // dynamic SQL: relation placeholder count comes from the shared lineage list, keep prepare()
  return ctx.db.prepare(
    `WITH RECURSIVE reach(derived_id, node_id) AS (
       SELECT d.id, d.id FROM knowledge_nodes d WHERE ${derivedNodeSql("d")}
       UNION
       SELECT r.derived_id, e.target_id FROM reach r
         JOIN knowledge_edges e ON e.source_id = r.node_id
         WHERE e.relation IN (${marks})
     ), origin_kinds AS (
       SELECT r.derived_id AS derived_id, ${inputKindSql("o")} AS kind FROM reach r
         JOIN knowledge_nodes o ON o.id = r.node_id
         WHERE r.node_id <> r.derived_id AND ${originNodeSql("o")}
     )
     SELECT ok.derived_id AS derived_id, ${inputKindSql("d")} AS derived_kind, MIN(ok.kind) AS origin_kind,
            (COUNT(DISTINCT ok.kind) + MAX(ok.kind IS NULL) = 1) AS single
       FROM origin_kinds ok JOIN knowledge_nodes d ON d.id = ok.derived_id
      GROUP BY ok.derived_id ORDER BY ok.derived_id`,
  ).all(...SHARED_MEMORY_LINEAGE_RELATIONS) as DerivedKindRow[];
}

interface DerivedInheritCurrent {
  inputKind: string | null;
  projectId: string | null;
}

export const derivedInheritItem: OpsRepairItemDef = {
  name: "derived_inherit",
  selectable: false,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const byId = new Map<number, { current: DerivedInheritCurrent; next: DerivedInheritCurrent; originIds: number[] }>();
    const skipped: OpsRepairSkip[] = [];
    const projectOf = ctx.db.query("SELECT project_id FROM knowledge_nodes WHERE id = ?");
    const kindOf = ctx.db.query(`SELECT ${inputKindSql("knowledge_nodes")} AS kind FROM knowledge_nodes WHERE id = ?`);
    const entry = (id: number) => {
      let found = byId.get(id);
      if (found === undefined) {
        const projectId = (projectOf.get(id) as { project_id: string | null }).project_id;
        const inputKind = (kindOf.get(id) as { kind: string | null }).kind;
        found = { current: { inputKind, projectId }, next: { inputKind, projectId }, originIds: [] };
        byId.set(id, found);
      }
      return found;
    };
    for (const row of derivedOriginKinds(ctx)) {
      if (row.single !== 1) {
        skipped.push({ id: row.derived_id, reason: "inputKind: 가리키는 원본들의 종류가 서로 달라 맞추지 않는다" });
        continue;
      }
      if (row.origin_kind === null) {
        skipped.push({ id: row.derived_id, reason: "inputKind: 원본의 종류가 아직 없다 — origin_input_kind 를 먼저 실행한다" });
        continue;
      }
      if (row.derived_kind === row.origin_kind) continue;
      entry(row.derived_id).next.inputKind = row.origin_kind;
    }
    const alignment = ctx.listDerivedProjectAlignment(ctx.db);
    for (const row of alignment.mismatched) {
      const found = entry(row.derivedId);
      found.next.projectId = row.originProjectId;
      found.originIds = row.originIds;
    }
    const targets = [...byId]
      .sort((a, b) => a[0] - b[0])
      .map(([id, found]): OpsRepairTarget => ({ id, current: found.current, next: { ...found.next, originIds: found.originIds } }));
    return { targets, skipped, notes: { skippedShared: alignment.shared } };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const changed = new Set<number>();
    const kindTargets = targets.filter((t) => (t.current as DerivedInheritCurrent).inputKind !== (t.next as DerivedInheritCurrent).inputKind);
    ctx.db.transaction(() => {
      for (const target of kindTargets) {
        const id = target.id as number;
        const before = (target.current as DerivedInheritCurrent).inputKind;
        const result = ctx.db
          .query(`UPDATE knowledge_nodes SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.${INPUT_KIND_METADATA_KEY}', ?)
                   WHERE id = ? AND ${inputKindSql("knowledge_nodes")} IS ?`)
          .run((target.next as DerivedInheritCurrent).inputKind, id, before);
        if (result.changes === 0) throw new Error(`derived_inherit: 파생물 ${id} 의 종류가 미리보기 뒤 바뀌었다`);
        changed.add(id);
      }
    })();
    if (kindTargets.length > 0) ctx.store.nodeRepo.bumpDbRevision();
    // 프로젝트는 기존 부품이 자기 트랜잭션으로 맞춘다 — 원본 번호를 모아 한 번 부른다.
    const originIds = new Set<number>();
    const projectTargetIds: number[] = [];
    for (const target of targets) {
      if ((target.current as DerivedInheritCurrent).projectId === (target.next as DerivedInheritCurrent).projectId) continue;
      projectTargetIds.push(target.id as number);
      for (const id of (target.next as { originIds: number[] }).originIds) originIds.add(id);
    }
    let aligned: { aligned: number[]; skippedShared: number[] } = { aligned: [], skippedShared: [] };
    if (originIds.size > 0) {
      try {
        aligned = await ctx.alignDerivedProjectsToOrigin(ctx.store, [...originIds].sort((a, b) => a - b));
      } catch (e) {
        // 종류는 이미 커밋됐다 — 바뀐 번호와 프로젝트를 못 맞춘 번호를 싣는다(맞추기는 한 트랜잭션이라 하나도 안 바뀌었다).
        // 오류 원문은 서버 로그에만 남기고 응답에는 정해진 문장만 싣는다.
        console.error("[ops-repair] derived_inherit: 프로젝트 맞추기가 실패했다:", e);
        throw new OpsRepairPartialError("derived_inherit: 종류를 맞춘 뒤 프로젝트 맞추기에서 멈췄다(서버 로그 참고)",
          [...changed].sort((a, b) => a - b), projectTargetIds.sort((a, b) => a - b));
      }
    }
    for (const id of aligned.aligned) changed.add(id);
    return {
      changed: [...changed].sort((a, b) => a - b),
      skipped: aligned.skippedShared.map((id) => ({ id, reason: "projectId: 가리키는 원본들의 프로젝트가 서로 다르다(R33)" })),
      notes: { aligned: aligned.aligned, skippedShared: aligned.skippedShared },
    };
  },
};
