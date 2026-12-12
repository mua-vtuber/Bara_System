export const PROVENANCE_VALUES = [
  "user_input",
  "hashtag",
  "regex",
  "llm_extract",
  "image",
  "evolver",
  "migration",
  "system",
] as const;

export type Provenance = (typeof PROVENANCE_VALUES)[number];

/** 사람이 글에 직접 적은 값의 연결 출처 — 단독 `#장소:값` 등 setPlace(..., "direct") 가 적는다. */
export const USER_INPUT_PROVENANCE = "user_input" satisfies Provenance;

/** 글에 적힌 해시태그 사슬의 연결 출처 — 콜론 사슬 `#장소:병원, #병원:피부과` 의 배선이 적는다. */
export const HASHTAG_PROVENANCE = "hashtag" satisfies Provenance;

/**
 * 맥락 추론(metadata-infer-cycle.ts)이 이웃 메모의 장소를 근거로 셀 때 받아들이는 연결 출처.
 * 글에 적힌 값만 근거가 된다. 추출 AI(llm_extract)·정리 승인(evolver) 처럼 AI 가 추론해 붙인
 * 연결은 빠진다 — 그 값이 이웃 메모로 번지는 것을 막는다.
 */
export const TEXT_STATED_PLACE_PROVENANCES: readonly Provenance[] = [
  USER_INPUT_PROVENANCE,
  HASHTAG_PROVENANCE,
];

const PROVENANCE_VALUE_SET = new Set<string>(PROVENANCE_VALUES);

export function isProvenance(raw: unknown): raw is Provenance {
  return typeof raw === "string" && PROVENANCE_VALUE_SET.has(raw);
}

export function assertProvenance(raw: unknown): asserts raw is Provenance {
  if (!isProvenance(raw)) {
    throw new Error(`unknown relation provenance: ${String(raw)}`);
  }
}
