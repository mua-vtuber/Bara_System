/**
 * memory/ops-repair/item-metadata.ts — metadata 만 고치는 항목 셋(단계 I, 작업 I1).
 *
 *   invalid_metadata            — 깨진 JSON metadata 를 원래 글자를 잃지 않게 {invalidMetadataRaw: 글자} 로 감싼다.
 *   llm_extract_stale_keys      — LLM 추출 문장 metadata 에 남은 정규식 전용 키(regex_*·pending_review)를 지운다(B 6장 5).
 *   person_candidates_refilter  — metadata.personCandidates 를 지금 거름 규칙(normalizeExtractedPersonCandidates)으로 다시 정리.
 *
 * 세 항목 모두 SQL 만 쓰므로 실행 흐름이 쓰기 잠금 안에서 미리보기를 다시 계산해 지문을 견준 뒤 적용한다. 적용은 한 트랜잭션이고,
 * 줄마다 지금 값이 미리보기 값과 같은지 조건으로 다시 확인한다.
 */

import { buildExtractionContext, personBlockSetOf } from "../extraction-context.ts";
import { normalizeExtractedPersonCandidates } from "../extractor-internal/contract.ts";
import { originAndAncestorsSync } from "../extractor-internal/origin-lineage.ts";
import { originNodeSql } from "../derived-node.ts";
import { REGEX_METADATA_KEYS } from "../regex-l0/score-decision.ts";
import {
  INVALID_METADATA_RAW_KEY,
  LLM_EXTRACT_SOURCE_TYPE,
  parseMetadataOf,
  sqlText,
  type OpsRepairApplyResult,
  type OpsRepairContext,
  type OpsRepairItemDef,
  type OpsRepairPreviewBody,
  type OpsRepairTarget,
} from "./items.ts";

/** 깨진 metadata 를 찾는 표 두 개. 휴지통 표의 행도 되살릴 때 같은 SQL 에서 멈추므로 함께 고친다. */
const METADATA_TABLES = ["knowledge_nodes", "knowledge_nodes_archive"] as const;
type MetadataTable = (typeof METADATA_TABLES)[number];

function invalidMetadataTargetId(table: MetadataTable, id: number): string {
  return `${table}:${id}`;
}

export const invalidMetadataItem: OpsRepairItemDef = {
  name: "invalid_metadata",
  selectable: false,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const targets: OpsRepairTarget[] = [];
    for (const table of METADATA_TABLES) {
      const rows = ctx.db
        .query(`SELECT id, metadata_json FROM ${table} WHERE metadata_json IS NOT NULL AND json_valid(metadata_json) = 0 ORDER BY id`)
        .all() as Array<{ id: number; metadata_json: string }>;
      for (const row of rows) {
        targets.push({
          id: invalidMetadataTargetId(table, row.id),
          current: { table, nodeId: row.id, metadataJson: row.metadata_json },
          next: { [INVALID_METADATA_RAW_KEY]: row.metadata_json },
        });
      }
    }
    return { targets, skipped: [], notes: {} };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const changed: string[] = [];
    ctx.db.transaction(() => {
      for (const target of targets) {
        const { table, nodeId, metadataJson } = target.current as { table: MetadataTable; nodeId: number; metadataJson: string };
        const result = ctx.db
          .query(`UPDATE ${table} SET metadata_json = json_object(?, metadata_json) WHERE id = ? AND metadata_json = ?`)
          .run(INVALID_METADATA_RAW_KEY, nodeId, metadataJson);
        if (result.changes === 0) throw new Error(`invalid_metadata: ${table} ${nodeId} 의 metadata 가 미리보기 뒤 바뀌었다`);
        changed.push(String(target.id));
      }
    })();
    if (changed.length > 0) ctx.store.nodeRepo.bumpDbRevision();
    return { changed, skipped: [] };
  },
};

/** LLM 추출 문장에 남으면 안 되는 정규식 전용 키 — regex_* 와 pending_review(B 6장 5). */
export const LLM_EXTRACT_STALE_KEYS: readonly string[] = REGEX_METADATA_KEYS
  .filter((key) => key.startsWith("regex_") || key === "pending_review");

export const llmExtractStaleKeysItem: OpsRepairItemDef = {
  name: "llm_extract_stale_keys",
  selectable: false,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const keyList = LLM_EXTRACT_STALE_KEYS.map(sqlText).join(", ");
    const rows = ctx.db
      .query(
        `SELECT kn.id AS id, json_group_array(je.key) AS keys FROM knowledge_nodes kn, json_each(kn.metadata_json) je
          WHERE kn.source_type = ${sqlText(LLM_EXTRACT_SOURCE_TYPE)} AND je.key IN (${keyList})
          GROUP BY kn.id ORDER BY kn.id`,
      )
      .all() as Array<{ id: number; keys: string }>;
    const targets = rows.map((row): OpsRepairTarget => {
      const keys = (JSON.parse(row.keys) as string[]).sort();
      return { id: row.id, current: { keys }, next: { keys: [] } };
    });
    return { targets, skipped: [], notes: { keys: LLM_EXTRACT_STALE_KEYS } };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const changed: number[] = [];
    ctx.db.transaction(() => {
      for (const target of targets) {
        const { keys } = target.current as { keys: string[] };
        const paths = keys.map((key) => `$.${key}`);
        // dynamic SQL: json_remove path count varies per row, keep prepare()
        ctx.db.prepare(`UPDATE knowledge_nodes SET metadata_json = json_remove(metadata_json, ${paths.map(() => "?").join(", ")}) WHERE id = ?`)
          .run(...paths, target.id as number);
        changed.push(target.id as number);
      }
    })();
    if (changed.length > 0) ctx.store.nodeRepo.bumpDbRevision();
    return { changed, skipped: [] };
  },
};

const PERSON_CANDIDATES_KEY = "personCandidates";

/** 노드를 계보로 가리키는 살아 있는 원본들(노드 자신이 원본이면 자신). 번호 오름차순. */
function originsOf(ctx: OpsRepairContext, nodeId: number): Array<{ id: number; content: string }> {
  const lineage = [...originAndAncestorsSync(ctx.db, nodeId)];
  // dynamic SQL: placeholder count varies, keep prepare()
  return ctx.db
    .prepare(`SELECT kn.id AS id, kn.content AS content FROM knowledge_nodes kn
               WHERE kn.id IN (${lineage.map(() => "?").join(", ")}) AND ${originNodeSql("kn")} ORDER BY kn.id`)
    .all(...lineage) as Array<{ id: number; content: string }>;
}

export const personCandidatesRefilterItem: OpsRepairItemDef = {
  name: "person_candidates_refilter",
  selectable: false,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const rows = ctx.db
      .query(`SELECT id, metadata_json FROM knowledge_nodes WHERE json_type(metadata_json, '$.${PERSON_CANDIDATES_KEY}') = 'array' ORDER BY id`)
      .all() as Array<{ id: number; metadata_json: string }>;
    const targets: OpsRepairTarget[] = [];
    const skipped: OpsRepairPreviewBody["skipped"] = [];
    for (const row of rows) {
      const current = parseMetadataOf(row.id, row.metadata_json)[PERSON_CANDIDATES_KEY] as unknown[];
      const origins = originsOf(ctx, row.id);
      if (origins.length === 0) {
        skipped.push({ id: row.id, reason: "가리키는 살아 있는 원본이 없어 막힌 이름 집합을 만들 수 없다" });
        continue;
      }
      // 추출 때와 같이 원문으로 막힌 이름 집합을 만든다(store-steps.ts). 원본이 여럿이면 모두의 막힌 이름을 합친다.
      const blocked = new Set<string>();
      for (const origin of origins) {
        const extraction = await buildExtractionContext(ctx.store, origin.content);
        const set = personBlockSetOf({
          blockedPersonNames: extraction.blockedPersonNames,
          explicitPersonNames: extraction.explicitMetadata.persons,
        });
        for (const name of set) blocked.add(name);
      }
      const next = normalizeExtractedPersonCandidates(current, blocked);
      if (JSON.stringify(next) === JSON.stringify(current)) continue;
      targets.push({ id: row.id, current, next: next.length > 0 ? next : null });
    }
    return { targets, skipped, notes: {} };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const changed: number[] = [];
    ctx.db.transaction(() => {
      for (const target of targets) {
        const id = target.id as number;
        const row = ctx.db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(id) as { metadata_json: string } | null;
        const metadata = row === null ? null : parseMetadataOf(id, row.metadata_json);
        if (metadata === null || JSON.stringify(metadata[PERSON_CANDIDATES_KEY]) !== JSON.stringify(target.current)) {
          throw new Error(`person_candidates_refilter: 노드 ${id} 의 사람 후보가 미리보기 뒤 바뀌었다`);
        }
        if (target.next === null) delete metadata[PERSON_CANDIDATES_KEY];
        else metadata[PERSON_CANDIDATES_KEY] = target.next;
        ctx.db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(JSON.stringify(metadata), id);
        changed.push(id);
      }
    })();
    if (changed.length > 0) ctx.store.nodeRepo.bumpDbRevision();
    return { changed, skipped: [] };
  },
};
