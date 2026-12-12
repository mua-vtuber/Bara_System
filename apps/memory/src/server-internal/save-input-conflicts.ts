/**
 * server-internal/save-input-conflicts.ts — 저장 직후 충돌 검사 대기열 넣기와 저장 응답의 충돌 후보 칸
 * (2026-12-08 단계 C 설계 4장·16.1, 작업 C-3 → 16.9.4·16.9.5·16.10.6·16.10.8, 판정 R79·R80·R83, 작업 C-3b).
 *
 * 충돌 판정은 LLM 을 거치므로 저장 응답 안에서 하지 않는다(A1 에서 저장마다 수 초~수십 초가 더해진다). saveTextInput 이
 * 새 원본을 만든 직후 checkSavedOriginConflicts 가 그 원본을 저장 뒤 충돌 검사 대기열(ConflictScanQueue)에 넣고, 결과 세 칸
 * (conflictCheck·conflictCandidates·conflictCandidateTotal)을 저장 결과에 싣는다. 이름은 C-3 때 그대로지만 하는 일은
 * "검사"가 아니라 "대기열 넣기 + 열린 충돌 싣기"다. 새로 찾은 충돌은 판정 뒤 get_memory·검색·충돌 화면에 나타난다.
 *
 * conflictCheck 값:
 *   - queued: 대기열에 넣었다.
 *   - skipped: 같은 글 재입력(cacheHit)이거나 원본이 검사 대상이 아니다(conflict-scan-targets.ts 의 대상 판정 —
 *     질문·아이디어, 여러 문장 사람 메모, 재분해가 켜진 AI 기록 등). 대기열에 넣지 않는다.
 *   - disabled: 판정 AI 가 없다(경고 `conflict check disabled: <사유>`), 또는 외부 공급자에서 AI 기록 판정이 꺼져 있고
 *     이 원본이 AI 기록이다(경고 `conflict check disabled for AI records: ...`). 대기열에 넣지 않는다.
 *   - failed: 대기열에 넣지 못했다 — 대기열이 멈추는 중이거나, 저장 경로에 대기열이 배선되지 않았다(경고
 *     `conflict check failed: conflict scan queue not wired`, 판정 R83 — 조용히 넘기지 않는다), 또는 대상 판정 중 예외.
 * 어느 값이든 후보 칸은 원본(과 살아 있는 후손)의 지금 열린 충돌로 채운다.
 */

import type { SqliteMemoryStore } from "../db/store.ts";
import { conflictCheckFailedWarning, type ConflictScanQueue } from "../memory/conflict-scan-queue.ts";
import { listOpenConflictPairs } from "../memory/open-conflicts.ts";
import {
  originAndAncestorsSync,
  originWholeLineageSync,
} from "../memory/extractor-internal/origin-lineage.ts";
import { stripTagsForDisplay } from "../memory/tag-extractor.ts";
import { truncateExcerpt } from "./write-guard/duplicate-check.ts";
import type { SaveTextInputResult } from "./save-input-types.ts";

/** 저장 응답에 싣는 충돌 후보 수의 상한(설계 4.4, 판정 R20). 전체 수는 conflictCandidateTotal 로 따로 준다. */
export const SAVE_CONFLICT_CANDIDATE_LIMIT = 3;

/** 저장 경로에 대기열이 없을 때의 실패 사유(판정 R83). */
export const CONFLICT_SCAN_QUEUE_NOT_WIRED = "conflict scan queue not wired";

/** 저장 응답의 충돌 후보 한 줄 — 상대 기억의 요약. */
export interface ConflictCandidateView {
  /** 상대 기억 id. */
  id: number;
  /** 이 상대와 이어진 열린 엣지 가운데 가장 높은 weight(충돌 검사가 잰 유사도). */
  similarity: number;
  /** 상대 본문에서 태그를 떼고 120자로 자른 발췌(truncateExcerpt). */
  excerpt: string;
  /** 상대의 created_at. */
  createdAt: string;
  /** 이쪽에서 엣지가 걸린 노드 — 원본 자신 또는 원본에서 나온 추출 문장. */
  matchedNodeId: number;
}

export type SaveConflictCheck = "queued" | "skipped" | "disabled" | "failed";

/** 저장 결과·응답에 더하는 세 칸. */
export interface SaveConflictReport {
  conflictCheck: SaveConflictCheck;
  conflictCandidates: ConflictCandidateView[];
  conflictCandidateTotal: number;
}

/** checkSavedOriginConflicts 의 결과 — 세 칸과, 저장 결과 warnings 에 더할 줄(disabled·failed 일 때 찬다). */
export interface SavedOriginConflictOutcome {
  report: SaveConflictReport;
  warnings: string[];
}

/** 지금 열린 충돌로 후보 칸을 채운 보고. 열린 충돌 읽기마저 실패하면 후보를 비우고 failed 와 원인을 함께 알린다. */
function outcomeFromOpenConflicts(
  store: SqliteMemoryStore,
  originNodeId: number,
  conflictCheck: SaveConflictCheck,
  warnings: string[],
): SavedOriginConflictOutcome {
  try {
    const { views, total } = collectConflictCandidateViews(store, originNodeId, SAVE_CONFLICT_CANDIDATE_LIMIT);
    return { report: { conflictCheck, conflictCandidates: views, conflictCandidateTotal: total }, warnings };
  } catch (readError) {
    // 빈 칸이 "충돌 없음"으로 읽히지 않게 failed 와 원인을 함께 싣는다.
    return {
      report: { conflictCheck: "failed", conflictCandidates: [], conflictCandidateTotal: 0 },
      warnings: [...warnings, `conflict candidates read failed: ${messageOf(readError)}`],
    };
  }
}

/** 같은 글 재입력(cacheHit) 등 새 원본이 생기지 않은 저장의 보고 — skipped 와 지금 열린 충돌(16.10.8). */
export function reusedOriginConflictReport(store: SqliteMemoryStore, originNodeId: number): SaveConflictReport {
  const { views, total } = collectConflictCandidateViews(store, originNodeId, SAVE_CONFLICT_CANDIDATE_LIMIT);
  return { conflictCheck: "skipped", conflictCandidates: views, conflictCandidateTotal: total };
}

/**
 * 방금 새로 만든 원본을 저장 뒤 충돌 검사 대기열에 넣고 세 칸을 만든다(16.9.4·16.9.5). 대기열이 없으면 failed 와 경고
 * (판정 R83). 대상 판정·넣기 중 예외도 failed 와 그 원인 — 저장은 이미 끝나 되돌리지 않는다.
 */
export async function checkSavedOriginConflicts(
  store: SqliteMemoryStore,
  conflictScan: ConflictScanQueue | undefined,
  originNodeId: number,
): Promise<SavedOriginConflictOutcome> {
  if (conflictScan === undefined) {
    return outcomeFromOpenConflicts(store, originNodeId, "failed", [conflictCheckFailedWarning(CONFLICT_SCAN_QUEUE_NOT_WIRED)]);
  }
  let result;
  try {
    result = conflictScan.enqueue(originNodeId);
  } catch (e) {
    return outcomeFromOpenConflicts(store, originNodeId, "failed", [conflictCheckFailedWarning(messageOf(e))]);
  }
  const warnings = result.status === "disabled" || result.status === "failed" ? [result.warning] : [];
  return outcomeFromOpenConflicts(store, originNodeId, result.status, warnings);
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 원본과 원본의 후손(originWholeLineageSync 가운데 원본의 조상이 아닌 것) id 로 열린 충돌 짝을 읽어, 상대 id 별로
 * 가장 높은 유사도 한 줄만 남기고 유사도 내림차순(같으면 id 오름차순)으로 limit 개를 고른다. total 은 자르기 전
 * 상대 수. 계보 무효화된 후손은 listOpenConflictPairs 가 해소된 쪽으로 보아 짝을 내지 않는다.
 * 원본 계보 안의 노드끼리 이어진 엣지(옛 데이터)는 상대로 세지 않는다 — 같은 글이라 저장 응답의 후보가 아니다.
 */
export function collectConflictCandidateViews(
  store: SqliteMemoryStore,
  originNodeId: number,
  limit: number,
): { views: ConflictCandidateView[]; total: number } {
  const db = store.db;
  const lineage = originWholeLineageSync(db, originNodeId);
  const ancestors = originAndAncestorsSync(db, originNodeId);
  const ownIds = [...lineage].filter((id) => id === originNodeId || !ancestors.has(id));
  const best = new Map<number, { similarity: number; matchedNodeId: number }>();
  for (const pairs of listOpenConflictPairs(db, ownIds).values()) {
    for (const pair of pairs) {
      if (lineage.has(pair.otherId)) continue;
      const current = best.get(pair.otherId);
      if (current === undefined || pair.similarity > current.similarity) {
        best.set(pair.otherId, { similarity: pair.similarity, matchedNodeId: pair.nodeId });
      }
    }
  }
  const ranked = [...best.entries()]
    .sort(([idA, a], [idB, b]) => b.similarity - a.similarity || idA - idB)
    .slice(0, limit);
  if (ranked.length === 0) return { views: [], total: best.size };

  const ids = ranked.map(([id]) => id);
  const rows = db
    // dynamic SQL: placeholder count varies, keep prepare()
    .prepare(`SELECT id, content, created_at FROM knowledge_nodes WHERE id IN (${ids.map(() => "?").join(", ")})`)
    .all(...ids) as Array<{ id: number; content: string; created_at: string }>;
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const views = ranked.map(([id, hit]): ConflictCandidateView => {
    const row = rowById.get(id);
    // listOpenConflictPairs 가 방금 이 노드의 metadata 를 읽었다 — 행이 없으면 같은 순간의 삭제와 겹친 것이다.
    if (!row) throw new Error(`conflict candidate memory ${id} disappeared while building the save response`);
    return {
      id,
      similarity: hit.similarity,
      excerpt: truncateExcerpt(stripTagsForDisplay(row.content)),
      createdAt: row.created_at,
      matchedNodeId: hit.matchedNodeId,
    };
  });
  return { views, total: best.size };
}

/**
 * 저장 응답에 실을 세 칸. saveTextInput 결과에 이미 있으면 그대로, 없고 같은 글 재사용(cacheHit — 재전송 재사용
 * 결과는 saveTextInput 을 거치지 않는다)이면 reusedOriginConflictReport 로 채운다. 새 원본인데 칸이 없으면 저장
 * 경로가 대기열 넣기를 빠뜨린 것이라 오류로 멈춘다.
 */
export function saveResponseConflictReport(
  store: SqliteMemoryStore,
  saved: Pick<SaveTextInputResult, "cacheHit" | "conflictCheck" | "conflictCandidates" | "conflictCandidateTotal">,
  originNodeId: number,
): SaveConflictReport {
  if (saved.conflictCheck !== undefined && saved.conflictCandidates !== undefined
    && saved.conflictCandidateTotal !== undefined) {
    return {
      conflictCheck: saved.conflictCheck,
      conflictCandidates: saved.conflictCandidates,
      conflictCandidateTotal: saved.conflictCandidateTotal,
    };
  }
  if (saved.cacheHit) return reusedOriginConflictReport(store, originNodeId);
  throw new Error(
    `save result for new origin memory ${originNodeId} has no conflictCheck fields — saveTextInput did not queue the conflict check`,
  );
}
