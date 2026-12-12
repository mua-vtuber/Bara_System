/**
 * 설정 backup.minKeepCount(단계 G 설계 3.2·Q1) — 기본값 3, 정수 1~30, 이미 저장된 설정 파일에 칸이 없으면
 * 기본값이 채워진다(backup 그룹은 평평한 그룹이라 deepMergeWithDefaults 의 그룹 단위 병합이 칸을 채운다).
 */
import { describe, expect, test } from "bun:test";
import { MEMORY_DEFAULTS, MEMORY_SCHEMA } from "./memory-schema";
import { deepMergeWithDefaults } from "./memory-settings-merge";
import { validateMemorySettings, type MemorySettings } from "./memory-settings";

function withMinKeep(value: unknown): unknown {
  const base = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  return { ...base, backup: { ...base.backup, minKeepCount: value } };
}

describe("backup.minKeepCount", () => {
  test("기본 3, 스키마는 정수 1~30", () => {
    expect(MEMORY_DEFAULTS.backup.minKeepCount).toBe(3);
    const field = MEMORY_SCHEMA.properties.backup.properties.minKeepCount;
    expect(field.type).toBe("integer");
    expect(field.default).toBe(3);
    expect(field.minimum).toBe(1);
    expect(field.maximum).toBe(30);
  });

  test("0·31·1.5 는 거부, 1·3·30 은 통과", () => {
    for (const bad of [0, 31, 1.5]) {
      const result = validateMemorySettings(withMinKeep(bad));
      expect(result.ok, `minKeepCount=${bad}`).toBe(false);
      expect(result.errors.some((e) => e.includes("backup.minKeepCount")), `minKeepCount=${bad}`).toBe(true);
    }
    for (const good of [1, 3, 30]) {
      expect(validateMemorySettings(withMinKeep(good)).ok, `minKeepCount=${good}`).toBe(true);
    }
  });

  test("이미 저장된 설정 파일에 칸이 없으면 기본값 3 이 채워지고, 저장된 다른 칸은 그대로", () => {
    const saved = { backup: { enabled: false, cronTime: "05:30", retentionDays: 14, dir: "elsewhere/backups" } };
    const merged = deepMergeWithDefaults(saved as unknown as Partial<MemorySettings>);
    expect(merged.backup).toEqual({
      enabled: false,
      cronTime: "05:30",
      retentionDays: 14,
      minKeepCount: 3,
      dir: "elsewhere/backups",
    });
  });
});
