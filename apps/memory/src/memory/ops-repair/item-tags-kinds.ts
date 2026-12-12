/**
 * memory/ops-repair/item-tags-kinds.ts — 숫자 태그 정리와 원본 종류 채우기(단계 I, 작업 I1).
 *
 *   numeric_tag_concepts — `#82` 같은 번호 인용이 옛 규칙에서 태그로 읽혀 생긴 metadata.tags 값과 태그 개념 연결(role 'tag')을
 *                          지운다. 판정은 isConceptTagKey(tag-extractor.ts) 하나다. 연결이 0 이 된 개념은 지운다(B 6장 1).
 *   origin_input_kind    — 종류 기록(inputKind)이 없는 원본을 B 6장 7 규칙으로 채운다. 분류 태그가 여럿이라 근거가 없는
 *                          원본은 건너뛰고 후보 종류를 보여 주며, 실행 요청 choices 로 사람이 고른 종류만 붙인다.
 *
 * 개념 지우기는 지금 별칭 합치기만 하는 일이라 "기존 고아 개념 정리 경로"가 없다. 그래서 어디에서도 가리키지 않는 개념만
 * 지운다 — 남은 연결이 하나라도 있으면 두고, 지우면 FTS·벡터 행은 트리거가, 제안 행은 FK CASCADE 가 거둔다.
 */

import { AI_AUTHORED_PLATFORM } from "../ai-authored.ts";
import { INPUT_KIND_DISPLAY_LABELS, INPUT_KIND_METADATA_KEY, inputKindSql, type InputKind } from "../input-kind.ts";
import { isConceptTagKey } from "../tag-extractor.ts";
import { originNodeSql } from "../derived-node.ts";
import {
  parseMetadataOf,
  type OpsRepairApplyResult,
  type OpsRepairContext,
  type OpsRepairItemDef,
  type OpsRepairPreviewBody,
  type OpsRepairSkip,
  type OpsRepairTarget,
} from "./items.ts";

const TAGS_KEY = "tags";
const TAG_EDGE_ROLE = "tag";
/** 분류 사슬 태그(`키:값`)의 구분자 — 평면 태그만 번호 판정 대상이다. */
const CHAIN_SEPARATOR = ":";

/** metadata.tags 값 하나가 번호 인용(개념 태그 아님)인가. 사슬 태그는 평면 태그가 아니라 대상이 아니다. */
function isNumericTagValue(tag: unknown): tag is string {
  if (typeof tag !== "string") return false;
  const key = tag.replace(/^#/, "");
  return key.length > 0 && !key.includes(CHAIN_SEPARATOR) && !isConceptTagKey(key);
}

interface NumericTagTarget {
  tags: string[];
  tagConceptIds: string[];
}

/** 개념을 가리키는 행 수 — 빼기로 한 (노드, 개념) 연결은 세지 않는다. */
function conceptReferenceCount(ctx: OpsRepairContext, conceptId: string, removedNodeIds: readonly number[]): number {
  const removed = removedNodeIds.length > 0 ? removedNodeIds : [-1];
  const marks = removed.map(() => "?").join(", ");
  // dynamic SQL: placeholder count varies, keep prepare()
  const row = ctx.db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM node_concept_edges WHERE concept_id = ?1 AND NOT (role = '${TAG_EDGE_ROLE}' AND node_id IN (${marks})))
     + (SELECT COUNT(*) FROM entity_concept_edges WHERE concept_id = ?1)
     + (SELECT COUNT(*) FROM concept_edges WHERE source_concept_id = ?1 OR target_concept_id = ?1)
     + (SELECT COUNT(*) FROM hierarchy_edges WHERE (source_type = 'concept' AND source_id = ?1) OR (target_type = 'concept' AND target_id = ?1))
     + (SELECT COUNT(*) FROM relation_summaries WHERE from_concept_id = ?1 OR to_concept_id = ?1) AS n`,
  ).get(conceptId, ...removed) as { n: number };
  return row.n;
}

function collectNumericTagTargets(ctx: OpsRepairContext): Map<number, NumericTagTarget> {
  const byNode = new Map<number, NumericTagTarget>();
  const entry = (id: number): NumericTagTarget => {
    let found = byNode.get(id);
    if (found === undefined) {
      found = { tags: [], tagConceptIds: [] };
      byNode.set(id, found);
    }
    return found;
  };
  const tagRows = ctx.db
    .query(`SELECT id, metadata_json FROM knowledge_nodes WHERE json_type(metadata_json, '$.${TAGS_KEY}') = 'array' ORDER BY id`)
    .all() as Array<{ id: number; metadata_json: string }>;
  for (const row of tagRows) {
    const tags = parseMetadataOf(row.id, row.metadata_json)[TAGS_KEY] as unknown[];
    const numeric = tags.filter(isNumericTagValue);
    if (numeric.length > 0) entry(row.id).tags.push(...numeric);
  }
  const edgeRows = ctx.db
    .query(`SELECT nce.node_id AS node_id, c.concept_id AS concept_id, c.name AS name
              FROM node_concept_edges nce JOIN concept_nodes c ON c.concept_id = nce.concept_id
             WHERE nce.role = '${TAG_EDGE_ROLE}' ORDER BY nce.node_id, c.concept_id`)
    .all() as Array<{ node_id: number; concept_id: string; name: string }>;
  for (const row of edgeRows) {
    if (isNumericTagValue(row.name)) entry(row.node_id).tagConceptIds.push(row.concept_id);
  }
  return byNode;
}

/** 빼기로 한 연결을 모두 뺀 뒤 아무도 가리키지 않게 되는 개념(이름 오름차순). */
function orphanConceptsAfter(ctx: OpsRepairContext, byNode: Map<number, NumericTagTarget>): Array<{ conceptId: string; name: string }> {
  const removedNodes = new Map<string, number[]>();
  for (const [nodeId, target] of byNode) {
    for (const conceptId of target.tagConceptIds) removedNodes.set(conceptId, [...(removedNodes.get(conceptId) ?? []), nodeId]);
  }
  const orphans: Array<{ conceptId: string; name: string }> = [];
  for (const [conceptId, nodeIds] of removedNodes) {
    if (conceptReferenceCount(ctx, conceptId, nodeIds) > 0) continue;
    const row = ctx.db.query("SELECT name FROM concept_nodes WHERE concept_id = ?").get(conceptId) as { name: string };
    orphans.push({ conceptId, name: row.name });
  }
  return orphans.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export const numericTagConceptsItem: OpsRepairItemDef = {
  name: "numeric_tag_concepts",
  selectable: false,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const byNode = collectNumericTagTargets(ctx);
    const targets = [...byNode].map(([id, target]): OpsRepairTarget => ({
      id,
      current: { numericTags: target.tags, numericTagConceptIds: target.tagConceptIds },
      next: { numericTags: [], numericTagConceptIds: [] },
    }));
    return { targets, skipped: [], notes: { orphanConcepts: orphanConceptsAfter(ctx, byNode) } };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const byNode = new Map<number, NumericTagTarget>();
    for (const target of targets) {
      const current = target.current as { numericTags: string[]; numericTagConceptIds: string[] };
      byNode.set(target.id as number, { tags: current.numericTags, tagConceptIds: current.numericTagConceptIds });
    }
    const orphans = orphanConceptsAfter(ctx, byNode);
    const changed: number[] = [];
    ctx.db.transaction(() => {
      for (const [nodeId, target] of byNode) {
        if (target.tags.length > 0) {
          const row = ctx.db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(nodeId) as { metadata_json: string };
          const metadata = parseMetadataOf(nodeId, row.metadata_json);
          const removed = new Set(target.tags);
          const kept = (metadata[TAGS_KEY] as unknown[]).filter((tag) => !(typeof tag === "string" && removed.has(tag)));
          if (kept.length > 0) metadata[TAGS_KEY] = kept;
          else delete metadata[TAGS_KEY];
          ctx.db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(JSON.stringify(metadata), nodeId);
        }
        for (const conceptId of target.tagConceptIds) {
          ctx.db.query(`DELETE FROM node_concept_edges WHERE node_id = ? AND concept_id = ? AND role = '${TAG_EDGE_ROLE}'`)
            .run(nodeId, conceptId);
        }
        changed.push(nodeId);
      }
      // 연결을 다 뺀 뒤 같은 트랜잭션에서 다시 세어 0 인 개념만 지운다.
      for (const orphan of orphans) {
        if (conceptReferenceCount(ctx, orphan.conceptId, []) === 0) {
          ctx.db.query("DELETE FROM concept_nodes WHERE concept_id = ?").run(orphan.conceptId);
        }
      }
    })();
    if (changed.length > 0) ctx.store.nodeRepo.bumpDbRevision();
    return { changed, skipped: [], notes: { removedConcepts: orphans } };
  },
};

/** 분류 태그 낱말 → 저장 종류(능동 저장 도구가 붙이는 태그, input-kind.ts 표 한 곳). 태그는 소문자·# 없이 저장된다. */
const CAPTURE_TAG_TO_KIND: ReadonlyMap<string, InputKind> = new Map(
  (Object.entries(INPUT_KIND_DISPLAY_LABELS) as Array<[InputKind, string | null]>)
    .filter((entry): entry is [InputKind, string] => entry[1] !== null)
    .map(([kind, label]) => [label.toLowerCase(), kind]),
);
/** 분류 태그 없는 AI 기록(mcp)·그 밖의 원본이 받는 종류(B 6장 7). */
const UNTAGGED_MCP_KIND: InputKind = "general";
const NON_MCP_KIND: InputKind = "memo";

/**
 * B 6장 7 규칙. 분류 태그가 서로 다른 종류로 둘 이상이면 근거가 없어 null(비워 둔다) — 그 종류들을 후보로 돌려주어
 * 사람이 실행 요청 choices 로 번호마다 하나를 고를 수 있게 한다(판정 R109).
 */
export function inferOriginInputKind(
  platform: string,
  tags: unknown,
): { kind: InputKind } | { kind: null; reason: string; candidates: InputKind[] } {
  if (platform !== AI_AUTHORED_PLATFORM) return { kind: NON_MCP_KIND };
  const kinds = new Set<InputKind>();
  for (const tag of Array.isArray(tags) ? tags : []) {
    if (typeof tag !== "string") continue;
    const kind = CAPTURE_TAG_TO_KIND.get(tag.replace(/^#/, "").toLowerCase());
    if (kind !== undefined) kinds.add(kind);
  }
  if (kinds.size === 0) return { kind: UNTAGGED_MCP_KIND };
  if (kinds.size === 1) return { kind: [...kinds][0]! };
  const candidates = [...kinds].sort();
  return {
    kind: null,
    reason: `근거 없음: 분류 태그가 서로 다른 종류 ${candidates.join(", ")} 를 가리킨다 — choices 로 하나를 고르면 그 종류를 붙인다`,
    candidates,
  };
}

export const originInputKindItem: OpsRepairItemDef = {
  name: "origin_input_kind",
  selectable: false,
  acceptsChoices: true,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const rows = ctx.db
      .query(`SELECT kn.id AS id, kn.platform AS platform, kn.metadata_json AS metadata_json FROM knowledge_nodes kn
               WHERE ${originNodeSql("kn")} AND ${inputKindSql("kn")} IS NULL ORDER BY kn.id`)
      .all() as Array<{ id: number; platform: string; metadata_json: string | null }>;
    const targets: OpsRepairTarget[] = [];
    const skipped: OpsRepairSkip[] = [];
    for (const row of rows) {
      const inferred = inferOriginInputKind(row.platform, parseMetadataOf(row.id, row.metadata_json)[TAGS_KEY]);
      if (inferred.kind === null) skipped.push({ id: row.id, reason: inferred.reason, candidates: inferred.candidates });
      else targets.push({ id: row.id, current: null, next: inferred.kind });
    }
    return { targets, skipped, notes: {} };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const changed: number[] = [];
    ctx.db.transaction(() => {
      for (const target of targets) {
        const result = ctx.db
          .query(`UPDATE knowledge_nodes SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.${INPUT_KIND_METADATA_KEY}', ?)
                   WHERE id = ? AND ${inputKindSql("knowledge_nodes")} IS NULL`)
          .run(target.next as string, target.id as number);
        if (result.changes === 0) throw new Error(`origin_input_kind: 원본 ${target.id} 의 종류가 미리보기 뒤 바뀌었다`);
        changed.push(target.id as number);
      }
    })();
    if (changed.length > 0) ctx.store.nodeRepo.bumpDbRevision();
    return { changed, skipped: [] };
  },
};
