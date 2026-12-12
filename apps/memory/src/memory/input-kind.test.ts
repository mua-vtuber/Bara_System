/**
 * input-kind.test.ts — 저장 종류 칸 읽기(2026-12-08 단계 B 설계 2.5·2.6).
 */

import { describe, expect, test } from "bun:test";
import { INPUT_KINDS, inputKindSql, readInputKind } from "./input-kind.ts";

describe("readInputKind", () => {
  test("아는 값은 그대로 읽는다", () => {
    expect(readInputKind({ inputKind: "question" })).toBe("question");
    for (const kind of INPUT_KINDS) expect(readInputKind({ inputKind: kind })).toBe(kind);
  });

  test("모르는 값·없는 칸은 null(옛 데이터)", () => {
    expect(readInputKind({ inputKind: "x" })).toBeNull();
    expect(readInputKind({})).toBeNull();
    expect(readInputKind({ inputKind: 3 })).toBeNull();
  });

  test("inputKindSql 은 별칭 행의 칸을 읽는 식이다", () => {
    expect(inputKindSql("n")).toBe("(n.metadata_json ->> '$.inputKind')");
  });
});
