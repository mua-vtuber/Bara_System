/**
 * memory/conflict-judge-off.ts — 판정 AI(저장 뒤 충돌 판정기)가 꺼져 충돌 정리·중복 합치기 후보를 만들지 못한다는 알림의
 * 단일 출처(2026-12-08 결점 수정 판정 R110, 작업 Jx1).
 *
 * 판정기가 꺼진 서버(펫이 설치하는 관리 서버의 기본값 llm.extractor.enabled=false)에서는 저장한 기억에 충돌 검사 표지가
 * 써지지 않는다. 그래서 충돌 정리 후보(열린 contradicts 엣지)가 새로 생기지 않고, 중복 합치기 후보 조회는 판정 대기 쌍을
 * 계속 뺀다(conflict-band.ts conflictMergeBlockSync). 판정 대기 쌍을 "끝난 것"으로 치지는 않는다(R110) — 대신 후보 조회 응답·
 * 서버 정리 회차 결과·doctor 가 이 파일의 알림 하나로 사유·꺼진 설정 키·대기 건수를 이름 붙여 싣는다. 판정기가 켜져 있으면
 * 알림이 없다(응답 모양이 바뀌지 않는다).
 *
 * 사람이 읽는 문구도 여기 한 곳에 둔다. 판정기 상태는 ConflictScanQueue.judgeState() 가 돌려준다.
 *
 * 꺼진 이유는 셋이다(판정 R111 Jx2-6): 설정 꺼짐(setting_off), 조립이 공급자를 none 으로 받음(provider_none), 공급자는 정했는데
 * 클라이언트를 만들지 못함(client_unavailable — 키·모델이 비었거나 생성 실패). '그 설정 키를 켜라'는 안내와 settingKey 칸은
 * 설정 꺼짐일 때만 싣는다. 나머지는 실제 사유에 맞는 안내를 싣는다(켜져 있는 설정을 켜라고 하지 않는다).
 */
import type { Database } from "bun:sqlite";
import { countConflictScanPendingSync, type ConflictScanPendingContext } from "./conflict-band.ts";

/** 판정기를 켜는 설정 키 — 판정기는 추출 슬롯(settings.llm.extractor)의 클라이언트를 같이 쓴다(conflict-scan-wiring.ts). */
export const CONFLICT_JUDGE_SETTING_KEY = "llm.extractor.enabled";

/** 알림 코드 — 응답·회차 집계·doctor notices 에서 같은 값으로 거를 수 있다. */
export const CONFLICT_JUDGE_OFF_CODE = "CONFLICT_JUDGE_OFF";

/** 판정기가 꺼진 이유의 종류(conflict-scan-wiring.ts 가 정한다). */
export const CONFLICT_JUDGE_OFF_CAUSES = ["setting_off", "provider_none", "client_unavailable"] as const;
export type ConflictJudgeOffCause = (typeof CONFLICT_JUDGE_OFF_CAUSES)[number];

/** 판정기 상태. 꺼져 있으면 꺼진 이유의 종류와 사유(conflict-scan-wiring.ts 가 정한 글)가 있다. */
export type ConflictJudgeState = { enabled: true } | { enabled: false; cause: ConflictJudgeOffCause; reason: string };

/** 알림을 싣는 자리 — 단계마다 문장이 다르다. */
export type ConflictJudgeOffScope = "conflictResolve" | "duplicateMerge" | "doctor";

export interface ConflictJudgeOffNotice {
  code: typeof CONFLICT_JUDGE_OFF_CODE;
  /** 꺼진 이유의 종류. */
  cause: ConflictJudgeOffCause;
  /** 꺼진 설정 키 이름 — 설정 꺼짐(setting_off)일 때만 있다. */
  settingKey?: typeof CONFLICT_JUDGE_SETTING_KEY;
  /** 판정기가 꺼진 사유. */
  reason: string;
  /** 충돌 판정을 기다리는 지금 기억(원본·추출 문장) 수 — 판정기가 켜지기 전에는 충돌 정리·중복 합치기 후보가 되지 못한다. */
  pendingMemories: number;
  /** 중복 합치기만 — 이번 후보 조회에서 판정 대기로 뺀 쌍 수. */
  pendingPairs?: number;
  /** 사람이 읽는 한 줄. */
  message: string;
}

/** 꺼진 이유마다 고치는 길 한 문장. */
const FIX_SENTENCES: Readonly<Record<ConflictJudgeOffCause, string>> = {
  setting_off: `설정 ${CONFLICT_JUDGE_SETTING_KEY} 를 켜고(추출 공급자·모델 지정) 서버를 다시 시작하면 판정이 돌기 시작합니다.`,
  client_unavailable: "추출 설정(llm.extractor)의 공급자·모델·API 키를 위 사유에 맞게 고치고 서버를 다시 시작하면 판정이 돌기 시작합니다.",
  provider_none: "이 서버는 LLM 공급자 없이(none) 조립됐습니다 — 공급자를 지정해 서버를 다시 시작해야 판정이 돌기 시작합니다.",
};

/** 사람이 읽는 문구(이 알림의 단일 출처). */
export const CONFLICT_JUDGE_OFF_MESSAGES = {
  conflictResolve: (cause: ConflictJudgeOffCause, reason: string, pendingMemories: number): string =>
    `판정 AI 가 꺼져 있어(${reason}) 충돌 정리 후보를 새로 만들지 못합니다 — 충돌 판정을 기다리는 기억 ${pendingMemories}건. ${FIX_SENTENCES[cause]}`,
  duplicateMerge: (cause: ConflictJudgeOffCause, reason: string, pendingMemories: number, pendingPairs: number): string =>
    `판정 AI 가 꺼져 있어(${reason}) 충돌 판정이 끝나지 않은 기억은 중복 합치기 후보가 되지 못합니다 — ` +
    `판정 대기로 뺀 쌍 ${pendingPairs}건, 충돌 판정을 기다리는 기억 ${pendingMemories}건. ${FIX_SENTENCES[cause]}`,
  doctor: (cause: ConflictJudgeOffCause, reason: string, pendingMemories: number): string =>
    `판정 AI 가 꺼져 있습니다(${reason}) — 충돌 판정을 기다리는 기억 ${pendingMemories}건은 충돌 정리·중복 합치기 후보가 되지 못합니다. ${FIX_SENTENCES[cause]}`,
} as const;

export interface DescribeConflictJudgeOffArgs extends ConflictScanPendingContext {
  scope: ConflictJudgeOffScope;
  state: ConflictJudgeState;
  /** duplicateMerge 에서는 반드시 넘긴다(이번 조회에서 판정 대기로 뺀 쌍 수). 다른 자리에서는 넘기지 않는다. */
  pendingPairs?: number;
}

/** 판정기가 꺼져 있으면 알림을, 켜져 있으면 null 을 돌려준다. 대기 기억 수는 지금 DB 에서 센다. */
export function describeConflictJudgeOff(db: Database, args: DescribeConflictJudgeOffArgs): ConflictJudgeOffNotice | null {
  if (args.state.enabled) return null;
  const { cause, reason } = args.state;
  const pendingMemories = countConflictScanPendingSync(db, { aiRecordsDecompose: args.aiRecordsDecompose });
  const base: Omit<ConflictJudgeOffNotice, "message" | "pendingPairs"> = {
    code: CONFLICT_JUDGE_OFF_CODE, cause,
    ...(cause === "setting_off" ? { settingKey: CONFLICT_JUDGE_SETTING_KEY } : {}),
    reason, pendingMemories,
  };
  if (args.scope === "duplicateMerge") {
    if (args.pendingPairs === undefined) {
      throw new Error("describeConflictJudgeOff: duplicateMerge 알림에는 판정 대기로 뺀 쌍 수(pendingPairs)가 필요합니다");
    }
    return {
      ...base, pendingPairs: args.pendingPairs,
      message: CONFLICT_JUDGE_OFF_MESSAGES.duplicateMerge(cause, reason, pendingMemories, args.pendingPairs),
    };
  }
  if (args.pendingPairs !== undefined) {
    throw new Error(`describeConflictJudgeOff: ${args.scope} 알림은 쌍 수(pendingPairs)를 받지 않습니다`);
  }
  return { ...base, message: CONFLICT_JUDGE_OFF_MESSAGES[args.scope](cause, reason, pendingMemories) };
}
