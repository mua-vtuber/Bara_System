/**
 * cleanup-external/external-candidate.ts — 정리 외부 표면의 후보 회신 형.
 *
 * candidates.ts 와 conflict-merge-candidates.ts 가 같이 쓴다. 둘이 서로를 가져오던 고리(2026-12-08 단계 F)를
 * 끊으려고 이곳으로 옮겼다. 이 파일은 stage-map.ts 의 형 하나만 가져오고, stage-map.ts 는 이 파일을 가져오지 않는다.
 */

import type { ConflictJudgeOffNotice } from "../../memory/conflict-judge-off.ts";
import type { ExternalCandidateStage } from "./stage-map.ts";

/** 한 외부 후보 — 원장 키 3열쇠 + content(검출 함수 산출 그대로). */
export interface ExternalCandidate {
  targetKey: string;
  inputFingerprint: string;
  stageVersion: number;
  content: Record<string, unknown>;
}

/** 외부 후보 목록 회신 — personLink 는 shared { people }, entityRegister·regexStrengthen 은 shared { instruction } 를 동봉한다. */
export interface ExternalCandidateList {
  stage: ExternalCandidateStage;
  stageVersion: number;
  count: number;
  candidates: ExternalCandidate[];
  /** personLink — 사람 명단 { people }, entityRegister·regexStrengthen — 지시문 { instruction }(후보마다 반복하지 않고 한 번 동봉). */
  shared?: Record<string, unknown>;
  /**
   * conflictResolve·duplicateMerge 만 — 판정 AI(충돌 판정기)가 꺼져 후보를 만들지 못한다는 알림(사유·꺼진 설정 키·대기 건수,
   * R110). 판정기가 켜져 있으면 칸이 없다.
   */
  conflictJudgeOff?: ConflictJudgeOffNotice;
}
