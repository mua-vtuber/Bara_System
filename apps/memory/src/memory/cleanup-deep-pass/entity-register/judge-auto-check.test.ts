import { describe, expect, test } from "bun:test";
import { appearsAtWordStart } from "./auto-check.ts";
import { judgeMemo, judgeProfileFromLanguage, type JudgeInput } from "./judge.ts";
import type { EntityNameIndex, NameIndexEntry } from "./types.ts";

const PROFILE = judgeProfileFromLanguage();
const ALLOWED = new Set(["person", "creature", "place", "work"]);

function indexOf(...entries: NameIndexEntry[]): EntityNameIndex {
  const byType = new Map<string, NameIndexEntry[]>();
  for (const e of entries) byType.set(e.typeName, [...(byType.get(e.typeName) ?? []), e]);
  return { byType };
}

function input(content: string, type: string, name: string, over: Partial<JudgeInput> = {}): JudgeInput {
  return {
    memo: { nodeId: 1, content, createdAt: "2026-10-10 09:00:00", alreadyLinked: [] },
    result: { nodeId: 1, entities: [{ type, name }], eventDateText: null, eventDate: null, scheduleTitle: null },
    index: indexOf(), allowedTypes: ALLOWED, ignoredNames: new Set(), scheduleIgnored: false, activeSchedule: null,
    memoEventAt: { found: true, eventAt: null, source: null }, memoDateIgnored: false,
    autoApply: true, memoAiAuthored: false, profile: PROFILE, ...over,
  };
}

const first = (i: JudgeInput) => judgeMemo(i).entities[0]!;

describe("appearsAtWordStart", () => {
  test("맨 앞과 공백 뒤는 낱말 시작", () => {
    expect(appearsAtWordStart("금목서를 키운다", "금목서")).toBe(true);
    expect(appearsAtWordStart("오늘 금목서를 키운다", "금목서")).toBe(true);
    expect(appearsAtWordStart("(금목서) 심음", "금목서")).toBe(true);
  });
  test("낱말 안쪽에서만 맞으면 시작이 아니다(한글·영문·숫자)", () => {
    expect(appearsAtWordStart("무지개의원 예약", "개의")).toBe(false);
    expect(appearsAtWordStart("reading list", "ding")).toBe(false);
    expect(appearsAtWordStart("3번째 줄", "번째")).toBe(false);
  });
  test("여러 번 나오면 한 곳이라도 낱말 시작이면 통과", () => {
    expect(appearsAtWordStart("무지개의원 갔다가 개의 얘기", "개의")).toBe(true);
  });
});

describe("바로 반영 검사 — 걸리면 auto_check_failed 제안, 안 걸리면 바로 반영", () => {
  test("낱말 안쪽: 통과 짝", () => {
    expect(first(input("금목서를 키우고 있다", "creature", "금목서"))).toMatchObject({ action: "auto_create" });
    expect(first(input("이웃집금목서를 키우고 있다", "creature", "금목서"))).toMatchObject({ action: "propose", reason: "auto_check_failed" });
  });

  test("낱말 안쪽 연결도 제안으로 내려간다", () => {
    const index = indexOf({ typeName: "place", id: "plc_1", name: "개의원", aliases: [] });
    expect(first(input("개의원 예약", "place", "개의원", { index }))).toMatchObject({ action: "auto_link" });
    const r = first(input("새개의원 예약", "place", "개의원", { index }));
    expect(r).toMatchObject({ action: "propose", reason: "auto_check_failed" });
    if (r.action === "propose") expect(r.options.map((o) => o.kind)).toEqual(["link_existing", "ignore"]);
  });

  test("짧은 이름: 한 글자는 제안, 두 글자는 바로 반영", () => {
    expect(first(input("콩 키운다", "creature", "콩"))).toMatchObject({ action: "propose", reason: "auto_check_failed" });
    expect(first(input("콩이 키운다", "creature", "콩이"))).toMatchObject({ action: "auto_create" });
  });

  test("분류 단어(폴더 단어): 배치 타입 생성은 제안, 일반 이름은 바로 반영", () => {
    expect(first(input("소설 읽는 중", "work", "소설"))).toMatchObject({ action: "propose", reason: "auto_check_failed" });
    expect(first(input("데못죽 읽는 중", "work", "데못죽"))).toMatchObject({ action: "auto_create" });
  });

  test("사용자 종류(배치 타입 아님)는 폴더 단어 검사를 부르지 않아 던지지 않는다", () => {
    const i = input("부품함 정리", "gadget", "부품함", { allowedTypes: new Set(["gadget"]) });
    expect(first(i)).toMatchObject({ action: "auto_create" });
  });

  test("AI 기록 메모: 바로 반영하지 않는다(생성·연결 모두), 사람이 쓴 메모는 바로 반영", () => {
    expect(first(input("금목서를 키우고 있다", "creature", "금목서", { memoAiAuthored: true })))
      .toMatchObject({ action: "propose", reason: "auto_check_failed" });
    const index = indexOf({ typeName: "place", id: "plc_1", name: "무지개의원", aliases: [] });
    expect(first(input("무지개의원 예약", "place", "무지개의원", { index, memoAiAuthored: true })))
      .toMatchObject({ action: "propose", reason: "auto_check_failed" });
    expect(first(input("무지개의원 예약", "place", "무지개의원", { index }))).toMatchObject({ action: "auto_link" });
  });

  test("바로 반영이 꺼져 있으면 사유는 그대로 auto_apply_off", () => {
    expect(first(input("콩 키운다", "creature", "콩", { autoApply: false }))).toMatchObject({ reason: "auto_apply_off" });
  });
});
