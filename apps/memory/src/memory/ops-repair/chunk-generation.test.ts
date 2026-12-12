/**
 * 휴지통 청크 되살리기 판정(판정 R112 Jx4-2) — 순수 함수에 지어낸 글을 넣어 결과를 견준다.
 */

import { expect, test } from "bun:test";
import { judgeTrashedChunk } from "./chunk-generation.ts";

const P1 = "첫째 문단은 다람쥐가 도토리를 모으는 이야기다.";
const P2 = "둘째 문단은 겨울 동안 굴 속에서 지내는 이야기다.";
const P3 = "셋째 문단은 봄이 와서 다시 밖으로 나오는 이야기다.";
const BODY = `${P1}\n\n${P2}\n\n${P3}`;

test("살아 있는 청크가 없으면 되살린다", () => {
  expect(judgeTrashedChunk(1, BODY, [], { id: 10, content: P1 })).toEqual({ kind: "restore" });
});

test("같은 원본의 청크 일부만 되살린 뒤 남은 형제는 빠진 구간이라 되살린다", () => {
  expect(judgeTrashedChunk(1, BODY, [{ id: 10, content: P1 }], { id: 11, content: P2 })).toEqual({ kind: "restore" });
  expect(judgeTrashedChunk(1, BODY, [{ id: 10, content: P1 }, { id: 11, content: P2 }], { id: 12, content: P3 })).toEqual({ kind: "restore" });
});

test("살아 있는 청크들이 본문을 다 덮으면 되살리지 않고 그 사실을 사유로 싣는다", () => {
  const verdict = judgeTrashedChunk(1, BODY, [{ id: 20, content: `${P1}\n\n${P2}` }, { id: 21, content: P3 }], { id: 10, content: P1 });
  expect(verdict.kind).toBe("skip");
  expect((verdict as { reason: string }).reason).toContain("살아 있는 청크(20, 21)가 이미 다 덮는다");
});

test("휴지통 청크의 글이 살아 있는 청크에 들어 있으면 되살리지 않는다", () => {
  const verdict = judgeTrashedChunk(1, BODY, [{ id: 20, content: `${P1}\n\n${P2}` }], { id: 10, content: P2 });
  expect(verdict.kind).toBe("skip");
  expect((verdict as { reason: string }).reason).toContain("살아 있는 청크 20 와 글이 겹친다");
});

test("휴지통 청크와 살아 있는 청크의 본문 구간이 일부 겹치면 되살리지 않는다", () => {
  const verdict = judgeTrashedChunk(1, BODY, [{ id: 20, content: `${P1}\n\n${P2}` }], { id: 10, content: `${P2}\n\n${P3}` });
  expect(verdict.kind).toBe("skip");
  expect((verdict as { reason: string }).reason).toContain("본문 구간이 겹친다");
});

test("살아 있는 청크의 글을 원본에서 찾지 못하면 빼지 않고 경고를 붙인다", () => {
  const verdict = judgeTrashedChunk(1, BODY, [{ id: 20, content: "원본이 고쳐지기 전의 다른 문단" }], { id: 10, content: P3 });
  expect(verdict.kind).toBe("restore_unsure");
  expect((verdict as { warning: string }).warning).toContain("살아 있는 청크(20)의 글");
  expect((verdict as { warning: string }).warning).toContain("가를 근거가 없다");
});

test("휴지통 청크의 글을 원본에서 찾지 못해도 빼지 않고 경고를 붙인다", () => {
  const verdict = judgeTrashedChunk(1, BODY, [{ id: 20, content: P1 }], { id: 10, content: "원본에 없는 옛 문단" });
  expect(verdict.kind).toBe("restore_unsure");
  expect((verdict as { warning: string }).warning).toContain("이 청크의 글");
});

test("글자 모양(NFC/NFD)이 달라도 같은 글로 본다", () => {
  const nfdBody = BODY.normalize("NFD");
  expect(judgeTrashedChunk(1, nfdBody, [{ id: 10, content: P1 }], { id: 11, content: P2.normalize("NFD") })).toEqual({ kind: "restore" });
  expect(judgeTrashedChunk(1, nfdBody, [{ id: 10, content: BODY }], { id: 11, content: P2 }).kind).toBe("skip");
});
