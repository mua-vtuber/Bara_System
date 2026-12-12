/**
 * Tests for extractProtectUntil — 한국어 시간 표현 정규식.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { extractProtectUntil, isProtectUntilActive, isReadableProtectUntil } from "./protect-until.ts";
import { isProtected } from "./auto-cleanup-runner.ts";
import { getConfiguredTimeZone, setTimeZone } from "../db/store-internal/helpers.ts";
import type { MemoryNode } from "./types.ts";

const NOW = new Date("2026-05-16T00:00:00Z");

describe("extractProtectUntil — YYYY년 패턴", () => {
  test("2027년 → 2027-12-31", () => {
    expect(extractProtectUntil("나 2027년에 면접 있어", NOW)).toBe(
      "2027-12-31"
    );
  });

  test("2027년 1월 → 2027-01-31", () => {
    expect(extractProtectUntil("2027년 1월 면접", NOW)).toBe("2027-01-31");
  });

  test("2027년 1월 15일 → 2027-01-15", () => {
    expect(extractProtectUntil("2027년 1월 15일 면접", NOW)).toBe(
      "2027-01-15"
    );
  });

  test("과거 연도 무시", () => {
    expect(extractProtectUntil("2020년에 한 일", NOW)).toBeNull();
  });

  test("말 안 되는 연도 무시 (2200년)", () => {
    expect(extractProtectUntil("2200년 계획", NOW)).toBeNull();
  });
});

describe("extractProtectUntil — M월 패턴 (연도 미지정)", () => {
  test("9월 1일 → 가장 가까운 미래 (2026년 9월 1일)", () => {
    expect(extractProtectUntil("9월 1일에 만나자", NOW)).toBe("2026-09-01");
  });

  test("3월 (5월보다 이전, 이미 지남) → 내년 3월 마지막 날", () => {
    expect(extractProtectUntil("3월에 시작", NOW)).toBe("2027-03-31");
  });

  test("말 안 되는 월 무시 (13월)", () => {
    expect(extractProtectUntil("13월 계획", NOW)).toBeNull();
  });
});

describe("extractProtectUntil — 상대 표현", () => {
  test("내년 → 다음 해 12-31", () => {
    expect(extractProtectUntil("내년에 결혼", NOW)).toBe("2027-12-31");
  });

  test("내달 → 다음 달 마지막 날", () => {
    expect(extractProtectUntil("내달 마감", NOW)).toBe("2026-06-30");
  });

  test("다음 주 → 7일 후", () => {
    expect(extractProtectUntil("다음 주 회의", NOW)).toBe("2026-05-23");
  });

  test("다음 달 (공백 포함) → 다음 달 마지막 날", () => {
    expect(extractProtectUntil("다음 달 휴가", NOW)).toBe("2026-06-30");
  });
});

describe("extractProtectUntil — 여러 표현 → 가장 먼 미래 선택", () => {
  test("내년 + 9월 → 내년 12-31 선택", () => {
    expect(extractProtectUntil("내년 9월에 시험", NOW)).toBe("2027-12-31");
  });

  test("2027년 + 다음 주 → 2027-12-31", () => {
    expect(extractProtectUntil("2027년 또는 다음 주", NOW)).toBe(
      "2027-12-31"
    );
  });
});

describe("extractProtectUntil — null 반환 케이스", () => {
  test("시간 표현 없는 일반 텍스트", () => {
    expect(extractProtectUntil("커피 마시고 일하자", NOW)).toBeNull();
  });

  test("빈 문자열", () => {
    expect(extractProtectUntil("", NOW)).toBeNull();
  });
});

// ── 보호 기한 판정(2026-12-08 단계 E 설계 6.2, 작업 E2b) ─────────────────────

describe("isProtectUntilActive — 날짜만이면 설정 시간대의 그날 끝까지", () => {
  const SEOUL = "Asia/Seoul";

  test("2026-12-31 은 한국 시각 12월 31일 20:00 에 아직 보호", () => {
    // 옛 판정(new Date("2026-12-31") = UTC 0시 = 한국 9시)은 이 시각에 이미 보호가 끝났다.
    expect(isProtectUntilActive("2026-12-31", new Date("2026-12-31T20:00:00+09:00"), SEOUL)).toBe(true);
  });

  test("그날 23:59:59 까지 보호하고 다음 날 00:00:01 에는 끝난다", () => {
    expect(isProtectUntilActive("2026-12-31", new Date("2026-12-31T23:59:59+09:00"), SEOUL)).toBe(true);
    expect(isProtectUntilActive("2026-12-31", new Date("2027-01-01T00:00:01+09:00"), SEOUL)).toBe(false);
  });

  test("다른 시간대 설정이면 그 시간대의 그날 끝까지", () => {
    const zone = "America/New_York";
    expect(isProtectUntilActive("2026-12-31", new Date("2026-12-31T23:30:00-05:00"), zone)).toBe(true);
    expect(isProtectUntilActive("2026-12-31", new Date("2027-01-01T00:00:01-05:00"), zone)).toBe(false);
  });

  test("시각이 붙은 값은 그 시각까지(표기 없으면 zone 벽시계, Z 면 그 시각)", () => {
    expect(isProtectUntilActive("2026-12-31 12:00", new Date("2026-12-31T11:59:00+09:00"), SEOUL)).toBe(true);
    expect(isProtectUntilActive("2026-12-31 12:00", new Date("2026-12-31T12:00:01+09:00"), SEOUL)).toBe(false);
    expect(isProtectUntilActive("2026-12-31T03:00:00Z", new Date("2026-12-31T12:30:00+09:00"), SEOUL)).toBe(false);
  });

  test("읽을 수 없는 값은 보호로 본다(조용히 보호 안 함이 되지 않는다)", () => {
    expect(isProtectUntilActive("내년쯤", new Date("2026-12-10T12:00:00+09:00"), SEOUL)).toBe(true);
    expect(isProtectUntilActive("2026-13-45", new Date("2026-12-10T12:00:00+09:00"), SEOUL)).toBe(true);
  });
});

describe("isReadableProtectUntil", () => {
  test("날짜·시각 글자만 읽을 수 있다", () => {
    expect(isReadableProtectUntil("2026-12-31")).toBe(true);
    expect(isReadableProtectUntil("2026-12-31 23:00:00")).toBe(true);
    expect(isReadableProtectUntil("2026-12-31T23:00:00Z")).toBe(true);
    expect(isReadableProtectUntil("내년쯤")).toBe(false);
    expect(isReadableProtectUntil("")).toBe(false);
    expect(isReadableProtectUntil(20261231)).toBe(false);
    expect(isReadableProtectUntil(true)).toBe(false);
  });
});

describe("isProtected — 보호 기한은 isProtectUntilActive 로 판정", () => {
  // isProtected 가 읽는 칸만 채운다(auto-cleanup-runner.test.ts 의 nodeOf 와 같은 방식).
  function nodeWith(protectUntil: unknown): MemoryNode {
    const sourceType: MemoryNode["sourceType"] = "llm_extract";
    const metadata: Record<string, unknown> = { protectUntil };
    return { sourceType, metadata } as MemoryNode;
  }

  test("날짜만 적힌 보호 기한은 설정 시간대(기본 Asia/Seoul)의 그날 밤까지 지킨다", () => {
    expect(getConfiguredTimeZone()).toBe("Asia/Seoul");
    expect(isProtected(nodeWith("2026-12-31"), new Date("2026-12-31T20:00:00+09:00"))).toBe(true);
    expect(isProtected(nodeWith("2026-12-31"), new Date("2027-01-01T00:00:01+09:00"))).toBe(false);
  });

  test("읽을 수 없는 값·문자열 아닌 값은 보호, 값이 없으면(null 포함) 보호 기한으로 보호하지 않는다", () => {
    const now = new Date("2026-12-10T12:00:00+09:00");
    expect(isProtected(nodeWith("내년쯤"), now)).toBe(true);
    expect(isProtected(nodeWith(20261231), now)).toBe(true);
    expect(isProtected(nodeWith(undefined), now)).toBe(false);
    expect(isProtected(nodeWith(null), now)).toBe(false);
  });
});

describe("extractProtectUntil 날짜 만들기 — 설정 시간대의 날짜", () => {
  afterEach(() => setTimeZone("Asia/Seoul"));

  test("America/New_York 설정에서 그 시간대 23:59:59 의 '다음 주' 는 그 시간대 날짜로 7일 뒤", () => {
    setTimeZone("America/New_York");
    // 뉴욕 2026-05-16 23:59:59 = UTC 2026-05-17 03:59:59. 옛 toISOString 은 UTC 날짜라 하루 뒤(05-24)가 됐다.
    const nyLateNight = new Date("2026-05-16T23:59:59-04:00");
    expect(extractProtectUntil("다음 주 회의", nyLateNight)).toBe("2026-05-23");
  });
});
