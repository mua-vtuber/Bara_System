/**
 * mcp/response-shape.test.ts — MCP 응답에서 중복 칸만 빼는지(단계 E 설계 4.2). 순수 함수 시험.
 */

import { describe, expect, test } from "bun:test";
import { shapeMemoryForMcp, shapeSearchResponseForMcp, shapeStoreResultForMcp } from "./response-shape.ts";

describe("shapeSearchResponseForMcp", () => {
  const full = {
    query: "배포 날짜", count: 2, results: [{ id: 1 }, { id: 2 }], searchMode: "hybrid",
    processing_info: { totalFound: 5, afterFiltering: 3, returned: 2, trimmedByBudget: 1 },
    context: { memoryBlock: "블록", tokensUsed: 10, memoriesIncluded: 2, memoriesTrimmed: 1 },
  };

  test("full: query·count·context.memoriesTrimmed 만 빠지고 나머지는 같다", () => {
    const out = shapeSearchResponseForMcp(full);
    expect("query" in out).toBe(false);
    expect("count" in out).toBe(false);
    expect(out.context).toEqual({ memoryBlock: "블록", tokensUsed: 10, memoriesIncluded: 2 });
    expect(out.results).toEqual(full.results);
    expect(out.processing_info).toEqual(full.processing_info);
    expect(out.searchMode).toBe("hybrid");
  });

  test("index: count 가 빠지고 results 는 그대로", () => {
    const out = shapeSearchResponseForMcp({
      query: "q", responseMode: "index", count: 1, results: [{ id: 3 }], processing_info: { returned: 1, trimmedByBudget: 0 },
    });
    expect("count" in out).toBe(false);
    expect(out.results).toEqual([{ id: 3 }]);
  });

  test("count 가 results 길이나 returned 와 다르면 지우지 않고 남긴다", () => {
    const out = shapeSearchResponseForMcp({ ...full, count: 9 });
    expect(out.count).toBe(9);
  });

  test("memoriesTrimmed 가 trimmedByBudget 과 다르면 남긴다", () => {
    const out = shapeSearchResponseForMcp({ ...full, context: { memoriesTrimmed: 4 } });
    expect(out.context).toEqual({ memoriesTrimmed: 4 });
  });

  test("들어온 객체를 바꾸지 않는다", () => {
    const copy = structuredClone(full);
    shapeSearchResponseForMcp(full);
    expect(full).toEqual(copy);
  });
});

describe("shapeMemoryForMcp", () => {
  const state = { status: "active", revision: 1, assertionKind: "user_statement" };

  test("metadata.sharedMemory 가 바깥 sharedMemory 와 같으면 뺀다", () => {
    const out = shapeMemoryForMcp({ id: 1, metadata: { inputKind: "general", sharedMemory: { ...state } }, sharedMemory: state });
    expect(out.metadata as Record<string, unknown>).toEqual({ inputKind: "general" });
    expect(out.sharedMemory).toEqual(state);
  });

  test("값이 다르면(파생 기억의 부모 복사본 등) 남긴다", () => {
    const meta = { sharedMemory: { ...state, evidenceRefs: ["a"] } };
    const out = shapeMemoryForMcp({ metadata: meta as Record<string, unknown>, sharedMemory: state });
    expect(out.metadata.sharedMemory).toEqual(meta.sharedMemory);
  });

  test("metadata 에 sharedMemory 가 없으면 그대로", () => {
    const out = shapeMemoryForMcp({ metadata: { tags: [] }, sharedMemory: state });
    expect(out.metadata).toEqual({ tags: [] });
  });
});

describe("shapeStoreResultForMcp", () => {
  test("originNodeId·node 만 빠진다(memory 갈래)", () => {
    const out = shapeStoreResultForMcp({ type: "memory", id: 5, originNodeId: 5, cacheHit: false, node: { content: "본문" }, projectId: null });
    expect(out).toEqual({ type: "memory", id: 5, cacheHit: false, projectId: null });
  });

  test("entity_patch 갈래도 originNodeId 가 빠지고 id:null 은 남는다", () => {
    const out = shapeStoreResultForMcp({ type: "entity_patch", id: null, originNodeId: null, nodeIds: [] });
    expect(out).toEqual({ type: "entity_patch", id: null, nodeIds: [] });
  });
});
