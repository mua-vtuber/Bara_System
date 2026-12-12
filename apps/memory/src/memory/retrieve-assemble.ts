/**
 * retrieve-assemble — retrieve() 노드별 점수 조립 순수 함수(L7 분해).
 *
 * retrieve() step 9 가 노드마다 하는 점수 조립(출처 boost·BM25 blend·정밀 강도·
 * 장소 가산·recency/importance/mention/supersede 결합)을 순수 함수로 떼어냈다. 부작용
 * 없음(store·DB 접근 0).
 *
 * D2(순위 눈금, 설계 10.2) 부터 세 단계다:
 *   1. assembleRelevance  — 노드별 관련도 항(RRF 항 + 벡터 정밀 항).
 *   2. scaleRelevance     — 그 질의 후보 중 관련도 최댓값으로 나눠 0~1 로.
 *   3. assembleFinalScore — 나눈 관련도 + 최근성·중요도·재언급(·장소) 가산, 옛판 벌점.
 * 관련도 항의 폭이 질의마다 달라 최근성·중요도 항(0~0.1)과 같은 크기가 되면 오래 안 본
 * 관련 글이 방금 본 덜 관련된 글에 밀렸다. 가중치 값은 하나도 바꾸지 않았다.
 */

import {
  MENTION_BOOST_CAP,
  SUPERSEDE_PENALTY,
  W_RECENCY,
  W_IMPORTANCE,
  PLACE_SOFT_BOOST_WEIGHT,
  PLACE_SOFT_BOOST_CAP,
} from "./retrieve-constants.ts";

/** scaleRelevance 가 돌려주는 관련도의 최댓값(질의 최댓값으로 나눈 값이라 1). */
const SCALED_RELEVANCE_MAX = 1;

/**
 * 검색기 최종 점수(assembleFinalScore 의 finalScore)가 가질 수 있는 이론상 최댓값(D2 / 판정 R90).
 * 나눈 관련도 1 + 최근성·유효 중요도 각 1 에 가중치를 곱한 값 + 재언급 가산 상한 + 장소 가산 상한
 * (장소 점수 최대 1). 옛판 벌점은 1 이하로 곱해지므로 최댓값을 늘리지 않는다. 검색기 점수를
 * 0~1 로 맞춰 다른 점수와 섞는 곳(대시보드 그래프 검색 등)이 이 값으로 나눈다 — 가중치 상수에서
 * 계산하므로 가중치가 바뀌면 함께 바뀐다.
 */
export const RETRIEVAL_SCORE_MAX =
  SCALED_RELEVANCE_MAX +
  W_RECENCY +
  W_IMPORTANCE +
  MENTION_BOOST_CAP +
  Math.min(PLACE_SOFT_BOOST_CAP, PLACE_SOFT_BOOST_WEIGHT);

/** 정밀 강도 결합 방식(설계 §4.2 D-N1). retrieve-config 의 effectivePrecisionMode 값. */
export type PrecisionMode = "max" | "sum" | "weighted-rrf";

/**
 * 한 노드의 점수 조립에 필요한 raw 신호 + 가중치. retrieve() 가 노드마다 채운다.
 * 노드 무관 const(MENTION_BOOST_* 등)는 이 함수가 직접 import 하므로 입력에 없다 —
 * retrieve() 가 read 하던 것과 같은 const 단일 출처를 그대로 읽는다.
 */
export interface NodeScoreInputs {
  /** 통합 RRF(boost 미적용) — 기존 W_RRF 기준값. */
  rrfScore: number;
  /** 채널별 단독 RRF 기여(floor 적용 후). */
  bm25Contrib: number;
  vectorContrib: number;
  graphContrib: number;
  conceptContrib: number;
  imageVecContrib: number;
  /** 출처 boost 계수(effective*). */
  effectiveBm25Boost: number;
  effectiveVectorBoost: number;
  effectiveGraphBoost: number;
  effectiveConceptBoost: number;
  effectiveImageVecBoost: number;
  /** BM25 cross blend. */
  effectiveRrfBlendWeight: number;
  effectiveBm25CrossWeight: number;
  bm25Cross: number;
  /** 정밀 강도(T4) — 보정 강도 + λ + 방식. */
  calVec: number;
  calImg: number;
  effectivePrecisionMode: PrecisionMode;
  effectivePrecisionWeight: number;
  /** recency / importance / mention / supersede. */
  recency: number;
  effectiveImportance: number;
  mentionCount: number;
  /**
   * 재언급 1회당 검색 점수 가산량(post-RRF). settings.search.mentionBoost 노브가
   * retrieve-config 를 거쳐 흘러 들어온다(P3 G3-d). 운영 default 는
   * MENTION_BOOST_PER_COUNT(0.05)와 같은 값이라 노브를 안 바꾸면 회귀 0.
   * mentionCount 와 곱하고 MENTION_BOOST_CAP 으로 상한한다(CAP 은 노브 없는 모듈 상수).
   */
  mentionBoostPerCount: number;
  isSuperseded: boolean;
  /**
   * 장소 칸 소프트 가산 점수(0..1) — placeValue 지정 시에만 number, 미지정이면 undefined.
   * undefined 면 placeBonus 항 자체가 빠진 옛 else 갈래 식을 쓴다(IEEE754 결합 순서 보존).
   */
  placeScore: number | undefined;
}

/** 한 노드의 관련도 항(설계 10.2). relevance = blendedRrf + precisionStrengthScore. */
export interface RelevanceParts {
  boostedRrf: number;
  blendedRrf: number;
  precisionStrengthScore: number;
  relevance: number;
}

/** 한 노드 점수 조립 결과 — retrieve() 가 RetrievalResult.components 로 옮겨 담는다. */
export interface NodeScoreResult {
  finalScore: number;
  boostedRrf: number;
  mentionBoost: number;
  supersedePenalty: number;
  precisionStrengthScore: number;
  /** 나누기 전 관련도 합(RRF 항 + 벡터 정밀 항). */
  relevance: number;
  /** 그 질의 후보 중 최댓값으로 나눈 관련도(0~1). */
  relevanceScaled: number;
}

/**
 * 1단계 — 한 노드의 관련도 항을 만든다(질의 안 다른 후보와 무관).
 *
 *   boostedRrf = rrfScore + Σ(채널 기여 × (boost - 1))
 *   blendedRrf = rrfBlendWeight × boostedRrf + bm25CrossWeight × bm25Cross
 *   precisionStrength = max/sum/weighted-rrf(calVec, calImg) × λ
 *   relevance = blendedRrf + precisionStrength
 */
export function assembleRelevance(inputs: NodeScoreInputs): RelevanceParts {
  const boostedRrf =
    inputs.rrfScore +
    inputs.bm25Contrib * (inputs.effectiveBm25Boost - 1) +
    inputs.vectorContrib * (inputs.effectiveVectorBoost - 1) +
    inputs.graphContrib * (inputs.effectiveGraphBoost - 1) +
    inputs.conceptContrib * (inputs.effectiveConceptBoost - 1) +
    inputs.imageVecContrib * (inputs.effectiveImageVecBoost - 1);

  const blendedRrf =
    inputs.effectiveRrfBlendWeight * boostedRrf +
    inputs.effectiveBm25CrossWeight * inputs.bm25Cross;

  let precisionStrength: number;
  if (inputs.effectivePrecisionMode === "sum") {
    precisionStrength = inputs.calVec + inputs.calImg;
  } else if (inputs.effectivePrecisionMode === "weighted-rrf") {
    precisionStrength =
      inputs.vectorContrib * inputs.calVec +
      inputs.imageVecContrib * inputs.calImg;
  } else {
    // "max" (default) — 강한 단일 매치 우세.
    precisionStrength = Math.max(inputs.calVec, inputs.calImg);
  }
  const precisionStrengthScore =
    inputs.effectivePrecisionWeight * precisionStrength;

  return {
    boostedRrf,
    blendedRrf,
    precisionStrengthScore,
    relevance: blendedRrf + precisionStrengthScore,
  };
}

/**
 * 2단계 — 관련도를 그 질의 후보 중 최댓값으로 나눠 0~1 로 맞춘다(RELEVANCE_SCALE_MODE
 * "query-max"). 최댓값이 0 이하면 나누지 않고 0(모든 관련도가 0 인 질의 — 순서는 나머지
 * 항과 노드 번호가 정한다).
 */
export function scaleRelevance(relevance: number, maxRelevance: number): number {
  if (maxRelevance <= 0) return 0;
  return relevance / maxRelevance;
}

/**
 * 3단계 — 최종 점수. 가중치는 D2 전과 같고, 관련도 자리에 나눈 값이 들어갈 뿐이다.
 *
 *   blended = scaledRelevance + W_RECENCY·recency + W_IMPORTANCE·importance + mentionBoost
 *             (+ placeBonus, placeScore 지정 시에만)
 *   finalScore = blended × supersedePenalty   (옛판 벌점은 나눈 뒤 마지막에 곱한다)
 */
export function assembleFinalScore(
  scaledRelevance: number,
  inputs: NodeScoreInputs,
  parts: RelevanceParts,
): NodeScoreResult {
  const mentionBoost = Math.min(
    MENTION_BOOST_CAP,
    inputs.mentionBoostPerCount * inputs.mentionCount,
  );
  const supersedePenalty = inputs.isSuperseded ? SUPERSEDE_PENALTY : 1.0;

  // placeScore 지정 유무 두 갈래 — 0 더하기로 IEEE754 결합 순서를 바꾸지 않으려 분기.
  let blended: number;
  if (inputs.placeScore !== undefined) {
    const placeBonus = Math.min(
      PLACE_SOFT_BOOST_CAP,
      PLACE_SOFT_BOOST_WEIGHT * inputs.placeScore,
    );
    blended =
      scaledRelevance +
      W_RECENCY * inputs.recency +
      W_IMPORTANCE * inputs.effectiveImportance +
      mentionBoost +
      placeBonus;
  } else {
    blended =
      scaledRelevance +
      W_RECENCY * inputs.recency +
      W_IMPORTANCE * inputs.effectiveImportance +
      mentionBoost;
  }
  const finalScore = blended * supersedePenalty;

  return {
    finalScore,
    boostedRrf: parts.boostedRrf,
    mentionBoost,
    supersedePenalty,
    precisionStrengthScore: parts.precisionStrengthScore,
    relevance: parts.relevance,
    relevanceScaled: scaledRelevance,
  };
}
