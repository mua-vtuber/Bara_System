/**
 * eval/ops-like/constants.ts — 운영형 합성 평가(단계 A 측정 토대)의 값 단일 출처.
 *
 * 자료 최소 개수(brief 의 "N건 이상"), 길이 구간, 지표의 k, 조회 인자, 파일 이름을 여기 한 곳에 둔다.
 * 자료 무결성 검사·실행기·보고서가 모두 이 값을 읽는다. 유사도 기준값은 여기 두지 않는다
 * (그 값은 embedding/factory.ts 맵이 단일 출처다 — 이 평가는 기준값을 재기만 하고 정하지 않는다).
 */

/** 자료 폴더 안 파일 이름 규칙. AI 기록은 프로젝트별 `records-<이름>.yaml` 여러 개. */
export const OPS_LIKE_FILES = {
  recordsPrefix: "records-",
  recordsSuffix: ".yaml",
  memos: "memos.yaml",
  answered: "questions-answered.yaml",
  unanswered: "questions-unanswered.yaml",
  /**
   * 따로 둔 확인 문항(단계 H2, 판정 R91). 기준값을 고를 때 쓰지 않고 확인에만 쓴다 — 지표는 결과의
   * holdout 칸에 따로 나오고 기존 문항 지표(modes)에 섞이지 않는다. 소규모 종단 자료처럼 이 파일이
   * 없는 자료 폴더는 확인 문항 0개로 읽는다(전체 자료는 OPS_LIKE_MINIMUMS.holdout 이 개수를 요구한다).
   */
  holdoutAnswered: "questions-holdout-answered.yaml",
  holdoutUnanswered: "questions-holdout-unanswered.yaml",
} as const;

/** AI 기록 본문을 여는 분류 사슬의 꼬리 — 이 표지 뒤가 본문이다(길이는 본문만 잰다). */
export const AI_RECORD_MARKER_TAG = "#AI기록,";

/**
 * AI 기록 본문 길이 구간(글자 수, 사슬 제외). brief "만들 것" 1번의 길이 분포.
 * long_unchunked(단계 D 설계 2.1): 청크로 나뉘지 않으면서 리랭커 창(512토큰)을 넘는 한글 글.
 * 구간이 mid 와 겹치므로 lengthBand 는 short → mid → long → long_unchunked 순서로 고른다.
 */
export const RECORD_LENGTH_BANDS = {
  short: { min: 300, max: 600 },
  mid: { min: 600, max: 1200 },
  long: { min: 1500, max: 3000 },
  long_unchunked: { min: 1050, max: 1450 },
} as const;

/**
 * "청크 없는 긴 글 뒷부분" 문항(tail)의 빠른 자료 검사 기준(단계 D 설계 2.1). 정답 구절이 본문(사슬 뒤)
 * 이 글자 위치 이후에서 시작해야 한다. 실제 토큰 기준 확정 검사는 TAIL_TOKEN_RULES.
 */
export const TAIL_MIN_PHRASE_CHAR_OFFSET = 1000;

/**
 * 확정 검사(fixture-tail-tokens.int.test.ts)의 실제 토큰 기준 — 리랭커 토크나이저로 잰다(단계 D 설계 2.1·2.2).
 * tail 글: 실제 토큰 550~760, tail 구절 시작 토큰 > 520.
 * answerPhrase: tail 문항 전부와 뒷부분을 묻는 long_mixed 문항은 구절 시작 토큰 > 512.
 */
export const TAIL_TOKEN_RULES = {
  minTokens: 550,
  maxTokens: 760,
  minPhraseStartToken: 520,
  minAnswerPhraseStartToken: 512,
} as const;

/**
 * 영어·코드가 섞인 긴 AI 기록(long_mixed, 판정 R48)의 실제 토큰 기준. 글마다 1,000~4,500,
 * 그중 longDocCount 건 이상은 longDocMinTokens 이상이고 리랭커 창이 longDocMinWindows 개 이상.
 * 빠른 검사는 "청크로 나뉘지 않음"(exceedsChunkTokenCap 거짓)만 본다 — 글자 수 구간은 두지 않는다.
 */
export const LONG_MIXED_TOKEN_RULES = {
  minTokens: 1000,
  maxTokens: 4500,
  longDocMinTokens: 1900,
  longDocCount: 2,
  longDocMinWindows: 5,
  /** "5번째 창 이후 가운데" 정답의 가장 앞 창 번호(0부터). */
  middleMinWindowIndex: 4,
} as const;

/** 사람 메모 길이(글자 수, 태그 포함 전체). */
export const MEMO_LENGTH = { min: 10, max: 150 } as const;

/** 저장 도구 5종 — MCP 도구 이름 그대로. */
export const SAVE_TOOLS = [
  "save_decision",
  "save_idea",
  "save_question",
  "save_preference",
  "store_memory",
] as const;
export type SaveToolName = (typeof SAVE_TOOLS)[number];

/** 사람 메모가 지나는 저장 진입점(펫 `/ingest` 글 저장). 자료의 tool 칸 값이다. */
export const MEMO_SAVE_ENTRY = "ingest" as const;

/** AI 기록 묶음 종류(자료의 groups 칸 `<종류>:<묶음 id>`). */
export const RECORD_GROUP_KINDS = [
  "same_topic",
  "changed_fact",
  "near_dup",
  "exact_dup",
  "cross_project",
] as const;
export type RecordGroupKind = (typeof RECORD_GROUP_KINDS)[number];

/** 사람 메모 성질 표시(자료의 traits 칸). */
export const MEMO_TRAITS = [
  "relative_date",
  "place",
  "person",
  "standing_preference",
  "pseudo_preference",
] as const;
export type MemoTrait = (typeof MEMO_TRAITS)[number];

/**
 * 답 있는 문항 범주. tail = 청크 없는 긴 글의 뒷부분 세부, long_mixed = 영어·코드가 섞인 긴 AI 기록,
 * identifier = 커밋 해시·함수 이름 같은 식별자를 묻는 문항(단계 D 설계 2.1).
 */
export const ANSWERED_CATEGORIES = ["detail", "project_scope", "date", "kind", "plain", "tail", "long_mixed", "identifier"] as const;
export type AnsweredCategory = (typeof ANSWERED_CATEGORIES)[number];

/**
 * identifier 문항의 질의가 담아야 하는 식별자 모양(단계 D 설계 2.1 "해시는 16진 7자 이상").
 * 자료 검사만 쓴다 — 운영 검색의 식별자 판정 규칙(설계 6.4)은 단계 D 의 D1b 가 따로 만든다.
 */
export const IDENTIFIER_HEX_LENGTH = { min: 7, max: 40 } as const;

/** answerPhrase 칸이 반드시 있어야 하는 범주(판정 R58). */
export const ANSWER_PHRASE_REQUIRED_CATEGORIES: readonly AnsweredCategory[] = ["tail", "long_mixed", "identifier"];

/** 답 없는 문항 범주. identifier = 저장된 적 없는 식별자(해시 등)를 묻는 문항. */
export const UNANSWERED_CATEGORIES = ["same_project_vocab", "off_topic", "identifier"] as const;
export type UnansweredCategory = (typeof UNANSWERED_CATEGORIES)[number];

/** brief 가 정한 최소 개수 — 전체 자료 모음(test-fixtures/ops-like)에만 적용한다. */
export const OPS_LIKE_MINIMUMS = {
  projects: 3,
  aiRecords: 60,
  recordsByBand: { short: 18, mid: 22, long: 15 },
  /** 저장 도구를 "고루" 쓴다 — 도구마다 이 수 이상. */
  recordsPerTool: 8,
  groups: { same_topic: 6, changed_fact: 5, near_dup: 4, exact_dup: 2, cross_project: 5 },
  /** 같은 주제 묶음 한 개의 크기. */
  sameTopicSize: { min: 2, max: 4 },
  memos: 40,
  memoTraits: {
    relative_date: 8,
    place: 8,
    person: 8,
    standing_preference: 6,
    pseudo_preference: 6,
  },
  answered: 60,
  /** tail·long_mixed·identifier 는 단계 D 설계 2.1 의 "N건 이상". */
  answeredCategories: { detail: 15, project_scope: 10, date: 5, kind: 8, tail: 6, long_mixed: 4, identifier: 2 },
  /** 다른 말로 묻는 문항 비율의 하한(답 있는 문항 중). */
  paraphrasedRatio: 0.5,
  unanswered: 25,
  unansweredCategories: { same_project_vocab: 15, off_topic: 10, identifier: 1 },
  /** 단계 D 설계 2.1: 청크 없는 긴 글 3건 이상(긴 글마다 tail 문항 2개), 영어·코드 긴 기록 3건 이상. */
  tailDocs: 3,
  tailQuestionsPerDoc: 2,
  longMixedDocs: 3,
  /** 따로 둔 확인 문항(단계 H2 지시서 0절): 답 있는 20개 이상(세부 5·범위 4·날짜 2 이상), 답 없는 20개 이상(같은 프로젝트 낱말 12 이상). */
  holdout: {
    answered: 20,
    answeredCategories: { detail: 5, project_scope: 4, date: 2 },
    unanswered: 20,
    unansweredCategories: { same_project_vocab: 12 },
  },
} as const;

/**
 * 기억 벡터를 무엇으로 두고 조회하는지(단계 H2 임베딩 입력 실험·단계 H3 섞인 DB 측정, 방침 P5). 저장 단계가 끝난 뒤,
 * 조회 전에만 바꾼다. 단계 H3 부터 운영 저장 경로는 태그·분류 사슬을 뗀 본문(nodeEmbeddingText)으로 벡터를 만든다.
 * - stored: 저장 경로가 만든 벡터 그대로(운영과 같음, 기본값)
 * - recomputedFull: 모든 기억을 본문 전체(분류 사슬 포함, H3 이전 규칙)로 한 건씩 다시 임베딩 — 옛 DB 흉내
 * - recomputedStripped: 모든 기억을 지금 규칙(nodeEmbeddingText)으로 한 건씩 다시 임베딩 — 계산 방식만 다른 대조군
 * - recomputedMixed: 두 규칙의 글이 다른 기억을 번호 순으로 번갈아 옛 규칙·지금 규칙으로 — 다시 임베딩 수리 전의 섞인 DB
 */
export const EMBEDDING_INPUT_MODES = ["stored", "recomputedFull", "recomputedStripped", "recomputedMixed"] as const;
export type EmbeddingInputMode = (typeof EMBEDDING_INPUT_MODES)[number];

/** 지표의 k. recall@k 를 이 값들로 잰다. */
export const RECALL_KS = [5, 10] as const;

/**
 * 조회 인자. search_memory 의 limit 은 recall@10 을 잴 수 있게 가장 큰 k 로 둔다
 * (서버가 그보다 적게 돌려주면 그 사실이 지표에 그대로 드러난다 — 리랭커 topK_output 등).
 */
export const QUERY_LIMIT = Math.max(...RECALL_KS);

/** 점수 분포에서 내는 분위수. */
export const SCORE_QUANTILES = [0.1, 0.25, 0.5, 0.75, 0.9] as const;

/** 하루를 밀리초로 — 시각 칸 옮기기와 날짜 계산용. */
export const MS_PER_DAY = 86_400_000;

/** 실행 결과 파일 이름(--out 폴더 안). */
export const OPS_LIKE_OUTPUT_FILES = {
  json: "ops-like-eval.json",
  markdown: "ops-like-eval.md",
} as const;

/** 임시 데이터 폴더 지우기 재시도(Windows 파일 잠금이 늦게 풀리는 경우). */
export const TEMP_CLEANUP_RETRY = { attempts: 5, delayMs: 400 } as const;

/** 평가용 연결 토큰의 어댑터 이름 — AI 저장(MCP)과 펫 메모(/ingest)를 운영처럼 다른 작성자로 남긴다. */
export const EVAL_ADAPTERS = { ai: "ops-like-eval-ai", pet: "pet" } as const;

/** 펫이 /ingest 에 싣는 source 값(apps/pet/src/service/client.ts 의 save 본문과 같다). */
export const PET_INGEST_SOURCE = "pet";

/** MCP 서버가 오래 걸리는 저장(긴 글 청크 임베딩)에도 연결을 끊지 않게 하는 유휴 한도(초). */
export const EVAL_SERVER_IDLE_TIMEOUT_SEC = 120;

/** 평가용 서버가 열리는 주소 — 이 PC 안에서만 닿는 주소로 묶는다(바깥 네트워크에 포트를 열지 않는다). */
export const EVAL_SERVER_HOST = "127.0.0.1";
