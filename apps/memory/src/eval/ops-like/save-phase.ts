/**
 * eval/ops-like/save-phase.ts — 글을 실제 저장 진입점으로 넣는다.
 *
 *   - AI 기록: MCP 저장 도구(save_decision·save_idea·save_question·save_preference·store_memory)를
 *     실제 MCP 클라이언트로 부른다. 프로젝트는 본문 분류 사슬로만 정한다(운영 AI 기록과 같다).
 *   - 사람 메모: 펫이 보내는 것과 같은 본문으로 POST /ingest(글 저장 흐름)를 부른다.
 *
 * 노드를 직접 INSERT 하지 않는다. 오래된 글부터(daysAgo 큰 순) 넣어 "앞 글을 뒤 글이 뒤집는" 순서를
 * 운영처럼 재현한다. 중복 거절(DUPLICATE)은 실패가 아니라 관찰값이라 기록하고 다음 글로 간다. 그 밖의
 * 저장 실패는 이름 붙인 오류로 멈춘다.
 *
 * ── 저장 뒤 시각 칸 옮기기(저장 단계의 유일한 DB 쓰기, 이 파일의 shiftWriteTimes 한 곳 — 조회 단계의 쓰기는 query-isolation.ts 의 되돌리기뿐) ──
 * "며칠 전에 쓴 글"을 흉내 내려고, 저장 한 번이 새로 만든 knowledge_nodes 행(저장 직전 가장 큰 id
 * 보다 큰 id)의 아래 칸만 daysAgo 일만큼 앞으로 옮긴다:
 *   created_at, updated_at(값이 있을 때), last_accessed_at, last_mentioned_at(값이 있을 때)
 * event_at·event_until 은 옮기지 않는다 — 글 안 날짜 말에서 나온 값이라 쓴 날과 따로 논다. 그래서
 * 상대 날짜 말("내일")이 든 메모는 자료에서 daysAgo 0 으로 둔다(README 참조).
 * 글자까지 같은 재저장이 기존 노드를 다시 쓴 경우(새 행 없음)는 옮기지 않는다(두 번 옮겨지지 않게).
 */

import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { PET_INGEST_SOURCE } from "./constants.ts";
import type { OpsDoc } from "./fixture-types.ts";
import type { EvalServer } from "./eval-server.ts";
import {
  OpsEvalResponseShapeError,
  parseToolResult,
  readDuplicateExistingId,
  readDuplicateSimilarity,
  readIngestOrigin,
  readSavedNodeId,
  readToolErrorCode,
} from "./response-readers.ts";

export type SaveStatus = "saved" | "reused_existing" | "rejected_duplicate";

export interface SaveLogEntry {
  key: string;
  docKind: OpsDoc["docKind"];
  tool: string;
  daysAgo: number;
  status: SaveStatus;
  /** 저장(또는 재사용)된 원본 노드 id. 거절이면 null. */
  originId: number | null;
  /** 이 저장이 새로 만든 knowledge_nodes 행 수(원본 + 파생). */
  newNodes: number;
  /** 중복 거절이면 이미 있던 노드 id 와 닮은 정도. */
  existingId: number | null;
  similarity: number | null;
  ms: number;
}

export class OpsEvalSaveError extends Error {
  constructor(key: string, detail: string) {
    super(`평가 글 '${key}' 저장 실패 — ${detail}`);
    this.name = "OpsEvalSaveError";
  }
}

/** 저장 순서 — 오래된 글부터, 같은 날은 자료 순서대로. */
export function saveOrder(docs: readonly OpsDoc[]): OpsDoc[] {
  return docs
    .map((doc, i) => ({ doc, i }))
    .sort((a, b) => b.doc.daysAgo - a.doc.daysAgo || a.i - b.i)
    .map((x) => x.doc);
}

function maxNodeId(db: Database): number {
  const row = db.query("SELECT COALESCE(MAX(id), 0) AS m FROM knowledge_nodes").get() as { m: number };
  return row.m;
}

/** 시각 칸 옮기기 — 저장 단계에서 이 실행기가 DB 에 쓰는 유일한 곳(파일 머리 주석 참조). */
function shiftWriteTimes(db: Database, afterId: number, daysAgo: number): void {
  if (daysAgo === 0) return;
  const mod = `-${daysAgo} days`;
  db.prepare(
    `UPDATE knowledge_nodes SET
       created_at = datetime(created_at, ?1),
       updated_at = CASE WHEN updated_at IS NULL THEN NULL ELSE datetime(updated_at, ?1) END,
       last_accessed_at = datetime(last_accessed_at, ?1),
       last_mentioned_at = CASE WHEN last_mentioned_at IS NULL THEN NULL ELSE datetime(last_mentioned_at, ?1) END
     WHERE id > ?2`,
  ).run(mod, afterId);
}

type SaveOutcome =
  | { kind: "saved"; originId: number }
  | { kind: "rejected_duplicate"; existingId: number; similarity: number | null };

async function saveAiRecord(server: EvalServer, doc: OpsDoc): Promise<SaveOutcome> {
  const result = await server.callTool(doc.tool, { content: doc.content });
  const parsed = parseToolResult(doc.tool, result);
  if (parsed.ok) return { kind: "saved", originId: readSavedNodeId(doc.tool, parsed.payload) };
  const code = readToolErrorCode(doc.tool, parsed.error);
  if (code === "DUPLICATE") {
    return {
      kind: "rejected_duplicate",
      existingId: readDuplicateExistingId(doc.tool, parsed.error),
      similarity: readDuplicateSimilarity(parsed.error),
    };
  }
  throw new OpsEvalSaveError(doc.key, `${doc.tool} 가 ${code} 오류: ${JSON.stringify(parsed.error).slice(0, 300)}`);
}

async function saveMemo(server: EvalServer, doc: OpsDoc): Promise<SaveOutcome> {
  // 펫 본문과 같은 모양(apps/pet/src/service/client.ts save): requestId·source·content(type text).
  const res = await server.postJson(
    "/ingest",
    { requestId: randomUUID(), source: PET_INGEST_SOURCE, content: { type: "text", data: doc.content } },
    "pet",
  );
  if (res.status !== 201) {
    throw new OpsEvalSaveError(doc.key, `/ingest 가 ${res.status} 응답: ${JSON.stringify(res.body).slice(0, 300)}`);
  }
  return { kind: "saved", originId: readIngestOrigin(res.body).originNodeId };
}

/** 글 전부를 저장 순서대로 넣고 key → 원본 id 와 저장 기록을 돌려준다. */
export async function runSavePhase(
  server: EvalServer,
  docs: readonly OpsDoc[],
): Promise<{ originByKey: Map<string, number>; log: SaveLogEntry[] }> {
  const originByKey = new Map<string, number>();
  const knownOrigins = new Set<number>();
  const log: SaveLogEntry[] = [];
  for (const doc of saveOrder(docs)) {
    const before = maxNodeId(server.db);
    const started = performance.now();
    let outcome: SaveOutcome;
    try {
      outcome = doc.docKind === "memo" ? await saveMemo(server, doc) : await saveAiRecord(server, doc);
    } catch (e) {
      if (e instanceof OpsEvalSaveError || e instanceof OpsEvalResponseShapeError) throw e;
      throw new OpsEvalSaveError(doc.key, e instanceof Error ? e.message : String(e));
    }
    const ms = performance.now() - started;
    const after = maxNodeId(server.db);
    if (outcome.kind === "rejected_duplicate") {
      log.push({
        key: doc.key, docKind: doc.docKind, tool: doc.tool, daysAgo: doc.daysAgo, status: "rejected_duplicate",
        originId: null, newNodes: after - before, existingId: outcome.existingId, similarity: outcome.similarity, ms,
      });
      continue;
    }
    const reused = knownOrigins.has(outcome.originId) || outcome.originId <= before;
    if (!reused) shiftWriteTimes(server.db, before, doc.daysAgo);
    originByKey.set(doc.key, outcome.originId);
    knownOrigins.add(outcome.originId);
    log.push({
      key: doc.key, docKind: doc.docKind, tool: doc.tool, daysAgo: doc.daysAgo,
      status: reused ? "reused_existing" : "saved", originId: outcome.originId, newNodes: after - before,
      existingId: null, similarity: null, ms,
    });
  }
  return { originByKey, log };
}
