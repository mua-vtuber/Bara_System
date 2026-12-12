/**
 * eval/ops-like/summary.ts — 실행 결과를 지표 묶음(JSON 한 벌)으로 모은다(순수).
 *
 * 답 있는 문항: 경로(index·full)마다 전체·범주별 recall@k·MRR, 프로젝트 범위 정밀도.
 * 답 없는 문항: 경로마다 전체·범주별 빈 결과 비율·평균 반환 건수.
 * 점수 분포: 출처(mcp_full / rest_no_floor) × 정답·오답 × 점수 종류(raw cosine / 리랭커).
 */

import { ANSWERED_CATEGORIES, UNANSWERED_CATEGORIES } from "./constants.ts";
import {
  aggregateAnswered,
  aggregateUnanswered,
  distribution,
  mean,
  type AnsweredAggregate,
  type Distribution,
  type UnansweredAggregate,
} from "./metrics.ts";
import { SEARCH_MODES, type AnsweredResult, type ScoreSample, type SearchMode, type UnansweredResult } from "./query-phase.ts";

export interface ModeSummary {
  answered: { overall: AnsweredAggregate; byCategory: Record<string, AnsweredAggregate> };
  projectPrecision: { mean: number | null; measured: number; emptyResults: number };
  unanswered: { overall: UnansweredAggregate; byCategory: Record<string, UnansweredAggregate> };
  meanQueryMs: number | null;
}

export interface DistributionRow {
  source: ScoreSample["source"];
  label: ScoreSample["label"];
  metric: "vectorRawCosine" | "rerankerScore";
  /** 점수 칸이 비어 있던(그 채널·단계에 안 잡힌) 결과 수 — 분포에 넣지 않았다. */
  missing: number;
  dist: Distribution;
}

export function summarizeMode(
  mode: SearchMode,
  answered: readonly AnsweredResult[],
  unanswered: readonly UnansweredResult[],
): ModeSummary {
  const byCategory: Record<string, AnsweredAggregate> = {};
  for (const cat of ANSWERED_CATEGORIES) {
    const scores = answered.filter((r) => r.question.categories.includes(cat)).map((r) => r.modes[mode].score);
    if (scores.length > 0) byCategory[cat] = aggregateAnswered(scores);
  }
  const scoped = answered.filter((r) => r.question.scope !== null).map((r) => r.modes[mode].projectPrecision);
  const measured = scoped.filter((p): p is number => p !== null);
  const unByCategory: Record<string, UnansweredAggregate> = {};
  for (const cat of UNANSWERED_CATEGORIES) {
    const counts = unanswered.filter((r) => r.question.category === cat).map((r) => r.modes[mode].ranked.returnedNodes);
    if (counts.length > 0) unByCategory[cat] = aggregateUnanswered(counts);
  }
  return {
    answered: { overall: aggregateAnswered(answered.map((r) => r.modes[mode].score)), byCategory },
    projectPrecision: { mean: mean(measured), measured: measured.length, emptyResults: scoped.length - measured.length },
    unanswered: {
      overall: aggregateUnanswered(unanswered.map((r) => r.modes[mode].ranked.returnedNodes)),
      byCategory: unByCategory,
    },
    meanQueryMs: mean([...answered.map((r) => r.modes[mode].ms), ...unanswered.map((r) => r.modes[mode].ms)]),
  };
}

export function summarizeScores(samples: readonly ScoreSample[]): DistributionRow[] {
  const rows: DistributionRow[] = [];
  for (const source of ["mcp_full", "rest_no_floor"] as const) {
    for (const label of ["gold", "nongold"] as const) {
      for (const metric of ["vectorRawCosine", "rerankerScore"] as const) {
        const picked = samples.filter((s) => s.source === source && s.label === label);
        const values = picked.map((s) => s[metric]).filter((v): v is number => v !== null);
        rows.push({ source, label, metric, missing: picked.length - values.length, dist: distribution(values) });
      }
    }
  }
  return rows;
}

export function summarizeModes(
  answered: readonly AnsweredResult[],
  unanswered: readonly UnansweredResult[],
): Record<SearchMode, ModeSummary> {
  const out = {} as Record<SearchMode, ModeSummary>;
  for (const mode of SEARCH_MODES) out[mode] = summarizeMode(mode, answered, unanswered);
  return out;
}

/** 문항별 결과(사람이 하나씩 따라가 볼 수 있게 순위 key 와 줄 점수까지 — 점수는 full·REST 줄에만 있다). */
export function perQuestionRows(answered: readonly AnsweredResult[], unanswered: readonly UnansweredResult[]) {
  return {
    answered: answered.map((r) => ({
      id: r.question.id,
      categories: r.question.categories,
      scope: r.question.scope,
      answers: r.question.answers,
      modes: Object.fromEntries(
        SEARCH_MODES.map((m) => {
          const x = r.modes[m];
          return [m, {
            rankedKeys: x.ranked.keys, rankedRows: x.ranked.rows, returnedNodes: x.ranked.returnedNodes, recallAt: x.score.recallAt, mrr: x.score.mrr,
            goldFoundViaDerived: x.score.goldFoundViaDerived, projectPrecision: x.projectPrecision, hits: x.hits,
          }];
        }),
      ),
      restHits: r.restHits,
    })),
    unanswered: unanswered.map((r) => ({
      id: r.question.id,
      category: r.question.category,
      scope: r.question.scope,
      modes: Object.fromEntries(SEARCH_MODES.map((m) => [m, {
        rankedKeys: r.modes[m].ranked.keys, rankedRows: r.modes[m].ranked.rows, returnedNodes: r.modes[m].ranked.returnedNodes, hits: r.modes[m].hits,
      }])),
      restHits: r.restHits,
    })),
  };
}
