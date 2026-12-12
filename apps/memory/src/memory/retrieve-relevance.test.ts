/**
 * retrieve-relevance.test.ts — attachRelevanceCosine 의 계산 규칙(작업 D1b).
 *
 * 저장 벡터 조회는 실제 SQLite(:memory:) + sqlite-vec 저장소로 한다(mock 없음). 벡터 값은 정규화되지 않은
 * 데이터 fixture 를 직접 넣어 "정규화를 가정하지 않는다"를 확인한다.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../db/migrations.ts";
import { getVectorsByIds } from "../db/store-internal/search-repo-vec-fts.ts";
import { attachRelevanceCosine, RelevanceCosineError } from "./retrieve-relevance.ts";
import type { RetrievalResult } from "./retriever.ts";

const DIM = 1024;

function vec(values: Record<number, number>): Float32Array {
  const v = new Float32Array(DIM);
  for (const [i, x] of Object.entries(values)) v[Number(i)] = x;
  return v;
}

function resultFor(id: number, components: Record<string, number> = {}): RetrievalResult {
  return { node: { id, content: `n${id}` }, score: 0.1, sources: ["fts"], components } as unknown as RetrievalResult;
}

/** vec_nodes 에 직접 넣은 벡터를 저장소의 실제 묶음 조회 함수(getVectorsByIds)로 읽는다. */
function storeOver(db: Database) {
  return { getVectorsByIds: (ids: readonly number[]) => getVectorsByIds(db, ids) };
}

describe("attachRelevanceCosine", () => {
  let db: Database;
  beforeEach(() => {
    db = openMemoryDatabase(":memory:", { embeddingDim: DIM });
  });
  afterEach(() => db.close());

  function putVector(nodeId: number, v: Float32Array): void {
    db.prepare("INSERT INTO vec_nodes(node_id, embedding) VALUES (?, ?)").run(nodeId, new Uint8Array(v.buffer));
  }

  test("벡터 통로 값이 있으면 그대로, 없으면 저장 벡터로 계산(정규화 가정 없음)", async () => {
    putVector(2, vec({ 0: 3, 1: 4 })); // 길이 5, 질의와 cosine 0.6
    const query = vec({ 0: 2 }); // 길이 2 (정규화 안 됨)
    const out = await attachRelevanceCosine(
      [resultFor(1, { vectorRawCosine: 0.77 }), resultFor(2)],
      query,
      storeOver(db),
    );
    expect(out[0]!.components.relevanceCosine).toBe(0.77);
    expect(out[1]!.components.relevanceCosine!).toBeCloseTo(0.6, 6);
  });

  test("저장 벡터가 없으면 칸을 비워 둔다(0 으로 바꾸지 않음)", async () => {
    const out = await attachRelevanceCosine([resultFor(9)], vec({ 0: 1 }), storeOver(db));
    expect(out[0]!.components.relevanceCosine).toBeUndefined();
  });

  test("순서·점수·다른 칸은 그대로, 입력 객체는 고치지 않는다", async () => {
    putVector(2, vec({ 1: 1 }));
    const input = [resultFor(2, { rrf: 0.5 }), resultFor(1, { vectorRawCosine: 0.5 })];
    const out = await attachRelevanceCosine(input, vec({ 0: 1, 1: 1 }), storeOver(db));
    expect(out.map((r) => r.node.id)).toEqual([2, 1]);
    expect(out[0]!.components.rrf).toBe(0.5);
    expect(input[0]!.components.relevanceCosine).toBeUndefined();
  });

  test("길이 0 저장 벡터는 노드 번호를 적은 오류", async () => {
    putVector(3, vec({}));
    await expect(attachRelevanceCosine([resultFor(3)], vec({ 0: 1 }), storeOver(db))).rejects.toThrow(RelevanceCosineError);
    await expect(attachRelevanceCosine([resultFor(3)], vec({ 0: 1 }), storeOver(db))).rejects.toThrow(/node 3/);
  });

  test("빈 입력이면 빈 배열", async () => {
    expect(await attachRelevanceCosine([], vec({ 0: 1 }), storeOver(db))).toEqual([]);
  });
});
