/**
 * memory/ops-repair/item-projects-reports.ts — 선호 재분류 목록, 빈 프로젝트, 읽기 전용 보고 둘(단계 I, 작업 I1).
 *
 *   preference_review            — 원본 중 memory_type='preference' 이고 inputKind 가 preference 가 아닌 것. 본문을 바꾸지 않고 종류만
 *                                  바꾸는 기존 수정 경로가 없어(지시서 13번의 멈춤 조건) 적용을 만들지 않았다 — 목록만 보인다.
 *   empty_projects               — 노드가 0 개인 프로젝트 행(entities type 'project'). 프로젝트 묶음(projectGroupForWriteSync — 옛 글자값
 *                                  포함)으로 살아 있는 표·휴지통 표를 세고, 어휘·위계·관계 행이 가리키면 지우지 않고 이유를 싣는다. 지울 때는
 *                                  잠금 안에서 다시 센다. 지우면 FTS·이름 색인은 트리거가, 속성·개념 연결은 FK CASCADE 가 거둔다.
 *   report_fragment_only_origins — 읽기 전용: 정규식 조각만 있고 LLM 추출 기록이 없어 배포 뒤 백필 후보가 되는 원본(B 6장 10, 설계 2.3)과
 *                                  그중 AI 기록 수.
 *   report_stored_duplicates     — 읽기 전용: 같은 프로젝트 묶음 안 원본끼리 저장 중복 임계(factory 맵, 긴 글이 낀 쌍은 긴 글 임계)
 *                                  이상인 쌍. 합치기는 대시보드의 중복 합치기 제안(F1)으로 한다.
 */

import { cosineSimilarity } from "../../embedding/vector-utils.ts";
import {
  EMBEDDING_LONG_TEXT_STORE_DUPLICATE_THRESHOLDS,
  storeDuplicateThresholdForText,
  storeDuplicateThresholdOf,
} from "../../embedding/factory.ts";
import { DEFAULT_EMBEDDER_MODEL } from "../../embedding/model-id.ts";
import { PROJECT_TYPE_NAME } from "../../db/store-internal/project-repository.ts";
import { aiAuthoredNodeSql } from "../ai-authored.ts";
import { originNodeSql, regexFragmentSql } from "../derived-node.ts";
import { inputKindSql, type InputKind } from "../input-kind.ts";
import { embeddedTextOfRow } from "../node-embedding-text.ts";
import { projectGroupForWriteSync } from "../project-scope-resolver.ts";
import { backfillEligibilitySql } from "../../db/store-internal/extraction-state-sql.ts";
import {
  IMAGE_ASSET_SOURCE_TYPE,
  sqlText,
  type OpsRepairApplyResult,
  type OpsRepairContext,
  type OpsRepairItemDef,
  type OpsRepairPreviewBody,
  type OpsRepairSkip,
  type OpsRepairTarget,
} from "./items.ts";

const PREFERENCE_TYPE = "preference";
const PREFERENCE_KIND: InputKind = "preference";
/** 고른 선호를 바꿀 종류 — 미리보기에 "바꿀 값"으로만 보인다(적용 없음). */
const PREFERENCE_REVIEW_NEXT_TYPE = "fact";

export const preferenceReviewItem: OpsRepairItemDef = {
  name: "preference_review",
  selectable: true,
  notExecutableReason:
    "본문을 바꾸지 않고 종류(memory_type)만 바꾸는 기존 수정 경로가 없어 적용을 만들지 않았다 — 고를 대상만 보인다",
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const rows = ctx.db.query(
      `SELECT kn.id AS id, ${inputKindSql("kn")} AS kind FROM knowledge_nodes kn
        WHERE ${originNodeSql("kn")} AND kn.memory_type = ${sqlText(PREFERENCE_TYPE)}
          AND ${inputKindSql("kn")} IS NOT ${sqlText(PREFERENCE_KIND)} ORDER BY kn.id`,
    ).all() as Array<{ id: number; kind: string | null }>;
    const targets = rows.map((row): OpsRepairTarget => ({
      id: row.id,
      current: { memoryType: PREFERENCE_TYPE, inputKind: row.kind },
      next: { memoryType: PREFERENCE_REVIEW_NEXT_TYPE },
    }));
    const preferenceTotal = (ctx.db.query(`SELECT COUNT(*) AS n FROM knowledge_nodes WHERE memory_type = ${sqlText(PREFERENCE_TYPE)}`)
      .get() as { n: number }).n;
    return { targets, skipped: [], notes: { preferenceTotal } };
  },
};

interface ProjectUsage {
  nodes: number;
  references: string[];
}

function projectUsage(ctx: OpsRepairContext, entityId: string): ProjectUsage {
  const values = projectGroupForWriteSync(ctx.store, { kind: "value", value: entityId }).projectIds;
  const marks = values.map(() => "?").join(", ");
  // dynamic SQL: project group size varies, keep prepare()
  const nodes = (ctx.db.prepare(
    `SELECT (SELECT COUNT(*) FROM knowledge_nodes WHERE project_id IN (${marks}))
          + (SELECT COUNT(*) FROM knowledge_nodes_archive WHERE project_id IN (${marks})) AS n`,
  ).get(...values, ...values) as { n: number }).n;
  const references: string[] = [];
  // dynamic SQL: project group size varies, keep prepare()
  const vocab = (ctx.db.prepare(`SELECT COUNT(*) AS n FROM project_vocabularies WHERE project_id IN (${marks})`).get(...values) as { n: number }).n;
  if (vocab > 0) references.push(`project_vocabularies ${vocab}`);
  const hierarchy = (ctx.db.query("SELECT COUNT(*) AS n FROM hierarchy_edges WHERE source_id = ?1 OR target_id = ?1").get(entityId) as { n: number }).n;
  if (hierarchy > 0) references.push(`hierarchy_edges ${hierarchy}`);
  const relations = (ctx.db.query("SELECT COUNT(*) AS n FROM entity_relation_edges WHERE source_id = ?1 OR target_id = ?1").get(entityId) as { n: number }).n;
  if (relations > 0) references.push(`entity_relation_edges ${relations}`);
  return { nodes, references };
}

export const emptyProjectsItem: OpsRepairItemDef = {
  name: "empty_projects",
  selectable: true,
  notExecutableReason: null,
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const rows = ctx.db.query(`SELECT entity_id, name FROM entities WHERE type_name = ${sqlText(PROJECT_TYPE_NAME)} ORDER BY entity_id`)
      .all() as Array<{ entity_id: string; name: string }>;
    const targets: OpsRepairTarget[] = [];
    const skipped: OpsRepairSkip[] = [];
    for (const row of rows) {
      const usage = projectUsage(ctx, row.entity_id);
      if (usage.nodes > 0) continue;
      if (usage.references.length > 0) {
        skipped.push({ id: row.entity_id, reason: `노드는 없지만 다른 행이 가리킨다: ${usage.references.join(", ")}` });
        continue;
      }
      targets.push({ id: row.entity_id, current: { name: row.name, nodes: 0 }, next: null });
    }
    return { targets, skipped, notes: { projects: rows.length } };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const changed: string[] = [];
    const skipped: OpsRepairSkip[] = [];
    ctx.db.transaction(() => {
      for (const target of targets) {
        const id = target.id as string;
        const usage = projectUsage(ctx, id);
        if (usage.nodes > 0 || usage.references.length > 0) {
          skipped.push({ id, reason: "지우기 직전에 다시 보니 노드나 참조가 생겼다" });
          continue;
        }
        ctx.db.query(`DELETE FROM entities WHERE entity_id = ? AND type_name = ${sqlText(PROJECT_TYPE_NAME)}`).run(id);
        changed.push(id);
      }
    })();
    if (changed.length > 0) ctx.store.nodeRepo.bumpDbRevision();
    return { changed, skipped };
  },
};

const LINEAGE_FRAGMENT_RELATION = "merged_into";

export const reportFragmentOnlyOriginsItem: OpsRepairItemDef = {
  name: "report_fragment_only_origins",
  selectable: false,
  notExecutableReason: "읽기 전용 보고 항목이다 — 백필이 배포 뒤 이 원본들을 추출한다",
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const rows = ctx.db.query(
      `SELECT kn.id AS id, (${aiAuthoredNodeSql("kn")}) AS ai FROM knowledge_nodes kn
        WHERE ${backfillEligibilitySql("kn")}
          AND EXISTS (SELECT 1 FROM knowledge_edges fe JOIN knowledge_nodes f ON f.id = fe.source_id
                       WHERE fe.target_id = kn.id AND fe.relation = ${sqlText(LINEAGE_FRAGMENT_RELATION)} AND ${regexFragmentSql("f")})
        ORDER BY kn.id`,
    ).all() as Array<{ id: number; ai: number }>;
    const targets = rows.map((row): OpsRepairTarget => ({ id: row.id, current: { aiAuthored: row.ai === 1 }, next: null }));
    return { targets, skipped: [], notes: { aiAuthored: rows.filter((row) => row.ai === 1).map((row) => row.id) } };
  },
};

interface OriginVectorRow {
  id: number;
  project_id: string | null;
  content: string;
  embedding_text: string | null;
}

/** 원본의 프로젝트 묶음 열쇠 — 같은 묶음(옛 글자값과 prj_ 번호)이 같은 열쇠다. 전역(NULL)은 빈 열쇠. */
function projectGroupKey(ctx: OpsRepairContext, projectId: string | null, cache: Map<string, string>): string {
  if (projectId === null) return "";
  const cached = cache.get(projectId);
  if (cached !== undefined) return cached;
  const key = projectGroupForWriteSync(ctx.store, { kind: "value", value: projectId }).projectIds.join("\u0000");
  cache.set(projectId, key);
  return key;
}

function vectorLength(vector: Float32Array): number {
  return Math.sqrt(cosineSimilarity(vector, vector));
}

export const reportStoredDuplicatesItem: OpsRepairItemDef = {
  name: "report_stored_duplicates",
  selectable: false,
  notExecutableReason: "읽기 전용 보고 항목이다 — 합치기는 대시보드의 중복 합치기 제안(F1)으로 한다",
  embeds: false,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const threshold = storeDuplicateThresholdOf(DEFAULT_EMBEDDER_MODEL);
    const longTextThreshold = EMBEDDING_LONG_TEXT_STORE_DUPLICATE_THRESHOLDS[DEFAULT_EMBEDDER_MODEL];
    const rows = ctx.db.query(
      `SELECT kn.id AS id, kn.project_id AS project_id, kn.content AS content, kn.embedding_text AS embedding_text
         FROM knowledge_nodes kn
        WHERE ${originNodeSql("kn")} AND kn.source_type <> ${sqlText(IMAGE_ASSET_SOURCE_TYPE)} ORDER BY kn.id`,
    ).all() as OriginVectorRow[];
    const vectors = await ctx.store.getVectorsByIds(rows.map((row) => row.id));
    const groups = new Map<string, Array<{ id: number; vector: Float32Array; length: number; threshold: number }>>();
    const keyCache = new Map<string, string>();
    for (const row of rows) {
      const vector = vectors.get(row.id);
      if (vector === undefined) continue;
      const length = vectorLength(vector);
      if (length === 0) continue; // 길이 0 벡터는 vector_integrity 항목이 맡는다
      const key = projectGroupKey(ctx, row.project_id, keyCache);
      const rowThreshold = storeDuplicateThresholdForText(DEFAULT_EMBEDDER_MODEL, embeddedTextOfRow(row.content, row.embedding_text));
      groups.set(key, [...(groups.get(key) ?? []), { id: row.id, vector, length, threshold: rowThreshold }]);
    }
    const targets: OpsRepairTarget[] = [];
    for (const members of groups.values()) {
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          const a = members[i]!;
          const b = members[j]!;
          const similarity = cosineSimilarity(a.vector, b.vector) / (a.length * b.length);
          if (similarity >= Math.max(a.threshold, b.threshold)) {
            targets.push({ id: `${a.id}-${b.id}`, current: { ids: [a.id, b.id], similarity: Number(similarity.toFixed(4)) }, next: null });
          }
        }
      }
    }
    return { targets, skipped: [], notes: { threshold, longTextThreshold, origins: rows.length } };
  },
};
