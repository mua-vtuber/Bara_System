/**
 * memory-schema-groups-ai-records.test.ts — 설정 extractor.aiRecords.decompose(2026-12-08 단계 B 설계 2.4).
 *
 * 스키마 칸·기본값과, 이 칸이 없던 옛 설정 파일·부분 저장이 기본값 병합으로 맞게 읽히는지 본다.
 * 설정 파일은 케이스마다 임시 폴더에 쓰고 지운다.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSettingsAt, putSettingsAt } from "../test-utils/settings-files.ts";
import { MEMORY_DEFAULTS, MEMORY_SCHEMA } from "./memory-schema.ts";
import { AI_RECORDS_REQUIRED, aiRecordsProperties } from "./memory-schema-groups-ai-records.ts";

let dir: string;

beforeEach(() => {
  mkdirSync(tmpdir(), { recursive: true });
  dir = mkdtempSync(join(tmpdir(), "bara-ai-records-settings-"));
});

afterEach(() => {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("extractor.aiRecords 스키마", () => {
  test("extractorGroup 에 aiRecords 가 끼워져 있고 필수 칸이다", () => {
    const extractor = MEMORY_SCHEMA.properties.extractor;
    expect(extractor.properties.aiRecords).toBe(aiRecordsProperties.aiRecords);
    expect([...extractor.required]).toContain("aiRecords");
    expect([...AI_RECORDS_REQUIRED]).toEqual(["decompose"]);
  });

  test("decompose 는 boolean, 기본 false, 화면 제목은 설계 문구 그대로", () => {
    const field = aiRecordsProperties.aiRecords.properties.decompose;
    expect(field.type).toBe("boolean");
    expect(field.default).toBe(false);
    expect(field.title).toBe("AI 기록도 조각내기");
    expect(MEMORY_DEFAULTS.extractor.aiRecords.decompose).toBe(false);
  });
});

describe("extractor.aiRecords 읽기·저장 병합", () => {
  test("aiRecords 가 없는 옛 설정 파일은 기본값 false 로 읽힌다", () => {
    const path = join(dir, "settings.json");
    writeFileSync(path, JSON.stringify({ extractor: { regex: { enabled: false } } }), "utf-8");
    const settings = getSettingsAt(path);
    expect(settings.extractor.aiRecords.decompose).toBe(false);
    expect(settings.extractor.regex.enabled).toBe(false);
  });

  test("파일의 decompose true 는 그대로 읽힌다", () => {
    const path = join(dir, "settings.json");
    writeFileSync(path, JSON.stringify({ extractor: { aiRecords: { decompose: true } } }), "utf-8");
    const settings = getSettingsAt(path);
    expect(settings.extractor.aiRecords.decompose).toBe(true);
    expect(settings.extractor.regex.enabled).toBe(true);
  });

  test("부분 저장으로 켜고 끄면 regex 칸은 보존된다", () => {
    const path = join(dir, "settings.json");
    putSettingsAt({ extractor: { regex: { langs: ["ko"] } } }, path);
    putSettingsAt({ extractor: { aiRecords: { decompose: true } } }, path);
    let settings = getSettingsAt(path);
    expect(settings.extractor.aiRecords.decompose).toBe(true);
    expect(settings.extractor.regex.langs).toEqual(["ko"]);
    putSettingsAt({ extractor: { aiRecords: { decompose: false } } }, path);
    settings = getSettingsAt(path);
    expect(settings.extractor.aiRecords.decompose).toBe(false);
    expect(settings.extractor.regex.langs).toEqual(["ko"]);
  });
});
