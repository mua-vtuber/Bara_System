/**
 * graph-nodes-shared.vitality.test.ts — 그래프 생명력 색이 자동 휴지통과 같은 보호 경계를 쓰는지(단계 D3).
 *
 * 오래된 원본·청크·손 보호 노드는 자동 휴지통 후보가 아니므로 손 보호 노드와 같은 생명력(시간 감쇠 면제)이고,
 * 같은 나이의 정규식 조각은 시간에 따라 감쇠한다. 실제 SQLite(:memory:)에 노드를 넣어 읽는다.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { toGraphNode } from "./graph-nodes-shared.ts";

const DIM = 1024;
const IMPORTANCE = 0.3;
const LONG_AGO = "2020-01-01 00:00:00";

let db: Database;
let store: SqliteMemoryStore;
let cursor = 0;

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: DIM });
  store = new SqliteMemoryStore(db, new Bgem3Embedder());
  cursor = 0;
});

afterEach(() => {
  db.close();
});

async function vitalityOf(args: {
  sourceType?: "auto_capture" | "document_chunk" | "llm_extract";
  metadata?: Record<string, unknown>;
}): Promise<number> {
  const embedding = new Float32Array(DIM);
  embedding[cursor++] = 1;
  const id = await store.addNode({
    content: `오래된 노드 ${cursor}`,
    importance: IMPORTANCE,
    embedding,
    ...(args.sourceType ? { sourceType: args.sourceType } : {}),
    ...(args.metadata ? { metadata: args.metadata } : {}),
  });
  db.prepare("UPDATE knowledge_nodes SET last_accessed_at = ? WHERE id = ?").run(LONG_AGO, id);
  const node = await store.getNode(id);
  if (!node) throw new Error(`노드 ${id} 를 읽지 못했습니다`);
  const vitality = toGraphNode(node).vitality;
  if (vitality === undefined) throw new Error(`노드 ${id} 에 vitality 가 없습니다`);
  return vitality;
}

describe("toGraphNode vitality — 자동 휴지통 보호 경계와 같다", () => {
  test("오래된 원본·청크는 손 보호 노드와 같은 생명력, 같은 나이의 정규식 조각·추출 문장은 더 낮다", async () => {
    // 기준: 이미 보호로 판정되던 손 보호 노드(시간 감쇠 면제)의 생명력
    const protectedValue = await vitalityOf({ sourceType: "auto_capture", metadata: { source: "regex", is_protected: true } });

    expect(await vitalityOf({})).toBe(protectedValue);
    expect(await vitalityOf({ sourceType: "document_chunk" })).toBe(protectedValue);

    expect(await vitalityOf({ sourceType: "auto_capture", metadata: { source: "regex" } })).toBeLessThan(protectedValue);
    expect(await vitalityOf({ sourceType: "llm_extract" })).toBeLessThan(protectedValue);
  });
});
