/**
 * eval/ops-like/observations.ts — 저장 쪽 관찰값(DB 읽기만)과 recall_context·get_profile 내용 기록.
 *
 * 저장 쪽: 원본·청크·정규식 조각·추출 문장 개수, 공유 기억 상태(disputed 등) 분포와 disputed 노드의
 * 종류, 중복 거절과 "거절됐어야 하는데 통과한 거의 같은 글" 쌍, 종류(memoryType) 분포, preference
 * 노드가 지속 선호 표시 글에서 나온 비율. 상태는 서버의 읽기 함수(readSharedMemory)로 판정한다.
 */

import type { Database } from "bun:sqlite";
import { readSharedMemory } from "../../memory/shared-memory-contract.ts";
import type { OpsDoc } from "./fixture-types.ts";
import type { EvalServer } from "./eval-server.ts";
import type { NodeAttribution } from "./metrics.ts";
import type { SaveLogEntry } from "./save-phase.ts";
import { countDerivations } from "./lineage.ts";
import { OpsEvalResponseShapeError, parseToolResult, readProfileIds, readRecallIds } from "./response-readers.ts";

interface NodeRow {
  id: number;
  memoryType: string;
  sourceType: string;
  metadataJson: string;
  length: number;
}

function readNodes(db: Database): NodeRow[] {
  return db
    .query(
      `SELECT id, memory_type AS memoryType, source_type AS sourceType, metadata_json AS metadataJson,
              length(content) AS length FROM knowledge_nodes ORDER BY id`,
    )
    .all() as NodeRow[];
}

function statusOf(row: NodeRow): string {
  let metadata: Record<string, unknown>;
  try {
    metadata = JSON.parse(row.metadataJson) as Record<string, unknown>;
  } catch {
    throw new OpsEvalResponseShapeError("knowledge_nodes", `id ${row.id} metadata_json`, "JSON 이 아님", row.metadataJson);
  }
  return readSharedMemory(metadata).status;
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

export interface StoreObservations {
  totalNodes: number;
  attributedNodes: number;
  derivationCounts: Record<string, number>;
  unattributedBySourceType: Record<string, number>;
  statusCounts: Record<string, number>;
  disputed: { id: number; keys: string[]; derivation: string; docKinds: string[]; groups: string[] }[];
  memoryTypeByRole: Record<"origin" | "derived" | "unattributed", Record<string, number>>;
  preference: { nodes: number; fromStanding: number; fromPseudo: number; fromOther: number; standingRatio: number | null };
  duplicates: {
    rejected: { key: string; tool: string; existingId: number | null; existingKeys: string[]; similarity: number | null }[];
    reusedExisting: { key: string; originId: number | null; sharedWith: string[] }[];
    nearDupPairsBothSaved: string[];
    nearDupPairs: number;
  };
}

/** 지속 선호를 말하는 글인지 — save_preference 로 넣은 AI 기록 또는 지속 선호 표시 메모. */
function standingKind(doc: OpsDoc): "standing" | "pseudo" | "other" {
  if (doc.docKind === "ai_record") return doc.tool === "save_preference" ? "standing" : "other";
  if (doc.traits.includes("standing_preference")) return "standing";
  if (doc.traits.includes("pseudo_preference")) return "pseudo";
  return "other";
}

export function observeStore(
  db: Database,
  docs: readonly OpsDoc[],
  attribution: ReadonlyMap<number, NodeAttribution>,
  originByKey: ReadonlyMap<string, number>,
  log: readonly SaveLogEntry[],
): StoreObservations {
  const docByKey = new Map(docs.map((d) => [d.key, d]));
  const rows = readNodes(db);
  const statusCounts: Record<string, number> = {};
  const unattributedBySourceType: Record<string, number> = {};
  const memoryTypeByRole: StoreObservations["memoryTypeByRole"] = { origin: {}, derived: {}, unattributed: {} };
  const disputed: StoreObservations["disputed"] = [];
  const preference = { nodes: 0, fromStanding: 0, fromPseudo: 0, fromOther: 0, standingRatio: null as number | null };
  for (const row of rows) {
    const status = statusOf(row);
    bump(statusCounts, status);
    const attr = attribution.get(row.id);
    if (!attr) {
      bump(unattributedBySourceType, row.sourceType);
      bump(memoryTypeByRole.unattributed, row.memoryType);
      continue;
    }
    bump(memoryTypeByRole[attr.derived ? "derived" : "origin"], row.memoryType);
    const keyDocs = attr.keys.map((k) => docByKey.get(k)!);
    if (status === "disputed") {
      disputed.push({
        id: row.id, keys: attr.keys, derivation: attr.derivation,
        docKinds: [...new Set(keyDocs.map((d) => d.docKind))],
        groups: [...new Set(keyDocs.flatMap((d) => (d.docKind === "ai_record" ? d.groups.map((g) => `${g.kind}:${g.id}`) : [])))],
      });
    }
    if (row.memoryType === "preference") {
      preference.nodes += 1;
      const kinds = new Set(keyDocs.map(standingKind));
      if (kinds.has("standing")) preference.fromStanding += 1;
      else if (kinds.has("pseudo")) preference.fromPseudo += 1;
      else preference.fromOther += 1;
    }
  }
  preference.standingRatio = preference.nodes > 0 ? preference.fromStanding / preference.nodes : null;

  const keysByOrigin = new Map<number, string[]>();
  for (const [key, id] of originByKey) keysByOrigin.set(id, [...(keysByOrigin.get(id) ?? []), key]);
  const savedDistinct = (key: string): boolean => log.some((e) => e.key === key && e.status === "saved");
  const nearDupGroups = new Map<string, string[]>();
  for (const doc of docs) {
    if (doc.docKind !== "ai_record") continue;
    for (const g of doc.groups) if (g.kind === "near_dup") nearDupGroups.set(g.id, [...(nearDupGroups.get(g.id) ?? []), doc.key]);
  }

  return {
    totalNodes: rows.length,
    attributedNodes: attribution.size,
    derivationCounts: countDerivations(attribution),
    unattributedBySourceType,
    statusCounts,
    disputed,
    memoryTypeByRole,
    preference,
    duplicates: {
      rejected: log.filter((e) => e.status === "rejected_duplicate").map((e) => ({
        key: e.key, tool: e.tool, existingId: e.existingId,
        existingKeys: e.existingId !== null ? (attribution.get(e.existingId)?.keys ?? []) : [], similarity: e.similarity,
      })),
      reusedExisting: log.filter((e) => e.status === "reused_existing").map((e) => ({
        key: e.key, originId: e.originId,
        sharedWith: e.originId !== null ? (keysByOrigin.get(e.originId) ?? []).filter((k) => k !== e.key) : [],
      })),
      nearDupPairsBothSaved: [...nearDupGroups].filter(([, keys]) => keys.every(savedDistinct)).map(([id]) => id),
      nearDupPairs: nearDupGroups.size,
    },
  };
}

export interface SurfaceMemory {
  id: number;
  keys: string[];
  derivation: string | null;
  docKinds: string[];
  tools: string[];
  memoryType: string | null;
  chars: number | null;
  facet?: string;
}

export interface ContextProbe {
  scope: string | null;
  recallContext: SurfaceMemory[];
  profile: SurfaceMemory[];
}

function describe(db: Database, id: number, docByKey: ReadonlyMap<string, OpsDoc>, attribution: ReadonlyMap<number, NodeAttribution>): SurfaceMemory {
  const row = db.query("SELECT memory_type AS memoryType, length(content) AS length FROM knowledge_nodes WHERE id = ?").get(id) as
    | { memoryType: string; length: number }
    | null;
  const attr = attribution.get(id);
  const keyDocs = (attr?.keys ?? []).map((k) => docByKey.get(k)!);
  return {
    id,
    keys: attr?.keys ?? [],
    derivation: attr?.derivation ?? null,
    docKinds: [...new Set(keyDocs.map((d) => d.docKind))],
    tools: [...new Set(keyDocs.map((d) => d.tool))],
    memoryType: row?.memoryType ?? null,
    chars: row?.length ?? null,
  };
}

/** 프로젝트마다(그리고 범위 없이 한 번) recall_context·get_profile 을 불러 든 기억을 적는다. */
export async function probeContextSurfaces(
  server: EvalServer,
  scopes: readonly (string | null)[],
  docs: readonly OpsDoc[],
  attribution: ReadonlyMap<number, NodeAttribution>,
): Promise<ContextProbe[]> {
  const docByKey = new Map(docs.map((d) => [d.key, d]));
  const probes: ContextProbe[] = [];
  for (const scope of scopes) {
    const scopeArg = scope !== null ? { scope: { projectId: scope } } : {};
    const recall = parseToolResult("recall_context", await server.callTool("recall_context", scopeArg));
    if (!recall.ok) throw new OpsEvalResponseShapeError("recall_context", "isError", "오류로 끝남", recall.error);
    const profile = parseToolResult("get_profile", await server.callTool("get_profile", scopeArg));
    if (!profile.ok) throw new OpsEvalResponseShapeError("get_profile", "isError", "오류로 끝남", profile.error);
    probes.push({
      scope,
      recallContext: readRecallIds(recall.payload).map((id) => describe(server.db, id, docByKey, attribution)),
      profile: readProfileIds(profile.payload).map(({ facet, id }) => ({ ...describe(server.db, id, docByKey, attribution), facet })),
    });
  }
  return probes;
}
