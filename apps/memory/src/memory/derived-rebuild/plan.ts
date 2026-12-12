/**
 * memory/derived-rebuild/plan.ts — 파생물 다시 만들기의 대상 단위 고르기와 미리보기(2026-12-08 단계 F 설계 3.2·3.3·3.5, 작업 F1a).
 *
 * 옛 규칙 파생물(oldRuleDerivedSql — 정규식 조각·LLM 추출 문장, 조각을 부모로 한 손자 문장 포함)과 F0 청크 기준에 맞지 않는
 * 긴 원본을 단위로 묶는다. 이 파일은 읽기만 한다 — 실제로 바꾸는 일은 run.ts 가 단위마다 한다.
 *
 * 단위(설계 3.3):
 *   - origin  — 원본(청크 없음이든 청크 있음이든)에 계보로 닿는 옛 파생물이 하나 이상. 청크가 없으면 원본 본문으로 추출 1회 +
 *               정규식 조각, 청크가 있으면 정규식 조각만(추출 단위는 청크다).
 *   - chunk   — 청크에 옛 LLM 문장이 하나 이상. 청크 본문으로 추출 1회.
 *   - rechunk — auto_capture 원본이 fitsChunkBudget 를 넘는데 살아 있는 청크가 없거나, 청크 하나라도 넘는다(R62). 옛 청크와
 *               그 아래 파생물 전부, 원본에 바로 달린 파생물과 그 아래 전부(규칙 판과 무관, R97-1 — 이 원본 계보 밖에도
 *               달린 새 규칙 노드는 남긴다), 원본에 닿는 옛 파생물을 지우고 새 청크 → 청크마다 추출 1회 + 정규식 조각.
 *               이 원본에 닿는 origin·chunk 단위는 이 단위가 맡는다.
 *   AI 기록 원본(aiAuthoredNodeSql)은 extractor.aiRecords.decompose 가 꺼져 있으면 지우기만 한다(clearOnly, 재청크 조건이면
 *   청크는 만든다). 켜져 있으면 사람 메모와 같다.
 *
 * 사용자가 철회·대체한 자손이 옮길 노드 아래에 있어 휴지통 옮기기(selected_only)가 막힐 단위는 LLM 을 부르기 전에 계획에서
 * 빼고 이름 붙은 사유(user_withdrawn_descendant)로 미리보기·작업 상태에 센다(R97-2). 계획 뒤 사용자가 옮길 노드를 거두면
 * 실행 단계가 잠금 안에서 userWithdrawnAmong 으로 다시 보고 같은 사유로 건너뛴다(R98 F1ay).
 *
 * 대상 = 현재 기억(isCurrentMemory)·휴지통 밖(knowledge_nodes 에 있는 행)·위 조건 하나 이상·원장(cleanup_stage_results 의
 * derived_rebuild 단계)에 같은 지문의 완료·멈춤 표지가 없는 것. 정리 제외(2026-11-13)는 적용하지 않는다(저장 규칙 맞추기).
 *
 * 사용자가 직접 철회·대체한 파생물(계보 무효화가 아닌 retracted, superseded)은 지우지도 흡수에서 빼지도 않는다 — 지우면 거둔
 * 주장이 새 추출로 되살아난다(흡수 규칙이 그 노드에 붙여 철회 상태를 지킨다). 계보 무효화로 거둔 파생물은 지운다.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { aiAuthoredNodeSql } from "../ai-authored.ts";
import { isCandidateExcluded } from "../cleanup-deep-pass/stage-results-ledger.ts";
import type { CleanupStage } from "../cleanup-deep-pass/stage-fingerprint.ts";
import {
  DERIVED_RULE_VERSION,
  derivedKindOf,
  derivedNodeSql,
  oldRuleDerivedSql,
  originNodeSql,
  type DerivedKind,
} from "../derived-node.ts";
import {
  AUTO_CAPTURE_SOURCE_TYPE,
  isCurrentMemory,
  isLineageInvalidated,
  readSharedMemory,
  SHARED_MEMORY_LINEAGE_RELATIONS,
} from "../shared-memory-contract.ts";
import { planSourceRemoval } from "../lineage-removal.ts";
import { fitsChunkBudget } from "../token-counter.ts";

/** 원장 단계 이름 — 다시 만들기의 단위 결과가 여기 쌓인다. */
export const DERIVED_REBUILD_STAGE: CleanupStage = "derived_rebuild";

export const DERIVED_REBUILD_MODES = ["all", "ai_clear_only"] as const;
export type DerivedRebuildMode = (typeof DERIVED_REBUILD_MODES)[number];

export type DerivedRebuildUnitKind = "origin" | "chunk" | "rechunk";

/** 청크 기준 값 — 지문에 들어가고 재청크가 이 값으로 나눈다(settings.chunking). */
export interface DerivedRebuildChunking {
  readonly tokenCap: number;
  readonly minChunkTokens: number;
}

/** 단위 고르기와 지문에 쓰는 설정. */
export interface DerivedRebuildConfig {
  readonly aiRecordsDecompose: boolean;
  /** 추출 모델 id(지문 칸). 추출 모델이 없으면 null — 지문에는 빈 값으로 들어간다. */
  readonly extractorModelId: string | null;
  readonly chunking: DerivedRebuildChunking;
}

export interface DerivedRebuildUnit {
  /** 원장 target_key 가 되는 단위 노드 id — 청크 단위면 청크, 그 밖은 원본. */
  readonly unitId: number;
  readonly kind: DerivedRebuildUnitKind;
  readonly originId: number;
  readonly aiAuthored: boolean;
  /** AI 기록이고 decompose 가 꺼져 있다 — 새 문장·조각을 만들지 않는다. */
  readonly clearOnly: boolean;
  /** 휴지통으로 옮길 노드(오름차순) — 옛 규칙 파생물, 재청크면 옛 청크와 그 아래 파생물. */
  readonly oldIds: readonly number[];
  /** 고를 때 읽은 단위 노드 본문의 지문(원장 대조용). */
  readonly fingerprint: string;
}

/** 계획 단계에서 단위를 빼는 이름 붙은 사유. */
export const DERIVED_REBUILD_EXCLUSION_REASONS = ["user_withdrawn_descendant"] as const;
export type DerivedRebuildExclusionReason = (typeof DERIVED_REBUILD_EXCLUSION_REASONS)[number];

/** 사유마다 미리보기·작업 상태에 싣는 설명 — 이 맵 한 곳에만 둔다. */
export const DERIVED_REBUILD_EXCLUSION_LABELS: Readonly<Record<DerivedRebuildExclusionReason, string>> = {
  user_withdrawn_descendant: "사용자가 손댄 자손 있음",
};

/** 계획에서 뺀 단위 하나 — LLM 을 부르지 않고 원장에도 쓰지 않는다. */
export interface DerivedRebuildExclusion {
  readonly unitId: number;
  readonly reason: DerivedRebuildExclusionReason;
  /** 사유가 된 노드(오름차순) — user_withdrawn_descendant 면 사용자가 철회·대체한 자손. */
  readonly nodeIds: readonly number[];
}

/** 사유별 뺀 단위 수 — 미리보기와 작업 상태가 같은 모양으로 싣는다. */
export interface DerivedRebuildExclusionCount {
  reason: DerivedRebuildExclusionReason;
  label: string;
  units: number;
  unitIds: number[];
}

export interface DerivedRebuildPlan {
  readonly mode: DerivedRebuildMode;
  /** 이번에 돌 단위(원장이 빼지 않은 것, 단위 노드 id 오름차순). */
  readonly units: readonly DerivedRebuildUnit[];
  /** 조건은 맞지만 원장에 같은 지문의 완료·멈춤 표지가 있어 뺀 단위 수. */
  readonly skippedByLedger: number;
  /** 조건은 맞지만 이름 붙은 사유로 계획에서 뺀 단위(단위 노드 id 오름차순). */
  readonly excluded: readonly DerivedRebuildExclusion[];
}

/** GET /api/maintenance/derived-rebuild/preview 응답(설계 3.6). */
export interface DerivedRebuildPreview {
  mode: DerivedRebuildMode;
  units: number;
  derivedToTrash: number;
  unitsToRebuild: number;
  aiClearOnlyUnits: number;
  rechunkUnits: number;
  skippedByLedger: number;
  extractorReady: boolean;
  extractorMissingKey: string | null;
  /** 사유별로 계획에서 뺀 단위(모든 사유를 0 건이어도 싣는다). */
  excluded: DerivedRebuildExclusionCount[];
}

/** 추출 준비 상태 — 라우트가 지금 설정과 의존성으로 정한다. */
export interface DerivedRebuildReadiness {
  readonly extractorReady: boolean;
  readonly extractorMissingKey: string | null;
}

/** 지문 필드 경계(U+001F) — stage-fingerprint.ts 와 같은 구분자. */
const FIELD_SEP = "\u001f";

/** 단위 지문 = sha256(단위 노드 본문 + 규칙 판 + decompose + 추출 모델 id + 청크 기준 값) (설계 3.5). */
export function derivedRebuildFingerprint(unitContent: string, config: DerivedRebuildConfig): string {
  return createHash("sha256").update([
    DERIVED_REBUILD_STAGE,
    unitContent,
    String(DERIVED_RULE_VERSION),
    config.aiRecordsDecompose ? "1" : "0",
    config.extractorModelId ?? "",
    String(config.chunking.tokenCap),
    String(config.chunking.minChunkTokens),
  ].join(FIELD_SEP)).digest("hex");
}

interface OriginRow { id: number; source_type: string; content: string; metadata_json: string; ai: number }
interface DerivedRow {
  id: number; source_type: string; metadata_json: string; old_rule: number; chunk_content: string | null;
}
interface EdgeRow { source_id: number; target_id: number }

interface DerivedInfo {
  readonly id: number;
  readonly kind: DerivedKind;
  readonly oldRule: boolean;
  readonly metadata: Record<string, unknown>;
  readonly chunkContent: string | null;
}

/** 계보 그래프 — 원본·파생물과 자식 → 부모 엣지(파생물이 자식인 것만). */
interface DerivedGraph {
  readonly origins: Map<number, OriginRow & { metadata: Record<string, unknown> }>;
  readonly derived: Map<number, DerivedInfo>;
  readonly parents: Map<number, number[]>;
  readonly children: Map<number, number[]>;
}

function parseMetadata(json: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(json);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

function pushTo(map: Map<number, number[]>, key: number, value: number): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function loadDerivedGraph(db: Database): DerivedGraph {
  const origins = new Map<number, OriginRow & { metadata: Record<string, unknown> }>();
  const originRows = db.query(
    `SELECT n.id, n.source_type, n.content, n.metadata_json, CASE WHEN ${aiAuthoredNodeSql("n")} THEN 1 ELSE 0 END AS ai
     FROM knowledge_nodes n WHERE ${originNodeSql("n")}`,
  ).all() as OriginRow[];
  for (const row of originRows) origins.set(row.id, { ...row, metadata: parseMetadata(row.metadata_json) });

  const derived = new Map<number, DerivedInfo>();
  const derivedRows = db.query(
    `SELECT n.id, n.source_type, n.metadata_json,
            CASE WHEN ${oldRuleDerivedSql("n")} THEN 1 ELSE 0 END AS old_rule,
            CASE WHEN n.source_type = 'document_chunk' THEN n.content END AS chunk_content
     FROM knowledge_nodes n WHERE ${derivedNodeSql("n")}`,
  ).all() as DerivedRow[];
  for (const row of derivedRows) {
    const metadata = parseMetadata(row.metadata_json);
    const kind = derivedKindOf({ sourceType: row.source_type, metadata });
    if (kind === null) throw new Error(`파생물 다시 만들기: 노드 ${row.id} 가 파생물 SQL 에 걸렸는데 종류를 정하지 못했다`);
    derived.set(row.id, { id: row.id, kind, oldRule: row.old_rule === 1, metadata, chunkContent: row.chunk_content });
  }

  const parents = new Map<number, number[]>();
  const children = new Map<number, number[]>();
  const placeholders = SHARED_MEMORY_LINEAGE_RELATIONS.map(() => "?").join(", ");
  const edges = db.query(
    `SELECT e.source_id, e.target_id FROM knowledge_edges e
     JOIN knowledge_nodes child ON child.id = e.source_id
     WHERE e.relation IN (${placeholders}) AND ${derivedNodeSql("child")}`,
  ).all(...SHARED_MEMORY_LINEAGE_RELATIONS) as EdgeRow[];
  for (const edge of edges) {
    pushTo(parents, edge.source_id, edge.target_id);
    pushTo(children, edge.target_id, edge.source_id);
  }
  return { origins, derived, parents, children };
}

/** 사용자가 직접 거둔 파생물 — 계보 무효화가 아닌 철회, 또는 대체. 지우지 않는다. */
function isUserWithdrawn(metadata: Record<string, unknown>): boolean {
  const state = readSharedMemory(metadata);
  return state.status === "superseded" || (state.status === "retracted" && !isLineageInvalidated(state));
}

/**
 * 파생물에서 계보를 위로 걸어 가장 가까운 원본·청크(단위 노드 후보)를 모은다. 정규식 조각·LLM 문장은 더 올라간다. 흡수로
 * 부모가 여럿이면 여럿이 나온다.
 */
function nearestUnitAnchors(graph: DerivedGraph, startId: number): number[] {
  const anchors: number[] = [];
  const seen = new Set<number>([startId]);
  const queue = [...(graph.parents.get(startId) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (graph.origins.has(id) || graph.derived.get(id)?.kind === "chunk") {
      anchors.push(id);
      continue;
    }
    for (const parent of graph.parents.get(id) ?? []) queue.push(parent);
  }
  return anchors;
}

/** 청크의 원본(계보 부모 중 원본). 없으면 null. */
function originOfChunk(graph: DerivedGraph, chunkId: number): number | null {
  return (graph.parents.get(chunkId) ?? []).find((id) => graph.origins.has(id)) ?? null;
}

/** 노드 아래 파생물 전부(자신 제외, 계보 자식 방향). */
function descendantsOf(graph: DerivedGraph, rootId: number): number[] {
  const out: number[] = [];
  const seen = new Set<number>([rootId]);
  const queue = [...(graph.children.get(rootId) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id) || !graph.derived.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const child of graph.children.get(id) ?? []) queue.push(child);
  }
  return out;
}

/**
 * 확정 직전 재확인(판정 R98 F1ay) — 주어진 노드 가운데 지금 사용자가 철회·대체한 것(오름차순). 계획에 쓴 isUserWithdrawn 과
 * 같은 기준이다. 실행 단계가 잠금 안에서 옮길 노드(oldIds)를 넘겨 부른다. 행이 없는 id(이미 휴지통)는 건너뛴다.
 */
export function userWithdrawnAmong(db: Database, ids: readonly number[]): number[] {
  if (ids.length === 0) return [];
  const rows = db.query(
    "SELECT id, metadata_json FROM knowledge_nodes WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
  ).all(JSON.stringify(ids)) as Array<{ id: number; metadata_json: string }>;
  return rows.filter((row) => isUserWithdrawn(parseMetadata(row.metadata_json))).map((row) => row.id);
}

/** 지울 수 있는 옛 규칙 파생물 — 옛 규칙이고 사용자가 거둔 것이 아니다. */
function replaceableOld(info: DerivedInfo | undefined): boolean {
  return info !== undefined && info.oldRule && !isUserWithdrawn(info.metadata);
}

/**
 * 재청크 원본에 바로 달린 파생물(청크 제외)과 그 아래 파생물 — 규칙 판과 무관하게 바꾼다(설계 3.3 재청크 줄, 판정 R97-1).
 * 원본을 통째로 추출한 새 규칙 문장이 남으면 새 청크 문장과 겹치거나 새 문장이 그 문장에 흡수된다. 빼는 것: 사용자가
 * 거둔 것(isUserWithdrawn — 지우면 거둔 주장이 되살아난다), 그리고 새 규칙이면서 이 원본 계보 밖의 노드에도 계보로 달린 것
 * (흡수로 다른 기억에 이어진 문장 — 옮기면 그 기억의 파생물까지 사라진다). 옛 규칙 파생물은 원래대로 이 단위가 맡는다.
 */
function directDerivativesToReplace(graph: DerivedGraph, originId: number): number[] {
  const lineage = new Set<number>([originId, ...descendantsOf(graph, originId)]);
  const ownedByThisOrigin = (id: number) => (graph.parents.get(id) ?? []).every((parentId) => lineage.has(parentId));
  const out: number[] = [];
  for (const childId of graph.children.get(originId) ?? []) {
    const child = graph.derived.get(childId);
    if (child === undefined || child.kind === "chunk") continue;
    for (const id of [childId, ...descendantsOf(graph, childId)]) {
      const info = graph.derived.get(id)!;
      if (info.kind === "chunk" || isUserWithdrawn(info.metadata)) continue;
      if (info.oldRule || ownedByThisOrigin(id)) out.push(id);
    }
  }
  return out;
}

/**
 * 옛 것을 고른 노드만 휴지통으로 옮길 때(trashNodesSync selected_only) 마지막 부모를 잃어 막히는 자손 가운데 사용자가 철회·
 * 대체한 것(판정 R97-2). 막힘 계산은 휴지통 옮기기와 같은 planSourceRemoval 이다(읽기만). 비어 있으면 막히지 않거나, 막는
 * 자손이 사용자가 거둔 것이 아니다 — 그 경우는 확정 단계가 DerivedRebuildTrashBlockedError 로 드러낸다.
 */
function userWithdrawnBlockers(db: Database, graph: DerivedGraph, oldIds: ReadonlySet<number>): number[] {
  if (oldIds.size === 0) return [];
  const { blockedIds } = planSourceRemoval(db, { kind: "explicit", rootIds: [...oldIds], policy: "selected_only" });
  const touched = new Set<number>();
  for (const rootId of blockedIds) {
    for (const id of descendantsOf(graph, rootId)) {
      if (!oldIds.has(id) && isUserWithdrawn(graph.derived.get(id)!.metadata)) touched.add(id);
    }
  }
  return [...touched].sort((a, b) => a - b);
}

interface RawUnit {
  kind: DerivedRebuildUnitKind;
  unitId: number;
  originId: number;
  old: Set<number>;
}

/** 조건에 맞는 단위 전부(원장·모드 거르기 전). */
function collectRawUnits(graph: DerivedGraph, chunking: DerivedRebuildChunking): RawUnit[] {
  const units = new Map<number, RawUnit>();
  const isCurrentOrigin = (id: number) => {
    const origin = graph.origins.get(id);
    return origin !== undefined && isCurrentMemory(origin.metadata);
  };

  // 재청크 단위 먼저 — 이 원본에 닿는 옛 파생물과 옛 청크는 모두 이 단위가 맡는다.
  for (const origin of graph.origins.values()) {
    if (origin.source_type !== AUTO_CAPTURE_SOURCE_TYPE || !isCurrentMemory(origin.metadata)) continue;
    if (fitsChunkBudget(origin.content, chunking.tokenCap)) continue;
    const chunkIds = (graph.children.get(origin.id) ?? []).filter((id) => graph.derived.get(id)?.kind === "chunk");
    const liveChunks = chunkIds.filter((id) => !isLineageInvalidated(readSharedMemory(graph.derived.get(id)!.metadata)));
    const anyOver = liveChunks.some((id) => !fitsChunkBudget(graph.derived.get(id)!.chunkContent ?? "", chunking.tokenCap));
    if (liveChunks.length > 0 && !anyOver) continue;
    const old = new Set<number>();
    for (const chunkId of chunkIds) {
      old.add(chunkId);
      for (const id of descendantsOf(graph, chunkId)) {
        if (!isUserWithdrawn(graph.derived.get(id)!.metadata)) old.add(id);
      }
    }
    for (const id of directDerivativesToReplace(graph, origin.id)) old.add(id);
    units.set(origin.id, { kind: "rechunk", unitId: origin.id, originId: origin.id, old });
  }

  for (const info of graph.derived.values()) {
    if (info.kind === "chunk" || !replaceableOld(info)) continue;
    for (const anchor of nearestUnitAnchors(graph, info.id)) {
      const chunkOrigin = graph.origins.has(anchor) ? anchor : originOfChunk(graph, anchor);
      if (chunkOrigin === null || !isCurrentOrigin(chunkOrigin)) continue;
      const rechunk = units.get(chunkOrigin);
      if (rechunk?.kind === "rechunk") {
        rechunk.old.add(info.id);
        continue;
      }
      if (!graph.origins.has(anchor)) {
        // 청크 단위 — 청크에 옛 LLM 문장(정규식 조각은 청크에 달리지 않는다)이 닿는다.
        if (!isCurrentMemory(graph.derived.get(anchor)!.metadata)) continue;
      }
      const kind: DerivedRebuildUnitKind = graph.origins.has(anchor) ? "origin" : "chunk";
      const unit = units.get(anchor) ?? { kind, unitId: anchor, originId: chunkOrigin, old: new Set<number>() };
      unit.old.add(info.id);
      units.set(anchor, unit);
    }
  }
  return [...units.values()].sort((a, b) => a.unitId - b.unitId);
}

/** 단위 노드의 본문 — 청크 단위면 청크, 그 밖은 원본. */
function unitContentOf(graph: DerivedGraph, unit: RawUnit): string {
  if (unit.kind === "chunk") {
    const chunk = graph.derived.get(unit.unitId)?.chunkContent;
    if (chunk === null || chunk === undefined) throw new Error(`파생물 다시 만들기: 청크 ${unit.unitId} 의 본문을 읽지 못했다`);
    return chunk;
  }
  return graph.origins.get(unit.unitId)!.content;
}

/**
 * 이번에 돌 단위를 고른다(읽기만). mode=all 은 모든 단위, mode=ai_clear_only 는 지우기만 하는 AI 기록 단위만.
 */
export function planDerivedRebuild(db: Database, mode: DerivedRebuildMode, config: DerivedRebuildConfig): DerivedRebuildPlan {
  const graph = loadDerivedGraph(db);
  const units: DerivedRebuildUnit[] = [];
  const excluded: DerivedRebuildExclusion[] = [];
  let skippedByLedger = 0;
  for (const raw of collectRawUnits(graph, config.chunking)) {
    const aiAuthored = graph.origins.get(raw.originId)!.ai === 1;
    const clearOnly = aiAuthored && !config.aiRecordsDecompose;
    if (mode === "ai_clear_only" && !clearOnly) continue;
    const fingerprint = derivedRebuildFingerprint(unitContentOf(graph, raw), config);
    if (isCandidateExcluded(db, DERIVED_REBUILD_STAGE, {
      targetKey: String(raw.unitId), inputFingerprint: fingerprint, stageVersion: DERIVED_RULE_VERSION,
    })) {
      skippedByLedger += 1;
      continue;
    }
    // 사용자가 손댄 자손이 막는 단위는 LLM 을 부르기 전에 뺀다 — 돌리면 휴지통 옮기기에서 막혀 실패로만 끝난다.
    const touched = userWithdrawnBlockers(db, graph, raw.old);
    if (touched.length > 0) {
      excluded.push({ unitId: raw.unitId, reason: "user_withdrawn_descendant", nodeIds: touched });
      continue;
    }
    units.push({
      unitId: raw.unitId, kind: raw.kind, originId: raw.originId, aiAuthored, clearOnly,
      oldIds: [...raw.old].sort((a, b) => a - b), fingerprint,
    });
  }
  return { mode, units, skippedByLedger, excluded };
}

/** 미리보기 — 고른 단위를 세어 설계 3.6 모양으로. */
export function derivedRebuildPreview(plan: DerivedRebuildPlan, readiness: DerivedRebuildReadiness): DerivedRebuildPreview {
  const toTrash = new Set<number>();
  for (const unit of plan.units) for (const id of unit.oldIds) toTrash.add(id);
  return {
    mode: plan.mode,
    units: plan.units.length,
    derivedToTrash: toTrash.size,
    unitsToRebuild: plan.units.filter((unit) => !unit.clearOnly).length,
    aiClearOnlyUnits: plan.units.filter((unit) => unit.clearOnly).length,
    rechunkUnits: plan.units.filter((unit) => unit.kind === "rechunk").length,
    skippedByLedger: plan.skippedByLedger,
    extractorReady: readiness.extractorReady,
    extractorMissingKey: readiness.extractorMissingKey,
    excluded: countExclusions(plan.excluded),
  };
}

/** 뺀 단위를 사유별로 센다 — 모든 사유를 정해진 순서로, 0 건이어도 싣는다. */
export function countExclusions(excluded: readonly DerivedRebuildExclusion[]): DerivedRebuildExclusionCount[] {
  return DERIVED_REBUILD_EXCLUSION_REASONS.map((reason) => {
    const unitIds = excluded.filter((entry) => entry.reason === reason).map((entry) => entry.unitId);
    return { reason, label: DERIVED_REBUILD_EXCLUSION_LABELS[reason], units: unitIds.length, unitIds };
  });
}

/**
 * 바꿀 수 있는 옛 규칙 파생물 수 — 옛 규칙이고, 사용자가 거둔 것이 아니고, 계보로 현재 원본(또는 그 청크)에 닿는 것.
 * 원장·모드와 무관하다(남은 일의 크기).
 */
export function countOldRuleDerivatives(db: Database): number {
  const graph = loadDerivedGraph(db);
  let count = 0;
  for (const info of graph.derived.values()) {
    if (info.kind === "chunk" || !replaceableOld(info)) continue;
    const reachesCurrent = nearestUnitAnchors(graph, info.id).some((anchor) => {
      const originId = graph.origins.has(anchor) ? anchor : originOfChunk(graph, anchor);
      return originId !== null && isCurrentMemory(graph.origins.get(originId)!.metadata);
    });
    if (reachesCurrent) count += 1;
  }
  return count;
}
