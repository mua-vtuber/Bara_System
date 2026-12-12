/**
 * node-repo-active-chunks.test.ts — listOriginsWithActiveChunks: 리랭커가 "첫 창만 채점할 원본"을 계보로 고르는 조회
 * (단계 D 설계 5.3). 실제 SQLite 와 실제 bge-m3 를 쓴다. 판정만 보는 행은 임베딩을 데이터로 넣는다(모델 계산 없음).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../migrations.ts";
import { SqliteMemoryStore } from "../store.ts";
import type { SourceType } from "../../memory/types.ts";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

describe("NodeRepository.listOriginsWithActiveChunks", () => {
  let db: Database;
  let store: SqliteMemoryStore;
  const FIXTURE_EMBEDDING = new Float32Array(1024).fill(1 / 32);
  let serial = 0;

  beforeEach(() => {
    db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
    store = new SqliteMemoryStore(db, embedder);
  });
  afterEach(() => {
    db.close();
  });

  function node(sourceType: SourceType, metadata: Record<string, unknown> = {}): Promise<number> {
    serial += 1;
    return store.addNode({ content: `청크 계보 fixture ${serial}`, sourceType, metadata, embedding: FIXTURE_EMBEDDING });
  }
  async function chunkOf(origin: number, metadata: Record<string, unknown> = {}): Promise<number> {
    const id = await node("document_chunk", metadata);
    await store.addEdge({ sourceId: id, targetId: origin, relation: "parent_of", provenance: "system", sourceNodeId: id, weight: 1 });
    return id;
  }

  test("활성 청크가 있는 원본만 고르고, 휴지통 청크·철회된 청크·청크 아닌 parent_of 자식은 세지 않는다", async () => {
    const live = await node("auto_capture");
    await chunkOf(live);
    const trashedOnly = await node("auto_capture");
    const trashedChunk = await chunkOf(trashedOnly);
    const retractedOnly = await node("auto_capture");
    await chunkOf(retractedOnly, { sharedMemory: { status: "retracted", revision: 1, assertionKind: "unknown", invalidatedBy: retractedOnly } });
    const captionParent = await node("image_asset");
    const caption = await node("image_caption");
    await store.addEdge({ sourceId: caption, targetId: captionParent, relation: "parent_of", provenance: "system", sourceNodeId: caption, weight: 1 });
    const plain = await node("user_explicit");
    await store.trashNodes([trashedChunk], "selected_only");

    const found = store.nodeRepo.listOriginsWithActiveChunks([live, trashedOnly, retractedOnly, captionParent, plain, 999_999]);
    expect([...found]).toEqual([live]);
  });

  test("500개를 넘는 id 묶음도 나눠 물어 빠짐없이 고른다", async () => {
    const origins: number[] = [];
    for (let i = 0; i < 3; i++) {
      const origin = await node("auto_capture");
      await chunkOf(origin);
      origins.push(origin);
    }
    const filler = Array.from({ length: 1200 }, (_, i) => 100_000 + i);
    const ids = [filler.slice(0, 600), origins[0]!, filler.slice(600), origins[1]!, origins[2]!].flat();
    const found = store.nodeRepo.listOriginsWithActiveChunks(ids);
    expect([...found].sort((a, b) => a - b)).toEqual([...origins].sort((a, b) => a - b));
  });

  test("빈 묶음은 쿼리 없이 빈 집합", () => {
    expect(store.nodeRepo.listOriginsWithActiveChunks([]).size).toBe(0);
  });
});
