/**
 * derived-node.test.ts — 파생물 판정 한 곳(2026-12-08 단계 B 설계 2.1·2.6).
 *
 * derivedKindOf 표와, SQL 조각(regexFragmentSql·originNodeSql·derivedNodeSql)이 실제 SQLite 에서
 * 같은 판정을 내는지 본다. SQL 조각은 source_type·metadata_json 두 칸만 읽으므로 그 두 칸만 있는
 * 표에 행을 넣어 확인한다(임베딩 불필요).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  derivedKindOf,
  derivedNodeSql,
  originNodeSql,
  regexFragmentSql,
} from "./derived-node.ts";

describe("derivedKindOf", () => {
  test.each([
    ["document_chunk", {}, "chunk"],
    ["llm_extract", { source: "llm_extract" }, "llm_sentence"],
    ["image_caption", {}, "image_caption"],
    ["auto_capture", { source: "regex", regex_score: 5 }, "regex_fragment"],
    ["auto_capture", { source: "pet", title: "원본 메모" }, null],
  ] as const)("%s + %o → %s", (sourceType, metadata, expected) => {
    expect(derivedKindOf({ sourceType, metadata: { ...metadata } })).toBe(expected);
  });

  test("정규식 표시가 있어도 auto_capture 가 아니면 조각이 아니다", () => {
    expect(derivedKindOf({ sourceType: "user_explicit", metadata: { source: "regex" } })).toBeNull();
  });
});

describe("파생물 SQL 조각 — 실제 SQLite", () => {
  let db: Database;
  const ids = { chunk: 1, regex: 2, origin: 3, llm: 4 } as const;

  beforeEach(() => {
    db = new Database(":memory:");
    db.run("CREATE TABLE knowledge_nodes (id INTEGER PRIMARY KEY, source_type TEXT NOT NULL, metadata_json TEXT NOT NULL)");
    const insert = db.query("INSERT INTO knowledge_nodes (id, source_type, metadata_json) VALUES (?, ?, ?)");
    insert.run(ids.chunk, "document_chunk", JSON.stringify({ parentId: "doc-1" }));
    insert.run(ids.regex, "auto_capture", JSON.stringify({ source: "regex", regex_score: 4 }));
    insert.run(ids.origin, "auto_capture", JSON.stringify({ title: "배포 날짜 정리" }));
    insert.run(ids.llm, "llm_extract", JSON.stringify({ source: "llm_extract" }));
  });

  afterEach(() => db.close());

  function idsWhere(condition: string): number[] {
    return (db.query(`SELECT n.id FROM knowledge_nodes n WHERE ${condition} ORDER BY n.id`).all() as Array<{ id: number }>)
      .map((row) => row.id);
  }

  test("regexFragmentSql 은 정규식 조각만 고른다", () => {
    expect(idsWhere(regexFragmentSql("n"))).toEqual([ids.regex]);
  });

  test("originNodeSql 은 원본만 고른다", () => {
    expect(idsWhere(originNodeSql("n"))).toEqual([ids.origin]);
  });

  test("derivedNodeSql 은 청크·조각·LLM 문장을 고른다", () => {
    expect(idsWhere(derivedNodeSql("n"))).toEqual([ids.chunk, ids.regex, ids.llm]);
  });
});
