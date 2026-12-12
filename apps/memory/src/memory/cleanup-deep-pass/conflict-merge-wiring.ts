/**
 * conflict-merge-wiring.ts — 부팅 때 설정에서 충돌 정리·중복 합치기 회차 단계 구성을 만든다(2026-12-08 단계 F 설계 6.2, 판정 R98).
 *
 * index.ts(800줄 상한 초과)에 새 논리를 쌓지 않으려고 여기로 모은다(entity-register/boot-wiring.ts 와 같은 방식).
 * 켜짐 여부는 깊은 패스 게이트 입력(buildCleanupGateInput)이 단일 출처이고, 제안 넣기 묶음(ConflictMergeCycleSink)은
 * server-internal 이 만들어 index.ts 가 넘긴다 — 이 층은 server-internal 을 가져오지 못한다.
 */
import type { MemorySettings } from "../../settings/memory-settings-types.ts";
import type { CleanupDeepPassGateInput } from "./scheduler-gate.ts";
import type { ConflictMergeCycleSink, ConflictMergeStageConfig } from "./conflict-merge-cycle.ts";

/** RunCycleDeps 중 두 단계가 읽는 칸 묶음. */
export interface ConflictMergeRunCycleDeps {
  conflictResolveStage: ConflictMergeStageConfig;
  duplicateMergeStage: ConflictMergeStageConfig;
  conflictMergeSink: ConflictMergeCycleSink;
  conflictResolveStageOn: boolean;
  duplicateMergeStageOn: boolean;
}

export function conflictMergeRunCycleDeps(
  settings: MemorySettings,
  gate: CleanupDeepPassGateInput,
  sink: ConflictMergeCycleSink,
): ConflictMergeRunCycleDeps {
  const deep = settings.cleanupDeepPass;
  return {
    conflictResolveStage: { batchSize: deep.conflictResolve.batchSize },
    duplicateMergeStage: { batchSize: deep.duplicateMerge.batchSize },
    conflictMergeSink: sink,
    conflictResolveStageOn: gate.conflictResolveStageOn,
    duplicateMergeStageOn: gate.duplicateMergeStageOn,
  };
}

/** 시작 로그 두 줄(다른 단계와 같은 "가동/off + 사유" 양식). */
export function conflictMergeStageLogLines(settings: MemorySettings, gate: CleanupDeepPassGateInput): string[] {
  const deep = settings.cleanupDeepPass;
  return [
    `cleanup deep-pass 충돌 정리 단계: ${gate.conflictResolveStageOn ? `가동 (batch=${deep.conflictResolve.batchSize}, 제안만 — 적용은 승인)` : "off (cleanupDeepPass.conflictResolve.enabled=false)"}`,
    `cleanup deep-pass 중복 합치기 단계: ${gate.duplicateMergeStageOn ? `가동 (batch=${deep.duplicateMerge.batchSize}, 제안만 — 적용은 승인)` : "off (cleanupDeepPass.duplicateMerge.enabled=false)"}`,
  ];
}
