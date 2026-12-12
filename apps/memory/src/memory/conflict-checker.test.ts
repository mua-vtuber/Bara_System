/**
 * Tests for conflict detection — pure helpers only.
 *
 * Class-level integration tests deferred until A1 environment exists,
 * to avoid mock-object contamination during the real store/embedding
 * wiring phase. Past experience: mock objects often outlive their
 * usefulness, get out of sync with real interfaces, and produce
 * passing-but-misleading tests.
 */

import { describe, expect, test } from "bun:test";
import { conflictThresholdsOf } from "../embedding/factory.ts";
import {
  OWNER_CONFLICT_SUBJECT,
  conflictSubjectKey,
  highSimilarityRoute,
  isConflictPair,
  isOriginConflictCheckable,
  shouldCheckConflict,
} from "./conflict-checker.ts";

/** 충돌 1차 거름 하한 — embedding/factory.ts 맵이 단일 출처(단계 H2). */
const CONFLICT_SIM_LOW = conflictThresholdsOf("bge-m3").conflictLow;

describe("shouldCheckConflict", () => {
  test("fact → true (저장 종류 기록이 없는 옛 글 포함)", () => {
    expect(shouldCheckConflict("fact", null)).toBe(true);
    expect(shouldCheckConflict("fact", "general")).toBe(true);
  });

  test("preference → true", () => {
    expect(shouldCheckConflict("preference", "memo")).toBe(true);
  });

  test("triple/insight/episode → false (only fact/preference processed)", () => {
    expect(shouldCheckConflict("triple", null)).toBe(false);
    expect(shouldCheckConflict("insight", null)).toBe(false);
    expect(shouldCheckConflict("episode", null)).toBe(false);
  });

  // 단계 C 3.4 — 작성자 조건이 없어졌다. 작성자는 인자도 아니다(빈 작성자 글도 같은 판정).
  test("질문·아이디어로 저장된 글은 검사하지 않는다(단계 C 3.3)", () => {
    expect(shouldCheckConflict("fact", "question")).toBe(false);
    expect(shouldCheckConflict("fact", "idea")).toBe(false);
    expect(shouldCheckConflict("fact", "decision")).toBe(true);
  });
});

describe("isOriginConflictCheckable (단계 C 16.1)", () => {
  test("선호는 길이와 무관하게 참", () => {
    expect(isOriginConflictCheckable("preference", "답변은 짧게. 코드 주석은 한국어로.")).toBe(true);
  });
  test("사실은 한 문장일 때만 참", () => {
    expect(isOriginConflictCheckable("fact", "#회의, 배포는 금요일에 한다.")).toBe(true);
    expect(isOriginConflictCheckable("fact", "배포는 금요일에 한다. 롤백은 운영팀이 맡는다.")).toBe(false);
    expect(isOriginConflictCheckable("fact", "배포는 금요일에 한다\n롤백은 운영팀이 맡는다")).toBe(false);
  });
});

describe("conflictSubjectKey", () => {
  test("user_id 가 없거나 빈 문자열이면 소유자 본인 — 작성 AI 와 무관하다", () => {
    expect(conflictSubjectKey({ metadata: {} })).toBe(OWNER_CONFLICT_SUBJECT);
    // 즉시 추출 자식은 user_id 가 없을 때 빈 문자열을 싣는다(save-input-immediate.ts).
    expect(conflictSubjectKey({ metadata: { user_id: "" } })).toBe(OWNER_CONFLICT_SUBJECT);
    expect(conflictSubjectKey({ metadata: { user_id: "   " } })).toBe(OWNER_CONFLICT_SUBJECT);
  });

  test("user_id 가 있으면 그 사람 — 앞뒤 공백은 같은 사람으로 본다", () => {
    expect(conflictSubjectKey({ metadata: { user_id: "1001" } })).toBe("user:1001");
    expect(conflictSubjectKey({ metadata: { user_id: " 1001 " } })).toBe("user:1001");
    expect(conflictSubjectKey({ metadata: { user_id: "1002" } })).not.toBe(conflictSubjectKey({ metadata: { user_id: "1001" } }));
  });

  test("문자열이 아닌 user_id 도 소유자와 섞지 않는다", () => {
    expect(conflictSubjectKey({ metadata: { user_id: 1001 } })).toBe("user:1001");
    expect(conflictSubjectKey({ metadata: { user_id: null } })).toBe(OWNER_CONFLICT_SUBJECT);
  });
});

// WP-B1-09R — 충돌 상한 이상 쌍의 경계: 같은 작성 AI 는 중복 흡수 몫, 다른 작성 AI 는 충돌 후보.
describe("highSimilarityRoute", () => {
  test("같은 작성 AI 이거나 새 기억에 작성 AI 가 없으면 중복 흡수 몫이다", () => {
    expect(highSimilarityRoute("claude-code", "claude-code")).toBe("duplicate");
    expect(highSimilarityRoute("", "claude-code")).toBe("duplicate");
  });

  test("작성 AI 가 다르면 충돌 후보 몫이다", () => {
    expect(highSimilarityRoute("codex", "claude-code")).toBe("conflict");
    expect(highSimilarityRoute("codex", "")).toBe("conflict");
  });
});

describe("isConflictPair", () => {
  // 작업 C-3c — 위쪽 갈래(충돌 상한·작성 AI 비교)를 지웠다. 하한 이상이고 본문이 다르면 판정기로 넘길 후보다.
  const pair = (similarity: number,
    newContent = "답변은 영어로 해 주세요", existingContent = "답변은 한국어로 해 주세요") => isConflictPair({
    similarity, simLow: CONFLICT_SIM_LOW, newContent, existingContent,
  });

  test("충돌 하한 미만은 후보가 아니다", () => {
    expect(pair(0)).toBe(false);
    expect(pair(CONFLICT_SIM_LOW - 0.001)).toBe(false);
  });

  test("하한 이상은 유사도가 아무리 높아도 후보다(같은 작성 AI 인지는 보지 않는다)", () => {
    expect(pair(CONFLICT_SIM_LOW)).toBe(true);
    expect(pair(0.99)).toBe(true);
    expect(pair(1)).toBe(true);
  });

  test("정규화(NFC + 앞뒤 공백) 후 같은 본문은 후보가 아니다", () => {
    const text = "답변은 한국어로 해 주세요";
    expect(pair(1, `  ${text.normalize("NFD")}
`, text)).toBe(false);
    // 내부 공백은 정규화하지 않는다(contentHash 규칙) — 다른 본문이다.
    expect(pair(0.99, "답변은  한국어로 해 주세요", text)).toBe(true);
  });
});
