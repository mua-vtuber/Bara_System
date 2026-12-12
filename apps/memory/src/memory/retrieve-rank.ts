/**
 * retrieve-rank — retrieve() step 9~10 후보 점수 조립과 정렬·절단.
 *
 * retriever.ts 가 800줄 상한을 넘어 이 단계를 옮겨 왔다(D1p). 노드별 점수 식은
 * retrieve-assemble.ts 가 맡고, 여기서는 후보를 두 번 돈다(D2 / 설계 10.2):
 *   1회차 — 모든 후보의 관련도 항을 만들고 최댓값을 구한다(필터 통과 후보 전부, limit 절단 전).
 *   2회차 — 관련도를 최댓값으로 나눠(RELEVANCE_SCALE_MODE) 최종 점수를 만든다.
 * 그 뒤 점수순으로 정렬해 limit 개로 자른다. 11단계(접근 갱신)는 이 함수가 하지 않는다.
 */

import type { SqliteMemoryStore } from "../db/store.ts";
import { computeEffectiveImportance, computeRecency } from "./scoring.ts";
import type { MemoryNode } from "./types.ts";
import type { RetrieveOptions } from "./retrieve-config.ts";
import {
  assembleFinalScore,
  assembleRelevance,
  scaleRelevance,
  type NodeScoreInputs,
  type PrecisionMode,
  type RelevanceParts,
} from "./retrieve-assemble.ts";
import type { RetrievalResult, RetrievalSource } from "./retriever.ts";

/** 점수 조립에 쓰는 설정 값(retrieve-config 에서 풀어 온 값 그대로). */
export interface RankSettings {
  limit: number;
  halfLifeDays: number;
  importanceHalfLifeDays: number;
  effectiveRrfBlendWeight: number;
  effectiveBm25CrossWeight: number;
  cueGraphBoostFactor: number;
  effectiveGraphBoost: number;
  effectiveBm25Boost: number;
  effectiveVectorBoost: number;
  effectiveConceptBoost: number;
  effectiveImageVecBoost: number;
  effectivePrecisionWeight: number;
  effectiveMentionBoostPerCount: number;
  effectivePrecisionMode: PrecisionMode;
}

/** 채널별 신호(RRF 기여·보정 강도·원시 cosine·출처 집합). */
export interface RankChannelSignals {
  bm25RrfRaw: ReadonlyMap<number, number>;
  vectorRrfRaw: ReadonlyMap<number, number>;
  graphRrfRaw: ReadonlyMap<number, number>;
  conceptRrfRaw: ReadonlyMap<number, number>;
  imageVecRrfRaw: ReadonlyMap<number, number>;
  calibratedVector: ReadonlyMap<number, number>;
  calibratedImageVec: ReadonlyMap<number, number>;
  vectorFloor: number;
  imageVecFloor: number;
  vectorMagnitude: ReadonlyMap<number, number>;
  imageVecMagnitude: ReadonlyMap<number, number>;
  vectorIds: ReadonlySet<number>;
  ftsIds: ReadonlySet<number>;
  graphIds: ReadonlySet<number>;
  conceptIdsSet: ReadonlySet<number>;
  imageVecIdsSet: ReadonlySet<number>;
  personIdsSet: ReadonlySet<number>;
}

export function rankCandidates(
  store: SqliteMemoryStore,
  options: RetrieveOptions,
  settings: RankSettings,
  signals: RankChannelSignals,
  fusedRrf: ReadonlyMap<number, number>,
  nodeMap: ReadonlyMap<number, MemoryNode>,
  superseded: ReadonlySet<number>,
  bm25CrossScores: ReadonlyMap<number, number>,
  floorScore: number,
): { trimmed: RetrievalResult[]; afterFiltering: number } {
  const {
    limit,
    halfLifeDays,
    importanceHalfLifeDays,
    effectiveRrfBlendWeight,
    effectiveBm25CrossWeight,
    cueGraphBoostFactor,
    effectiveGraphBoost,
    effectiveBm25Boost,
    effectiveVectorBoost,
    effectiveConceptBoost,
    effectiveImageVecBoost,
    effectivePrecisionWeight,
    effectiveMentionBoostPerCount,
    effectivePrecisionMode,
  } = settings;
  const {
    bm25RrfRaw,
    vectorRrfRaw,
    graphRrfRaw,
    conceptRrfRaw,
    imageVecRrfRaw,
    calibratedVector,
    calibratedImageVec,
    vectorFloor,
    imageVecFloor,
    vectorMagnitude,
    imageVecMagnitude,
    vectorIds,
    ftsIds,
    graphIds,
    conceptIdsSet,
    imageVecIdsSet,
    personIdsSet,
  } = signals;

  // 9. Post-process: 출처 boost + BM25 blend + recency / importance / mention / supersede.
  //
  //    출처 boost 적용 방식(post-RRF):
  //      boostedRrf = Σ (채널별 단독 RRF 기여 × boost)
  //    이 합산은 통합 RRF(fusedRrf) 와 *수학적으로 동등*하되 채널별 가중치를 더한다.
  //    통합 RRF 순위를 기준점으로 쓰고, boost 는 최종 score 에만 반영한다.
  //
  //    missing-rank floor 적용: 채널에 0 기여인 노드에 floorScore 를 더해
  //    해당 채널에서의 최소 기여로 인정한다.
  //
  //    finalScore 조립:
  //      bm25Contrib  = (bm25RrfRaw ?? floorScore) × effectiveBm25Boost
  //      vecContrib   = (vectorRrfRaw ?? floorScore) × effectiveVectorBoost
  //      graphContrib = (graphRrfRaw ?? floorScore) × effectiveGraphBoost
  //      cptContrib   = (conceptRrfRaw ?? floorScore) × effectiveConceptBoost
  //      boostedRrf = rrfScore + Σ (채널 기여 × (boost - 1))  [floor 미적용 채널은 0]
  //      relevance = effectiveRrfBlendWeight × boostedRrf
  //                + effectiveBm25CrossWeight × bm25Cross + λ × 보정 강도
  //      relevanceScaled = relevance / (이 질의 후보 전부의 relevance 최댓값)   [D2]
  //      blended = relevanceScaled
  //              + W_RECENCY × recency + W_IMPORTANCE × importance + mentionBoost
  //      finalScore = blended × supersedePenalty
  //
  //    장소 칸 소프트 가산(활용 단계4 T3 / D1) — placeValue 지정 시에만 아래에서
  //    placeBonus 를 blended 에 더한다. searchPlaceNodeScores(T1)를 루프 *밖* 에서
  //    1회만 조회해 매 노드 N번 조회를 피한다(placeValue 미지정이면 조회조차 안 함 →
  //    placeScores 가 빈 Map 이 아니라 undefined 라, 아래 분기가 코드 경로 자체를
  //    건너뛴다 / 0 더하기 아님 → blended 식 글자·결합 순서 byte 동일·회귀 0).
  const placeScores = options.placeValue
    ? store.searchPlaceNodeScores(options.placeValue)
    : undefined;
  // 한 검색 안의 모든 후보는 같은 기준 시각으로 최근성·중요도를 계산한다 — 후보마다
  // new Date() 를 따로 부르면 같은 시각 칸의 두 후보 점수가 마지막 자릿수에서 갈린다.
  // 호출자가 options.now 를 주면 그 시각을, 아니면 여기서 실제 시각을 한 번만 읽는다.
  const now = options.now ?? new Date();
  // 1회차: 노드별 관련도 항. 최댓값은 아래에서 이 목록 전부(limit 절단 전)로 구한다.
  const scored: Array<{
    node: MemoryNode;
    rrfScore: number;
    bm25Cross: number;
    inputs: NodeScoreInputs;
    parts: RelevanceParts;
  }> = [];
  for (const [nodeId, rrfScore] of fusedRrf) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    const recency = computeRecency(node.lastAccessedAt, halfLifeDays, now);
    const effectiveImportance = computeEffectiveImportance(
      node.importance,
      node.lastAccessedAt,
      importanceHalfLifeDays,
      false,
      now,
    );

    const bm25Cross = bm25CrossScores.get(nodeId) ?? 0;

    // post-RRF 출처 boost: rrfScore + 채널별 (기여 × delta) 합산.
    //   boostedRrf = rrfScore + Σ (채널 기여 × (boost - 1))
    //
    // floor 모드: 해당 채널에 0 기여인 노드에 floorScore 를 채널 기여로 인정.
    // floor = false 이면 floorScore = 0 → 기존 동작 동일.
    const bm25Contrib   = (bm25RrfRaw.get(nodeId) ?? floorScore);
    const vectorContrib = (vectorRrfRaw.get(nodeId) ?? floorScore);
    const graphContrib  = (graphRrfRaw.get(nodeId) ?? floorScore);
    const conceptContrib = (conceptRrfRaw.get(nodeId) ?? floorScore);
    // image_vec(SigLIP) 채널 — Phase 11b T5 / image-search-foundation T7(c-C1).
    // 옛 11b 는 vector boost 를 재활용했으나, "유사 우선, 연결 보조" 를 위해
    // imageVec 전용 boost(effectiveImageVecBoost / SOURCE_BOOST.imageVec)로 분리한다.
    // 글 노드는 imageVecContrib 가 floorScore(floor off 시 0)라 가산 delta 가
    // 0 → 글 검색 결과 불변. 이미지 노드만 유사도 기여가 커진다.
    const imageVecContrib = (imageVecRrfRaw.get(nodeId) ?? floorScore);

    // T4(강도-반영 정밀 재채점 / 설계 §4.2) — 유사도 채널(vector·imageVec)의
    // 보정 강도. 누락 채널은 CALIBRATION_FLOOR 로 채워 외톨이 노드를 부당 감점하지
    // 않는다(설계 §5). λ=0 이면 정밀 항이 0 → 현행 RRF(T1 baseline)와 동일.
    const calVec = calibratedVector.get(nodeId) ?? vectorFloor;
    const calImg = calibratedImageVec.get(nodeId) ?? imageVecFloor;

    // 노드별 점수 식은 retrieve-assemble.ts 의 순수 함수가 맡는다. placeScores 가
    // undefined(미지정)면 placeScore: undefined 로 넘겨 placeBonus 항이 빠진 식을 쓴다 —
    // IEEE754 결합 순서 보존. 지정이면 그 노드의 장소 매칭 점수(없으면 0)를 넘긴다.
    const inputs: NodeScoreInputs = {
      rrfScore,
      bm25Contrib,
      vectorContrib,
      graphContrib,
      conceptContrib,
      imageVecContrib,
      effectiveBm25Boost,
      effectiveVectorBoost,
      effectiveGraphBoost,
      effectiveConceptBoost,
      effectiveImageVecBoost,
      effectiveRrfBlendWeight,
      effectiveBm25CrossWeight,
      bm25Cross,
      calVec,
      calImg,
      effectivePrecisionMode,
      effectivePrecisionWeight,
      recency,
      effectiveImportance,
      mentionCount: node.mentionCount,
      // P3 G3-d — settings.search.mentionBoost 노브가 config 를 거쳐 흘러온 값.
      // 운영 default(0.05)면 MENTION_BOOST_PER_COUNT 와 같아 회귀 0.
      mentionBoostPerCount: effectiveMentionBoostPerCount,
      isSuperseded: superseded.has(nodeId),
      placeScore:
        placeScores !== undefined ? (placeScores.get(nodeId) ?? 0) : undefined,
    };
    scored.push({ node, rrfScore, bm25Cross, inputs, parts: assembleRelevance(inputs) });
  }

  // 관련도 최댓값 — 필터를 통과한 모든 후보 기준(RELEVANCE_SCALE_MODE "query-max").
  let maxRelevance = 0;
  for (const entry of scored) {
    if (entry.parts.relevance > maxRelevance) maxRelevance = entry.parts.relevance;
  }

  // 2회차: 관련도를 최댓값으로 나눠 최종 점수를 만든다.
  const results: RetrievalResult[] = [];
  for (const { node, rrfScore, bm25Cross, inputs, parts } of scored) {
    const nodeId = node.id;
    const {
      finalScore,
      boostedRrf,
      mentionBoost,
      supersedePenalty,
      precisionStrengthScore,
      relevance,
      relevanceScaled,
    } = assembleFinalScore(scaleRelevance(parts.relevance, maxRelevance), inputs, parts);
    const { recency, effectiveImportance } = inputs;

    const sources: RetrievalSource[] = [];
    if (vectorIds.has(nodeId)) sources.push("vector");
    if (ftsIds.has(nodeId)) sources.push("fts");
    if (graphIds.has(nodeId)) sources.push("graph");
    if (conceptIdsSet.has(nodeId)) sources.push("concept");
    if (imageVecIdsSet.has(nodeId)) sources.push("imageVec");
    if (personIdsSet.has(nodeId)) sources.push("person");

    // 보정 전 raw cosine 노출(audit 전용 / D-N2). vectorMagnitude·imageVecMagnitude
    // 는 step 2·3.7 에서 채운 *보정 전* 원시 cosine 맵이다 — 이미 계산된 값을
    // 읽어 components 에 담을 뿐 점수·순위·정밀강도엔 안 쓴다. 채널에 안 뜬
    // 노드는 .get() 이 undefined → 칸 미포함(정직한 생략 / 가짜 0 금지).
    const vectorRawCosine = vectorMagnitude.get(nodeId);
    const imageVecRawCosine = imageVecMagnitude.get(nodeId);

    results.push({
      node,
      score: finalScore,
      sources,
      components: {
        rrf: rrfScore,       // 통합 RRF(boost 미적용) — 기존 W_RRF 기준값
        boostedRrf,           // 채널별 boost 적용 합산값(floor 포함)
        bm25Cross,
        recency,
        importance: effectiveImportance,
        mentionBoost,
        supersedePenalty,
        precisionStrength: precisionStrengthScore, // T4 — λ × 보정 강도 결합값
        relevance, // D2 — 나누기 전 관련도 합
        relevanceScaled, // D2 — 질의 최댓값으로 나눈 관련도(0~1)
        cueGraphBoost: cueGraphBoostFactor, // 1.1c T2 — cue 가 graph 에 적용한 가중치
        // raw cosine audit 칸 — number 일 때만 담아 채널 미등장 노드는 키 자체를
        // 생략한다(undefined 칸은 직렬화 시 빠진다 / 화면 줄도 생략됨).
        ...(vectorRawCosine !== undefined ? { vectorRawCosine } : {}),
        ...(imageVecRawCosine !== undefined ? { imageVecRawCosine } : {}),
      },
    });
  }

  // T10 stats out-channel — step 4.5 필터 통과 후 RRF 융합 후보 수. results.length
  // (trim *전*)을 쓴다 — fusedRrf.size 와 값은 같지만 nodeMap 조회 실패로 스킵된
  // id 가 있으면(드묾) results.length 가 실제 조립된 후보 수를 더 정확히 반영한다.
  const afterFiltering = results.length;

  // 10. Sort by final score and trim.
  // 점수가 같으면 노드 번호 오름차순 — 저장 순서·통로 도착 순서와 무관하게 순서를 고정한다.
  results.sort((a, b) => b.score - a.score || a.node.id - b.node.id);
  const trimmed = results.slice(0, limit);

  return { trimmed, afterFiltering };
}
