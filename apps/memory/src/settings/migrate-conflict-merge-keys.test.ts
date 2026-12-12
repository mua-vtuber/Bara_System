import { describe, expect, test } from "bun:test";
import { migrateLegacyKeys } from "./migrate-legacy-keys";
import { migrateConflictMergeAllocation } from "./migrate-conflict-merge-keys";
import { CLEANUP_STAGE_ALLOCATION_SHARE, MEMORY_DEFAULTS } from "./memory-defaults";
import { deepMergeWithDefaults } from "./memory-settings-merge";
import { validateStageAllocation, type StageAllocation } from "../memory/cleanup-deep-pass/cycle-budget.ts";

const KEEP = 1 - 2 * CLEANUP_STAGE_ALLOCATION_SHARE;

function allocationOf(migrated: Record<string, unknown>): Record<string, number> {
  const deep = migrated.cleanupDeepPass as Record<string, unknown>;
  const budget = deep.budget as Record<string, unknown>;
  return budget.stageAllocation as Record<string, number>;
}

function fileWith(alloc: Record<string, unknown>): Record<string, unknown> {
  return { cleanupDeepPass: { budget: { stageAllocation: alloc } } };
}

describe("충돌 정리·중복 합치기 배분 — 기본값과 이관(2026-12-08 단계 F 설계 6.3, 6.5)", () => {
  test("기본 배분은 일곱 칸 각 1/7 이고 합 검사(ALLOCATION_SUM_EPSILON)를 통과한다", () => {
    const alloc = MEMORY_DEFAULTS.cleanupDeepPass.budget.stageAllocation;
    expect(Object.keys(alloc)).toHaveLength(7);
    for (const ratio of Object.values(alloc)) expect(ratio).toBe(CLEANUP_STAGE_ALLOCATION_SHARE);
    expect(validateStageAllocation(alloc)).toEqual({ ok: true });
  });

  test("사용자 배분 0.4/0.15/0.15/0.15/0.15 는 5/7 배 + 두 칸 1/7 로 이관되고 비율·합이 지켜진다", () => {
    const warnings: string[] = [];
    const file = fileWith({ regexStrengthen: 0.4, summary: 0.15, personLink: 0.15, lensDraft: 0.15, entityRegister: 0.15 });
    migrateConflictMergeAllocation(file, warnings);
    const alloc = allocationOf(file);
    expect(alloc.regexStrengthen).toBeCloseTo(0.4 * KEEP, 12);
    for (const key of ["summary", "personLink", "lensDraft", "entityRegister"]) expect(alloc[key]).toBeCloseTo(0.15 * KEEP, 12);
    expect(alloc.conflictResolve).toBe(CLEANUP_STAGE_ALLOCATION_SHARE);
    expect(alloc.duplicateMerge).toBe(CLEANUP_STAGE_ALLOCATION_SHARE);
    expect(alloc.regexStrengthen! / alloc.summary!).toBeCloseTo(0.4 / 0.15, 10);
    expect(validateStageAllocation(alloc as unknown as StageAllocation)).toEqual({ ok: true });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("conflictResolve·duplicateMerge");
  });

  test("두 번 이관해도 같다(이미 새 칸이 있으면 손대지 않는다)", () => {
    const once = migrateLegacyKeys(fileWith({ regexStrengthen: 0.4, summary: 0.15, personLink: 0.15, lensDraft: 0.15, entityRegister: 0.15 }));
    const twice = migrateLegacyKeys(structuredClone(once.migrated));
    expect(allocationOf(twice.migrated)).toEqual(allocationOf(once.migrated));
    expect(twice.warnings.some((w) => w.includes("conflictResolve·duplicateMerge"))).toBe(false);
  });

  test("새 칸 하나만 있어도 사용자 값으로 보고 손대지 않는다", () => {
    const file = fileWith({ regexStrengthen: 0.2, summary: 0.2, personLink: 0.2, lensDraft: 0.2, entityRegister: 0.1, conflictResolve: 0.1 });
    const before = structuredClone(allocationOf(file));
    migrateConflictMergeAllocation(file, []);
    expect(allocationOf(file)).toEqual(before);
  });

  test("네 칸 옛 파일은 항목 등록 이관 뒤 이 이관이 이어져 합 1.0 이 된다(호출 순서)", () => {
    const { migrated } = migrateLegacyKeys(fileWith({ regexStrengthen: 0.25, summary: 0.25, personLink: 0.25, lensDraft: 0.25 }));
    const merged = deepMergeWithDefaults(migrated as never);
    expect(validateStageAllocation(merged.cleanupDeepPass.budget.stageAllocation)).toEqual({ ok: true });
    expect(merged.cleanupDeepPass.budget.stageAllocation.lensDraft).toBeCloseTo(0.2 * KEEP, 12);
  });

  test("배분 칸이 없는 파일은 그대로 두고 기본 병합이 일곱 칸을 채운다", () => {
    const { migrated } = migrateLegacyKeys({ cleanupDeepPass: { budget: { maxCallsPerCycle: 10 } } });
    const budget = (migrated.cleanupDeepPass as Record<string, unknown>).budget as Record<string, unknown>;
    expect("stageAllocation" in budget).toBe(false);
    const merged = deepMergeWithDefaults(migrated as never);
    expect(merged.cleanupDeepPass.budget.stageAllocation).toEqual(MEMORY_DEFAULTS.cleanupDeepPass.budget.stageAllocation);
  });

  test("숫자가 아닌 값은 그 칸 이름을 말하며 멈추고, 어느 칸도 고치지 않는다", () => {
    const file = fileWith({ regexStrengthen: 0.2, summary: 0.2, personLink: 0.2, lensDraft: 0.2, entityRegister: "x" });
    expect(() => migrateConflictMergeAllocation(file, [])).toThrow("cleanupDeepPass.budget.stageAllocation.entityRegister");
    expect(allocationOf(file).regexStrengthen).toBe(0.2);
    expect("conflictResolve" in allocationOf(file)).toBe(false);
  });
});
