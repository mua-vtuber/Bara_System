/**
 * server-internal/routes/search-full-status.int.test.ts — full 모드의 자식 → 부모 치환에도 상태 필터를 건다
 * (2026-12-08 작업 E2x, E2a 검증 1번).
 *
 * 검색은 맞은 노드 자신의 상태로만 거른다. 추출 문장·캡션은 active 인데 원본(부모)만 disputed 일 수 있고,
 * full 은 자식을 부모로 바꿔 싣는다. 요청한 상태에 없는 부모가 줄로 나오면 안 된다 — index 접기와 같은 기준이다.
 *
 * 실제 SQLite + 실제 bge-m3 + 실제 retriever. 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../../embedding/factory.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { SearchCache } from "../../memory/search-cache.ts";
import type { SharedMemoryStatus } from "../../memory/shared-memory-contract.ts";
import type { MemoryApiDeps } from "../types.ts";
import { runSearchPipeline } from "./search-service.ts";

const MODEL_LOAD_TIMEOUT_MS = 360_000;
const TEST_TIMEOUT_MS = 120_000;
const OLD_ACCESS = "2020-01-01 00:00:00";
const QUERY = "옥상 양봉장 벌통 점검 주기";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
}, MODEL_LOAD_TIMEOUT_MS);

let db: Database;
let store: SqliteMemoryStore;
let deps: MemoryApiDeps;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
  deps = { cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), searchCache: new SearchCache() };
});
afterEach(() => db.close());

function setStatus(id: number, status: SharedMemoryStatus): void {
  db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?")
    .run(JSON.stringify({ sharedMemory: { status, revision: 0, assertionKind: "unknown" } }), id);
}

function access(id: number): { count: number; at: string } {
  return db.query("SELECT access_count AS count, last_accessed_at AS at FROM knowledge_nodes WHERE id = ?")
    .get(id) as { count: number; at: string };
}

function resetAccess(ids: number[]): void {
  for (const id of ids) {
    db.query("UPDATE knowledge_nodes SET last_accessed_at = ?, access_count = 0 WHERE id = ?").run(OLD_ACCESS, id);
  }
}

async function search(responseMode: "full" | "index", statuses: SharedMemoryStatus[]): Promise<number[]> {
  const res = await runSearchPipeline(
    deps, { query: QUERY, limit: 20, responseMode, status: statuses } as never, new URLSearchParams(), { applyResultFloor: false },
  );
  return (res.results as Array<{ id: number }>).map((r) => r.id);
}

/** disputed 원본과, 그 원본에서 나온 active 추출 문장. */
async function disputedOriginWithActiveExtract(): Promise<{ origin: number; extract: number }> {
  const origin = await store.addNode({ content: "벌통 관리 기록 전체. 여러 주제가 섞여 있다.", sourceType: "auto_capture" });
  const extract = await store.addNode({
    content: "옥상 양봉장의 벌통은 열흘에 한 번 점검한다.",
    sourceType: "llm_extract",
    provenance: { kind: "derived", parentId: origin, relation: "merged_into", edgeProvenance: "system" },
  });
  setStatus(origin, "disputed");
  return { origin, extract };
}

/** disputed 이미지 원본과, 그 이미지에 붙은 active 캡션. */
async function disputedImageWithActiveCaption(): Promise<{ image: number; caption: number }> {
  const sha = "d".repeat(64);
  const image = await store.addNode({ content: "이미지 자산", sourceType: "image_asset", metadata: { asset_sha256: sha } });
  const caption = await store.addImageCaption({ parentNodeId: image, assetSha256: sha, caption: "옥상 양봉장 벌통 점검 장면", captionRole: "auto" });
  setStatus(image, "disputed");
  return { image, caption };
}

describe("full — 부모로 바꾼 줄의 상태는 요청한 상태 목록을 따른다", () => {
  test("active 추출 문장 + disputed 원본: status [active, superseded] 면 부모 줄이 없고, disputed 를 넣으면 부모 줄이 있다", async () => {
    const { origin, extract } = await disputedOriginWithActiveExtract();

    const without = await search("full", ["active", "superseded"]);
    expect(without).not.toContain(origin);
    expect(without).not.toContain(extract); // 자식을 대신 남기지 않는다.

    const withDisputed = await search("full", ["active", "disputed"]);
    expect(withDisputed).toContain(origin);
    expect(withDisputed).not.toContain(extract);
  }, TEST_TIMEOUT_MS);

  test("index 와 줄 id 집합의 상태 기준이 같다", async () => {
    await disputedOriginWithActiveExtract();
    for (const statuses of [["active", "superseded"], ["active", "disputed"]] as SharedMemoryStatus[][]) {
      const full = await search("full", statuses);
      const index = await search("index", statuses);
      expect(new Set(full)).toEqual(new Set(index));
    }
  }, TEST_TIMEOUT_MS);

  test("캡션 → 이미지 원본 치환에도 같은 재검사가 걸린다", async () => {
    const { image, caption } = await disputedImageWithActiveCaption();

    const without = await search("full", ["active", "superseded"]);
    expect(without).not.toContain(image);
    expect(without).not.toContain(caption);

    const withDisputed = await search("full", ["active", "disputed"]);
    expect(withDisputed).toContain(image);
    expect(withDisputed).not.toContain(caption);
  }, TEST_TIMEOUT_MS);

  test("status 를 주지 않으면 지금 동작 그대로 — active 원본으로 바뀐 줄이 나오고 disputed 원본은 기본 보기가 파생물까지 숨긴다", async () => {
    const live = await store.addNode({ content: "벌통 관리 기록 전체. 여러 주제가 섞여 있다.", sourceType: "auto_capture" });
    const liveExtract = await store.addNode({
      content: "옥상 양봉장의 벌통은 열흘에 한 번 점검한다.",
      sourceType: "llm_extract",
      provenance: { kind: "derived", parentId: live, relation: "merged_into", edgeProvenance: "system" },
    });
    const res = await runSearchPipeline(deps, { query: QUERY, limit: 20 } as never, new URLSearchParams(), { applyResultFloor: false });
    const ids = (res.results as Array<{ id: number }>).map((r) => r.id);
    expect(ids).toContain(live);
    expect(ids).not.toContain(liveExtract);

    const { origin, extract } = await disputedOriginWithActiveExtract();
    const hidden = (await runSearchPipeline(deps, { query: QUERY, limit: 20 } as never, new URLSearchParams(), { applyResultFloor: false }))
      .results as Array<{ id: number }>;
    expect(hidden.map((r) => r.id)).not.toContain(origin);
    expect(hidden.map((r) => r.id)).not.toContain(extract);
  }, TEST_TIMEOUT_MS);

  test("contextBudget 을 주면 문맥 글에도 빠진 줄의 자식 글이 남지 않는다(판정 R95·R108)", async () => {
    const { origin, extract } = await disputedOriginWithActiveExtract();
    const contextOf = async (statuses: SharedMemoryStatus[]) => {
      const res = await runSearchPipeline(
        deps, { query: QUERY, limit: 20, status: statuses, contextBudget: 2000 } as never, new URLSearchParams(), { applyResultFloor: false },
      );
      const context = res.context as { memoryBlock: string; memoriesIncluded: number; memoriesTrimmed: number } | undefined;
      const info = res.processing_info as { trimmedByBudget: number };
      return { ids: (res.results as Array<{ id: number }>).map((r) => r.id), context, info };
    };

    const without = await contextOf(["active", "superseded"]);
    expect(without.ids).not.toContain(origin);
    // 줄이 하나도 없으면 문맥도 비어야 한다 — 자식 글("열흘에 한 번")이 문맥에 남으면 상태 필터를 어긴 글이 실린 것이다.
    expect(without.context?.memoryBlock ?? "").not.toContain("열흘에 한 번 점검한다");
    expect(without.context?.memoryBlock ?? "").not.toContain(`#${extract} `);
    expect(without.context?.memoriesIncluded ?? 0).toBe(0);
    // 빠진 자식은 예산 때문에 잘린 것이 아니다.
    expect(without.info.trimmedByBudget).toBe(0);

    // 부모 상태를 요청하면 그 줄로 실린 자식 글(맞은 문장)이 문맥에 그대로 든다 — 지금 동작 그대로.
    const withDisputed = await contextOf(["active", "disputed"]);
    expect(withDisputed.ids).toContain(origin);
    expect(withDisputed.context?.memoryBlock).toContain("열흘에 한 번 점검한다");
  }, TEST_TIMEOUT_MS);

  test("접근 기록 — 빠진 줄의 자식은 갱신하지 않고, 부모를 넣어 실린 줄의 자식은 갱신한다", async () => {
    const { origin, extract } = await disputedOriginWithActiveExtract();
    resetAccess([origin, extract]);

    await search("full", ["active", "superseded"]);
    expect(access(extract).count).toBe(0);
    expect(access(extract).at).toBe(OLD_ACCESS);
    expect(access(origin).count).toBe(0);

    await search("full", ["active", "disputed"]);
    expect(access(origin).count).toBe(1);
    expect(access(extract).count).toBe(1);
  }, TEST_TIMEOUT_MS);
});
