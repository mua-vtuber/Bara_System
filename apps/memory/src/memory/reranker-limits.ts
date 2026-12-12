/**
 * reranker-limits.ts — 리랭커 (질의, 글) 쌍 길이 한도의 범위와 검사 (2026-10-14 speed-step1 spec 3.1·3.2).
 *
 * 순수 모듈: @huggingface/transformers 를 import 하지 않는다 — 설정 스키마·대시보드 번들이 읽어도 무겁지 않게.
 * 범위 숫자는 이 파일 한 곳에서만 정하고, 스키마의 minimum/maximum 과 검사 함수가 같은 상수를 쓴다.
 */

import type { RerankWindowSelection } from "./rerank-windows.ts";

/** 설정 칸 경로. */
export const RERANKER_MAX_PAIR_TOKENS_KEY = "reranker.maxPairTokens";
/** 하한 — 질의와 글 앞부분이 함께 들어갈 최소 크기. */
export const RERANKER_MAX_PAIR_TOKENS_MIN = 64;
/** 상한 — 기본 모델의 model_max_length. */
export const RERANKER_MAX_PAIR_TOKENS_MAX = 8192;

/** 정수가 아니거나 범위 밖이면 키 이름이 든 문장을, 맞으면 null 을 돌려준다. */
export function rerankerMaxPairTokensError(value: unknown): string | null {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= RERANKER_MAX_PAIR_TOKENS_MIN &&
    value <= RERANKER_MAX_PAIR_TOKENS_MAX
  ) {
    return null;
  }
  return `${RERANKER_MAX_PAIR_TOKENS_KEY}: ${RERANKER_MAX_PAIR_TOKENS_MIN} 이상 ${RERANKER_MAX_PAIR_TOKENS_MAX} 이하 정수 필요 (받은 값 ${String(value)})`;
}

/**
 * 설정값이 모델 한도보다 크면 사유 문장, 아니면 null.
 * modelMaxLength 가 Infinity 면(토크나이저 설정에 칸이 없을 때 라이브러리가 주는 값) 비교하지 않는다.
 */
export function pairTokensExceedModelReason(maxPairTokens: number, modelMaxLength: number): string | null {
  if (modelMaxLength === Infinity) return null;
  if (maxPairTokens > modelMaxLength) {
    return `${RERANKER_MAX_PAIR_TOKENS_KEY}(${maxPairTokens}) 가 모델 한도(${modelMaxLength})보다 큼`;
  }
  return null;
}

// ── 긴 글 창 나누기 (단계 D 설계 5.3·5.4) ─────────────────────────────────────
// 창 계획은 rerank-windows.ts 의 planRerankWindows 한 곳에서 이 값들로 만든다.
// 쌍은 늘 하나씩 추론하므로(설계 5.4, 판정 R47) 묶음 크기 상수는 두지 않는다.

/** 이웃한 두 창이 겹치는 최대 토큰 수 — 구절 경계에서 정답 문장이 잘리지 않게. 실제 겹침 = min(이 값, floor(창 / 아래 나눗수)). */
export const RERANKER_WINDOW_OVERLAP_TOKENS = 64;
/** 겹침을 창 자리의 몇 분의 1 이하로 묶을지(창 자리가 작을 때 간격이 0 이 되지 않게). */
export const RERANKER_WINDOW_OVERLAP_SPAN_DIVISOR = 4;
/** 창 자리(쌍 한도 − 특수 토큰 − 질의 토큰)의 최솟값. 모자라면 질의를 자른다. */
export const RERANKER_MIN_WINDOW_SPAN = 16;
/** 후보 하나가 채점받는 창의 최대 수. 넘는 글은 아래 규칙으로 고르고 부분 채점으로 드러낸다. */
export const RERANKER_MAX_WINDOWS_PER_CANDIDATE = 4;
/**
 * 창이 RERANKER_MAX_WINDOWS_PER_CANDIDATE 를 넘는 글에서 채점할 창을 고르는 규칙(D1r 실측으로 정함).
 * 2026-12-09 eval:ops-like(평가 자료 기준 2판) 세 규칙 실측 — long_mixed recall@5 / MRR / 전체 MRR:
 *   front 1.000 / 1.000 / 0.9387, even 1.000 / 1.000 / 0.9387, query-overlap 1.000 / 1.000 / 0.9387
 *   (문항별 결과까지 셋이 같음). 동률이라 설계 12장 순서(even > front > query-overlap)대로 even.
 */
export const RERANKER_WINDOW_SELECTION: RerankWindowSelection = "even";
