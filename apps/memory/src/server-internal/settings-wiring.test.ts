/**
 * settings-wiring.test.ts — 설정 조회 배선(getSettings) 판정(Bx1). 순수 시험.
 */
import { describe, expect, test } from "bun:test";
import { MEMORY_DEFAULTS } from "../settings/memory-schema.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { AI_RECORDS_DECOMPOSE_SETTING, requireLiveSettings, SettingsWiringMissingError } from "./settings-wiring.ts";

describe("requireLiveSettings", () => {
  test("배선이 없으면 설정 이름을 밝힌 SettingsWiringMissingError 를 던진다", () => {
    let caught: unknown;
    try {
      requireLiveSettings(undefined, AI_RECORDS_DECOMPOSE_SETTING);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SettingsWiringMissingError);
    const error = caught as SettingsWiringMissingError;
    expect(error.settingKey).toBe(AI_RECORDS_DECOMPOSE_SETTING);
    expect(error.message).toContain("extractor.aiRecords.decompose");
    expect(error.message).toContain("getSettings");
  });

  test("배선이 있으면 그 함수가 돌려준 객체를 그대로 돌려준다", () => {
    const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
    expect(requireLiveSettings(() => settings, AI_RECORDS_DECOMPOSE_SETTING)).toBe(settings);
  });
});
