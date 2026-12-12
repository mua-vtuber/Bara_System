/**
 * contract.person-candidates.test.ts — LLM 사람 후보 거름(2026-12-08 단계 B 설계 4.2·4.3, 순수).
 *
 * 막힌 이름 집합은 운영 경로와 같은 personBlockSetOf 로 만든다. 프로젝트명은 해시태그 선언에서
 * blockedPersonNames 로 들어오는 값이다(extraction-context.ts buildExtractionContext).
 */

import { describe, expect, test } from "bun:test";
import {
  NON_PERSON_NAME_SUFFIXES,
  PERSON_NAME_MAX_CHARS,
  personBlockSetOf,
} from "../extraction-context.ts";
import { normalizeExtractedPersonCandidates } from "./contract.ts";

describe("사람 후보 거름", () => {
  test("자기 지칭·프로젝트명·사람 아닌 꼬리·숫자 섞인 이름을 뺀다", () => {
    const blocked = personBlockSetOf({ blockedPersonNames: ["가상탐사선"] });
    expect(
      normalizeExtractedPersonCandidates(["나", "가상탐사선", "민지", "개발팀", "A1서버2"], blocked),
    ).toEqual(["민지"]);
  });

  test("앞뒤 공백을 지우고 중복을 하나로 줄인다", () => {
    expect(normalizeExtractedPersonCandidates(["  민지 ", "민지"], personBlockSetOf({}))).toEqual(["민지"]);
  });

  test("문자열이 아니거나 빈 값이면 버린다", () => {
    expect(normalizeExtractedPersonCandidates([3, null, "   ", "도윤"], personBlockSetOf({}))).toEqual(["도윤"]);
  });

  test("확정 사람 이름은 후보에 다시 넣지 않는다", () => {
    const blocked = personBlockSetOf({ explicitPersonNames: ["서하"] });
    expect(normalizeExtractedPersonCandidates(["서하", "도윤"], blocked)).toEqual(["도윤"]);
  });

  test("이름 최대 글자 수를 넘으면 버린다", () => {
    const atLimit = "가".repeat(PERSON_NAME_MAX_CHARS);
    const overLimit = "가".repeat(PERSON_NAME_MAX_CHARS + 1);
    expect(normalizeExtractedPersonCandidates([atLimit, overLimit], personBlockSetOf({}))).toEqual([atLimit]);
  });

  test("사람 아닌 꼬리 목록의 말로 끝나면 모두 버린다", () => {
    const names = NON_PERSON_NAME_SUFFIXES.map((suffix) => `하늘${suffix}`);
    expect(normalizeExtractedPersonCandidates(names, personBlockSetOf({}))).toEqual([]);
  });

  test("후보가 없으면 빈 배열", () => {
    expect(normalizeExtractedPersonCandidates(undefined, personBlockSetOf({}))).toEqual([]);
  });
});
