import { describe, expect, test } from "bun:test";
import { RETIRED_SETTING_KEYS, dropRetiredSettingKeys } from "./migrate-retired-keys";

describe("dropRetiredSettingKeys", () => {
  test("두 자리의 옛 키를 지우고 경고를 남긴다", () => {
    const migrated: Record<string, unknown> = {
      valueDecay: { importanceDecay: 0.7, recencyHalfLifeDays: 30 },
      search: { importanceDecay: 0.5 },
    };
    const warnings: string[] = [];
    dropRetiredSettingKeys(migrated, warnings);
    expect(migrated).toEqual({
      valueDecay: { recencyHalfLifeDays: 30 },
      search: {},
    });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("valueDecay.importanceDecay=0.7");
    expect(warnings[1]).toContain("search.importanceDecay=0.5");
  });

  test("키가 없으면 아무 것도 하지 않는다", () => {
    const migrated: Record<string, unknown> = {
      valueDecay: { recencyHalfLifeDays: 30 },
      search: { mentionBoost: 0.05 },
      llm: "not-an-object",
    };
    const before = JSON.stringify(migrated);
    const warnings: string[] = [];
    dropRetiredSettingKeys(migrated, warnings);
    expect(warnings).toEqual([]);
    expect(JSON.stringify(migrated)).toBe(before);
  });

  test("묶음 자체가 없거나 객체가 아니어도 멈추지 않고, 두 번 불러도 결과가 같다", () => {
    const migrated: Record<string, unknown> = { valueDecay: null, search: [1] };
    const warnings: string[] = [];
    dropRetiredSettingKeys(migrated, warnings);
    dropRetiredSettingKeys(migrated, warnings);
    expect(warnings).toEqual([]);
    expect(RETIRED_SETTING_KEYS.map((entry) => `${entry.group}.${entry.key}`)).toEqual([
      "valueDecay.importanceDecay",
      "search.importanceDecay",
    ]);
  });
});
