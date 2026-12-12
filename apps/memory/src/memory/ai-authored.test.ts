/**
 * ai-authored.test.ts — AI 가 쓴 기록 판정(2026-12-08 단계 B 설계 2.4·2.6).
 */

import { describe, expect, test } from "bun:test";
import { AI_AUTHORED_PLATFORM, isAiAuthoredInput } from "./ai-authored.ts";

describe("isAiAuthoredInput", () => {
  test("MCP 저장은 AI 기록이다", () => {
    expect(isAiAuthoredInput({ platform: "mcp", tags: [] })).toBe(true);
    expect(AI_AUTHORED_PLATFORM).toBe("mcp");
  });

  test("#AI기록 태그가 있으면 플랫폼과 상관없이 AI 기록이다", () => {
    expect(isAiAuthoredInput({ platform: "", tags: ["#AI기록"] })).toBe(true);
    expect(isAiAuthoredInput({ platform: undefined, tags: ["ai기록"] })).toBe(true);
  });

  test("다른 플랫폼과 다른 태그는 AI 기록이 아니다", () => {
    expect(isAiAuthoredInput({ platform: "pet", tags: ["회의"] })).toBe(false);
  });
});
