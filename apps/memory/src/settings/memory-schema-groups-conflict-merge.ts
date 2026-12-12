/**
 * memory-schema-groups-conflict-merge.ts — 충돌 정리·중복 합치기 단계의 설정 스키마 조각(2026-12-08 단계 F 설계 5.2, 판정 R61).
 *
 * memory-schema-groups-pipeline.ts 가 이미 800줄을 넘어 새 블록은 이 파일에 두고 그쪽 cleanupDeepPass 그룹은 끼우기만 한다
 * (항목·일정 자동 등록 memory-schema-groups-entity-register.ts 와 같은 방식). 기본값은 memory-defaults.ts 한 곳에서 가져온다.
 * 사용자에게 보이는 제목·설명은 이 스키마가 단일 출처다.
 *
 * 두 단계는 required 에 넣지 않는다 — 이 칸이 없는 옛 설정 파일도 기본 병합(deepMergeWithDefaults)으로 켜진 채 읽힌다
 * (personLink·reliability 선례).
 */
import { MEMORY_DEFAULTS } from "./memory-defaults.ts";

const CONFLICT_RESOLVE_DEFAULTS = MEMORY_DEFAULTS.cleanupDeepPass.conflictResolve;
const DUPLICATE_MERGE_DEFAULTS = MEMORY_DEFAULTS.cleanupDeepPass.duplicateMerge;

export const conflictMergeStageProperties = {
  conflictResolve: {
    type: "object",
    title: "충돌 정리 단계 손잡이",
    description:
      "서로 어긋난다고 표시된(열린 충돌) 두 기억을 정리 AI 가 보고 '충돌 아님·둘 다 유지·어느 쪽이 새것'을 판정해 정리 제안으로 넣는다. 켜도 기억은 바뀌지 않는다 — 적용은 대시보드에서 사람이 승인할 때뿐이다.",
    properties: {
      enabled: {
        type: "boolean",
        title: "충돌 정리 단계 가동",
        description:
          "켜면 정리 AI(펫·외부 AI·서버 정리 회차)가 열린 충돌 쌍을 후보로 받아 제안을 넣을 수 있다. 끄면 후보 조회가 '꺼져 있음'으로 답한다.",
        default: CONFLICT_RESOLVE_DEFAULTS.enabled,
      },
      batchSize: {
        type: "integer",
        title: "한 번에 보낼 쌍 수",
        description: "서버 정리 회차가 한 호출에 함께 보내는 충돌 쌍 수.",
        default: CONFLICT_RESOLVE_DEFAULTS.batchSize,
        minimum: 1,
      },
    },
    required: ["enabled", "batchSize"] as const,
  },
  duplicateMerge: {
    type: "object",
    title: "중복 합치기 단계 손잡이",
    description:
      "같은 프로젝트 안에서 거의 같은 내용을 두 번 적은 원본 쌍을 찾아, 정리 AI 가 같은 내용인지 판정해 정리 제안으로 넣는다. 켜도 기억은 바뀌지 않는다 — 적용은 대시보드에서 사람이 승인할 때뿐이다. 청크로 나뉜 긴 글은 저장 벡터가 앞부분만 보므로 이 단계가 다루지 않는다.",
    properties: {
      enabled: {
        type: "boolean",
        title: "중복 합치기 단계 가동",
        description:
          "켜면 정리 AI(펫·외부 AI·서버 정리 회차)가 거의 같은 원본 쌍을 후보로 받아 제안을 넣을 수 있다. 끄면 후보 조회가 '꺼져 있음'으로 답한다.",
        default: DUPLICATE_MERGE_DEFAULTS.enabled,
      },
      batchSize: {
        type: "integer",
        title: "한 번에 보낼 쌍 수",
        description: "서버 정리 회차가 한 호출에 함께 보내는 원본 쌍 수.",
        default: DUPLICATE_MERGE_DEFAULTS.batchSize,
        minimum: 1,
      },
    },
    required: ["enabled", "batchSize"] as const,
  },
} as const;

/** 두 단계의 예산 배분 칸(설계 6.3) — 기본값은 memory-defaults.ts 의 일곱 단계 균등 몫을 가져다 쓴다. */
const ALLOCATION_DEFAULTS = MEMORY_DEFAULTS.cleanupDeepPass.budget.stageAllocation;

export const conflictMergeAllocationProperties = {
  conflictResolve: {
    type: "number",
    title: "충돌 정리 배분",
    description: "서버 정리 회차의 충돌 정리 단계 예산 비율. 기본 1/7(일곱 단계 균등).",
    default: ALLOCATION_DEFAULTS.conflictResolve,
    minimum: 0,
    maximum: 1,
  },
  duplicateMerge: {
    type: "number",
    title: "중복 합치기 배분",
    description: "서버 정리 회차의 중복 합치기 단계 예산 비율. 기본 1/7(일곱 단계 균등).",
    default: ALLOCATION_DEFAULTS.duplicateMerge,
    minimum: 0,
    maximum: 1,
  },
} as const;
