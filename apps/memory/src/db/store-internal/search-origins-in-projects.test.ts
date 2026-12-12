/**
 * search-origins-in-projects.test.ts — 같은 프로젝트 값 묶음의 원본만 보는 vec0 KNN
 * (searchOriginsByVectorInProjects, 2026-12-08 단계 B 설계 3.3·3.7).
 *
 * search-repository.test.ts 가 800줄을 넘어 이 함수의 테스트는 이 파일에 둔다. 실제 bun:sqlite +
 * sqlite-vec + Bgem3Embedder 통합 검증이다(Mock 객체 금지). 글은 전부 새로 지어낸 글이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../migrations.ts";
import { SqliteMemoryStore } from "../store.ts";
import type { AddNodeArgs } from "./args-types.ts";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => db.close());

const QUERY = "가상 탐사선의 착륙 지점은 북쪽 분화구로 정했다.";
const GROUP_ID = "prj_virtualgroup";
const GROUP_LEGACY = "가상그룹";
const OUTSIDER = "prj_outsider";

async function seed(): Promise<{ targetId: number; derivedId: number }> {
  const outsiders: AddNodeArgs[] = Array.from({ length: 200 }, (_, i) => ({
    content: `${QUERY} 외부 사본 ${i}번`,
    project_id: OUTSIDER,
  }));
  await store.addNodesBatch(outsiders);
  const fillers: AddNodeArgs[] = Array.from({ length: 49 }, (_, i) => ({
    content: `가상 창고 일지 ${i}번: 선반 ${i % 7}칸의 상자를 옮기고 먼지를 닦았다.`,
    project_id: i % 2 === 0 ? GROUP_ID : GROUP_LEGACY,
  }));
  await store.addNodesBatch(fillers);
  const targetId = await store.addNode({
    content: "착륙 지점은 북쪽 분화구로 결정했고 예비 지점은 남쪽 평원이다.",
    project_id: GROUP_LEGACY,
  });
  // 원본보다 질의에 더 가까운 파생물(청크) — 원본만 보는 질의는 이것을 돌려주면 안 된다.
  const derivedId = await store.addNode({
    content: QUERY,
    sourceType: "document_chunk",
    project_id: GROUP_ID,
    metadata: { parentNodeId: targetId, chunkIndex: 0 },
  });
  return { targetId, derivedId };
}

describe("searchOriginsByVectorInProjects — 여러 값 묶음 + 원본 조건", () => {
  test("여러 값 IN 하위 질의는 통과 집합이 k 보다 커도 맞게 찾는다", async () => {
    const { targetId, derivedId } = await seed();
    const queryVec = await embedder.embed(QUERY);

    // 전제: 전역 1위는 같은 본문의 파생물이고, 그 아래 상위 20개는 모두 바깥 프로젝트 노드다
    // (파생물과 바깥 노드가 전역 상위를 차지해 묶음의 원본은 전역 상위에 없다).
    const global = await store.searchByVectorRaw(queryVec, 21);
    expect(global[0]!.nodeId).toBe(derivedId);
    for (const hit of global.slice(1)) {
      expect((await store.getNode(hit.nodeId))!.projectId).toBe(OUTSIDER);
    }

    const hits = await store.searchOriginsByVectorInProjects(queryVec, 1, [GROUP_ID, GROUP_LEGACY]);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.nodeId).toBe(targetId);
    expect(hits[0]!.nodeId).not.toBe(derivedId);
  });

  test("묶음의 값 하나만 주면 그 값으로 저장된 원본만 본다", async () => {
    const { targetId } = await seed();
    const queryVec = await embedder.embed(QUERY);
    const hits = await store.searchOriginsByVectorInProjects(queryVec, 1, [GROUP_ID]);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.nodeId).not.toBe(targetId);
    expect((await store.getNode(hits[0]!.nodeId))!.projectId).toBe(GROUP_ID);
  });

  test("null 은 무소속 원본만, 빈 묶음은 빈 결과", async () => {
    await seed();
    const globalOrigin = await store.addNode({ content: "프로젝트 없는 가상 메모: 착륙 지점 회의는 다음 주다." });
    const queryVec = await embedder.embed(QUERY);
    const hits = await store.searchOriginsByVectorInProjects(queryVec, 1, null);
    expect(hits.map((h) => h.nodeId)).toEqual([globalOrigin]);
    expect(await store.searchOriginsByVectorInProjects(queryVec, 1, [])).toEqual([]);
  });
});
