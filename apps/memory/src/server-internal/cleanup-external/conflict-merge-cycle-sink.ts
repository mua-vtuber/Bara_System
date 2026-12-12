/**
 * cleanup-external/conflict-merge-cycle-sink.ts — 서버 자체 정리 회차가 충돌 정리·중복 합치기 제안을 넣는 묶음
 * (2026-12-08 단계 F 설계 6.2, 판정 R98 방법 가).
 *
 * 회차 단계(memory/cleanup-deep-pass/conflict-merge-cycle.ts)는 server-internal 을 가져오지 못한다. 그래서 정리 AI 의 답
 * 하나를 제안으로 넣는 일을 외부 제출과 같은 함수(submitExternalProposal)로 여기서 묶어 부팅 배선이 RunCycleDeps 필수 칸
 * (conflictMergeSink)으로 넘긴다. 서버 칸 채우기·구조 검사·지금 상태 대조·"제안 + 원장 completed 한 트랜잭션" 규칙은
 * 외부 제출과 한 벌이다. 제안 종류 이름과 중복 합치기 하한(conflictBand.mergeSim)도 이 자리에서 넘긴다.
 */
import type { MemoryApiDeps } from "../types.ts";
import type { ConflictMergeCycleSink } from "../../memory/cleanup-deep-pass/conflict-merge-cycle.ts";
import { CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND } from "./conflict-merge-payload.ts";
import { submitExternalProposal } from "./proposals.ts";

const KINDS = { conflictResolve: CONFLICT_RESOLVE_KIND, duplicateMerge: MEMORY_MERGE_KIND } as const;

/** 서버 조립이 채운 deps 로 묶음을 만든다. 필요한 배선이 없으면 그 이름을 말하며 멈춘다(조용히 단계를 끄지 않는다). */
export function createConflictMergeCycleSink(deps: MemoryApiDeps): ConflictMergeCycleSink {
  const band = deps.conflictBand;
  if (band === undefined) {
    throw new Error("서버 정리 회차 충돌 정리·중복 합치기 배선 실패 — conflictBand 미주입(duplicateMerge 는 search.conflictSameMax 를 푼 mergeSim 을 쓴다)");
  }
  const getSettings = deps.getSettings;
  if (getSettings === undefined) {
    throw new Error("서버 정리 회차 충돌 정리·중복 합치기 배선 실패 — getSettings 미주입(extractor.aiRecords.decompose 를 읽는다)");
  }
  return {
    kinds: KINDS,
    mergeSim: band.mergeSim,
    aiRecordsDecompose: () => getSettings().extractor.aiRecords.decompose,
    // 대기열이 배선되지 않은 조립(시험·평가)은 판정기 상태를 알 수 없다 — null(운영 조립 server.ts 는 늘 배선한다).
    conflictJudge: () => (deps.conflictScan === undefined ? null : deps.conflictScan.judgeState()),
    submit: async ({ stage, candidate, answer }) => {
      const outcome = await submitExternalProposal(deps, {
        kind: KINDS[stage],
        payload: answer,
        candidate: { stage, ...candidate },
      });
      return outcome.ok
        ? { ok: true, proposalId: outcome.proposalId }
        : { ok: false, httpStatus: outcome.httpStatus, message: outcome.message };
    },
  };
}
