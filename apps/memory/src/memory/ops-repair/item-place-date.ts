/**
 * memory/ops-repair/item-place-date.ts — 옛 규칙으로 채운 장소·날짜(단계 I, 작업 I1, 항목 old_rule_place_date, 선택 항목).
 *
 * 대상:
 *   - 장소: 추출(system)이 붙인 장소(setPlace system → addClassificationTag(노드, "장소", 값, llm_extract, 노드)) 중
 *     isExplicitPlaceMention(본문, 장소)가 거짓인 것.
 *   - 날짜: 추출(system)이 채운 event_at. 추출기는 날짜를 만든 본문 조각(eventDateText)을 저장하지 않아 지금 규칙으로 결정적으로
 *     다시 판정할 함수가 없다 — 지어내 판정하지 않고 system 날짜를 전부 "확인 필요"로 싣는다.
 * 적용: 사용자가 고른 번호의 그 장소 연결과 장소 출처 기록, system event_at 만 지운다(clearEventAt — 출처가 같을 때만 지운다).
 *   장소 연결은 추출(system) 출처·노드 자신이 붙인 것만 지운다(판정 R111 Jx2-5) — 미리보기 뒤 출처가 바뀌어 지울 연결이 없으면
 *   그 번호를 담은 OpsRepairTargetChangedError 로 멈추고(판정 R112 Jx4-4, 실행 흐름이 409 STALE), 장소 트랜잭션 전체가
 *   되돌아가 아무것도 바뀌지 않는다.
 * 덧붙임(R97): 단계 F2d 뒤 맥락 추론의 근거에서 빠지는 장소 연결 수(글에 적힌 출처가 아닌 것)와 event_at 수(직접 입력이 아닌 것).
 */

import { isExplicitPlaceMention, PLACE_CLASSIFICATION_CATEGORY } from "../metadata-apply.ts";
import { provenanceForPlaceSource } from "../place-provenance-flow.ts";
import { TEXT_STATED_PLACE_PROVENANCES } from "../provenance-vocabulary.ts";
import { readFieldSource, withoutFieldSource, type FieldSource } from "../field-provenance.ts";
import {
  OpsRepairPartialError,
  OpsRepairTargetChangedError,
  sqlText,
  type OpsRepairApplyResult,
  type OpsRepairContext,
  type OpsRepairItemDef,
  type OpsRepairPreviewBody,
  type OpsRepairTarget,
} from "./items.ts";

const SYSTEM_SOURCE: FieldSource = "system";
const DIRECT_SOURCE: FieldSource = "direct";
const PLACE_FIELD = "place";
const EVENT_AT_FIELD = "event_at";
const CLASSIFICATION_ROLE = "classification";
/** 날짜 대상에 붙는 경고 — 결정적 재판정 함수가 없다. */
const DATE_UNVERIFIABLE_WARNING = "날짜를 만든 본문 조각이 저장되지 않아 지금 규칙으로 다시 판정할 수 없다 — 확인 필요";

/** 노드에 매달린 "장소" 분류값 연결(개념 위계 장소 → 값). provenance 를 주면 그 출처·노드 자신이 붙인 것만. */
function placeLinkSql(provenance: string | null): string {
  return `SELECT nce.node_id AS node_id, c.concept_id AS concept_id, c.name AS name, nce.provenance AS provenance
            FROM node_concept_edges nce
            JOIN concept_nodes c ON c.concept_id = nce.concept_id
            JOIN hierarchy_edges h ON h.target_type = 'concept' AND h.target_id = c.concept_id
                 AND h.source_type = 'concept' AND h.relation = 'parent_of'
            JOIN concept_nodes pk ON pk.concept_id = h.source_id AND pk.name = ${sqlText(PLACE_CLASSIFICATION_CATEGORY)}
           WHERE nce.role = ${sqlText(CLASSIFICATION_ROLE)}`
    + (provenance === null ? "" : ` AND nce.provenance = ${sqlText(provenance)} AND nce.source_node_id = nce.node_id`);
}

interface PlaceDateCurrent {
  places: Array<{ conceptId: string; name: string }>;
  eventAt: string | null;
}

function evidenceLossCounts(ctx: OpsRepairContext): { placeLinks: number; eventAt: number } {
  const stated = TEXT_STATED_PLACE_PROVENANCES.map(sqlText).join(", ");
  const placeLinks = (ctx.db.query(`SELECT COUNT(*) AS n FROM (${placeLinkSql(null)}) WHERE provenance NOT IN (${stated})`)
    .get() as { n: number }).n;
  const eventAt = (ctx.db.query(
    `SELECT COUNT(*) AS n FROM knowledge_nodes WHERE event_at IS NOT NULL
        AND (metadata_json ->> '$.fieldSources.${EVENT_AT_FIELD}') IS NOT ${sqlText(DIRECT_SOURCE)}`,
  ).get() as { n: number }).n;
  return { placeLinks, eventAt };
}

export const oldRulePlaceDateItem: OpsRepairItemDef = {
  name: "old_rule_place_date",
  selectable: true,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const byId = new Map<number, PlaceDateCurrent>();
    const entry = (id: number) => {
      let found = byId.get(id);
      if (found === undefined) {
        found = { places: [], eventAt: null };
        byId.set(id, found);
      }
      return found;
    };
    const systemProvenance = provenanceForPlaceSource(SYSTEM_SOURCE);
    const placeRows = ctx.db.query(
      `SELECT link.node_id AS node_id, link.concept_id AS concept_id, link.name AS name, kn.content AS content, kn.metadata_json AS metadata_json
         FROM (${placeLinkSql(systemProvenance)}) link JOIN knowledge_nodes kn ON kn.id = link.node_id
        ORDER BY link.node_id, link.concept_id`,
    ).all() as Array<{ node_id: number; concept_id: string; name: string; content: string; metadata_json: string | null }>;
    for (const row of placeRows) {
      if (readFieldSource(row.metadata_json, PLACE_FIELD) !== SYSTEM_SOURCE) continue;
      if (isExplicitPlaceMention(row.content, row.name)) continue;
      entry(row.node_id).places.push({ conceptId: row.concept_id, name: row.name });
    }
    const dateRows = ctx.db.query(
      `SELECT id, event_at FROM knowledge_nodes WHERE event_at IS NOT NULL
          AND (metadata_json ->> '$.fieldSources.${EVENT_AT_FIELD}') = ${sqlText(SYSTEM_SOURCE)} ORDER BY id`,
    ).all() as Array<{ id: number; event_at: string }>;
    for (const row of dateRows) entry(row.id).eventAt = row.event_at;
    const targets = [...byId].sort((a, b) => a[0] - b[0]).map(([id, current]): OpsRepairTarget => ({
      id,
      current,
      next: { places: [], eventAt: null },
      ...(current.eventAt !== null ? { warning: DATE_UNVERIFIABLE_WARNING } : {}),
    }));
    const placeTargets = targets.filter((t) => (t.current as PlaceDateCurrent).places.length > 0).length;
    const dateTargets = targets.filter((t) => (t.current as PlaceDateCurrent).eventAt !== null).length;
    return { targets, skipped: [], notes: { placeTargets, dateTargets, evidenceLossAfterF2d: evidenceLossCounts(ctx) } };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    // 장소는 한 트랜잭션으로 지우고, 날짜는 그 뒤 저장소의 clearEventAt 으로 번호마다 지운다. 날짜가 없는 번호는 트랜잭션이
    // 끝나면 바뀐 것이고, 날짜가 있는 번호는 날짜까지 지워져야 바뀐 것이다.
    const changed: number[] = [];
    const dateIds: number[] = [];
    const systemProvenance = provenanceForPlaceSource(SYSTEM_SOURCE);
    const deletePlaceLink = ctx.db.query(`DELETE FROM node_concept_edges
       WHERE node_id = ? AND concept_id = ? AND role = ${sqlText(CLASSIFICATION_ROLE)} AND provenance = ? AND source_node_id = node_id`);
    ctx.db.transaction(() => {
      for (const target of targets) {
        const id = target.id as number;
        const current = target.current as PlaceDateCurrent;
        if (current.places.length > 0) {
          for (const place of current.places) {
            if (deletePlaceLink.run(id, place.conceptId, systemProvenance).changes === 0) {
              throw new OpsRepairTargetChangedError(
                `old_rule_place_date: 노드 ${id} 의 장소 연결(개념 ${place.conceptId})이 미리보기 뒤 바뀌어 지울 행이 없다(추출 출처가 아니다) — 새 미리보기로 다시 실행한다`,
                [id],
              );
            }
          }
          const row = ctx.db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(id) as { metadata_json: string | null };
          ctx.db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(withoutFieldSource(row.metadata_json, PLACE_FIELD), id);
        }
        if (current.eventAt !== null) dateIds.push(id);
        else changed.push(id);
      }
    })();
    // 장소 지우기는 이미 커밋됐다 — 여기서부터 멈추면 바뀐 번호와 남은 번호를 부분 실패로 싣는다(다시 실행하면 남은 것만 대상).
    if (targets.length > 0) ctx.store.nodeRepo.bumpDbRevision();
    for (const [index, id] of dateIds.entries()) {
      let failure: string | null = null;
      try {
        if (!(await ctx.store.clearEventAt(id, SYSTEM_SOURCE))) failure = "날짜 출처가 미리보기 뒤 바뀌었다";
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
      }
      if (failure !== null) {
        throw new OpsRepairPartialError(
          `old_rule_place_date: 노드 ${id} 의 날짜를 지우지 못했다 — ${failure}`,
          changed,
          dateIds.slice(index),
        );
      }
      changed.push(id);
    }
    return { changed, skipped: [] };
  },
};
