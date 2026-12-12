/**
 * eval/ops-like/fixture-types.ts — 운영형 합성 자료의 모양.
 *
 * 자료는 test-fixtures/ops-like/ 아래 YAML 파일들이다(형식 설명은 그 폴더의 README.md).
 * fixture-loader.ts 가 읽어 이 모양으로 검사·변환하고, 모양이 틀리면 어느 파일·어느 칸인지
 * 이름 붙인 오류로 멈춘다.
 */

import type {
  AnsweredCategory,
  MemoTrait,
  RecordGroupKind,
  SaveToolName,
  UnansweredCategory,
  MEMO_SAVE_ENTRY,
} from "./constants.ts";

/** 묶음 표시 한 개 — `<종류>:<묶음 id>`. */
export interface GroupRef {
  kind: RecordGroupKind;
  id: string;
}

/** AI 가 MCP 저장 도구로 넣는 프로젝트 기록. */
export interface AiRecordDoc {
  docKind: "ai_record";
  key: string;
  tool: SaveToolName;
  /** 이 기록이 속한 지어낸 프로젝트 이름(분류 사슬 끝 값과 같아야 한다). */
  project: string;
  groups: GroupRef[];
  /** 며칠 전에 쓴 글인지(0 = 실행 당일). */
  daysAgo: number;
  content: string;
  /** 어느 파일에서 왔는지(오류 문구용). */
  sourceFile: string;
}

/** 사람이 펫 앱에 적는 짧은 메모. */
export interface MemoDoc {
  docKind: "memo";
  key: string;
  tool: typeof MEMO_SAVE_ENTRY;
  project: null;
  traits: MemoTrait[];
  daysAgo: number;
  content: string;
  sourceFile: string;
}

export type OpsDoc = AiRecordDoc | MemoDoc;

/** 긴 기록 뒤쪽 세부를 묻는 문항이 가리키는 자리. */
export interface DetailRef {
  key: string;
  /** 정답 글 안에 글자 그대로 있는 구절 — 두 번째 청크 이후에만 있어야 한다. */
  phrase: string;
}

export interface AnsweredQuestion {
  id: string;
  query: string;
  categories: AnsweredCategory[];
  /** 프로젝트 범위 문항이면 scope.projectId 로 넘길 프로젝트 이름. */
  scope: string | null;
  /** 같은 물음을 다른 프로젝트로 묻는 짝 id(있으면). */
  pair: string | null;
  /** 글에 쓰인 낱말을 그대로 쓰지 않고 다른 말로 물었는지. */
  paraphrased: boolean;
  detail: DetailRef | null;
  /**
   * tail 범주일 때 — 청크로 나뉘지 않는 긴 글(길이 구간 long_unchunked)의 뒤쪽에만 있는 구절
   * (본문 글자 위치 TAIL_MIN_PHRASE_CHAR_OFFSET 이후, 실제 토큰 위치는 확정 검사가 본다).
   */
  tail: DetailRef | null;
  /**
   * 답 구절(판정 R58, 단계 E 설계 7.3) — 정답 글 가운데 하나의 본문에 공백 정규화 뒤 그대로 있는 짧은 구절.
   * recall_context 응답 memoryBlock 에 이 구절이 들어 있는지로 recallContextAnswerCoverage 를 잰다.
   */
  answerPhrase: string | null;
  /** 정답 묶음 목록 — 묶음끼리는 모두 필요(AND), 묶음 안에서는 하나면 충분(OR). */
  answers: string[][];
  why: string;
}

export interface UnansweredQuestion {
  id: string;
  query: string;
  category: UnansweredCategory;
  scope: string | null;
  why: string;
}

/** 한 프로젝트 파일의 머리 정보. */
export interface ProjectInfo {
  name: string;
  /** 분류 사슬의 대분류 값(`#프로젝트:<값>, #<값>:<이름>`). */
  category: string;
  file: string;
}

export interface OpsFixture {
  dir: string;
  projects: ProjectInfo[];
  records: AiRecordDoc[];
  memos: MemoDoc[];
  answered: AnsweredQuestion[];
  unanswered: UnansweredQuestion[];
  /** 따로 둔 확인 문항(단계 H2) — 기존 문항 지표에 섞지 않는다. 파일이 없는 자료 폴더면 빈 목록. */
  holdoutAnswered: AnsweredQuestion[];
  holdoutUnanswered: UnansweredQuestion[];
}

/** 모든 글(AI 기록 + 사람 메모) — 저장 순서 정렬 전. */
export function allDocs(fixture: OpsFixture): OpsDoc[] {
  return [...fixture.records, ...fixture.memos];
}
