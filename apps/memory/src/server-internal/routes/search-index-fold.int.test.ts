/**
 * server-internal/routes/search-index-fold.int.test.ts — index 의 파생물 접기(2026-12-08 단계 E 설계 3.3·3.5, 판정 R55·R58).
 *
 * 설계 3.5 는 이 시험들을 search-index-mode.test.ts 에 두라고 했지만 그 파일이 이미 800줄을 넘어 새 파일에 둔다.
 *
 * 두 층으로 본다:
 *   - 조립 층(assembleIndexList): 실제 SQLite 의 실제 노드로 순서 근거 칸(D1c 가 정한 score / UNSCORED_RANK /
 *     rerankPartial / positionPreserved)을 지닌 줄을 만들어 넣고, 섞인 접기·이미지 자리·칸 규칙을 결정적으로 본다.
 *     실제 리랭커로는 어느 후보가 채점 구역에 들지 정할 수 없어서다.
 *   - 파이프라인 층(runSearchPipeline): 실제 bge-m3 + 실제 retriever 로 limit 이 "서로 다른 기억 수"인지,
 *     접은 뒤 모자라도 다시 검색하지 않는지, 실제 리랭커(쌍 수 상한을 작게)에서 score 있는 줄이 내림차순인지.
 *
 * 리랭커 순서 칸이 붙은 행은 데이터 fixture 다(인터페이스 가짜 구현이 아니다). 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../../embedding/factory.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { HybridRetriever, type RetrievalResult } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { SearchCache } from "../../memory/search-cache.ts";
import { Reranker } from "../../memory/reranker.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemoryApiDeps } from "../types.ts";
import { saveTextInput } from "../save-input.ts";
import { runSearchPipeline } from "./search-service.ts";
import { UNSCORED_RANK, type RankedRow } from "./search-post-process.ts";
import type { RowRankFields } from "../types.ts";
import { readAncillaryVisibility } from "./search-ancillary-visibility.ts";
import {
  assembleIndexList,
  buildOneLine,
  MATCHED_VIA_EXCERPT_MAX_CHARS,
  MATCHED_VIA_MAX_ITEMS,
  TRUNCATION_SUFFIX,
  type SearchIndexItem,
} from "./search-index-mode.ts";

const MODEL_LOAD_TIMEOUT_MS = 360_000;
const E2E_TIMEOUT_MS = 120_000;
/** 문단마다 청크 하나가 되게 작은 청크 한도(derived-origin.test.ts 와 같은 값). */
const PARAGRAPH_CHUNKING = { tokenCap: 80, minChunkTokens: 1 };
const QUERY = "베란다 텃밭 방울토마토 물주기";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
}, MODEL_LOAD_TIMEOUT_MS);

let db: Database;
let store: SqliteMemoryStore;
let deps: MemoryApiDeps;
let retrieveCalls = 0;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
  const retriever = new HybridRetriever(store, embedder);
  retrieveCalls = 0;
  const realRetrieve = retriever.retrieveWithStats.bind(retriever);
  // 파이프라인이 부르는 실제 retrieveWithStats 를 감싸 호출 횟수만 센다(반환값·동작은 그대로 — counting spy).
  retriever.retrieveWithStats = ((query, options) => {
    retrieveCalls += 1;
    return realRetrieve(query, options);
  }) as typeof retriever.retrieveWithStats;
  deps = { cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever, assembler: new ContextAssembler(), searchCache: new SearchCache() };
});
afterEach(() => db.close());

/** 긴 글 하나를 실제 저장 경로로 넣고 원본·청크 id 를 돌려준다(문단마다 청크 하나). */
async function saveLong(paragraphs: string[]): Promise<{ origin: number; chunks: number[] }> {
  const saved = await saveTextInput(store, {
    content: paragraphs.join("\n\n"), source: "dashboard:manual", author: "owner", force: true,
    aiRecordsDecompose: false, chunking: PARAGRAPH_CHUNKING,
  });
  if (saved.originNodeId === null) throw new Error("긴 글 원본이 저장되지 않았다");
  expect(saved.chunkNodeIds).toHaveLength(paragraphs.length);
  return { origin: saved.originNodeId, chunks: saved.chunkNodeIds };
}

function paragraphsAbout(topic: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${topic} 기록 ${i + 1}번째 문단. 이 문단은 ${i + 1}일차 관찰을 적는다.`);
}

/** 조립 층 입력 줄 — 실제 노드에 D1c 의 순서 근거 칸을 붙인 데이터 fixture. */
async function row(id: number, rank: RowRankFields): Promise<RankedRow> {
  const node = await store.getNode(id);
  if (node === null) throw new Error(`노드 ${id} 가 없다`);
  return { result: { node, score: 0, sources: [] } as unknown as RetrievalResult, rank };
}

async function assemble(rows: RankedRow[], limit: number) {
  return assembleIndexList(store, rows, readAncillaryVisibility(store, undefined, false), limit);
}

function expectScoredDescending(items: readonly SearchIndexItem[]): void {
  const scores = items.flatMap((item) => (item.score === undefined ? [] : [item.score]));
  for (let i = 1; i < scores.length; i++) expect(scores[i]!).toBeLessThanOrEqual(scores[i - 1]!);
}

describe("조립 층 — 섞인 접기와 이미지 자리(줄 칸 = 맨 먼저 나온 구성원)", () => {
  test("채점 구성원 + 꼬리 구성원 → 채점 값, 꼬리만 → rerankScored:false, 부분 채점이 먼저 → rerankPartial", async () => {
    const a = await saveLong(paragraphsAbout("방울토마토 물주기", 2));
    const c = await saveLong(paragraphsAbout("상추 솎아내기", 2));
    const d = await saveLong(paragraphsAbout("바질 순지르기", 2));
    const b = await store.addNode({ content: "고추 지지대는 장마 전에 세운다." });

    const rows = [
      await row(d.chunks[0]!, { score: 0.95, rerankPartial: true }),
      await row(a.chunks[0]!, { score: 0.9 }),
      await row(b, { score: 0.8 }),
      await row(d.origin, { score: 0.7 }),
      await row(a.chunks[1]!, UNSCORED_RANK),
      await row(c.chunks[0]!, UNSCORED_RANK),
      await row(c.chunks[1]!, UNSCORED_RANK),
    ];
    const { items, touchIds, foldMembers } = await assemble(rows, 10);

    expect(items.map((item) => item.id)).toEqual([d.origin, a.origin, b, c.origin]);
    const [lineD, lineA, lineB, lineC] = items;
    expect(lineD).toMatchObject({ score: 0.95, rerankPartial: true });
    expect(lineA!.score).toBe(0.9);
    expect(lineA).not.toHaveProperty("rerankScored");
    expect(lineA!.matchedVia?.map((v) => v.id)).toEqual([a.chunks[0]!, a.chunks[1]!]);
    expect(lineB!.score).toBe(0.8);
    expect(lineC!.rerankScored).toBe(false);
    expect(lineC).not.toHaveProperty("score");
    expectScoredDescending(items);

    // 원본 자신이 맞은 줄(D)은 foldMembers 에 원본 id 도 들고, matchedVia 에는 원본이 없다.
    expect(foldMembers.get(d.origin)).toEqual([d.chunks[0]!, d.origin]);
    expect(lineD!.matchedVia?.map((v) => v.id)).toEqual([d.chunks[0]!]);
    expect(new Set(touchIds)).toEqual(new Set([d.origin, d.chunks[0]!, a.origin, ...a.chunks, b, c.origin, ...c.chunks]));
  }, E2E_TIMEOUT_MS);

  test("이미지 원본이 먼저 → positionPreserved, score 없음, 뒤에 맞은 캡션은 matchedVia", async () => {
    const x = await store.addNode({ content: "방울토마토 모종을 화분 두 개에 나눠 심었다." });
    const y = await store.addNode({ content: "물받이에 고인 물은 저녁에 버린다." });
    const sha = "f".repeat(64);
    const image = await store.addNode({ content: "이미지 자산", sourceType: "image_asset", metadata: { asset_sha256: sha } });
    const caption = await store.addImageCaption({ parentNodeId: image, assetSha256: sha, caption: "화분 속 초록 방울토마토 열매", captionRole: "auto" });

    const rows = [
      await row(x, { score: 0.9 }),
      await row(image, { positionPreserved: true }),
      await row(y, { score: 0.5 }),
      await row(caption, UNSCORED_RANK),
    ];
    const { items } = await assemble(rows, 10);
    expect(items.map((item) => item.id)).toEqual([x, image, y]);
    const imageLine = items[1]!;
    expect(imageLine.positionPreserved).toBe(true);
    expect(imageLine).not.toHaveProperty("score");
    expect(imageLine).not.toHaveProperty("rerankScored");
    expect(imageLine.matchedVia).toEqual([{ kind: "image_caption", id: caption, excerpt: "화분 속 초록 방울토마토 열매" }]);
    expectScoredDescending(items);
  }, E2E_TIMEOUT_MS);
});

describe("조립 층 — 캡션이 먼저, 비활성 원본", () => {
  test("캡션이 이미지 원본보다 먼저 → 줄은 이미지 자리, score 는 캡션의 점수, positionPreserved 없음", async () => {
    const sha = "e".repeat(64);
    const image = await store.addNode({ content: "이미지 자산", sourceType: "image_asset", metadata: { asset_sha256: sha } });
    const caption = await store.addImageCaption({ parentNodeId: image, assetSha256: sha, caption: "베란다 화분의 빨간 방울토마토", captionRole: "auto" });
    const other = await store.addNode({ content: "물받이에 고인 물은 저녁에 버린다." });

    const rows = [
      await row(caption, { score: 0.9 }),
      await row(other, { score: 0.7 }),
      await row(image, { positionPreserved: true }),
    ];
    const { items, foldMembers } = await assemble(rows, 10);
    expect(items.map((item) => item.id)).toEqual([image, other]);
    const imageLine = items[0]!;
    expect(imageLine.score).toBe(0.9);
    expect(imageLine).not.toHaveProperty("positionPreserved");
    expect(imageLine.matchedVia).toEqual([{ kind: "image_caption", id: caption, excerpt: "베란다 화분의 빨간 방울토마토" }]);
    expect(foldMembers.get(image)).toEqual([caption, image]);
    expectScoredDescending(items);
  }, E2E_TIMEOUT_MS);

  for (const status of ["disputed", "superseded", "retracted"] as const) {
    test(`includeInactive 에서 ${status} 원본에 접힌 줄은 원본의 status 를 단다`, async () => {
      const origin = await store.addNode({ content: "텃밭 물주기 방법을 정리한다." });
      const child = await store.addNode({
        content: "물은 흙 겉면이 마른 뒤에 준다.",
        sourceType: "llm_extract",
        provenance: { kind: "derived", parentId: origin, relation: "merged_into", edgeProvenance: "system" },
      });
      db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?")
        .run(JSON.stringify({ sharedMemory: { status, revision: 0, assertionKind: "unknown" } }), origin);
      const { items } = await assembleIndexList(
        store, [await row(child, { score: 0.8 })], readAncillaryVisibility(store, undefined, true), 10,
      );
      expect(items.map((item) => item.id)).toEqual([origin]);
      expect(items[0]!.status).toBe(status);
      expect(items[0]!.matchedVia?.map((v) => v.id)).toEqual([child]);
    }, E2E_TIMEOUT_MS);
  }
});

describe("조립 층 — limit 과 접근 기록 대상", () => {
  test("limit 은 접은 뒤 서로 다른 기억 수, 잘린 줄의 구성원은 touchIds 에 없다", async () => {
    const a = await saveLong(paragraphsAbout("방울토마토 물주기", 3));
    const b = await saveLong(paragraphsAbout("상추 솎아내기", 2));
    const rows = [
      await row(a.chunks[0]!, { score: 0.9 }),
      await row(a.chunks[1]!, { score: 0.85 }),
      await row(a.chunks[2]!, { score: 0.8 }),
      await row(b.chunks[0]!, { score: 0.7 }),
      await row(b.chunks[1]!, { score: 0.6 }),
    ];
    const { items, touchIds, foldMembers } = await assemble(rows, 1);
    expect(items.map((item) => item.id)).toEqual([a.origin]);
    expect(new Set(touchIds)).toEqual(new Set([a.origin, ...a.chunks]));
    for (const id of [b.origin, ...b.chunks]) expect(touchIds).not.toContain(id);
    expect([...foldMembers.keys()]).toEqual([a.origin]);
  }, E2E_TIMEOUT_MS);

  test("matchedVia 는 상한까지, 넘는 수는 matchedViaOmitted, 발췌는 글자 상한 안", async () => {
    // 짧은 메모 원본에 발췌 상한(80자)을 넘는 추출 문장 4개를 계보 엣지(저장소의 derived 출처)와 함께 단다.
    const origin = await store.addNode({ content: "텃밭 물주기 방법을 정리한다." });
    const children: number[] = [];
    for (let i = 1; i <= 4; i++) {
      children.push(await store.addNode({
        content: `${i}번째 추출 문장 — ${"물은 흙 겉면이 마른 뒤 화분 밑으로 흘러나올 때까지 충분히 준다 ".repeat(2)}`,
        sourceType: "llm_extract",
        provenance: { kind: "derived", parentId: origin, relation: "merged_into", edgeProvenance: "system" },
      }));
    }
    const rows = await Promise.all(children.map((id, i) => row(id, { score: 0.9 - i * 0.1 })));
    const { items } = await assemble(rows, 10);
    expect(items.map((item) => item.id)).toEqual([origin]);
    const line = items[0]!;
    expect(line.matchedVia?.map((v) => v.id)).toEqual(children.slice(0, MATCHED_VIA_MAX_ITEMS));
    expect(line.matchedViaOmitted).toBe(children.length - MATCHED_VIA_MAX_ITEMS);
    for (const via of line.matchedVia!) {
      expect(via.kind).toBe("llm_sentence");
      expect(via.excerpt.length).toBeLessThanOrEqual(MATCHED_VIA_EXCERPT_MAX_CHARS);
      expect(via.excerpt.endsWith(TRUNCATION_SUFFIX)).toBe(true);
    }
  }, E2E_TIMEOUT_MS);

  test("원본이 없는 파생물은 그대로 한 줄 + derivedKind", async () => {
    const orphan = await store.addNode({ content: "부모가 지워진 추출 문장", sourceType: "llm_extract" });
    const { items, foldMembers } = await assemble([await row(orphan, { score: 0.5 })], 10);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: orphan, derivedKind: "llm_sentence" });
    expect(items[0]).not.toHaveProperty("matchedVia");
    expect(foldMembers.get(orphan)).toEqual([orphan]);
  }, E2E_TIMEOUT_MS);
});

describe("조립 층 — 줄 칸", () => {
  test("inputKind: 저장 때 적힌 종류, 옛 데이터는 null / savedDate·eventDate / 비활성일 때만 status", async () => {
    const decided = await store.addNode({ content: "물은 아침에 준다.", metadata: { inputKind: "decision" } });
    const old = await store.addNode({ content: "옛 방식으로 저장된 메모." });
    const dated = await store.addNode({ content: "첫 열매를 땄다.", eventAt: "2026-07-14" });
    const { items } = await assemble([await row(decided, { score: 0.9 }), await row(old, { score: 0.8 }), await row(dated, { score: 0.7 })], 10);
    expect(items[0]!.inputKind).toBe("decision");
    expect(items[1]!.inputKind).toBeNull();
    for (const item of items) {
      expect(item.savedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(item).not.toHaveProperty("status");
    }
    expect(items[0]).not.toHaveProperty("eventDate");
    expect(items[2]!.eventDate).toBe("2026-07-14");
  }, E2E_TIMEOUT_MS);

  test("미리보기: 분류 사슬을 뺀 첫 문장, 사슬만 있으면 원문, 청크 요약이 있으면 요약", () => {
    expect(buildOneLine("#텃밭:채소, #AI기록, 방울토마토는 아침에 물을 준다. 저녁에는 주지 않는다.", null))
      .toBe("방울토마토는 아침에 물을 준다.");
    expect(buildOneLine("#텃밭:채소, #AI기록,", null)).toBe("#텃밭:채소, #AI기록,");
    expect(buildOneLine("#텃밭:채소, #AI기록, 본문 문장.", "요약 문장")).toBe("요약 문장");
  });
});

describe("파이프라인 층 — 실제 검색", () => {
  function search(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return runSearchPipeline(deps, body as never, new URLSearchParams(), { applyResultFloor: false });
  }

  test("한 글의 청크 5개 + 다른 글 6개, limit 5 → 서로 다른 원본 5줄(청크 id 없음)", async () => {
    const long = await saveLong(paragraphsAbout("베란다 텃밭 방울토마토 물주기", 5));
    const memos: number[] = [];
    for (let i = 1; i <= 6; i++) memos.push(await store.addNode({ content: `베란다 텃밭 방울토마토 물주기 메모 ${i}: 흙이 마르면 준다.` }));

    // 접기 전 후보에 이 글의 청크가 여럿 들어 있어야 시험이 뜻을 갖는다.
    const candidates = await deps.retriever.retrieve(QUERY, { limit: 150 });
    expect(candidates.filter((c) => long.chunks.includes(c.node.id)).length).toBeGreaterThan(1);

    const res = await search({ query: QUERY, responseMode: "index", limit: 5 });
    const ids = (res.results as SearchIndexItem[]).map((r) => r.id);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
    for (const chunk of long.chunks) expect(ids).not.toContain(chunk);
    for (const id of ids) expect([long.origin, ...memos]).toContain(id);
  }, E2E_TIMEOUT_MS);

  test("원본이 비활성이면 기본 보기에서는 원본도 맞은 추출 문장도 줄에 없고, includeInactive 에서만 원본이 status 와 함께 나온다", async () => {
    const origin = await store.addNode({ content: "베란다 텃밭 방울토마토 물주기 방법을 정리한다." });
    const child = await store.addNode({
      content: "베란다 텃밭 방울토마토 물주기는 흙이 마른 뒤에 한다.",
      sourceType: "llm_extract",
      provenance: { kind: "derived", parentId: origin, relation: "merged_into", edgeProvenance: "system" },
    });
    db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?")
      .run(JSON.stringify({ sharedMemory: { status: "disputed", revision: 0, assertionKind: "unknown" } }), origin);

    const hidden = (await search({ query: QUERY, responseMode: "index", limit: 10 })).results as SearchIndexItem[];
    expect(hidden.map((r) => r.id)).not.toContain(origin);
    expect(hidden.map((r) => r.id)).not.toContain(child);

    const shown = (await search({ query: QUERY, responseMode: "index", limit: 10, includeInactive: true })).results as SearchIndexItem[];
    const line = shown.find((r) => r.id === origin);
    expect(line?.status).toBe("disputed");
    expect(shown.map((r) => r.id)).not.toContain(child);
  }, E2E_TIMEOUT_MS);

  test("한 글의 청크 6개 + 다른 글 2개, limit 5 → 3줄, 다시 검색하지 않는다", async () => {
    const long = await saveLong(paragraphsAbout("베란다 텃밭 방울토마토 물주기", 6));
    const m1 = await store.addNode({ content: "베란다 텃밭 방울토마토 물주기는 아침에 한다." });
    const m2 = await store.addNode({ content: "베란다 텃밭 방울토마토 물주기 양은 컵 하나." });
    const res = await search({ query: QUERY, responseMode: "index", limit: 5 });
    const ids = (res.results as SearchIndexItem[]).map((r) => r.id);
    expect(new Set(ids)).toEqual(new Set([long.origin, m1, m2]));
    expect(ids).toHaveLength(3);
    expect(retrieveCalls).toBe(1);
  }, E2E_TIMEOUT_MS);

  test("실제 리랭커(쌍 수 상한 2) — score 있는 줄은 내림차순, 상한 밖 줄은 뒤, 원본 id 는 한 번씩", async () => {
    const reranker = new Reranker({
      model: MEMORY_DEFAULTS.reranker.model, topKInput: 2, topKOutput: 5, host: "local",
      maxPairTokens: MEMORY_DEFAULTS.reranker.maxPairTokens,
    });
    await reranker.load();
    deps.reranker = reranker;
    const long = await saveLong(paragraphsAbout("베란다 텃밭 방울토마토 물주기", 3));
    for (let i = 1; i <= 3; i++) await store.addNode({ content: `베란다 텃밭 방울토마토 물주기 메모 ${i}.` });

    const res = await search({ query: QUERY, responseMode: "index", limit: 20 });
    const items = res.results as SearchIndexItem[];
    expect(items.length).toBeGreaterThan(0);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    for (const chunk of long.chunks) expect(items.map((i) => i.id)).not.toContain(chunk);
    expectScoredDescending(items);
    const firstTail = items.findIndex((i) => i.rerankScored === false);
    if (firstTail >= 0) for (const item of items.slice(firstTail)) expect(item.score).toBeUndefined();
  }, MODEL_LOAD_TIMEOUT_MS);
});
