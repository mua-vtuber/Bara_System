/**
 * eval/ops-like/answer-coverage.ts — 답 구절 포함 지표 recallContextAnswerCoverage(판정 R58).
 *
 * 정의의 단일 출처는 단계 E 설계(2026-12-08-memory-defect-fixes-stage-e-spec.md) 7.3 "답 구절 포함 지표"다:
 * answerPhrase 가 있는 답 있는 문항마다 recall_context 를 그 문항의 질의·범위로 부르고(나머지 인자는 서버
 * 기본값 — budget·limit 을 넘기지 않는다), 응답 memoryBlock 에 그 구절이 공백 정규화 뒤 들어 있는 문항의
 * 비율을 전체·범주별로 낸다. 자료 검사(fixture-integrity.ts)도 같은 정규화로 구절이 정답 글 본문에 있는지
 * 본다 — 정규화는 이 파일의 normalizePhraseText 한 곳뿐이다.
 *
 * 응답에 memoryBlock 칸이 없거나 글자가 아니면 0 으로 세지 않고 이름 붙인 오류로 멈춘다.
 */

import type { AnsweredQuestion } from "./fixture-types.ts";
import type { EvalServer } from "./eval-server.ts";
import { OpsEvalResponseShapeError, parseToolResult } from "./response-readers.ts";

const RECALL_CONTEXT_TOOL = "recall_context";

/** 공백 정규화 — 연속한 공백 문자(줄바꿈 포함)를 빈칸 하나로 바꾸고 앞뒤 공백을 지운다. */
export function normalizePhraseText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 정규화한 글 안에 정규화한 구절이 그대로 들어 있는지. 구절이 비면 오류(빈 구절은 늘 참이 되므로). */
export function containsAnswerPhrase(text: string, phrase: string): boolean {
  const needle = normalizePhraseText(phrase);
  if (needle.length === 0) throw new Error("answerPhrase 가 공백뿐이라 포함 여부를 잴 수 없음");
  return normalizePhraseText(text).includes(needle);
}

/** recall_context 응답의 memoryBlock 글. */
export function readMemoryBlock(payload: Record<string, unknown>): string {
  const block = payload.memoryBlock;
  if (typeof block !== "string") {
    throw new OpsEvalResponseShapeError(RECALL_CONTEXT_TOOL, "memoryBlock", "기억 묶음 글(memoryBlock)이 없음", payload);
  }
  return block;
}

export interface AnswerCoverageRow {
  id: string;
  categories: string[];
  scope: string | null;
  covered: boolean;
}

export interface AnswerCoverageAggregate {
  questions: number;
  covered: number;
  /** 문항이 없으면 null(재지 못함 — 0 으로 세지 않는다). */
  ratio: number | null;
}

export interface RecallContextAnswerCoverage {
  overall: AnswerCoverageAggregate;
  byCategory: Record<string, AnswerCoverageAggregate>;
  perQuestion: AnswerCoverageRow[];
}

function aggregate(rows: readonly AnswerCoverageRow[]): AnswerCoverageAggregate {
  const covered = rows.filter((r) => r.covered).length;
  return { questions: rows.length, covered, ratio: rows.length > 0 ? covered / rows.length : null };
}

/** 문항별 결과 → 전체·범주별 비율(범주는 문항이 가진 범주마다 센다). */
export function aggregateAnswerCoverage(rows: readonly AnswerCoverageRow[]): RecallContextAnswerCoverage {
  const categories = [...new Set(rows.flatMap((r) => r.categories))].sort();
  const byCategory: Record<string, AnswerCoverageAggregate> = {};
  for (const cat of categories) byCategory[cat] = aggregate(rows.filter((r) => r.categories.includes(cat)));
  return { overall: aggregate(rows), byCategory, perQuestion: [...rows] };
}

/** answerPhrase 가 있는 문항마다 recall_context 를 불러 답 구절 포함 여부를 잰다. */
export async function measureAnswerCoverage(
  server: EvalServer,
  questions: readonly AnsweredQuestion[],
): Promise<RecallContextAnswerCoverage> {
  const rows: AnswerCoverageRow[] = [];
  for (const q of questions) {
    if (q.answerPhrase === null) continue;
    const args: Record<string, unknown> = { query: q.query, ...(q.scope !== null ? { scope: { projectId: q.scope } } : {}) };
    const result = parseToolResult(RECALL_CONTEXT_TOOL, await server.callTool(RECALL_CONTEXT_TOOL, args));
    if (!result.ok) {
      throw new OpsEvalResponseShapeError(RECALL_CONTEXT_TOOL, "isError", `문항 ${q.id} 조회가 오류로 끝남`, result.error);
    }
    rows.push({
      id: q.id,
      categories: [...q.categories],
      scope: q.scope,
      covered: containsAnswerPhrase(readMemoryBlock(result.payload), q.answerPhrase),
    });
  }
  return aggregateAnswerCoverage(rows);
}
