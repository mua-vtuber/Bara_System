/**
 * token-limits.ts — 임베딩 모델의 입력 토큰 상한·특수 토큰 수·글자 종류별 토큰 상한 계수 단일 출처(단계 F 설계 2.3).
 *
 * factory.ts 가 이 모듈을 다시 내보낸다. 값을 factory.ts 에 직접 두지 않는 까닭: factory.ts 는 임베더 구현
 * (bge-m3.ts)을 불러오고 bge-m3.ts 는 token-counter.ts 를 불러오는데, token-counter.ts 가 이 값을 factory.ts 에서
 * 가져오면 서로 불러오는 고리가 생긴다. 이 모듈은 model-id.ts 만 불러온다.
 */
import { VALID_MODELS, type EmbedderModel } from "./model-id";

/**
 * 모델 식별자 → 임베딩 모델이 한 번에 보는 최대 토큰 수(특수 토큰 포함) 단일 출처(단계 F 설계 2.3, 판정 R45·R71).
 *
 * - bge-m3 → 8192. 토크나이저 설정의 model_max_length 가 8192 로 풀리고, 이 수에는 글 앞뒤의 특수 토큰
 *   `<s>`·`</s>` 두 개가 들어 있다(2026-12-10 F0 실측: `tokenizer(글, {truncation:true})` 의 입력 길이가 8192,
 *   `encode("가")` = [0, 6081, 2]). 글 본문이 쓸 수 있는 토큰 수는 이 값에서 EMBEDDING_SPECIAL_TOKEN_COUNT 를
 *   뺀 값이다(embeddingContentTokenLimitOf).
 */
export const EMBEDDING_INPUT_MAX_TOKENS: Readonly<Record<EmbedderModel, number>> = {
  "bge-m3": 8192,
};

/**
 * 모델 식별자 → 토크나이저가 글 하나에 붙이는 특수 토큰 수 단일 출처.
 *
 * - bge-m3 → 2 (`<s>` 앞, `</s>` 뒤).
 */
export const EMBEDDING_SPECIAL_TOKEN_COUNT: Readonly<Record<EmbedderModel, number>> = {
  "bge-m3": 2,
};

/**
 * 모델 식별자 → 추론 한 번에 넣는 글 본문의 최대 토큰 수 단일 출처. 이보다 긴 글은 이 길이 이하 구간으로 나눠 따로
 * 추론하고 구간 벡터를 합친다(embed-windows.ts).
 *
 * - bge-m3 → 1024. **2026-12-25 실측**(이 PC, 다른 작업과 CPU 를 나눠 쓰는 상태): 토큰당 시간이 512토큰 1.10ms,
 *   1,024토큰 1.44ms, 2,048토큰 2.14ms, 4,096토큰 3.28ms, 8,000토큰 6.70ms 였다. 기본 청크 한도(어림 토큰 2000)의
 *   한글 청크는 실제 약 1,000토큰이라 나뉘지 않는다. 이 값을 바꾸면 이보다 긴 글의 벡터가 저장된 벡터와 달라진다.
 */
export const EMBEDDING_INFERENCE_WINDOW_TOKENS: Readonly<Record<EmbedderModel, number>> = {
  "bge-m3": 1024,
};

/**
 * 글자 종류별 "실제 토큰 수 상한" 계수 — embedTokenUpperBound(memory/token-counter.ts)가 쓴다.
 *
 * 상한 = Σ(종류별 글자 수 × 계수) + 한 글자 낱말 수 × singleCharWord + 영숫자 덩어리 안의 바뀜 수 × alnumShift.
 * - hangul: 한글 음절(가~힣). jamo: 한글 자모(ㄱ·ㅋ 같은 낱자, 옛 자모). otherCjk: 한자·가나·전각 문자.
 * - latin: 영문 글자. digit: 숫자. symbol: 그 밖의 기본 평면 문자(문장부호·기호). astral: 보조 평면 문자(이모지 등).
 *   공백은 0 이다.
 * - singleCharWord: 앞뒤가 공백인 한 글자 낱말. 토크나이저가 낱말 머리 표시(`▁`)를 따로 떼어 토큰 하나를 더 쓰는 일이 잦다.
 * - alnumShift: 영숫자가 이어진 덩어리 안에서 소문자→대문자, 글자↔숫자로 바뀌는 자리. 해시·base64·식별자처럼
 *   잘게 쪼개지는 글을 자연어 영어와 가른다(대문자→소문자는 낱말 첫 글자라 세지 않는다).
 */
export interface EmbedTokenUpperBoundCoefficients {
  hangul: number;
  jamo: number;
  otherCjk: number;
  latin: number;
  digit: number;
  symbol: number;
  astral: number;
  singleCharWord: number;
  alnumShift: number;
}

/**
 * 모델 식별자 → 글자 종류별 토큰 상한 계수 단일 출처(단계 F 설계 2.3, 판정 R45·R71).
 *
 * - bge-m3 → 아래 값. **2026-12-10 F0 실측**(이 PC, Xenova/bge-m3 토크나이저, 특수 토큰 제외 셈): 지어낸 글
 *   32종(한글·영어·코드 5종·JSON 2종·일본어·중국어·띄어 쓴 한자·가나·섞인 글·이모지 2종·해시 5종·식별자 2종·숫자·
 *   한 글자 낱말 4종·자모·채팅체·URL·기호)을 1,000~12,000자 5길이 × 2벌(320표본)로 쟀다. 모든 표본에서 상한 ≥ 실제였다.
 *   상한 ÷ 실제 최솟값: base64 1.05, 소문자 무작위 낱말 1.05, 식별자 1.13, 한글 1.17, 일본어 1.96, 영어 2.30.
 *   latin 0.62 는 base64·무작위 소문자 낱말이 정하고(자연어 영어는 글자당 약 0.29 토큰), 그 대가로 영어는 약 2.3배
 *   넉넉하게 잡힌다. 한글·한자 계수가 넉넉해도 기본 청크 한도(어림 토큰 2000)에서는 어림 토큰 쪽이 먼저 걸려
 *   청크 경계에 영향이 없다.
 *   **모자라는 글 종류(알려진 것)**: NFKC 정규화로 한 글자가 여러 글자로 풀리는 호환 문자(예: `㏂` 한 글자가
 *   a.m. 네 토큰)는 symbol 1.0 보다 많이 쓴다. 이런 글은 청크 규칙을 통과해도 임베딩 자리의
 *   truncateToEmbedBudget 이 실제 토크나이저로 세어 자르고 경고를 남긴다.
 */
export const EMBEDDING_TOKEN_UPPER_BOUND: Readonly<
  Record<EmbedderModel, EmbedTokenUpperBoundCoefficients>
> = {
  "bge-m3": {
    hangul: 0.85,
    jamo: 1.2,
    otherCjk: 1.2,
    latin: 0.62,
    digit: 1.0,
    symbol: 1.0,
    astral: 1.5,
    singleCharWord: 1.0,
    alnumShift: 0.3,
  },
};

/** 모델이 한 번에 보는 최대 토큰 수(특수 토큰 포함). 맵에 없는 모델이면 이름 붙은 오류. */
export function embeddingInputMaxTokensOf(model: EmbedderModel): number {
  const max = EMBEDDING_INPUT_MAX_TOKENS[model];
  if (max === undefined) {
    throw new Error(
      `Unknown embedding model="${model}" for EMBEDDING_INPUT_MAX_TOKENS. Valid values: ${VALID_MODELS.join(", ")}`,
    );
  }
  return max;
}

/** 토크나이저가 글 하나에 붙이는 특수 토큰 수. 맵에 없는 모델이면 이름 붙은 오류. */
export function embeddingSpecialTokenCountOf(model: EmbedderModel): number {
  const count = EMBEDDING_SPECIAL_TOKEN_COUNT[model];
  if (count === undefined) {
    throw new Error(
      `Unknown embedding model="${model}" for EMBEDDING_SPECIAL_TOKEN_COUNT. Valid values: ${VALID_MODELS.join(", ")}`,
    );
  }
  return count;
}

/** 글 본문이 쓸 수 있는 토큰 수 = 최대 입력 − 특수 토큰 수(bge-m3 8190). */
export function embeddingContentTokenLimitOf(model: EmbedderModel): number {
  return embeddingInputMaxTokensOf(model) - embeddingSpecialTokenCountOf(model);
}

/** 추론 한 번에 넣는 글 본문의 최대 토큰 수. 맵에 없는 모델이면 이름 붙은 오류. */
export function embeddingInferenceWindowTokensOf(model: EmbedderModel): number {
  const tokens = EMBEDDING_INFERENCE_WINDOW_TOKENS[model];
  if (tokens === undefined) {
    throw new Error(
      `Unknown embedding model="${model}" for EMBEDDING_INFERENCE_WINDOW_TOKENS. Valid values: ${VALID_MODELS.join(", ")}`,
    );
  }
  return tokens;
}

/** 글자 종류별 토큰 상한 계수. 맵에 없는 모델이면 이름 붙은 오류. */
export function embeddingTokenUpperBoundOf(model: EmbedderModel): EmbedTokenUpperBoundCoefficients {
  const coefficients = EMBEDDING_TOKEN_UPPER_BOUND[model];
  if (coefficients === undefined) {
    throw new Error(
      `Unknown embedding model="${model}" for EMBEDDING_TOKEN_UPPER_BOUND. Valid values: ${VALID_MODELS.join(", ")}`,
    );
  }
  return coefficients;
}
