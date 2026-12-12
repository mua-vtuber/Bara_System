/**
 * migrate-conflict-merge-keys.ts — 충돌 정리·중복 합치기 단계 합류 때의 기존 배분 이관(2026-12-08 단계 F 설계 6.3, 판정 R61).
 *
 * stageAllocation 은 단계별 비율이고 합이 1.0 이어야 한다(validateStageAllocation). 저장된 파일에는 다섯 칸만 있어
 * 기본값 병합이 두 새 칸(각 1/7)을 더하면 합이 1 + 2/7 이 되어 로드가 멈춘다. 그래서 병합 전에 기존 다섯 비율에
 * 5/7 을 곱하고 두 새 칸에 1/7 씩 넣는다 — 2026-10-10 항목·일정 자동 등록 합류 때와 같은 방식(사용자 비율의 상대
 * 크기를 지키고 합 1.0 유지, migrate-entity-register-keys.ts 선례).
 *
 * 순서: migrateEntityRegisterAllocation(네 칸 → 다섯 칸) 뒤에 부른다. 네 칸 옛 파일이 먼저 다섯 칸이 된 뒤에
 * 다섯 칸 × 5/7 이 되어야 합이 1 이 된다. 몫은 memory-defaults.ts 의 CLEANUP_STAGE_ALLOCATION_SHARE 하나에서 읽는다.
 */

import { CLEANUP_STAGE_ALLOCATION_SHARE } from "./memory-defaults.ts";

/** 이 이관이 비율을 줄이는 기존 다섯 단계. */
const PREVIOUS_STAGE_KEYS = ["regexStrengthen", "summary", "personLink", "lensDraft", "entityRegister"] as const;
/** 이 이관이 더하는 두 단계. 둘 중 하나라도 이미 있으면 사용자 값으로 보고 손대지 않는다. */
const NEW_STAGE_KEYS = ["conflictResolve", "duplicateMerge"] as const;

function objectAt(parent: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = parent[key];
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function migrateConflictMergeAllocation(
  migrated: Record<string, unknown>,
  warnings: string[],
): void {
  const deep = objectAt(migrated, "cleanupDeepPass");
  const budget = deep ? objectAt(deep, "budget") : null;
  const alloc = budget ? objectAt(budget, "stageAllocation") : null;
  if (!alloc || NEW_STAGE_KEYS.some((key) => key in alloc)) return;
  const keep = 1 - NEW_STAGE_KEYS.length * CLEANUP_STAGE_ALLOCATION_SHARE;
  // 숫자가 아닌 값은 고치기 전에 먼저 찾아 멈춘다 — 일부 칸만 줄인 채로 남기지 않는다.
  for (const key of PREVIOUS_STAGE_KEYS) {
    if (!(key in alloc)) continue;
    const ratio = alloc[key];
    if (typeof ratio !== "number" || Number.isNaN(ratio)) {
      throw new Error(
        `cleanupDeepPass.budget.stageAllocation.${key} 는 숫자여야 함(받은 값: ${String(ratio)}) — 충돌 정리·중복 합치기 배분 이관을 멈춘다`,
      );
    }
  }
  for (const key of PREVIOUS_STAGE_KEYS) {
    if (key in alloc) alloc[key] = (alloc[key] as number) * keep;
  }
  for (const key of NEW_STAGE_KEYS) alloc[key] = CLEANUP_STAGE_ALLOCATION_SHARE;
  warnings.push(
    "충돌 정리·중복 합치기(2026-12-08) — stageAllocation 다섯 비율에 5/7 을 곱하고 conflictResolve·duplicateMerge 에 1/7 씩 넣었다(상대 비율 보존, 합 1.0).",
  );
}
