/**
 * model-id.ts — 글 임베딩 모델 식별자 단일 출처.
 *
 * 어떤 모듈도 불러오지 않는 바닥 모듈이다. factory.ts 는 임베더 구현(bge-m3.ts)을 불러오고, bge-m3.ts 는
 * token-counter.ts 를 불러온다. token-counter.ts 가 모델 식별자·토큰 상한을 factory.ts 에서 가져오면
 * factory → bge-m3 → token-counter → factory 로 서로 불러오는 고리가 생긴다. 그래서 식별자는 여기,
 * 토큰 상한은 token-limits.ts 에 두고 factory.ts 는 둘을 다시 내보낸다.
 */

/**
 * 선택 가능한 임베더 모델 식별자 — `memory-schema.ts db.embeddingModel` enum 과 정합.
 *
 * - "bge-m3" — 1024 dim, BAAI bge-m3. **현 운영 default** (2026-06-01 정식
 *   전환). A1 실측에서 무관 글 cosine 0.28~0.49 / 진짜 관련 글 0.559 로 갈라져
 *   baseline 0.5 컷으로 노란후드·농구·좀비 모두 정답이 1위로 떴다.
 *   기준 스키마 vec_nodes `float[1024]`와 정합.
 */
export type EmbedderModel = "bge-m3";

/** 지원하는 모델 식별자 목록 — 모델별 맵에 없는 값을 알리는 오류 문구가 쓴다. */
export const VALID_MODELS: readonly EmbedderModel[] = ["bge-m3"];

/**
 * 현 운영 default 글 임베딩 모델 — createEmbedder 미지정 시 값이자, settings 를
 * 모르는 모듈 상수(예: concept-alias-detect CONCEPT_ALIAS_THRESHOLD)가 모델별
 * 임계 맵에서 값을 얻을 때 쓰는 모델 식별자 단일 출처.
 */
export const DEFAULT_EMBEDDER_MODEL: EmbedderModel = "bge-m3";
