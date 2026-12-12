/**
 * conflict-merge-payload.test.ts — 충돌 정리·중복 합치기 종류 이름·payload 검사·승인 본문(2026-12-08 단계 F 설계 4.1·4.2).
 * 순수 함수에 지어낸 자료를 넣어 본다(가짜 객체 없음).
 */
import { describe, expect, test } from "bun:test";
import {
  CONFLICT_HUMAN_DECISIONS, CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND, pairKeyFor, parseConflictMergeApproveBody,
  validateConflictResolvePayload, validateMemoryMergePayload,
} from "./conflict-merge-payload.ts";
import { REASON_MAX_CHARS } from "./external-common.ts";
import { KNOWN_KINDS, validateProposalPayload } from "./proposals.ts";

const conflict = (over: Record<string, unknown> = {}) => ({
  pairKey: "3:9", leftId: 9, rightId: 3, decision: "left_newer", reason: "지어낸 이유",
  fingerprintGuard: { leftRevision: 1, rightRevision: 0 }, ...over,
});
const merge = (over: Record<string, unknown> = {}) => ({
  pairKey: "4:7", survivorId: 7, mergedId: 4, similarity: 0.91, reason: "지어낸 이유",
  fingerprintGuard: { survivorRevision: 0, mergedRevision: 2 }, ...over,
});

describe("종류 이름(설계 4.1)", () => {
  test("상수 값과 KNOWN_KINDS·validateProposalPayload 분기", () => {
    expect([CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND]).toEqual(["conflict_resolve", "memory_merge"]);
    expect(KNOWN_KINDS.has(CONFLICT_RESOLVE_KIND) && KNOWN_KINDS.has(MEMORY_MERGE_KIND)).toBe(true);
    expect(validateProposalPayload(CONFLICT_RESOLVE_KIND, conflict())).toEqual({ ok: true });
    expect(validateProposalPayload(MEMORY_MERGE_KIND, merge())).toEqual({ ok: true });
    expect(validateProposalPayload(MEMORY_MERGE_KIND, conflict()).ok).toBe(false);
  });

  test("pairKey 는 작은 id:큰 id", () => {
    expect(pairKeyFor(9, 3)).toBe("3:9");
    expect(pairKeyFor(3, 9)).toBe("3:9");
  });
});

describe("validateConflictResolvePayload", () => {
  test("AI 결정 넷은 통과, 철회·모르는 결정은 거부", () => {
    for (const decision of ["not_conflict", "left_newer", "right_newer", "keep_both"]) {
      expect(validateConflictResolvePayload(conflict({ decision }))).toEqual({ ok: true });
    }
    for (const decision of ["retract_left", "retract_right", "delete"]) expect(validateConflictResolvePayload(conflict({ decision })).ok).toBe(false);
  });

  test.each([
    ["같은 id", { rightId: 9, pairKey: "9:9" }],
    ["id 가 정수 아님", { leftId: 1.5 }],
    ["pairKey 어긋남", { pairKey: "9:3" }],
    ["빈 이유", { reason: "  " }],
    ["너무 긴 이유", { reason: "가".repeat(REASON_MAX_CHARS + 1) }],
    ["guard 없음", { fingerprintGuard: undefined }],
    ["음수 revision", { fingerprintGuard: { leftRevision: -1, rightRevision: 0 } }],
  ])("%s → 거부", (_label, over) => {
    expect(validateConflictResolvePayload(conflict(over)).ok).toBe(false);
  });

  test("이유는 REASON_MAX_CHARS 자까지", () => {
    expect(validateConflictResolvePayload(conflict({ reason: "가".repeat(REASON_MAX_CHARS) }))).toEqual({ ok: true });
  });
});

describe("validateMemoryMergePayload", () => {
  test.each([
    ["같은 id", { mergedId: 7, pairKey: "7:7" }],
    ["pairKey 어긋남", { pairKey: "7:4" }],
    ["similarity 없음", { similarity: undefined }],
    ["guard 칸 이름 다름", { fingerprintGuard: { leftRevision: 0, rightRevision: 0 } }],
  ])("%s → 거부", (_label, over) => {
    expect(validateMemoryMergePayload(merge(over)).ok).toBe(false);
  });
  test("정상 → 통과", () => expect(validateMemoryMergePayload(merge())).toEqual({ ok: true }));
});

describe("승인 본문(설계 4.2)", () => {
  test("충돌 정리는 decision 여섯 가지(철회 포함)만, 중복 합치기는 swapSurvivor 만", () => {
    for (const decision of CONFLICT_HUMAN_DECISIONS) {
      expect(parseConflictMergeApproveBody(CONFLICT_RESOLVE_KIND, { decision })).toEqual({ ok: true, decision });
    }
    expect(CONFLICT_HUMAN_DECISIONS).toHaveLength(6);
    expect(parseConflictMergeApproveBody(CONFLICT_RESOLVE_KIND, undefined)).toEqual({ ok: true });
    expect(parseConflictMergeApproveBody(CONFLICT_RESOLVE_KIND, { decision: "x" }).ok).toBe(false);
    expect(parseConflictMergeApproveBody(CONFLICT_RESOLVE_KIND, { swapSurvivor: true }).ok).toBe(false);
    expect(parseConflictMergeApproveBody(MEMORY_MERGE_KIND, { swapSurvivor: true })).toEqual({ ok: true, swapSurvivor: true });
    expect(parseConflictMergeApproveBody(MEMORY_MERGE_KIND, { swapSurvivor: "yes" }).ok).toBe(false);
    expect(parseConflictMergeApproveBody(MEMORY_MERGE_KIND, { decision: "keep_both" }).ok).toBe(false);
    expect(parseConflictMergeApproveBody(MEMORY_MERGE_KIND, { itemKeys: [] }).ok).toBe(false);
    expect(parseConflictMergeApproveBody(MEMORY_MERGE_KIND, [1]).ok).toBe(false);
  });
});
