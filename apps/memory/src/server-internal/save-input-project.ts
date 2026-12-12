/**
 * server-internal/save-input-project.ts — 저장 글의 프로젝트를 **쓰기 전에** 정하고, 파생물의 프로젝트를
 * 원본에 맞추는 한 곳(2026-12-08 단계 B 설계 3장, 진행 기록 판정 R5·R23·R33).
 *
 * 왜 쓰기 전에 정하나(결점 1-5): 예전에는 원본을 project 인자 글자값으로 먼저 저장하고, 본문의 프로젝트
 * 사슬(`#프로젝트:이름`)은 저장이 끝난 뒤에 원본을 prj_… 로 옮겼다. 그래서 같은 글을 다시 저장하면
 * 흡수·유사 중복 검사가 인자 값 범위만 보고 첫 글(이미 prj_… 로 옮겨짐)을 찾지 못했다. 또 청크·정규식
 * 조각·즉시 추출 문장은 인자 값을 그대로 받아 원본과 프로젝트가 어긋났다(결점 W-a).
 *
 * 저장되는 값은 바뀌지 않는다(2026-10-21 결정 P15·P17): 사슬이 붙으면 그 prj_ 번호, 사슬이 없으면 project
 * 인자 글자값 그대로(prj_ 로 바꿔 저장하지 않는다), 둘 다 없으면 null. 바뀌는 것은 "언제 정하나(쓰기 전)"와
 * "무엇과 비교하나(같은 프로젝트를 가리키는 값 묶음 안의 원본)"뿐이다. 판정은 predictWriteProject 한 곳이
 * 한다 — 저장 뒤 사슬 배선(resolveProjectDeclaration)과 같은 계획 함수라 예측과 실제가 어긋나지 않는다.
 *
 * resolveWriteProject 는 읽기만 하고, 새 프로젝트를 만드는 것은 materializeWriteProject 뿐이다. 둘 다 쓰기
 * 잠금 안에서 부른다(잠금 밖 즉시 추출 준비는 resolveWriteProject 의 예측만 쓴다).
 */

import type { Database } from "bun:sqlite";
import type { SqliteMemoryStore } from "../db/store.ts";
import { derivedKindOf, derivedNodeSql, originNodeSql } from "../memory/derived-node.ts";
import { SHARED_MEMORY_LINEAGE_RELATIONS } from "../memory/shared-memory-contract.ts";
import {
  originAndAncestorsSync,
  originWholeLineageSync,
} from "../memory/extractor-internal/origin-lineage.ts";
import {
  predictWriteProject,
  type ProjectAttachmentPlan,
  type WriteProjectPrediction,
} from "../memory/project-attachment-plan.ts";
import type { SaveTextInputArgs } from "./save-input-types.ts";

export interface ResolvedWriteProject {
  /** INSERT·청크·조각·LLM 문장·일정 기록이 모두 쓰는 값. 사슬이 새 프로젝트를 만들 때는 만들기 전이라 null. */
  storedProjectId: string | null;
  /** 흡수·유사 중복 비교 묶음. null = 무소속(project_id IS NULL) 범위. */
  comparisonProjectIds: readonly string[] | null;
  /** 사슬이 새 프로젝트를 만들 때 중복 관문 뒤에 만들 이름. 그 밖에는 null. */
  pendingNewProjectName: string | null;
}

/**
 * 저장할 프로젝트를 조회하다 실패했다(프로젝트 표를 읽는 DB 오류 등). 저장은 하지 않는다 — 사슬을 무시하고
 * project 인자 값이나 무소속으로 저장하면 흡수·중복 비교도 다른 범위에서 하게 되는 조용한 대체라서다
 * (진행 기록 판정 R68). 원래 오류는 cause 에 담고 문구에도 붙인다.
 */
export class WriteProjectLookupError extends Error {
  constructor(projectArgument: string | null, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const argumentText = projectArgument === null ? "없음" : `"${projectArgument}"`;
    super(
      `저장할 프로젝트를 조회하지 못해 저장하지 않았습니다(project 인자: ${argumentText}, 본문 프로젝트 사슬 포함). 원인: ${reason}`,
      { cause },
    );
    this.name = "WriteProjectLookupError";
  }
}

/**
 * 이 글이 저장될 프로젝트와 비교 묶음. scoped 는 scopeSaveTextArgs 를 거친 입력이다(쓰기 관문을 거친
 * 본문, normalizeProjectId 를 거친 project 인자). plan 을 주면 사슬 계획을 다시 조회하지 않는다.
 * 프로젝트 테이블을 읽기만 한다.
 *
 * @throws WriteProjectLookupError 프로젝트 조회(predictWriteProject)가 실패하면 — 대체 범위로 넘어가지 않는다.
 */
export async function resolveWriteProject(
  store: SqliteMemoryStore,
  scoped: SaveTextInputArgs,
  plan?: ProjectAttachmentPlan,
): Promise<ResolvedWriteProject> {
  const argument = scoped.projectId ?? null;
  let prediction: WriteProjectPrediction;
  try {
    prediction = await predictWriteProject(store, scoped.content, argument, plan);
  } catch (e) {
    throw new WriteProjectLookupError(argument, e);
  }
  if (prediction.source === "none") {
    return { storedProjectId: null, comparisonProjectIds: null, pendingNewProjectName: null };
  }
  if (prediction.group === null) {
    throw new Error(
      `resolveWriteProject: 저장 프로젝트 출처가 '${prediction.source}' 인데 같은 프로젝트 값 묶음이 없습니다`,
    );
  }
  const comparisonProjectIds = [...prediction.group.projectIds];
  if (prediction.source === "argument") {
    if (argument === null) {
      throw new Error("resolveWriteProject: 저장 프로젝트 출처가 'argument' 인데 project 인자가 없습니다");
    }
    return { storedProjectId: argument, comparisonProjectIds, pendingNewProjectName: null };
  }
  const attachment = prediction.plan;
  if (attachment.kind === "existing") {
    return { storedProjectId: attachment.projectId, comparisonProjectIds, pendingNewProjectName: null };
  }
  if (attachment.kind === "new") {
    return { storedProjectId: null, comparisonProjectIds, pendingNewProjectName: attachment.name };
  }
  throw new Error(
    `resolveWriteProject: 사슬로 붙는다고 예측했는데 붙이는 계획이 '${attachment.kind}' 입니다`,
  );
}

/**
 * 실제로 쓸 프로젝트 값. 사슬이 새 프로젝트를 만들면 여기서 만들고(findOrCreateProject — 저장 뒤 사슬 배선이
 * 같은 이름으로 같은 행을 다시 찾는다) 그 번호를, 아니면 storedProjectId 를 돌려준다. 중복 관문을 통과한 뒤,
 * 원본 INSERT 직전에 부른다 — 거절되거나 흡수되는 글이 빈 프로젝트를 남기지 않게 한다.
 */
export async function materializeWriteProject(
  store: SqliteMemoryStore,
  resolved: ResolvedWriteProject,
): Promise<string | null> {
  if (resolved.pendingNewProjectName === null) return resolved.storedProjectId;
  return (await store.findOrCreateProject({ name: resolved.pendingNewProjectName })).projectId;
}

/** 새 프로젝트를 만들 계획을 잠금 밖 준비 결과에 묶을 때 쓰는 앞붙이(설계 3.4 표). */
const NEW_PROJECT_BINDING_PREFIX = "new:";

/**
 * 잠금 밖 즉시 추출 준비 결과를 묶는 프로젝트 값 — 저장 값, 사슬이 새 프로젝트를 만들 계획이면 `new:<이름>`.
 * 준비와 저장이 같은 프로젝트로 저장되는 입력인지 이 값으로 견준다.
 */
export function writeProjectBindingKey(resolved: ResolvedWriteProject): string | null {
  return resolved.pendingNewProjectName !== null
    ? `${NEW_PROJECT_BINDING_PREFIX}${resolved.pendingNewProjectName}`
    : resolved.storedProjectId;
}

/** alignDerivedProjectsToOrigin 결과. 둘 다 노드 번호 오름차순. */
export interface AlignDerivedProjectsResult {
  /** project_id 를 원본 값으로 바꾼 파생물. */
  aligned: number[];
  /** 가리키는 살아 있는 원본이 여럿이고 그 원본들의 프로젝트가 서로 달라 건드리지 않은 파생물. */
  skippedShared: number[];
}

/**
 * 원본들의 살아 있는 파생물(청크·정규식 조각·LLM 추출 문장·이미지 설명·일정 기록과 그 아래 후손)의
 * project_id 를 원본의 지금 project_id 로 맞춘다(판정 R23·R33). 단계 C-6(원본 프로젝트 편집)과 단계 I
 * (운영 파생물 맞추기)가 부른다.
 *
 *   - 살아 있다 = knowledge_nodes 에 있다(휴지통 표로 가지 않았다). 계보 무효화로 철회된 파생물도 맞춘다.
 *   - 파생물을 가리키는 살아 있는 원본이 여럿이면 그 원본들의 프로젝트가 모두 같을 때만 맞춘다. 하나라도
 *     다르면 건드리지 않고 skippedShared 에 담는다 — 조용히 넘기지 않고 호출자가 경고로 알린다.
 *   - 이미 같은 값이면 쓰지 않는다. 아무것도 안 바뀌면 DB 개정 번호도 그대로다.
 *   - 원본 자신의 값은 건드리지 않는다.
 *
 * 함께 맞출 곳: 프로젝트 값은 knowledge_nodes.project_id 한 칸에만 있다(vec_nodes·검색 색인에는 프로젝트
 * 칸이 없고 프로젝트 범위 검색은 이 칸을 하위 질의로 읽는다). 가시성 세대는 project_id UPDATE 트리거
 * (kn_visibility_update)가 올리고, 검색 캐시 키(dbRevision)는 여기서 한 번 올린다. 바꾸기는 한 트랜잭션이다.
 *
 * @throws 넘겨받은 번호의 노드가 없거나 원본이 아니면(파생물) — 그 번호를 밝혀 멈춘다. 자손 파생물을
 *   가리키는 살아 있는 원본이 하나도 없으면(계보를 읽는 사이 표가 바뀐 경우) 그 파생물 번호를 밝혀 멈춘다.
 */
export async function alignDerivedProjectsToOrigin(
  store: SqliteMemoryStore,
  originIds: readonly number[],
): Promise<AlignDerivedProjectsResult> {
  const db = store.getRawDb();
  const targets = new Map<number, string | null>();
  const skipped = new Set<number>();
  const visited = new Set<number>();
  for (const originId of originIds) {
    const origin = await store.getNode(originId);
    if (origin === null) {
      throw new Error(`alignDerivedProjectsToOrigin: 원본 ${originId} 이 knowledge_nodes 에 없습니다`);
    }
    const kind = derivedKindOf(origin);
    if (kind !== null) {
      throw new Error(`alignDerivedProjectsToOrigin: ${originId} 은 원본이 아니라 파생물(${kind})입니다`);
    }
    const selfAndAncestors = originAndAncestorsSync(db, originId);
    const descendants = [...originWholeLineageSync(db, originId)]
      .filter((id) => !selfAndAncestors.has(id))
      .sort((a, b) => a - b);
    for (const id of descendants) {
      if (visited.has(id)) continue;
      visited.add(id);
      const node = await store.getNode(id);
      if (node === null || derivedKindOf(node) === null) continue;
      const originProjects = livingOriginProjectsOf(store, id);
      if (originProjects.size === 0) {
        // 이 파생물은 originId 의 계보 자손이라 조상에 살아 있는 원본 originId 가 늘 있다. 없다면 계보를
        // 읽는 사이 표가 바뀐 것이다 — "프로젝트가 다른 공유 조각"(skippedShared)으로 섞지 않고 멈춘다.
        throw new Error(
          `alignDerivedProjectsToOrigin: 파생물 ${id} 은 원본 ${originId} 의 계보 자손인데 가리키는 살아 있는 원본을 찾지 못했습니다`,
        );
      }
      if (originProjects.size > 1) {
        skipped.add(id);
        continue;
      }
      const target = originProjects.values().next().value as string | null;
      if ((node.projectId ?? null) !== target) targets.set(id, target);
    }
  }
  if (targets.size > 0) {
    const update = db.query("UPDATE knowledge_nodes SET project_id = ? WHERE id = ?");
    db.transaction(() => {
      for (const [id, projectId] of targets) update.run(projectId, id);
    })();
    store.nodeRepo.bumpDbRevision();
  }
  return {
    aligned: [...targets.keys()].sort((a, b) => a - b),
    skippedShared: [...skipped].sort((a, b) => a - b),
  };
}

/** 파생물을 계보로 가리키는 살아 있는 원본들의 지금 project_id 집합. */
function livingOriginProjectsOf(store: SqliteMemoryStore, derivedId: number): Set<string | null> {
  const ancestors = [...originAndAncestorsSync(store.getRawDb(), derivedId)].filter((id) => id !== derivedId);
  if (ancestors.length === 0) return new Set();
  const rows = store.getRawDb()
    // dynamic SQL: placeholder count varies, keep prepare()
    .prepare(
      `SELECT DISTINCT kn.project_id AS project_id FROM knowledge_nodes kn
        WHERE kn.id IN (${ancestors.map(() => "?").join(", ")}) AND ${originNodeSql("kn")}`,
    )
    .all(...ancestors) as Array<{ project_id: string | null }>;
  return new Set(rows.map((row) => row.project_id));
}

/**
 * 파생물 중 프로젝트가 원본과 어긋나 alignDerivedProjectsToOrigin 으로 맞출 수 있는 것의 수(진단용 — doctor 의
 * derivedProjectMismatch, 단계 G 설계 10.2). 기준은 위 함수와 같다: 파생물을 계보(merged_into·parent_of 등
 * SHARED_MEMORY_LINEAGE_RELATIONS)로 가리키는 살아 있는 원본이 하나 이상이고, 그 원본들의 프로젝트가 모두
 * 같으며(NULL 도 하나의 값), 그 값이 파생물의 project_id 와 다를 때만 센다. 원본들의 프로젝트가 서로 다른 공유
 * 파생물은 맞출 수 없으므로(skippedShared) 세지 않고, 가리키는 원본이 없는 파생물도 세지 않는다.
 * 읽기만 한다(SQL 한 번 — 파생물마다 조상을 따라가는 재귀 질의).
 */
export function countDerivedProjectMismatch(db: Database): number {
  const row = db
    // dynamic SQL: relation placeholder count comes from the shared lineage list, keep prepare()
    .prepare(
      `${DERIVED_ORIGIN_PROJECTS_CTE}
       SELECT COUNT(*) AS n FROM (
         SELECT op.derived_id FROM origin_projects op
           JOIN knowledge_nodes d ON d.id = op.derived_id
           GROUP BY op.derived_id, d.project_id
           HAVING ${SINGLE_ORIGIN_PROJECT_SQL}
              AND d.project_id IS NOT MIN(op.project_id)
       )`,
    )
    .get(...SHARED_MEMORY_LINEAGE_RELATIONS) as { n: number };
  return row.n;
}

/** 파생물마다 계보로 닿는 살아 있는 원본과 그 project_id(origin_projects). count·list 가 같은 조각을 쓴다. */
const DERIVED_ORIGIN_PROJECTS_CTE = `WITH RECURSIVE reach(derived_id, node_id) AS (
         SELECT d.id, d.id FROM knowledge_nodes d WHERE ${derivedNodeSql("d")}
         UNION
         SELECT r.derived_id, e.target_id FROM reach r
           JOIN knowledge_edges e ON e.source_id = r.node_id
           WHERE e.relation IN (${SHARED_MEMORY_LINEAGE_RELATIONS.map(() => "?").join(", ")})
       ), origin_projects AS (
         SELECT r.derived_id AS derived_id, o.id AS origin_id, o.project_id AS project_id FROM reach r
           JOIN knowledge_nodes o ON o.id = r.node_id
           WHERE r.node_id <> r.derived_id AND ${originNodeSql("o")}
       )`;
/** 원본들의 프로젝트가 하나(NULL 도 하나의 값)다 — GROUP BY 파생물의 HAVING 조각. */
const SINGLE_ORIGIN_PROJECT_SQL = "COUNT(DISTINCT op.project_id) + MAX(op.project_id IS NULL) = 1";

/**
 * countDerivedProjectMismatch 가 세는 파생물의 목록(번호 오름차순)과, 원본들의 프로젝트가 서로 달라 맞출 수 없는 공유
 * 파생물(skippedShared 와 같은 기준) 번호 — 운영 데이터 수리 도구(memory/ops-repair/, 단계 I)의 미리보기가 쓴다.
 * 같은 CTE 를 써서 doctor 의 건수와 목록 길이가 늘 같다. 읽기만 한다.
 */
export function listDerivedProjectAlignment(db: Database): {
  mismatched: Array<{ derivedId: number; projectId: string | null; originProjectId: string | null; originIds: number[] }>;
  shared: number[];
} {
  const rows = db
    // dynamic SQL: relation placeholder count comes from the shared lineage list, keep prepare()
    .prepare(
      `${DERIVED_ORIGIN_PROJECTS_CTE}
       SELECT op.derived_id AS derived_id, d.project_id AS project_id, MIN(op.project_id) AS origin_project_id,
              (${SINGLE_ORIGIN_PROJECT_SQL}) AS single, json_group_array(DISTINCT op.origin_id) AS origin_ids
         FROM origin_projects op
         JOIN knowledge_nodes d ON d.id = op.derived_id
        GROUP BY op.derived_id, d.project_id
        ORDER BY op.derived_id`,
    )
    .all(...SHARED_MEMORY_LINEAGE_RELATIONS) as Array<{
      derived_id: number; project_id: string | null; origin_project_id: string | null; single: number; origin_ids: string;
    }>;
  const mismatched: Array<{ derivedId: number; projectId: string | null; originProjectId: string | null; originIds: number[] }> = [];
  const shared: number[] = [];
  for (const row of rows) {
    if (row.single !== 1) {
      shared.push(row.derived_id);
      continue;
    }
    if (row.project_id === row.origin_project_id) continue;
    const originIds = (JSON.parse(row.origin_ids) as number[]).sort((a, b) => a - b);
    mismatched.push({ derivedId: row.derived_id, projectId: row.project_id, originProjectId: row.origin_project_id, originIds });
  }
  return { mismatched, shared };
}
