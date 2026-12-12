/**
 * context-excerpt.test.ts — 질의어 주변 남기기·구성원 고르기·몫 나누기(단계 E 설계 7.3, 판정 R94). 순수 함수만.
 * 글은 모두 지어낸 것이다.
 */

import { describe, expect, test } from "bun:test";
import type { DerivedKind } from "./derived-node.ts";
import { estimateTokens } from "./token-counter.ts";
import {
  EXCERPT_ELLIPSIS,
  EXCERPT_GAP,
  excerptAroundQuery,
  queryAnchorTerms,
  selectMatchedParts,
  splitPartsBudget,
} from "./context-excerpt.ts";

const FILLER = "바닷가 창고의 선반 정리 순서를 적어 둔다. 상자마다 날짜 꼬리표를 붙이고 무거운 것은 아래 칸에 둔다. ";
const ANSWER = "등명기 렌즈는 매주 화요일 새벽에 증류수로만 닦는다.";
/** 질의어가 몰린 첫머리와, 드문 질의어 하나(닦는)만 든 글 끝 결론 문장. */
const OPENING = "등대 점검 회의 기록. 등대 렌즈 점검 순서를 정리한다.";
const CLOSING = "닦는 날은 화요일 새벽으로 못 박았다.";
const CLOSING_QUERY = "등대 점검 회의에서 렌즈 닦는 요일을 어떻게 정했어";

describe("queryAnchorTerms", () => {
  test("queryWords 결과에 한글 3자 이상 낱말의 끝 한 글자를 뗀 줄기를 더한다", () => {
    const terms = queryAnchorTerms("회의 장소는 어디였지? API v2");
    expect(terms).toContain("장소는");
    expect(terms).toContain("장소");
    expect(terms).toContain("어디였지");
    expect(terms).toContain("어디였");
    expect(terms).toContain("회의");
    expect(terms).toContain("api");
    expect(terms).toContain("v2");
    // 2자 낱말은 줄기를 만들지 않는다.
    expect(terms).not.toContain("회");
  });

  test("한글로 끝나지 않는 낱말은 줄기를 만들지 않는다", () => {
    expect(queryAnchorTerms("deploy script")).toEqual(["deploy", "script"]);
  });
});

describe("excerptAroundQuery", () => {
  test("자리에 들면 통째로(cut none)", () => {
    expect(excerptAroundQuery("짧은 글", ["글"], 50)).toEqual({ text: "짧은 글", cut: "none" });
  });

  test("끝에 답이 있는 긴 글 — 답 구절이 남고 앞에 …", () => {
    const text = `${FILLER.repeat(20)}${ANSWER}`;
    const room = 120;
    const out = excerptAroundQuery(text, queryAnchorTerms("등명기 렌즈는 언제 닦지"), room);
    expect(out.cut).toBe("match");
    expect(out.text).toContain(ANSWER);
    expect(out.text.startsWith(EXCERPT_ELLIPSIS)).toBe(true);
    expect(estimateTokens(out.text)).toBeLessThanOrEqual(room);
  });

  test("답이 가운데 있으면 앞뒤 모두 …", () => {
    const text = `${FILLER.repeat(15)}${ANSWER} ${FILLER.repeat(15)}`;
    const out = excerptAroundQuery(text, queryAnchorTerms("등명기 렌즈 증류수"), 100);
    expect(out.cut).toBe("match");
    expect(out.text).toContain(ANSWER);
    expect(out.text.startsWith(EXCERPT_ELLIPSIS)).toBe(true);
    expect(out.text.endsWith(EXCERPT_ELLIPSIS)).toBe(true);
  });

  test("질의어가 본문에 하나도 없으면 앞에서부터 자른다(cut front)", () => {
    const text = FILLER.repeat(20);
    const out = excerptAroundQuery(text, queryAnchorTerms("우주선 연료"), 60);
    expect(out.cut).toBe("front");
    expect(out.text.startsWith("바닷가 창고")).toBe(true);
    expect(out.text.endsWith(EXCERPT_ELLIPSIS)).toBe(true);
    expect(estimateTokens(out.text)).toBeLessThanOrEqual(60);
  });

  test("질의어 목록이 비면 앞자르기", () => {
    expect(excerptAroundQuery(FILLER.repeat(20), [], 40).cut).toBe("front");
  });

  test("조사 붙은 질의어(장소는)가 본문의 장소를 찾는다", () => {
    const text = `${FILLER.repeat(20)}다음 모임 장소: 북쪽 방파제 옆 매표소 이층.`;
    const out = excerptAroundQuery(text, queryAnchorTerms("모임 장소는"), 80);
    expect(out.cut).toBe("match");
    expect(out.text).toContain("북쪽 방파제 옆 매표소 이층");
  });

  test("서로 다른 질의어가 많이 몰린 자리를 주 구간으로 고른다", () => {
    // "렌즈" 는 앞에 한 번 따로 나오고, 뒤에서 "렌즈·증류수·화요일" 이 함께 나온다.
    const text = `렌즈 상자는 창고에 있다. ${FILLER.repeat(20)}${ANSWER} ${FILLER.repeat(5)}`;
    const out = excerptAroundQuery(text, queryAnchorTerms("렌즈 증류수 화요일"), 80);
    expect(out.text).toContain(ANSWER);
    // 따로 나온 "렌즈" 문장은 주 구간이 아니다 — 실린다면 생략 표시로 떨어진 덧붙임 조각으로만 실린다(Hx1).
    const lone = out.text.indexOf("렌즈 상자는");
    if (lone >= 0) {
      const gap = out.text.indexOf(EXCERPT_GAP, lone);
      expect(gap).toBeGreaterThan(lone);
      expect(out.text.indexOf(ANSWER)).toBeGreaterThan(gap);
    }
  });

  test("영어·코드 섞인 글에서도 질의어 주변을 남긴다", () => {
    const code = "const retries = 3; function fetchItems(url) { return http.get(url).then((r) => r.json()); } ";
    const text = `${code.repeat(40)}배포 스크립트는 DEPLOY_TARGET=staging 으로 먼저 돌린다. ${code.repeat(10)}`;
    const room = 90;
    const out = excerptAroundQuery(text, queryAnchorTerms("DEPLOY_TARGET 배포 스크립트"), room);
    expect(out.cut).toBe("match");
    expect(out.text).toContain("DEPLOY_TARGET=staging");
    expect(estimateTokens(out.text)).toBeLessThanOrEqual(room);
  });

  test("주 구간 밖, 글 끝의 결론 문장도 싣는다(판정 R108 뒤처리 Hx1)", () => {
    // 첫머리에 질의어(등대·점검·렌즈)가 몰려 주 구간이 거기 걸리고, 답(닦는 날)은 글 끝 한 문장에만 있다.
    const text = `${OPENING}\n\n${FILLER.repeat(15)}\n\n${CLOSING}`;
    const room = 120;
    const out = excerptAroundQuery(text, queryAnchorTerms(CLOSING_QUERY), room);
    expect(out.cut).toBe("match");
    expect(out.text).toContain(CLOSING);
    expect(out.text).toContain("등대 점검 회의 기록");
    // 떨어진 두 조각은 글 순서로 잇고 사이에 생략 표시를 끼운다.
    expect(out.text.indexOf("등대 점검 회의 기록")).toBeLessThan(out.text.indexOf(CLOSING));
    expect(out.text).toContain(EXCERPT_GAP);
    expect(estimateTokens(out.text)).toBeLessThanOrEqual(room);
  });

  test("주 구간 밖에 질의어가 든 문장이 없으면 한 구간만 남긴다(사이 표시 없음)", () => {
    const text = `${FILLER.repeat(15)}${ANSWER} ${FILLER.repeat(15)}`;
    const out = excerptAroundQuery(text, queryAnchorTerms("등명기 렌즈 증류수"), 100);
    expect(out.text).toContain(ANSWER);
    expect(out.text).not.toContain(EXCERPT_GAP);
  });

  test("덧붙인 문장이 있어도 주 구간의 답은 그대로 남는다", () => {
    // 주 구간(렌즈·증류수·화요일이 함께 나온 자리)과, 글 끝에 "렌즈" 만 든 문장.
    const text = `${FILLER.repeat(10)}${ANSWER} ${FILLER.repeat(10)}렌즈 상자는 맨 아래 칸에 둔다.`;
    const out = excerptAroundQuery(text, queryAnchorTerms("렌즈 증류수 화요일"), 100);
    expect(out.text).toContain(ANSWER);
    expect(estimateTokens(out.text)).toBeLessThanOrEqual(100);
  });

  test("결과는 늘 자리 안이다(여러 자리·질의 조합)", () => {
    const texts = [
      `${FILLER.repeat(30)}${ANSWER}`,
      `${ANSWER}${FILLER.repeat(30)}`,
      `word `.repeat(800) + ANSWER,
      `${FILLER}\n\n`.repeat(25),
      `${OPENING}\n\n${FILLER.repeat(15)}\n\n${CLOSING}`,
      `${OPENING} ${ANSWER}\n${FILLER.repeat(8)}${CLOSING}\n${FILLER.repeat(8)}${ANSWER}`,
    ];
    for (const text of texts) {
      for (const room of [1, 2, 5, 17, 40, 133, 400]) {
        for (const query of ["등명기 렌즈", "없는말", "", CLOSING_QUERY]) {
          const out = excerptAroundQuery(text, queryAnchorTerms(query), room);
          expect(estimateTokens(out.text)).toBeLessThanOrEqual(room);
        }
      }
    }
  });

  test("잘못된 자리 값은 이름 붙은 오류", () => {
    expect(() => excerptAroundQuery("글", [], -1)).toThrow("maxEstTokens");
    expect(() => excerptAroundQuery("글", [], 1.5)).toThrow("maxEstTokens");
  });
});

describe("splitPartsBudget", () => {
  test("짧은 구성원의 남은 몫이 다음 구성원으로 넘어간다", () => {
    // 자리 300, 세 구성원: 첫째는 30 만 쓰고 남은 70 이 뒤로 → 둘째 135, 셋째 135.
    expect(splitPartsBudget([30, 500, 500], 300)).toEqual([30, 135, 135]);
  });

  test("모두 길면 고르게 나눈다(내림)", () => {
    expect(splitPartsBudget([500, 500, 500], 100)).toEqual([33, 33, 34]);
  });

  test("합은 자리를 넘지 않는다", () => {
    const shares = splitPartsBudget([10, 999, 3, 999], 257);
    expect(shares.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(257);
    expect(shares[0]).toBe(10);
    expect(shares[2]).toBe(3);
  });
});

describe("selectMatchedParts", () => {
  const part = (id: number, derivedKind: DerivedKind | null) => ({ id, content: `글 ${id}`, derivedKind });

  test("청크가 있으면 원본 자신을 빼고 앞에서 상한 개만, 나머지는 omitted", () => {
    const parts = [part(69, "chunk"), part(65, null), part(66, "chunk"), part(67, "chunk"), part(68, "chunk"), part(70, "chunk")];
    const sel = selectMatchedParts(65, parts, 3);
    expect(sel.selected.map((p) => p.id)).toEqual([69, 66, 67]);
    expect(sel.shownIds).toEqual([69, 66, 67]);
    expect(sel.omitted).toBe(2);
  });

  test("청크가 없으면 원본 자신도 구성원으로 남고, 표시 id 에서는 빠진다", () => {
    const sel = selectMatchedParts(10, [part(10, null), part(11, "regex_fragment")], 3);
    expect(sel.selected.map((p) => p.id)).toEqual([10, 11]);
    expect(sel.shownIds).toEqual([11]);
    expect(sel.omitted).toBe(0);
  });

  test("상한이 1 이상 정수가 아니면 오류", () => {
    expect(() => selectMatchedParts(1, [part(2, "chunk")], 0)).toThrow();
  });
});
