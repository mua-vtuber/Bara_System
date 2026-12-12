/**
 * routes/search-result-floor.ts — AI 경로 검색 결과 관련도 판정(spec F / 결정 D-B, 단계 D 설계 6장).
 *
 * 무관한 글로 top-k 를 채우던 동작을 끝낸다. 판정에 떨어진 결과는 *목록에서 버린다* — 0건 회신이
 * 정직한 상태다(D-B). 사람 눈으로 훑는 대시보드는 낮은 점수도 단서로 쓰므로 이 판정은 AI 경로에만
 * 걸린다(단락 11 확정 3, 설계 Q3) — 호출측이 명시하는 `applyResultFloor` 플래그로 가른다.
 *
 * 판정은 두 단계다(설계 6.1):
 *   1. 리랭커 **앞** 관련도 하한(`applyRelevanceGate`) — 검색기가 모든 후보에 붙인 질의 cosine
 *      (`components.relevanceCosine`, memory/retrieve-relevance.ts)을 본다. 옛 하한은 벡터 통로 밖 후보를
 *      "cosine 을 모르면 통과"로 흘려보냈는데, 이제 모든 후보가 같은 잣대로 판정받는다. 저장 글 벡터가
 *      없어 cosine 을 모르는 글 노드는 `unmeasured` 로 빼고 개수와 노드 번호를 남긴다.
 *   2. 리랭커 **뒤** 점수 하한(`applyRerankerFloor`) — 리랭커가 채점한 글 결과 중 점수가 하한 아래인
 *      것을 뺀다. 하한 값은 서버 시작 때 `resolveRerankerResultFloor` 로 한 번 정한다.
 * 식별자 예외(설계 6.4): 질의의 식별자 낱말이 후보 본문에 모두 있으면 두 하한을 면제받는다.
 *
 * 관측 대상이 융합 최종 점수가 아니라 raw cosine 인 이유: RRF 는 순위만 보고 절대 강도를 버려 융합
 * 점수로는 무관 결과와 정답이 안 갈린다(T19 실측, factory EMBEDDING_RESULT_FLOOR_PARAMS 주석).
 */

import type { RetrievalResult } from "../../memory/retriever.ts";
import type { RerankedResult } from "../../memory/reranker.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { rerankerAbsoluteError } from "../../settings/memory-settings-validate.ts";
import { IMAGE_VEC_COSINE_BASELINE } from "../../memory/search-tuning.ts";
import { containsAllIdentifiers, identifierTokensOf } from "../../memory/identifier-query.ts";
import {
  DEFAULT_EMBEDDER_MODEL,
  RERANKER_RESULT_FLOORS,
  rerankerResultFloorOf,
  resultFloorParamsOf,
  type ResultFloorParams,
} from "../../embedding/factory.ts";

/** 리랭커 점수 하한과 그 출처. 서버 시작 때 한 번 정해 검색 서비스에 넘긴다(설계 6.5). */
export interface RerankerFloorSetting {
  value: number;
  source: "model-map" | "user-setting";
}

/**
 * 리랭커 점수 하한을 정한다. `search.resultFloor.rerankerAbsolute` 가 0~1 이면 그 값(사용자 지정)이
 * 맵보다 앞선다. -1 이면 `reranker.model` 의 factory 맵 값. 맵에 없는 모델인데 사용자 값도 없으면 두 칸
 * 이름을 적은 오류를 던진다 — 서버 시작이 이 오류로 멈추고, 검색마다 실패하지 않는다.
 */
export function resolveRerankerResultFloor(settings: MemorySettings): RerankerFloorSetting {
  const userValue = settings.search.resultFloor.rerankerAbsolute;
  const problem = rerankerAbsoluteError(userValue);
  if (problem !== null) throw new Error(problem);
  if (userValue >= 0) return { value: userValue, source: "user-setting" };
  const model = settings.reranker.model;
  if (!Object.hasOwn(RERANKER_RESULT_FLOORS, model)) {
    throw new Error(
      `리랭커 점수 하한을 정할 수 없음: reranker.model="${model}" 은 등록된 하한이 없고 ` +
        `search.resultFloor.rerankerAbsolute 도 지정되지 않음(${userValue}). ` +
        `search.resultFloor.rerankerAbsolute 에 0~1 값을 넣거나 등록된 리랭커 모델(${Object.keys(RERANKER_RESULT_FLOORS).join(", ")})을 쓰세요.`,
    );
  }
  return { value: rerankerResultFloorOf(model), source: "model-map" };
}

/** 출처를 사람이 읽는 말로 — 시작 로그 줄과 bara_doctor 가 같은 문구를 쓴다. */
const RERANKER_FLOOR_SOURCE_LABELS: Readonly<Record<RerankerFloorSetting["source"], string>> = {
  "model-map": "모델 등록값",
  "user-setting": "사용자 지정",
};

/** "리랭커 하한 <값> (모델 등록값)" 처럼 값과 출처를 한 줄로(설계 6.5). 값은 factory.ts RERANKER_RESULT_FLOORS 또는 사용자 설정. */
export function describeRerankerFloor(floor: RerankerFloorSetting): string {
  return `리랭커 하한 ${floor.value} (${RERANKER_FLOOR_SOURCE_LABELS[floor.source]})`;
}

/** 리랭커 앞 관련도 판정 산출(설계 6.5). 개수는 processing_info.relevanceGate 에 그대로 실린다. */
export interface RelevanceGateOutcome {
  kept: RetrievalResult[];
  /** 판정이 실제로 돌았는지. 거짓이면 kept 는 입력 배열 그대로다(참조 동일). */
  applied: boolean;
  /** cosine 이 하한 아래라 뺀 수. */
  droppedBelowFloor: number;
  /** cosine 을 몰라 뺀 글 노드 수(저장 글 벡터가 없는 글 노드 — 설계 6.5). */
  droppedUnmeasured: number;
  /** 이미지 cosine 이 없어 뺀 이미지 노드(image_asset) 수. 글 노드 수와 섞지 않는다. */
  droppedUnmeasuredImages: number;
  /** 하한 아래거나 cosine 을 몰랐지만 식별자 예외로 남긴 수. */
  lexicalExemptions: number;
}

/**
 * 한 결과의 관련도 판정. 순수 함수 — 테스트가 직접 부른다.
 *
 * - 식별자 예외(`lexical`)면 통과.
 * - 이미지 노드(`image_asset`)는 글 벡터가 없으므로 이미지 cosine(`imageVecRawCosine`)을 이미지 기준선
 *   (`IMAGE_VEC_COSINE_BASELINE`)과 견준다. 이미지 cosine 이 없으면 `unmeasured` — 이미지의 캡션은 글
 *   노드로 따로 판정받고 index 회신에서 원본 이미지로 접힌다.
 * - 글 노드는 `relevanceCosine` 을 하한과 견준다. 칸이 없으면(저장 글 벡터 없음) `unmeasured` 다.
 *   옛 판정의 "모르면 통과"는 없앴다.
 */
export function passesRelevanceFloor(
  result: RetrievalResult,
  params: ResultFloorParams,
  lexical: boolean,
): "pass" | "below" | "unmeasured" {
  if (lexical) return "pass";
  if (result.node.sourceType === "image_asset") {
    const image = result.components.imageVecRawCosine;
    if (image === undefined) return "unmeasured";
    return image >= IMAGE_VEC_COSINE_BASELINE ? "pass" : "below";
  }
  const cosine = result.components.relevanceCosine;
  if (cosine === undefined) return "unmeasured";
  if (params.mode === "absolute") return cosine >= params.floor ? "pass" : "below";
  // baselineMargin 갈래는 factory 타입에만 있고 등록된 모델이 없다(T19 — bge-m3 에서 absolute 에 졌다).
  // 등록 없이 이 갈래로 들어오면 조용히 통과시키지 않고 명시적으로 멈춘다.
  throw new Error(
    `Result floor mode="${params.mode}" is registered in the factory map but not implemented here. ` +
      `Implement the branch in search-result-floor.ts before registering a model that uses it.`,
  );
}

/** 판정이 꺼진 상태(대시보드 경로·토글 OFF·mode off) — 입력을 그대로 돌려준다. */
function gateOff(results: RetrievalResult[]): RelevanceGateOutcome {
  return {
    kept: results,
    applied: false,
    droppedBelowFloor: 0,
    droppedUnmeasured: 0,
    droppedUnmeasuredImages: 0,
    lexicalExemptions: 0,
  };
}

/** AI 경로 판정 스위치 세 겹(호출측 플래그, 사용자 토글, 방식 off)이 모두 켜졌는지. */
export function resultFloorActive(settings: MemorySettings | undefined, applyFloor: boolean): boolean {
  if (!applyFloor) return false;
  const knob = settings?.search?.resultFloor;
  // settings 미주입(테스트 직호출 / buildMemoryApi 직호출)이면 스키마 default(enabled=true, absolute)를 쓴다.
  if (!(knob?.enabled ?? true)) return false;
  return (knob?.mode ?? "absolute") !== "off";
}

/**
 * 리랭커 앞 관련도 판정. 켜진 조건은 `resultFloorActive` 와 같다. 꺼져 있으면 입력 배열을 *그대로*
 * 돌려준다(OFF 토글이 도입 전과 같아야 하는 계약). 저장 글 벡터가 없는 글 노드를 뺐으면 그 노드
 * 번호를 경고 로그로 남긴다(임베딩 대기 중인 막 저장한 글일 수 있다 — 설계 6.5).
 */
export function applyRelevanceGate(
  results: RetrievalResult[],
  query: string,
  settings: MemorySettings | undefined,
  applyFloor: boolean,
): RelevanceGateOutcome {
  if (!resultFloorActive(settings, applyFloor)) return gateOff(results);
  const params = resolveResultFloorParams(settings?.search?.resultFloor);
  const identifiers = identifierTokensOf(query);
  const kept: RetrievalResult[] = [];
  const unmeasuredTextIds: number[] = [];
  let droppedBelowFloor = 0;
  let droppedUnmeasuredImages = 0;
  let lexicalExemptions = 0;
  for (const result of results) {
    const verdict = passesRelevanceFloor(result, params, false);
    if (verdict === "pass") {
      kept.push(result);
    } else if (containsAllIdentifiers(result.node.content, identifiers)) {
      lexicalExemptions += 1;
      kept.push(result);
    } else if (verdict === "below") {
      droppedBelowFloor += 1;
    } else if (result.node.sourceType === "image_asset") {
      droppedUnmeasuredImages += 1;
    } else {
      unmeasuredTextIds.push(result.node.id);
    }
  }
  if (unmeasuredTextIds.length > 0) {
    console.warn(
      `[search] 관련도 판정: 저장 글 벡터가 없는 글 노드 ${unmeasuredTextIds.join(", ")} 를 AI 결과에서 뺐습니다(임베딩 대기 중일 수 있음).`,
    );
  }
  return {
    kept,
    applied: true,
    droppedBelowFloor,
    droppedUnmeasured: unmeasuredTextIds.length,
    droppedUnmeasuredImages,
    lexicalExemptions,
  };
}

/**
 * 리랭커가 채점한 응답의 글 결과에서 리랭커 점수를 꺼낸다. 점수가 없으면 리랭커 병합 계약이 깨진 것이라
 * 노드 번호를 적은 오류로 멈춘다(빈 점수로 가리지 않는다). 응답 score 조립(search-post-process.ts
 * rowRankFieldsOf)과 리랭커 점수 하한(applyRerankerFloor)이 같은 검사를 쓴다.
 */
export function requireRerankerScore(result: RerankedResult): number {
  const score = result.components.rerankerScore;
  if (score === undefined) {
    throw new Error(`리랭커가 채점한 응답에 점수 없는 글 결과가 있음(node ${result.node.id}) — 리랭커 병합 계약 위반`);
  }
  return score;
}

/**
 * 리랭커 뒤 점수 하한. `applyFloor` 는 호출측이 "AI 경로 판정이 켜졌고 리랭커가 실제로 채점했다"를
 * 모아 넘긴다 — 리랭커가 꺼졌거나 불러오기에 실패하면 하한을 걸지 않는다(`rerank.scored=false` 가 알림).
 * 이미지 노드(리랭커가 채점하지 않음)와 식별자 예외 후보는 면제다. 채점된 응답 안에 점수 없는 글 줄이
 * 있으면 리랭커 계약이 깨진 것이라 그 노드 번호를 적은 오류로 멈춘다.
 */
export function applyRerankerFloor(
  results: RerankedResult[],
  query: string,
  floor: RerankerFloorSetting,
  applyFloor: boolean,
): { kept: RerankedResult[]; applied: boolean; dropped: number } {
  if (!applyFloor) return { kept: results, applied: false, dropped: 0 };
  const identifiers = identifierTokensOf(query);
  const kept = results.filter((result) => {
    if (result.node.sourceType === "image_asset") return true;
    if (containsAllIdentifiers(result.node.content, identifiers)) return true;
    return requireRerankerScore(result) >= floor.value;
  });
  return { kept, applied: true, dropped: results.length - kept.length };
}

/**
 * settings 노브 → 실제 cosine 판정 파라미터. 모델 연동 factory 값이 기준이고, settings 의
 * 값이 음수 sentinel 이 아니면 그 사용자값이 이긴다(resolveModelSentinel 과 같은 규칙).
 *
 * settings 의 mode 가 factory 등록 방식과 다른 갈래를 가리키면 settings 를 따른다 —
 * 사용자가 명시한 방식이 모델 default 를 이기는 것이 이 sentinel 규칙의 취지다.
 * 다만 그 갈래 계수는 settings 값이 유효할 때만 쓸 수 있으므로, 계수가 미지정이면
 * factory 가 그 방식으로 등록돼 있어야 한다(아니면 loud fail).
 */
function resolveResultFloorParams(
  knob: MemorySettings["search"]["resultFloor"] | undefined,
): ResultFloorParams {
  const modelParams = resultFloorParamsOf(DEFAULT_EMBEDDER_MODEL);
  const mode = knob?.mode ?? modelParams.mode;

  if (mode === "absolute") {
    const override = knob?.absolute;
    if (override !== undefined && override >= 0) {
      return { mode: "absolute", floor: override };
    }
    if (modelParams.mode !== "absolute") {
      throw new Error(
        `settings.search.resultFloor.mode="absolute" needs an explicit absolute value: ` +
          `the model default for "${DEFAULT_EMBEDDER_MODEL}" is mode="${modelParams.mode}".`,
      );
    }
    return modelParams;
  }

  // baselineMargin — settings 가 이 방식을 고를 수는 있으나 판정 구현이 없다.
  // passesRelevanceFloor 가 명시 throw 로 멈춘다(위 주석). 여기서 계수를 조립해
  // 넘겨도 그 갈래에서 멈추므로, 원인을 이 자리에서 그대로 드러낸다.
  if (modelParams.mode === "baselineMargin") return modelParams;
  throw new Error(
    `settings.search.resultFloor.mode="baselineMargin" is not implemented: ` +
      `the model default for "${DEFAULT_EMBEDDER_MODEL}" is mode="${modelParams.mode}".`,
  );
}
