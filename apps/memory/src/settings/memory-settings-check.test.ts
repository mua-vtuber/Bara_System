/**
 * checkLoadedSettings — 부팅(getMemorySettings)과 복원 검사(parseBackupSettings)가 같은 검사를 쓰는지(단계 G 설계 8.2·8.5).
 * 실제 설정 파일(임시 폴더)과 자료 fixture 만 쓴다.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKUP_SETTINGS_SOURCE, parseBackupSettings, RestoreError, sanitizeDownloadSettings } from "../backup/restore-validation.ts";
import { CLEANUP_STAGE_ALLOCATION_SHARE, MEMORY_DEFAULTS } from "./memory-defaults.ts";
import { checkLoadedSettings } from "./memory-settings-check.ts";
import { getMemorySettings } from "./memory-settings.ts";

const dirs: string[] = [];
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bara-settings-check-"));
  dirs.push(dir);
  return dir;
}

/**
 * 단계 B~F 앞의 옛 설정: 새 칸(extractor.aiRecords.decompose, search.conflictMode, search.resultFloor,
 * cleanupDeepPass.conflictResolve·duplicateMerge)이 없고, 퇴역 키 valueDecay.importanceDecay 가 남아 있으며,
 * 배분은 두 단계가 합류하기 전의 다섯 칸이다.
 */
function oldSettings(): Record<string, unknown> {
  return {
    time: { zone: "Asia/Seoul" },
    valueDecay: { importanceDecay: 0.5 },
    cleanupDeepPass: {
      budget: { stageAllocation: { regexStrengthen: 0.2, summary: 0.2, personLink: 0.2, lensDraft: 0.2, entityRegister: 0.2 } },
    },
  };
}

/** 합이 1 이 아닌 일곱 칸 배분(두 새 칸이 이미 있어 옮기기가 손대지 않는다). */
function badAllocationSettings(): Record<string, unknown> {
  return {
    cleanupDeepPass: {
      budget: {
        stageAllocation: {
          regexStrengthen: 0.2, summary: 0.2, personLink: 0.2, lensDraft: 0.2, entityRegister: 0.2,
          conflictResolve: 0.2, duplicateMerge: 0.2,
        },
      },
    },
  };
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("checkLoadedSettings", () => {
  test("옛 설정(새 칸 없음 + 퇴역 키 + 다섯 칸 배분)은 옮긴 뒤 통과하고, 입력 객체는 바꾸지 않는다", () => {
    const raw = oldSettings();
    const before = structuredClone(raw);
    const { merged, warnings } = checkLoadedSettings(raw, "fixture");
    expect(raw).toEqual(before);
    expect(merged.extractor.aiRecords.decompose).toBe(MEMORY_DEFAULTS.extractor.aiRecords.decompose);
    expect(merged.search.conflictMode).toBe(MEMORY_DEFAULTS.search.conflictMode);
    expect(merged.search.resultFloor.rerankerAbsolute).toBe(MEMORY_DEFAULTS.search.resultFloor.rerankerAbsolute);
    expect(merged.cleanupDeepPass.conflictResolve).toEqual(MEMORY_DEFAULTS.cleanupDeepPass.conflictResolve);
    expect(merged.cleanupDeepPass.duplicateMerge).toEqual(MEMORY_DEFAULTS.cleanupDeepPass.duplicateMerge);
    expect("importanceDecay" in (merged.valueDecay as unknown as Record<string, unknown>)).toBe(false);
    const allocation = merged.cleanupDeepPass.budget.stageAllocation as unknown as Record<string, number>;
    expect(allocation.conflictResolve).toBe(CLEANUP_STAGE_ALLOCATION_SHARE);
    expect(allocation.duplicateMerge).toBe(CLEANUP_STAGE_ALLOCATION_SHARE);
    expect(Object.values(allocation).reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 10);
    expect(warnings.some((warning) => warning.includes("importanceDecay"))).toBe(true);
  });

  test("배분 합이 1 이 아니면 부팅과 같은 문장으로 멈춘다", () => {
    expect(() => checkLoadedSettings(badAllocationSettings(), "fixture")).toThrow("memory-settings 검증 실패: fixture — stageAllocation 합이 1.0 이 아님");
  });

  test("모르는 충돌 처리 방식은 칸 이름과 받은 값을 적고 멈춘다", () => {
    expect(() => checkLoadedSettings({ search: { conflictMode: "guess" } }, "fixture")).toThrow(/memory-settings 검증 실패: fixture — search\.conflictMode: .*"guess"/);
  });

  test("알 수 없는 시간대는 칸 이름과 받은 값을 적고 멈춘다(부팅의 setTimeZone 과 같은 판정)", () => {
    expect(() => checkLoadedSettings({ time: { zone: "Mars/Olympus_Mons" } }, "fixture")).toThrow(
      /memory-settings 검증 실패: fixture — time\.zone: 알 수 없는 시간대 "Mars\/Olympus_Mons"/,
    );
    expect(checkLoadedSettings({ time: { zone: "America/New_York" } }, "fixture").merged.time.zone).toBe("America/New_York");
  });
});

describe("부팅과 복원이 같은 검사를 쓴다", () => {
  test("배분 합이 1 이 아닌 옛 설정 → 복원 거절, 사유는 부팅 오류와 같은 문장", () => {
    const dir = tempDir();
    const settingsPath = join(dir, "memory-settings.json");
    writeFileSync(settingsPath, JSON.stringify(badAllocationSettings()));
    let bootMessage = "";
    try { getMemorySettings(settingsPath, join(dir, "secrets.json")); } catch (error) { bootMessage = (error as Error).message; }
    expect(bootMessage.startsWith(`memory-settings 검증 실패: ${settingsPath} — `)).toBe(true);
    const reason = bootMessage.slice(`memory-settings 검증 실패: ${settingsPath} — `.length);
    expect(() => parseBackupSettings(encode(badAllocationSettings()))).toThrow(RestoreError);
    expect(() => parseBackupSettings(encode(badAllocationSettings()))).toThrow(
      `복원 거부 — memory-settings 검증 실패: ${BACKUP_SETTINGS_SOURCE} — ${reason}`,
    );
  });

  test("시간대가 잘못된 사본은 복원 검사에서 거절되고, 사유는 부팅 오류와 같은 문장(복원 통과면 부팅도 통과)", () => {
    const badZone = { time: { zone: "Mars/Olympus_Mons" } };
    const dir = tempDir();
    const settingsPath = join(dir, "memory-settings.json");
    writeFileSync(settingsPath, JSON.stringify(badZone));
    let bootMessage = "";
    try { getMemorySettings(settingsPath, join(dir, "secrets.json")); } catch (error) { bootMessage = (error as Error).message; }
    expect(bootMessage.startsWith(`memory-settings 검증 실패: ${settingsPath} — `)).toBe(true);
    const reason = bootMessage.slice(`memory-settings 검증 실패: ${settingsPath} — `.length);
    expect(reason).toContain("Mars/Olympus_Mons");
    expect(() => parseBackupSettings(encode(badZone))).toThrow(
      `복원 거부 — memory-settings 검증 실패: ${BACKUP_SETTINGS_SOURCE} — ${reason}`,
    );
  });

  test("옛 설정은 복원 검사를 통과하고, 옮기기 전 원본을 그대로 돌려준다(다운로드 바이트도 그대로)", () => {
    const raw = oldSettings();
    expect(parseBackupSettings(encode(raw))).toEqual(raw);
    expect(JSON.parse(new TextDecoder().decode(sanitizeDownloadSettings(encode(raw))))).toEqual(raw);
    const dir = tempDir();
    const settingsPath = join(dir, "memory-settings.json");
    writeFileSync(settingsPath, JSON.stringify(raw));
    expect(getMemorySettings(settingsPath, join(dir, "secrets.json")).cleanupDeepPass.conflictResolve)
      .toEqual(MEMORY_DEFAULTS.cleanupDeepPass.conflictResolve);
  });

  test("부팅 검사에 걸리면 설정 안 옛 비밀 값을 비밀 파일로 옮기지 않고 멈춘다(검사가 부수 효과보다 먼저)", () => {
    const dir = tempDir();
    const settingsPath = join(dir, "memory-settings.json");
    const secretsPath = join(dir, "secrets.json");
    const bad = badAllocationSettings();
    bad.llm = { extractor: { anthropicApiKey: "fixture-inline-key" } };
    writeFileSync(settingsPath, JSON.stringify(bad));
    expect(() => getMemorySettings(settingsPath, secretsPath)).toThrow("memory-settings 검증 실패");
    expect(existsSync(secretsPath)).toBe(false);
  });
});
