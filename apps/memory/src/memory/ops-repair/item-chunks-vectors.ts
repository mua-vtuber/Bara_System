/**
 * memory/ops-repair/item-chunks-vectors.ts — 휴지통 청크 되살리기와 벡터 다시 계산(단계 I, 작업 I1).
 *
 *   trashed_chunk_restore — 휴지통의 문서 청크 중 원본(metadata.parentNodeId)이 살아 있는 것(판정 R40 — 청크는 원본을 따른다).
 *                           고른 번호만 기존 휴지통 되살리기(store.restoreArchived)로 되살린다. 휴지통으로 갈 때 엣지는 지워지므로,
 *                           되살린 뒤 청크를 만들 때와 같은 계보 엣지(chunkProvenance)를 다시 잇는다. 원본의 살아 있는 청크가
 *                           이미 같은 글을 담으면(본문을 다 덮거나 글·구간이 겹침) 대상에서 빼고 그 사실을 건너뜀 사유로 싣고,
 *                           가를 근거가 없으면 경고(warning)를 붙여 대상에 둔다(chunk-generation.ts, 판정 R111 Jx2-3·R112 Jx4-2).
 *                           되살린 뒤 계보 잇기가 실패하면 그 번호는 changed 에 들고 notes.lineageUnlinked 에 '계보 미연결' 사유가 실린다.
 *   vector_integrity      — 살아 있는 기억(이미지 노드 제외 — 설계상 글 벡터가 없다) 중 벡터 행이 없거나 길이가 0 인 것(판정 R88).
 *   reembed_all           — 벡터를 옛 입력(사슬·태그가 붙은 글)으로 만든 행(findStaleEmbeddingInputNodeIds, 단계 H3 표시).
 *
 * 벡터 두 항목은 임베딩을 쓰기 잠금 밖에서 계산하고, 잠금 안에서 본문과 대상 조건이 그대로인지 다시 본 뒤 벡터 행과
 * embedding_text 를 바꾼다. 묶음(OPS_REPAIR_EMBED_BATCH)마다 커밋하므로 중간에 멈춰도 다시 실행하면 남은 행만 대상이다.
 */

import { contentHash } from "../content-hash.ts";
import { judgeTrashedChunk, type ChunkText } from "./chunk-generation.ts";
import { chunkProvenance } from "../origin-chunks.ts";
import {
  findStaleEmbeddingInputNodeIds,
  isNodeEmbeddingInputCurrent,
  nodeEmbeddingText,
  storedEmbeddingTextOf,
} from "../node-embedding-text.ts";
import { withMemoryMutationLock } from "../shared-memory-mutation-lock.ts";
import { LINEAGE_EDGE_WEIGHT } from "../../db/store-internal/node-absorption.ts";
import {
  DOCUMENT_CHUNK_SOURCE_TYPE,
  IMAGE_ASSET_SOURCE_TYPE,
  OPS_REPAIR_ACTOR,
  OPS_REPAIR_EMBED_BATCH,
  OpsRepairPartialError,
  sqlText,
  type OpsRepairApplyResult,
  type OpsRepairContext,
  type OpsRepairItemDef,
  type OpsRepairPreviewBody,
  type OpsRepairSkip,
  type OpsRepairTarget,
  type OpsRepairTargetId,
} from "./items.ts";

const PARENT_NODE_PATH = "$.parentNodeId";

/** 원본에 살아 있는 문서 청크(청크 순서대로) — 되살리기 판정(chunk-generation.ts)의 재료. */
function liveChunksOf(ctx: OpsRepairContext, originId: number): ChunkText[] {
  return ctx.db.query(
    `SELECT id, content FROM knowledge_nodes WHERE source_type = ${sqlText(DOCUMENT_CHUNK_SOURCE_TYPE)}
        AND CAST(metadata_json ->> '${PARENT_NODE_PATH}' AS INTEGER) = ?
      ORDER BY CAST(metadata_json ->> '$.chunkIndex' AS INTEGER), id`,
  ).all(originId) as ChunkText[];
}

/** 원본의 지금 본문. 원본이 없으면 null. */
function originContentOf(ctx: OpsRepairContext, originId: number): string | null {
  const row = ctx.db.query("SELECT content FROM knowledge_nodes WHERE id = ?").get(originId) as { content: string } | null;
  return row === null ? null : row.content;
}

/** 되살렸지만 계보 엣지를 잇지 못한 청크 — changed 에 들고, 사유는 notes.lineageUnlinked 에 싣는다. */
interface LineageUnlinked { id: number; originId: number; reason: string }

export const trashedChunkRestoreItem: OpsRepairItemDef = {
  name: "trashed_chunk_restore",
  selectable: true,
  notExecutableReason: null,
  // 되살리기 경로(restoreArchived)가 임베딩을 잠금 밖에서 준비하고 스스로 잠금을 잡는다.
  embeds: true,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const rows = ctx.db.query(
      `SELECT a.id AS id, a.content AS content, CAST(a.metadata_json ->> '${PARENT_NODE_PATH}' AS INTEGER) AS origin_id
         FROM knowledge_nodes_archive a
        WHERE a.source_type = ${sqlText(DOCUMENT_CHUNK_SOURCE_TYPE)}
          AND EXISTS (SELECT 1 FROM knowledge_nodes o WHERE o.id = CAST(a.metadata_json ->> '${PARENT_NODE_PATH}' AS INTEGER))
        ORDER BY a.id`,
    ).all() as Array<{ id: number; content: string; origin_id: number }>;
    const targets: OpsRepairTarget[] = [];
    const skipped: OpsRepairSkip[] = [];
    const originOf = new Map<number, { content: string; live: ChunkText[] }>();
    for (const row of rows) {
      let origin = originOf.get(row.origin_id);
      if (origin === undefined) {
        // 위 SELECT 가 원본이 살아 있는 행만 골랐다 — 같은 읽기 안이라 여기서 사라지지 않는다.
        origin = { content: originContentOf(ctx, row.origin_id)!, live: liveChunksOf(ctx, row.origin_id) };
        originOf.set(row.origin_id, origin);
      }
      const verdict = judgeTrashedChunk(row.origin_id, origin.content, origin.live, { id: row.id, content: row.content });
      if (verdict.kind === "skip") {
        skipped.push({ id: row.id, reason: verdict.reason });
        continue;
      }
      targets.push({
        id: row.id,
        current: { location: "archive", originId: row.origin_id, contentHash: contentHash(row.content) },
        next: { location: "live", originId: row.origin_id },
        ...(verdict.kind === "restore_unsure" ? { warning: verdict.warning } : {}),
      });
    }
    return { targets, skipped, notes: {} };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const changed: OpsRepairTargetId[] = [];
    const skipped: OpsRepairSkip[] = [];
    const lineageUnlinked: LineageUnlinked[] = [];
    for (const [index, target] of targets.entries()) {
      const id = target.id as number;
      const { originId } = target.current as { originId: number };
      try {
        // 지금 상태로 다시 가른다 — 미리보기 뒤 다시 만들기로 새 청크가 생겼거나, 이번 실행이 앞서 되살린 청크가 이미
        // 같은 글을 덮으면 건너뛴다. 가를 근거가 없다는 경고(restore_unsure)는 사람이 보고 고른 것이므로 되살린다.
        const archived = ctx.db.query("SELECT content FROM knowledge_nodes_archive WHERE id = ?").get(id) as { content: string } | null;
        if (archived === null) {
          skipped.push({ id, reason: "미리보기 뒤 휴지통에서 사라졌다" });
          continue;
        }
        const originContent = originContentOf(ctx, originId);
        if (originContent === null) {
          skipped.push({ id, reason: `미리보기 뒤 원본 ${originId} 이 사라져 되살리지 않았다` });
          continue;
        }
        const verdict = judgeTrashedChunk(originId, originContent, liveChunksOf(ctx, originId), { id, content: archived.content });
        if (verdict.kind === "skip") {
          skipped.push({ id, reason: verdict.reason });
          continue;
        }
        const restored = await ctx.store.restoreArchived(id, OPS_REPAIR_ACTOR);
        if (restored === null) {
          skipped.push({ id, reason: "미리보기 뒤 휴지통에서 사라졌다" });
          continue;
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        throw new OpsRepairPartialError(`trashed_chunk_restore: 청크 ${id} 에서 멈췄다 — ${message}`, changed,
          targets.slice(index).map((t) => t.id));
      }
      // 되살리기는 커밋됐다 — 계보 잇기가 실패해도 이 번호는 바뀐 것이다(판정 R111 Jx2-3).
      changed.push(id);
      try {
        const relinked = await withMemoryMutationLock(ctx.store, async () => {
          if (ctx.db.query("SELECT 1 FROM knowledge_nodes WHERE id = ?").get(originId) === null) return false;
          const provenance = chunkProvenance(originId);
          if (provenance.kind !== "derived") throw new Error("trashed_chunk_restore: 청크 출처가 파생 모양이 아니다");
          await ctx.store.addEdge({
            sourceId: id, targetId: originId, relation: provenance.relation, provenance: provenance.edgeProvenance,
            sourceNodeId: id, weight: LINEAGE_EDGE_WEIGHT,
          });
          return true;
        });
        if (!relinked) {
          lineageUnlinked.push({ id, originId, reason: `계보 미연결: 되살렸지만 원본 ${originId} 이 그 사이 사라졌다` });
        }
      } catch (e) {
        // 오류 원문은 서버 로그에만 남기고 응답에는 정해진 문장만 싣는다.
        console.error(`[ops-repair] trashed_chunk_restore: 청크 ${id} 를 되살렸지만 원본 ${originId} 과의 계보 엣지를 잇지 못했다:`, e);
        lineageUnlinked.push({ id, originId, reason: `계보 미연결: 되살렸지만 원본 ${originId} 과의 계보 엣지 쓰기가 실패했다(서버 로그 참고)` });
      }
    }
    return { changed, skipped, notes: { lineageUnlinked } };
  },
};

/** 벡터 행을 지금 규칙의 글로 만든 벡터로 바꾸고 표시(embedding_text)도 맞춘다. 쓰기 잠금·트랜잭션 안에서 부른다. */
function rewriteNodeVectorSync(ctx: OpsRepairContext, id: number, content: string, vector: Float32Array): void {
  if (vector.length !== ctx.store.embedder.dimension) {
    throw new Error(`ops-repair: 노드 ${id} 의 새 벡터 차원 ${vector.length} 이 저장 차원 ${ctx.store.embedder.dimension} 과 다르다`);
  }
  ctx.db.query("DELETE FROM vec_nodes WHERE node_id = ?").run(id);
  ctx.db.query("INSERT INTO vec_nodes (node_id, embedding) VALUES (?, ?)").run(id, vector);
  ctx.db.query("UPDATE knowledge_nodes SET embedding_text = ? WHERE id = ?").run(storedEmbeddingTextOf(content), id);
}

function vectorLength(vector: Float32Array): number {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
}

const VECTOR_READ_BATCH = 500;

/** 이미지 노드를 뺀 살아 있는 기억 중 벡터가 없거나 길이가 0 인 것. */
async function brokenVectorRows(ctx: OpsRepairContext): Promise<Array<{ id: number; content: string; state: "missing" | "zero" }>> {
  const rows = ctx.db.query(`SELECT id, content FROM knowledge_nodes WHERE source_type <> ${sqlText(IMAGE_ASSET_SOURCE_TYPE)} ORDER BY id`)
    .all() as Array<{ id: number; content: string }>;
  const out: Array<{ id: number; content: string; state: "missing" | "zero" }> = [];
  for (let i = 0; i < rows.length; i += VECTOR_READ_BATCH) {
    const batch = rows.slice(i, i + VECTOR_READ_BATCH);
    const vectors = await ctx.store.getVectorsByIds(batch.map((row) => row.id));
    for (const row of batch) {
      const vector = vectors.get(row.id);
      if (vector === undefined) out.push({ ...row, state: "missing" });
      else if (vectorLength(vector) === 0) out.push({ ...row, state: "zero" });
    }
  }
  return out;
}

/**
 * 대상을 묶음마다 잠금 밖에서 임베딩하고 잠금 안에서 바꾼다. stillTarget 은 잠금 안에서 행이 아직 대상인지(본문 그대로 포함) 본다.
 * 중간에 멈추면 이미 바뀐 번호와 남은 번호를 담아 던진다.
 */
async function reembedTargets(
  ctx: OpsRepairContext,
  targets: readonly OpsRepairTarget[],
  stillTarget: (id: number, content: string) => Promise<boolean>,
  itemName: string,
): Promise<OpsRepairApplyResult> {
  const changed: OpsRepairTargetId[] = [];
  const skipped: OpsRepairSkip[] = [];
  for (let i = 0; i < targets.length; i += OPS_REPAIR_EMBED_BATCH) {
    const batch = targets.slice(i, i + OPS_REPAIR_EMBED_BATCH);
    try {
      const prepared: Array<{ id: number; content: string; vector: Float32Array }> = [];
      for (const target of batch) {
        const id = target.id as number;
        const row = ctx.db.query("SELECT content FROM knowledge_nodes WHERE id = ?").get(id) as { content: string } | null;
        if (row === null) {
          skipped.push({ id, reason: "미리보기 뒤 노드가 사라졌다" });
          continue;
        }
        prepared.push({ id, content: row.content, vector: await ctx.embed(nodeEmbeddingText(row.content)) });
      }
      await withMemoryMutationLock(ctx.store, async () => {
        const written: number[] = [];
        for (const item of prepared) {
          if (!(await stillTarget(item.id, item.content))) {
            skipped.push({ id: item.id, reason: "계산하는 사이 본문이나 벡터가 바뀌어 건너뛰었다(다음 미리보기에서 다시 본다)" });
            continue;
          }
          written.push(item.id);
        }
        ctx.db.transaction(() => {
          for (const item of prepared) if (written.includes(item.id)) rewriteNodeVectorSync(ctx, item.id, item.content, item.vector);
        })();
        if (written.length > 0) ctx.store.nodeRepo.bumpDbRevision();
        changed.push(...written);
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const done = new Set<OpsRepairTargetId>([...changed, ...skipped.map((s) => s.id)]);
      throw new OpsRepairPartialError(`${itemName}: 묶음 ${i / OPS_REPAIR_EMBED_BATCH + 1} 에서 멈췄다 — ${message}`, changed,
        targets.map((t) => t.id).filter((id) => !done.has(id)));
    }
  }
  return { changed, skipped };
}

export const vectorIntegrityItem: OpsRepairItemDef = {
  name: "vector_integrity",
  selectable: false,
  notExecutableReason: null,
  embeds: true,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const targets = (await brokenVectorRows(ctx)).map((row): OpsRepairTarget => ({
      id: row.id, current: { vector: row.state, contentHash: contentHash(row.content) }, next: { vector: "recomputed" },
    }));
    return { targets, skipped: [], notes: {} };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    const hashes = new Map(targets.map((t) => [t.id as number, (t.current as { contentHash: string }).contentHash]));
    return reembedTargets(ctx, targets, async (id, content) => {
      if (contentHash(content) !== hashes.get(id)) return false;
      const current = ctx.db.query("SELECT content FROM knowledge_nodes WHERE id = ?").get(id) as { content: string } | null;
      if (current === null || current.content !== content) return false;
      const vector = (await ctx.store.getVectorsByIds([id])).get(id);
      return vector === undefined || vectorLength(vector) === 0;
    }, "vector_integrity");
  },
};

export const reembedAllItem: OpsRepairItemDef = {
  name: "reembed_all",
  selectable: false,
  notExecutableReason: null,
  embeds: true,
  async preview(ctx): Promise<OpsRepairPreviewBody> {
    const read = ctx.db.query("SELECT content, embedding_text FROM knowledge_nodes WHERE id = ?");
    const targets = findStaleEmbeddingInputNodeIds(ctx.db).map((id): OpsRepairTarget => {
      const row = read.get(id) as { content: string; embedding_text: string | null };
      return {
        id,
        current: { embeddingText: row.embedding_text, contentHash: contentHash(row.content) },
        next: { embeddingText: storedEmbeddingTextOf(row.content) },
      };
    });
    const markedRows = (ctx.db.query("SELECT COUNT(*) AS n FROM knowledge_nodes WHERE embedding_text IS NOT NULL").get() as { n: number }).n;
    return { targets, skipped: [], notes: { rowsWithEmbeddingText: markedRows } };
  },
  async apply(ctx, targets): Promise<OpsRepairApplyResult> {
    return reembedTargets(ctx, targets, async (id, content) => {
      const row = ctx.db.query("SELECT content, embedding_text FROM knowledge_nodes WHERE id = ?").get(id) as
        { content: string; embedding_text: string | null } | null;
      return row !== null && row.content === content && !isNodeEmbeddingInputCurrent(row.content, row.embedding_text);
    }, "reembed_all");
  },
};
