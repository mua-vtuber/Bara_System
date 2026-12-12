/**
 * memory/retrieve-relevance.ts — 검색기 후보마다 질의 cosine 을 붙인다(단계 D 설계 6.1·6.2, 작업 D1b).
 *
 * 관련도 하한(server-internal/routes/search-result-floor.ts)은 모든 후보를 같은 잣대로 판정해야 한다.
 * 그런데 벡터 통로는 상위 k 개만 돌려주므로, 글자·연결·개념 통로로만 들어온 후보에는 벡터 cosine
 * (`components.vectorRawCosine`)이 없었다. 옛 하한은 그런 후보를 "모르면 통과"로 흘려보냈다.
 * 이 함수는 검색기가 고른 후보 전부에 `components.relevanceCosine` 을 붙인다:
 *   - 벡터 통로 값(`vectorRawCosine`)이 있으면 그 값을 그대로 쓴다(같은 질의 벡터·같은 저장 벡터).
 *   - 없는 후보만 저장 벡터를 `store.getVectorsByIds` 로 한 번에 읽어 계산한다.
 *   - 저장 벡터가 없는 후보(이미지 노드, 아직 임베딩되지 않은 글)는 칸을 비워 둔다. "모름"을 0 으로
 *     바꾸지 않는다 — 판정 쪽이 그 후보를 `unmeasured` 로 세고 경고한다.
 *
 * cosine 계산은 기존 `cosineSimilarity`(내적)를 쓰되, 저장 벡터가 정규화돼 있다고 가정하지 않고 두
 * 벡터의 길이로 나눈다. 벡터 통로 값(vec0 의 cosine 거리 → 1 - 거리)과 같은 척도가 된다.
 * 길이가 0 인 벡터는 cosine 이 정의되지 않으므로 그 노드 번호를 적은 오류로 멈춘다.
 *
 * 결과 배열의 순서·점수·다른 칸은 바꾸지 않는다. components 객체만 새로 만들어 칸 하나를 더한다.
 */

import { cosineSimilarity } from "../embedding/vector-utils.ts";
import type { RetrievalResult } from "./retriever.ts";

/** attachRelevanceCosine 이 store 에서 쓰는 것 — 저장 글 벡터 묶음 조회 하나. */
export interface RelevanceVectorSource {
  getVectorsByIds(ids: readonly number[]): Promise<Map<number, Float32Array>>;
}

/** 길이 0 벡터처럼 cosine 이 정의되지 않는 경우의 오류. */
export class RelevanceCosineError extends Error {}

function vectorLength(v: Float32Array): number {
  return Math.sqrt(cosineSimilarity(v, v));
}

/** 정규화를 가정하지 않는 cosine: 내적을 두 길이의 곱으로 나눈다. */
function cosineOf(queryVec: Float32Array, queryLength: number, stored: Float32Array, nodeId: number): number {
  const storedLength = vectorLength(stored);
  if (storedLength === 0) {
    throw new RelevanceCosineError(`node ${nodeId} 의 저장 글 벡터 길이가 0 이라 질의 cosine 을 계산할 수 없음`);
  }
  return cosineSimilarity(queryVec, stored) / (queryLength * storedLength);
}

/**
 * 후보마다 `components.relevanceCosine` 을 붙인 새 배열을 돌려준다. 벡터 통로 밖 후보의 저장 벡터는
 * 한 번의 조회로 읽는다. 빈 입력이면 조회하지 않는다.
 */
export async function attachRelevanceCosine(
  results: readonly RetrievalResult[],
  queryVec: Float32Array,
  store: RelevanceVectorSource,
): Promise<RetrievalResult[]> {
  const missing = results
    .filter((r) => r.components.vectorRawCosine === undefined)
    .map((r) => r.node.id);
  const stored = missing.length > 0 ? await store.getVectorsByIds(missing) : new Map<number, Float32Array>();
  const queryLength = stored.size > 0 ? vectorLength(queryVec) : 0;
  if (stored.size > 0 && queryLength === 0) {
    throw new RelevanceCosineError("질의 벡터 길이가 0 이라 질의 cosine 을 계산할 수 없음");
  }
  return results.map((r) => {
    const fromVectorChannel = r.components.vectorRawCosine;
    if (fromVectorChannel !== undefined) {
      return { ...r, components: { ...r.components, relevanceCosine: fromVectorChannel } };
    }
    const vec = stored.get(r.node.id);
    if (vec === undefined) return r;
    return { ...r, components: { ...r.components, relevanceCosine: cosineOf(queryVec, queryLength, vec, r.node.id) } };
  });
}
