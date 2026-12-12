/**
 * memory/node-embedding-text.test.ts — 기억 벡터에 넣을 글의 규칙(단계 H3, 방침 P5) 순수 시험. 모델·DB 없음.
 *
 * 1) 태그·분류 사슬을 뗀 본문이다(추출기의 주장 본문과 같은 정의, 태그 파서의 cleanContent).
 * 2) 태그만 있는 글은 본문 그대로다(빈 글을 임베딩하지 않는다).
 * 3) embedding_text 칸에는 본문과 다를 때만 적고, 칸 규칙("NULL 이면 content 그대로")으로 옛 입력 행을 가린다.
 * 모든 글은 지어낸 것이다.
 */

import { describe, expect, test } from "bun:test";
import { extractionClaimText } from "./claim-text.ts";
import { parseTags } from "./tag-extractor.ts";
import {
  embeddedTextOfRow,
  isNodeEmbeddingInputCurrent,
  nodeEmbeddingText,
  storedEmbeddingTextOf,
} from "./node-embedding-text.ts";

const CHAINED = "#프로젝트:코딩, #코딩:달빛정원, #AI기록, 결정: 물주기 알림은 오전 7시에 보낸다.\n둘째 줄은 그대로 둔다.";
const PLAIN = "내일 저녁 7시 반 요가 수업";

describe("nodeEmbeddingText", () => {
  test("분류 사슬과 태그를 뗀 본문이다(줄바꿈은 남는다)", () => {
    expect(nodeEmbeddingText(CHAINED)).toBe("결정: 물주기 알림은 오전 7시에 보낸다.\n둘째 줄은 그대로 둔다.");
  });

  test("태그 파서의 cleanContent, 추출기의 주장 본문과 같은 정의다", () => {
    expect(nodeEmbeddingText(CHAINED)).toBe(parseTags(CHAINED).cleanContent);
    expect(nodeEmbeddingText(CHAINED)).toBe(extractionClaimText(CHAINED));
  });

  test("태그가 없는 글은 그대로다", () => {
    expect(nodeEmbeddingText(PLAIN)).toBe(PLAIN);
  });

  test("본문 가운데 평면 태그도 뗀다, 번호 인용은 남긴다", () => {
    expect(nodeEmbeddingText("화분 #식물 두 개를 옮겼다 [#42]")).toBe("화분 두 개를 옮겼다 [#42]");
  });

  test("태그만 있는 글은 그 글 그대로다(빈 글을 임베딩하지 않는다)", () => {
    const tagsOnly = "#사람:가온 #생일:3월5일";
    expect(extractionClaimText(tagsOnly)).toBe("");
    expect(nodeEmbeddingText(tagsOnly)).toBe(tagsOnly);
  });

  test("NFD 로 들어온 글은 NFC 로 맞춘다(저장 content 와 같은 정규화)", () => {
    const nfd = "#씨앗 물주기".normalize("NFD");
    expect(nodeEmbeddingText(nfd)).toBe("물주기".normalize("NFC"));
  });
});

describe("embedding_text 칸 표시", () => {
  test("본문과 다를 때만 적고, 같으면 NULL 이다", () => {
    expect(storedEmbeddingTextOf(CHAINED)).toBe(nodeEmbeddingText(CHAINED));
    expect(storedEmbeddingTextOf(PLAIN)).toBeNull();
  });

  test("칸이 NULL 이면 벡터를 만든 글은 content 그대로다", () => {
    expect(embeddedTextOfRow(CHAINED, null)).toBe(CHAINED);
    expect(embeddedTextOfRow(CHAINED, "다른 글")).toBe("다른 글");
  });

  test("새 규칙으로 쓴 행은 지금 입력, H3 이전 행(칸 NULL·사슬 있는 본문)은 옛 입력이다", () => {
    expect(isNodeEmbeddingInputCurrent(CHAINED, storedEmbeddingTextOf(CHAINED))).toBe(true);
    expect(isNodeEmbeddingInputCurrent(PLAIN, storedEmbeddingTextOf(PLAIN))).toBe(true);
    // H3 이전에는 칸이 모두 NULL 이었다 — 사슬 없는 글은 두 규칙의 글이 같아 옛 입력이 아니다.
    expect(isNodeEmbeddingInputCurrent(CHAINED, null)).toBe(false);
    expect(isNodeEmbeddingInputCurrent(PLAIN, null)).toBe(true);
  });

  test("본문을 바꾸고 칸을 그대로 두면 옛 입력으로 잡힌다", () => {
    const edited = "#프로젝트:코딩, #코딩:달빛정원, 결정: 물주기 알림은 오전 8시에 보낸다.";
    expect(isNodeEmbeddingInputCurrent(edited, storedEmbeddingTextOf(CHAINED))).toBe(false);
  });
});
