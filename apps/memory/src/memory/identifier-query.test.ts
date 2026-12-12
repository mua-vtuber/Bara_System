/**
 * identifier-query.test.ts — 식별자 낱말 뽑기와 본문 포함 판정(단계 D 설계 6.4 표).
 *
 * 순수 함수 테스트. 예시는 모두 지어낸 이름이다(설계 6.4 — 이 저장소에 없는 이름).
 */

import { describe, expect, test } from "bun:test";
import { containsAllIdentifiers, identifierTokensOf } from "./identifier-query.ts";

describe("identifierTokensOf — 설계 6.4 표 왼쪽 열은 식별자로 잡힌다", () => {
  const cases: Array<[string, string[]]> = [
    ["5e7b2c19 무슨 커밋이었지", ["5e7b2c19"]],
    ["a3f9d042은 뭐였지", ["a3f9d042"]],
    ["mergeQuietHours는 어디서 불러?", ["mergeQuietHours"]],
    ["quiet_hours_window 값은?", ["quiet_hours_window"]],
    ["MAX_SNOOZE_COUNT 를 얼마로 했지", ["MAX_SNOOZE_COUNT"]],
    ["alarm-sched.ts 파일", ["alarm-sched.ts"]],
    ["lib/quiet/rules 아래", ["lib/quiet/rules"]],
    ["Foo::bar 호출", ["Foo::bar"]],
    ["v2.4.7 에서 바뀐 것", ["v2.4.7"]],
    ["nova-v2 배포", ["nova-v2"]],
  ];
  for (const [query, expected] of cases) {
    test(query, () => {
      expect(identifierTokensOf(query)).toEqual(expected);
    });
  }
});

describe("identifierTokensOf — 설계 6.4 표 오른쪽 열은 빈 목록", () => {
  const queries = [
    "PostgreSQL 복제본 몇 대",
    "JavaScript 로 짰나",
    "GitHub 에 올렸지",
    "API 키 바꿨어",
    "PG사 계약",
    "macOS 에서 되나",
    "iPhone 앱",
    "docker 설정",
    "2026 계획",
    "RTX4080 그래픽카드",
  ];
  for (const query of queries) {
    test(query, () => {
      expect(identifierTokensOf(query)).toEqual([]);
    });
  }
});

describe("identifierTokensOf — 경계 규칙", () => {
  test("조사가 붙어도 낱말만 잡는다", () => {
    expect(identifierTokensOf("mergeQuietHours는 어디서 불러?")).toEqual(["mergeQuietHours"]);
    expect(identifierTokensOf("a3f9d042은")).toEqual(["a3f9d042"]);
  });

  test("앞뒤 구두점은 떼고, 중복은 한 번만 질의 순서대로", () => {
    expect(identifierTokensOf("#nova-v2. 와 /alarm-sched.ts: 그리고 nova-v2")).toEqual([
      "nova-v2",
      "alarm-sched.ts",
    ]);
  });

  test("16진 길이 경계: 6자·숫자만·글자만은 아니고 7자는 맞음", () => {
    expect(identifierTokensOf("a3f9d0 확인")).toEqual([]);
    expect(identifierTokensOf("1234567 확인")).toEqual([]);
    expect(identifierTokensOf("deadbeef 확인")).toEqual([]);
    expect(identifierTokensOf("a3f9d04 확인")).toEqual(["a3f9d04"]);
  });

  test("16진 41자는 해시로 보지 않는다", () => {
    expect(identifierTokensOf(`${"a1".repeat(20)}b`)).toEqual([]);
    expect(identifierTokensOf("a1".repeat(20))).toEqual(["a1".repeat(20)]);
  });

  test("숫자 마디만 `-` 로 이은 덩어리(날짜·전화번호)는 식별자가 아니다", () => {
    expect(identifierTokensOf("2026-12-09 에 뭐 했지")).toEqual([]);
    expect(identifierTokensOf("010-1234-5678 누구 번호야")).toEqual([]);
    expect(identifierTokensOf("2026-12-09 배포한 nova-v2 는?")).toEqual(["nova-v2"]);
  });

  test("영문자가 한 번이라도 섞인 하이픈 덩어리는 식별자다", () => {
    expect(identifierTokensOf("build-2026-12-09 산출물")).toEqual(["build-2026-12-09"]);
    expect(identifierTokensOf("2026-12-09a 판")).toEqual(["2026-12-09a"]);
  });

  test("4자 미만은 버린다", () => {
    expect(identifierTokensOf("a_b 확인")).toEqual([]);
  });

  test("NFD 질의도 같은 결과", () => {
    const nfd = "mergeQuietHours는".normalize("NFD");
    expect(identifierTokensOf(nfd)).toEqual(["mergeQuietHours"]);
  });
});

describe("containsAllIdentifiers", () => {
  const content = "커밋 5e7b2c19 에서 mergeQuietHours 의 경계를 고쳤다.";

  test("낱말이 모두 있으면 참", () => {
    expect(containsAllIdentifiers(content, ["5e7b2c19", "mergeQuietHours"])).toBe(true);
  });

  test("둘 중 하나만 있으면 거짓", () => {
    expect(containsAllIdentifiers(content, ["5e7b2c19", "quiet_hours_window"])).toBe(false);
  });

  test("대소문자가 달라도 참", () => {
    expect(containsAllIdentifiers(content, ["MERGEQUIETHOURS", "5E7B2C19"])).toBe(true);
  });

  test("빈 목록이면 거짓", () => {
    expect(containsAllIdentifiers(content, [])).toBe(false);
  });
});
