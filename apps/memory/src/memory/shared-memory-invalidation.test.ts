/**
 * shared-memory-invalidation.test.ts — 연쇄 철회의 보존 판단(T-a)과 끝의 충돌 재판정(2026-12-08 단계 C 설계 5.3·5.4, 작업 C-4).
 *
 * T-a: 상태가 active 또는 disputed 인 의존 기억은 유효기간과 무관하게 "다른 살아 있는 근거"가 있는지 판단받는다. 옛 규칙은
 * disputed·기간이 끝난 의존 기억을 판단에서 빼서, 다른 근거가 살아 있어도 함께 철회했다.
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 retractSharedMemory·editNodeContent. 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { CONFLICT_RECONCILE_EDIT_SOURCE } from "./conflict-status.ts";
import { retractSharedMemory } from "./shared-memory-mutations.ts";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => { db = openMemoryDatabase(":memory:"); store = new SqliteMemoryStore(db, embedder); });
afterEach(() => db.close());

const ACTOR = "client-tester";

async function sharedState(id: number) {
  return (await store.getNode(id))!.metadata.sharedMemory as Record<string, unknown>;
}

describe("연쇄 철회의 보존 판단(T-a)", () => {
  test("disputed 의존 기억도 다른 근거가 살아 있으면 보존", async () => {
    const first = await store.addNode({ content: "가상 실험실의 첫 측정은 섭씨 이십 도였다" });
    const second = await store.addNode({ content: "가상 실험실의 둘째 측정도 섭씨 이십 도였다" });
    const dependent = await store.addNode({ content: "가상 실험실 온도는 섭씨 이십 도로 유지된다",
      metadata: { sharedMemory: { status: "disputed", revision: 1, evidenceRefs: [first, second] } } });
    const result = await retractSharedMemory(store, { nodeId: first, expectedRevision: 0, requestId: "retract-first", actor: ACTOR });
    expect(result.affectedNodeIds).toEqual([first]);
    expect(await sharedState(dependent)).toEqual({ status: "disputed", revision: 1, evidenceRefs: [first, second] });
  });

  test("기간이 끝난 의존 기억도 같다", async () => {
    const first = await store.addNode({ content: "가상 정원의 첫 관찰은 봄에 꽃이 핀다는 것이다" });
    const second = await store.addNode({ content: "가상 정원의 둘째 관찰도 봄에 꽃이 핀다는 것이다" });
    const expired = { status: "active", revision: 0, validUntil: "2020-01-01T00:00:00Z", evidenceRefs: [first, second] };
    const dependent = await store.addNode({ content: "가상 정원의 꽃은 봄에 핀다", metadata: { sharedMemory: expired } });
    const result = await retractSharedMemory(store, { nodeId: first, expectedRevision: 0, requestId: "retract-first", actor: ACTOR });
    expect(result.affectedNodeIds).toEqual([first]);
    expect(await sharedState(dependent)).toEqual(expired);
  });

  test("다른 근거가 없으면 disputed 의존 기억도 철회된다(지금 규칙 유지)", async () => {
    const only = await store.addNode({ content: "가상 다리의 유일한 점검 기록" });
    const dependent = await store.addNode({ content: "가상 다리는 안전하다",
      metadata: { sharedMemory: { status: "disputed", revision: 1, evidenceRefs: [only] } } });
    const result = await retractSharedMemory(store, { nodeId: only, expectedRevision: 0, requestId: "retract-only", actor: ACTOR });
    expect(result.affectedNodeIds).toEqual([only, dependent]);
    expect(await sharedState(dependent)).toMatchObject({ status: "retracted", invalidatedBy: only });
  });
});

describe("연쇄 철회 끝의 충돌 재판정", () => {
  test("편집이 일으킨 연쇄 철회로 사라진 추출 문장의 disputed 상대가 풀리고, 이력의 행위자는 편집자다", async () => {
    const origin = await store.addNode({ content: "가상 학교 축제는 오월에 연다. 장소는 운동장이다." });
    const child = await store.addNode({ content: "가상 학교 축제는 오월에 연다", sourceType: "llm_extract" });
    await store.addEdge({ sourceId: child, targetId: origin, relation: "merged_into", provenance: "system", sourceNodeId: child, weight: 1 });
    const disputed = await store.addNode({ content: "가상 학교 축제는 시월에 연다",
      metadata: { sharedMemory: { status: "disputed", revision: 1 } } });
    await store.addEdge({ sourceId: disputed, targetId: child, relation: "contradicts", provenance: "system", sourceNodeId: disputed, weight: 0.7 });
    const edited = await store.editNodeContent({ nodeId: origin, content: "가상 학교 축제는 유월에 연다. 장소는 강당이다.", editor: "dashboard-owner" });
    expect(edited!.affectedNodeIds).toEqual([origin, child]);
    expect(await sharedState(disputed)).toMatchObject({ status: "active", revision: 2 });
    expect(db.query("SELECT editor FROM memory_revisions WHERE old_node_id = ? AND edit_source = ?")
      .all(disputed, CONFLICT_RECONCILE_EDIT_SOURCE)).toEqual([{ editor: "dashboard-owner" }]);
  });
});
