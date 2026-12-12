/**
 * extractor.child-metadata.test.ts — 추출 자식 metadata 가 원문의 추출 기록을 옮기지 않는다(WP-B1-06, SL-2).
 *
 * extractor.test.ts 가 800줄을 넘어, WP-B1-06 이 그 파일에 더했던 테스트를 옮겨 왔다(WP-B1-31).
 * buildChildMetadata 는 순수 함수라 데이터 입력만으로 검증한다.
 */

import { describe, expect, test } from "bun:test";
import { buildChildMetadata } from "./extractor.ts";

describe("MemoryExtractor — buildChildMetadata 추출 기록 칸", () => {
  test("원문의 추출 기록(extracted·extractedTo)은 자식 metadata 로 옮기지 않는다 (SL-2)", () => {
    // 백필은 편집으로 추출 대기가 된 원문·자식이 모두 무효화된 원문의 metadata 를 그대로 넘긴다.
    for (const record of [{ extracted: 0 }, { extracted: 1, extractedTo: [3, 4] }]) {
      const meta = buildChildMetadata(
        { content: "롤백 담당은 운영팀이 맡는다", memoryType: "episode", importance: 0.8 },
        { author: "owner", metadata: { messageId: "msg-321", ...record } },
        "ollama:qwen3:8b",
      );
      expect(meta.messageId).toBe("msg-321");
      expect(meta).not.toHaveProperty("extracted");
      expect(meta).not.toHaveProperty("extractedTo");
    }
  });
});

describe("MemoryExtractor — buildChildMetadata 정규식 조각 칸 (2026-12-08 단계 B 설계 2.3)", () => {
  test("조각의 점수·검토 표시는 옮기지 않고 저장 종류(inputKind)는 물려받는다", () => {
    const meta = buildChildMetadata(
      { content: "배포는 금요일로 정했다", memoryType: "fact", importance: 0.6 },
      { metadata: { regex_score: 5, pending_review: true, inputKind: "idea" } },
      "ollama:qwen3:8b",
    );
    expect(meta).not.toHaveProperty("regex_score");
    expect(meta).not.toHaveProperty("pending_review");
    expect(meta.inputKind).toBe("idea");
    expect(meta.source).toBe("llm_extract");
  });
});

describe("MemoryExtractor — buildChildMetadata 충돌 아님 기록 (2026-12-08 단계 C 16.2, 판정 R22)", () => {
  test("원본의 conflictDismissals 는 자식 metadata 로 옮기지 않는다", () => {
    const dismissal = {
      otherId: 41, selfClaimHash: "a".repeat(64), otherClaimHash: "b".repeat(64),
      dismissedAt: "2026-12-08 10:00:00", actor: "client-tester",
    };
    const meta = buildChildMetadata(
      { content: "가상 호숫가 매점은 겨울에 쉰다", memoryType: "fact", importance: 0.5 },
      { metadata: { messageId: "msg-77", conflictDismissals: [dismissal] } },
      "ollama:qwen3:8b",
    );
    expect(meta).not.toHaveProperty("conflictDismissals");
    expect(meta.messageId).toBe("msg-77");
  });
});

describe("MemoryExtractor — buildChildMetadata 충돌 검사 표지 (작업 Cx2)", () => {
  test("원본의 conflictScan 표지와 conflictScanSkip 표시는 자식 metadata 로 옮기지 않는다", () => {
    const meta = buildChildMetadata(
      { content: "가상 언덕 우체국은 토요일 오전만 연다", memoryType: "fact", importance: 0.5 },
      {
        metadata: {
          messageId: "msg-88",
          conflictScan: {
            claimHash: "c".repeat(64), contentHash: "d".repeat(64), scannedAt: "2026-12-09 10:00:00",
            judgeModel: "ollama:test-judge", status: "complete", pendingPairs: 0, aiBlockedPairs: 0,
          },
          conflictScanSkip: {
            reason: "not_checkable", contentHash: "d".repeat(64), memoryType: "fact", inputKind: null, origins: [],
          },
        },
      },
      "ollama:qwen3:8b",
    );
    expect(meta).not.toHaveProperty("conflictScan");
    expect(meta).not.toHaveProperty("conflictScanSkip");
    expect(meta.messageId).toBe("msg-88");
  });
});
