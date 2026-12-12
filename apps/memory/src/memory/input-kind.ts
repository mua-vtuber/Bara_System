/**
 * memory/input-kind.ts — 저장 도구의 종류 기록(2026-12-08 단계 B 설계 2.5).
 *
 * 분류 태그(결정·아이디어·질문·선호)와 facet 은 사용자가 같은 글자 태그를 직접 붙여도 생기고,
 * store_memory 는 태그를 붙이지 않아 "일반"을 구분할 수 없다. 그래서 서버만 쓰는 metadata 칸 하나
 * (inputKind)에 어느 저장 통로로 들어온 글인지 남긴다. 클라이언트가 보낸 metadata.inputKind 는
 * REST 가 거부한다(SERVER_OWNED_METADATA_KEYS).
 *
 *   save_decision / save_idea / save_question / save_preference → decision / idea / question / preference
 *   store_memory                                                  → general
 *   POST /memories, POST /ingest 글, 이어 쓰기                    → memo
 */

export const INPUT_KINDS = ["decision", "idea", "question", "preference", "general", "memo"] as const;
export type InputKind = (typeof INPUT_KINDS)[number];
export const INPUT_KIND_METADATA_KEY = "inputKind";

const INPUT_KIND_SET: ReadonlySet<string> = new Set(INPUT_KINDS);

/** metadata 에서 읽기. 없거나 모르는 값이면 null(옛 데이터). */
export function readInputKind(metadata: Record<string, unknown>): InputKind | null {
  const value = metadata[INPUT_KIND_METADATA_KEY];
  return typeof value === "string" && INPUT_KIND_SET.has(value) ? (value as InputKind) : null;
}

/**
 * 종류마다 보여 줄 한글 이름(단계 E 설계 7.3). 능동 저장 네 도구가 붙이는 분류 태그와 같은 낱말이다.
 * general·memo 는 이름이 없다(null) — 그 글은 지금처럼 분류 태그·memoryType 으로 줄 머리를 정한다.
 * 이 표 한 곳이 단일 출처다: context-assembler.ts 의 CAPTURE_TAG_SET 도 여기서 만든다.
 */
export const INPUT_KIND_DISPLAY_LABELS: Readonly<Record<InputKind, string | null>> = {
  decision: "결정",
  idea: "아이디어",
  question: "질문",
  preference: "선호",
  general: null,
  memo: null,
};

/** SQL: alias 행의 inputKind 값 식(없으면 NULL). alias 는 호출부가 정한 SQL 별칭만 받는다. */
export function inputKindSql(alias: string): string {
  return `(${alias}.metadata_json ->> '$.${INPUT_KIND_METADATA_KEY}')`;
}
