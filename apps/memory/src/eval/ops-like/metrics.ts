/**
 * eval/ops-like/metrics.ts — 운영형 평가 지표의 순수 계산(모델·DB 없음).
 *
 * 응답에서 읽은 노드 id 를 줄마다 글 key 로 바꾼 뒤(rankKeys) recall@k·MRR 을 잰다.
 *
 * recall@k·MRR 은 "응답 앞 k 줄" 기준이다(단계 D 설계 2.2, 판정 R36·R43): 응답을 앞 k 줄로 먼저 자르고,
 * 그 줄들이 가리키는 글 key 로 정답 묶음을 센다. MRR 은 정답 key 가 처음 나온 줄 번호(1부터)의 역수다.
 * 같은 글의 원본·청크가 여러 줄을 차지하면 그만큼 자리를 쓴 것으로 센다 — 사용자가 실제로 보는 앞 k 줄이다.
 * 정답은 묶음 목록(묶음끼리 AND, 묶음 안 OR)이라 recall 은 기존 평가 지표 함수(eval/metrics.ts 의
 * computeRecallByGroup)를 그대로 쓴다 — 앞 k 줄의 key 를 번호로 바꿔 넘길 뿐이다.
 */

import { computeRecallByGroup } from "../../memory/eval/metrics.ts";
import { RECALL_KS, SCORE_QUANTILES } from "./constants.ts";

/** 노드 id → 그 노드가 나온 글 key 와 파생 여부. lineage.ts 가 DB 를 읽어 만든다. */
export interface NodeAttribution {
  keys: string[];
  /** 원본이 아니라 청크·정규식 조각·추출 문장 같은 파생 노드인지. */
  derived: boolean;
  /** 파생 종류(chunk / regex / llm / 그 밖) — 원본이면 "origin". */
  derivation: string;
}

export interface RankedKeys {
  /** 응답 줄마다 그 줄의 노드가 가리키는 글 key(응답 순서 그대로, 줄 수 = 응답 노드 수). recall@k·MRR 이 쓴다. */
  rows: string[][];
  /** 응답 순서를 따른 글 key(처음 나온 것만). 정밀도·파생 여부·문항별 표가 쓴다. */
  keys: string[];
  /** key 가 처음 나왔을 때 파생 노드로 나왔는지. */
  firstViaDerived: Record<string, boolean>;
  /** 어느 글에서도 나오지 않은 노드 id(서버가 따로 만든 노드 등) — 순위 자리는 차지한다. */
  unattributedIds: number[];
  /** 응답에 든 노드 수(되돌리기 전). */
  returnedNodes: number;
}

/**
 * 응답 노드 id 목록을 줄별 글 key 와 글 key 순서로 되돌린다. 어느 글에도 속하지 않는 노드는 key 자리 대신
 * `unattributed:<id>` 를 넣어 순위를 그대로 지킨다(정답이 아닌 결과가 앞을 차지한 사실을 지우지 않는다).
 *
 * foldedViaDerived 는 줄마다 "파생물이 맞아서 이 줄로 접혔는가"다(index 줄의 matchedVia 가 있으면 참, 단계 E
 * 설계 3.3). index 는 파생물을 원본 줄로 접어 줄 id 가 원본이므로, 이 칸 없이는 "파생 노드로 맞힌 문항"이 0 으로
 * 읽힌다. 접힌 줄에서는 원본 자신도 맞았는지·누가 먼저였는지 알 수 없어, 파생물이 하나라도 맞았으면 파생으로 센다.
 */
export function rankKeys(
  ids: readonly number[],
  attribution: ReadonlyMap<number, NodeAttribution>,
  foldedViaDerived?: readonly boolean[],
): RankedKeys {
  if (foldedViaDerived !== undefined && foldedViaDerived.length !== ids.length) {
    throw new Error(`rankKeys: 줄 수(${ids.length})와 접힘 표시 수(${foldedViaDerived.length})가 다름`);
  }
  const rows: string[][] = [];
  const keys: string[] = [];
  const seen = new Set<string>();
  const firstViaDerived: Record<string, boolean> = {};
  const unattributedIds: number[] = [];
  for (const [row, id] of ids.entries()) {
    const attr = attribution.get(id);
    if (!attr) {
      unattributedIds.push(id);
      rows.push([`unattributed:${id}`]);
      keys.push(`unattributed:${id}`);
      continue;
    }
    rows.push([...attr.keys]);
    for (const key of attr.keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
      firstViaDerived[key] = attr.derived || foldedViaDerived?.[row] === true;
    }
  }
  return { rows, keys, firstViaDerived, unattributedIds, returnedNodes: ids.length };
}

export interface AnsweredScore {
  recallAt: Record<number, number>;
  mrr: number;
  /** 정답 key 중 응답에 나온 것, 그리고 그중 파생 노드로만 처음 나온 것. */
  goldFound: string[];
  goldFoundViaDerived: string[];
}

/** 정답 key 가 처음 나온 줄의 0부터 센 번호(어느 묶음이든 가장 이른 줄). 없으면 -1. */
export function firstGoldRow(rows: readonly (readonly string[])[], answers: readonly (readonly string[])[]): number {
  const gold = new Set(answers.flat());
  return rows.findIndex((row) => row.some((key) => gold.has(key)));
}

/** 한 문항의 recall@k(응답 앞 k 줄, 정답 묶음 기준)·MRR(정답이 처음 나온 줄 번호의 역수). */
export function scoreAnswered(ranked: RankedKeys, answers: readonly (readonly string[])[]): AnsweredScore {
  const index = new Map<string, number>();
  const toNum = (key: string): number => {
    let n = index.get(key);
    if (n === undefined) {
      n = index.size;
      index.set(key, n);
    }
    return n;
  };
  const groups = answers.map((g) => g.map(toNum));
  const recallAt: Record<number, number> = {};
  for (const k of RECALL_KS) {
    const keysInTopRows = [...new Set(ranked.rows.slice(0, k).flat())].map(toNum);
    recallAt[k] = computeRecallByGroup(keysInTopRows, groups);
  }
  const gold = new Set(answers.flat());
  const goldFound = ranked.keys.filter((k) => gold.has(k));
  const firstRow = firstGoldRow(ranked.rows, answers);
  return {
    recallAt,
    mrr: firstRow >= 0 ? 1 / (firstRow + 1) : 0,
    goldFound,
    goldFoundViaDerived: goldFound.filter((k) => ranked.firstViaDerived[k] === true),
  };
}

/**
 * 프로젝트 범위 문항의 정밀도 — 돌려받은 글 key 중 범위 프로젝트 글의 비율. 돌려받은 것이 없으면
 * null(재지 못함 — 0 으로 세지 않는다). 프로젝트 없는 글(사람 메모)과 출처 모를 노드는 범위 밖으로 센다.
 */
export function projectPrecision(
  ranked: RankedKeys,
  projectOfKey: ReadonlyMap<string, string | null>,
  scopeProject: string,
): number | null {
  if (ranked.keys.length === 0) return null;
  const inScope = ranked.keys.filter((k) => projectOfKey.get(k) === scopeProject).length;
  return inScope / ranked.keys.length;
}

export function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((s, v) => s + v, 0) / values.length;
}

export interface Distribution {
  n: number;
  min: number | null;
  max: number | null;
  /** 분위수 키는 SCORE_QUANTILES 값(예 "0.5"). */
  quantiles: Record<string, number | null>;
}

/** 선형 보간 분위수(numpy 기본 방식과 같다). 값이 없으면 전부 null. */
export function distribution(values: readonly number[]): Distribution {
  const sorted = [...values].sort((a, b) => a - b);
  const quantiles: Record<string, number | null> = {};
  for (const q of SCORE_QUANTILES) {
    if (sorted.length === 0) {
      quantiles[String(q)] = null;
      continue;
    }
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    quantiles[String(q)] = sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
  }
  return {
    n: sorted.length,
    min: sorted.length > 0 ? sorted[0]! : null,
    max: sorted.length > 0 ? sorted[sorted.length - 1]! : null,
    quantiles,
  };
}

export interface AnsweredAggregate {
  questions: number;
  recallAt: Record<number, number | null>;
  mrr: number | null;
  /** 정답을 하나라도 파생 노드로 처음 맞힌 문항 수. */
  questionsHitViaDerived: number;
}

/** 문항 점수 묶음의 평균. */
export function aggregateAnswered(scores: readonly AnsweredScore[]): AnsweredAggregate {
  const recallAt: Record<number, number | null> = {};
  for (const k of RECALL_KS) recallAt[k] = mean(scores.map((s) => s.recallAt[k]!));
  return {
    questions: scores.length,
    recallAt,
    mrr: mean(scores.map((s) => s.mrr)),
    questionsHitViaDerived: scores.filter((s) => s.goldFoundViaDerived.length > 0).length,
  };
}

export interface UnansweredAggregate {
  questions: number;
  /** 결과가 0건이었던 문항 비율. */
  emptyRatio: number | null;
  /** 평균 반환 건수(응답 줄 기준 — index 는 접힌 줄 수, aggregateUnanswered 설명). */
  meanReturned: number | null;
}

/**
 * 답 없는 문항의 빈 결과 비율과 평균 반환 건수. 건수는 응답의 줄 수다 — 단계 E(E1a)부터 index 는 파생물을 원본
 * 한 줄로 접으므로 index 의 건수는 "노드 수"가 아니라 "접힌 줄 수(서로 다른 기억 수)"다. full 은 접지 않는다.
 */
export function aggregateUnanswered(returnedCounts: readonly number[]): UnansweredAggregate {
  return {
    questions: returnedCounts.length,
    emptyRatio: mean(returnedCounts.map((n) => (n === 0 ? 1 : 0))),
    meanReturned: mean(returnedCounts),
  };
}
