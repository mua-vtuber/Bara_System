/**
 * derived-origin.test.ts — 파생물에서 원본 찾기(2026-12-08 단계 E 설계 3.2·3.5, 판정 R55).
 *
 * 파생물 네 종류를 실제 저장 경로로 만든다:
 *   - 긴 글: saveTextInput(청크 한도를 작게) → 원본 + 청크(parent_of) + 정규식 조각(merged_into)
 *   - 청크의 추출 문장: 백필 준비·저장(prepareBackfillCandidate·commitBackfillCandidate) → 추출 문장 → 청크
 *   - 짧은 메모의 즉시 추출: saveTextInput(immediate) → 추출 문장 → 원본
 *   - 이미지 설명: addImageCaption → 캡션 → image_asset(parent_of)
 * 흡수(absorbInput)로 원본에 계보 엣지가 붙은 경우와 같은 걸음 수의 원본 둘은 저장소의 흡수 통로로 만든다.
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 MemoryExtractor. 추출 LLM 은 테스트 안 루프백 서버
 * (prompt-ollama-chat-server)가 정해 둔 항목을 돌려준다. 글은 모두 지어낸 것이다.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { OllamaClient } from "../llm/ollama-client.ts";
import { saveTextInput } from "../server-internal/save-input.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { MemoryExtractor } from "./extractor.ts";
import { RegexL0Extractor } from "./regex-l0/extractor.ts";
import { commitBackfillCandidate, prepareBackfillCandidate } from "./backfill-extraction.ts";
import type { ConflictScanQueue } from "./conflict-scan-queue.ts";
import { createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";
import { startPromptOllamaChatServer, type PromptOllamaChatServer } from "../test-utils/prompt-ollama-chat-server.ts";
import { originIdSql, resolveDerivedOrigins } from "./derived-origin.ts";
import { SHARED_MEMORY_LINEAGE_RELATIONS } from "./shared-memory-contract.ts";

const OWNER = "owner";
/** 문단마다 청크 하나가 되게 작은 청크 한도(node-repository.delete-by-source.test.ts 와 같은 값). */
const PARAGRAPH_CHUNKING = { tokenCap: 80, minChunkTokens: 1 };
/** builtin 정규식 양식이 조각을 만드는 문장("…하기로 확정했다"). */
const REGEX_SENTENCE = "주간 점검표는 앞으로 금요일 아침에 올리기로 확정했다.";
const PARAGRAPHS = [
  "첫 문단은 창고 정리 순서를 적는다. 선반은 위에서 아래로 비운다.",
  `둘째 문단은 결론을 적는다. ${REGEX_SENTENCE}`,
  "셋째 문단은 남은 일을 적는다. 라벨 프린터 잉크를 다음 주에 주문한다.",
];
const CHUNK_SENTENCE = "선반은 위에서 아래로 비운다";
const SHORT_MEMO = "회의 자료는 공유 폴더에 올리고, 발표 순서는 이름순으로 정한다.";
const SHORT_SENTENCE = "발표 순서는 이름순으로 정한다";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
let llm: PromptOllamaChatServer;
let queue: ConflictScanQueue;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  llm = startPromptOllamaChatServer([
    { source: PARAGRAPHS[0]!, items: [{ content: CHUNK_SENTENCE, memoryType: "fact", importance: 0.8 }] },
    { source: SHORT_MEMO, items: [{ content: SHORT_SENTENCE, memoryType: "fact", importance: 0.8 }] },
  ]);
  queue = createTestConflictScan(store, embedder);
});
afterEach(async () => {
  await queue.stop();
  llm.stop();
  db.close();
});

function extractor(): MemoryExtractor {
  return new MemoryExtractor(new OllamaClient({ baseUrl: llm.url, model: "test-model" }), store, embedder, {
    conflictScan: queue, minImportance: 0,
  });
}

function immediateSettings(): MemorySettings["llm"]["extractor"] {
  const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  settings.llm.extractor.enabled = true;
  settings.llm.extractor.mode = "immediate";
  return settings.llm.extractor;
}

interface Lineage {
  longOrigin: number;
  chunks: number[];
  regexAtoms: number[];
  chunkSentence: number;
  shortOrigin: number;
  shortSentence: number;
  image: number;
  caption: number;
}

/** 파생물 네 종류를 실제 저장 경로로 만든다. */
async function buildLineage(): Promise<Lineage> {
  const long = await saveTextInput(store, {
    content: PARAGRAPHS.join("\n\n"), source: "dashboard:manual", author: OWNER, force: true, aiRecordsDecompose: false,
    chunking: PARAGRAPH_CHUNKING, regexL0: new RegexL0Extractor({ patternPaths: [], boosterPaths: [], userRepo: undefined, langs: ["ko"] }),
    regexEnabled: true, conflictScan: queue,
  });
  const chunks = long.chunkNodeIds;
  expect(chunks).toHaveLength(PARAGRAPHS.length);
  expect(long.extracted.length).toBeGreaterThan(0);

  // 첫 청크를 백필 경로로 추출한다(긴 글의 추출 문장은 청크 아래에 붙는다).
  const ex = extractor();
  const prepared = await prepareBackfillCandidate(ex, store, chunks[0]!, PARAGRAPH_CHUNKING);
  if (prepared === null) throw new Error("첫 청크가 백필 후보가 아니다");
  const committed = await commitBackfillCandidate(ex, store, prepared, { excludeAiAuthored: true });
  if (committed.kind !== "stored" || committed.storedNodeIds.length !== 1) {
    throw new Error(`청크 추출이 문장 하나를 저장하지 않았다: ${JSON.stringify(committed)}`);
  }

  const short = await saveTextInput(store, {
    content: SHORT_MEMO, source: "dashboard:manual", author: OWNER, force: true, aiRecordsDecompose: false,
    duplicateCheck: { enabled: false }, extractor: ex, extractorSettings: immediateSettings(), conflictScan: queue,
  });
  if (short.originNodeId === null || short.extracted.length !== 1) {
    throw new Error(`짧은 메모 즉시 추출이 문장 하나를 저장하지 않았다: ${JSON.stringify(short.extracted)}`);
  }

  const sha = "e".repeat(64);
  const image = await store.addNode({ content: "이미지 자산", sourceType: "image_asset", metadata: { asset_sha256: sha } });
  const caption = await store.addImageCaption({ parentNodeId: image, assetSha256: sha, caption: "파란 상자 세 개가 쌓여 있다", captionRole: "auto" });

  return {
    longOrigin: long.originNodeId!, chunks, regexAtoms: long.extracted, chunkSentence: committed.storedNodeIds[0]!,
    shortOrigin: short.originNodeId, shortSentence: short.extracted[0]!, image, caption,
  };
}

async function nodesOf(ids: number[]) {
  return store.getNodesByIds(ids);
}

/** 모든 노드에 대해 SQL 조각이 내는 원본 id(원본은 자기 id, 못 찾으면 null). */
function sqlOrigins(): Map<number, number | null> {
  const rows = db.query(`SELECT kn.id AS id, ${originIdSql("kn")} AS originId FROM knowledge_nodes kn`).all() as Array<{
    id: number; originId: number | null;
  }>;
  return new Map(rows.map((r) => [r.id, r.originId]));
}

function lineageEdges(childId: number): Array<{ relation: string; target: number }> {
  const placeholders = SHARED_MEMORY_LINEAGE_RELATIONS.map(() => "?").join(", ");
  return db.query(
    `SELECT relation, target_id AS target FROM knowledge_edges WHERE source_id = ? AND relation IN (${placeholders}) ORDER BY target_id`,
  ).all(childId, ...SHARED_MEMORY_LINEAGE_RELATIONS) as Array<{ relation: string; target: number }>;
}

describe("resolveDerivedOrigins — 실제 저장 경로의 네 종류", () => {
  test("계보 엣지는 모든 종류에서 source=자식, target=부모다(걷기 방향의 전제)", async () => {
    const l = await buildLineage();
    for (const chunk of l.chunks) expect(lineageEdges(chunk)).toEqual([{ relation: "parent_of", target: l.longOrigin }]);
    for (const atom of l.regexAtoms) expect(lineageEdges(atom)).toEqual([{ relation: "merged_into", target: l.longOrigin }]);
    expect(lineageEdges(l.chunkSentence)).toEqual([{ relation: "merged_into", target: l.chunks[0]! }]);
    expect(lineageEdges(l.shortSentence)).toEqual([{ relation: "merged_into", target: l.shortOrigin }]);
    expect(lineageEdges(l.caption)).toEqual([{ relation: "parent_of", target: l.image }]);
  }, 60_000);

  test("네 종류의 종류·원본, 추출 문장 → 청크 → 원본 두 걸음, SQL 조각과 답이 같다", async () => {
    const l = await buildLineage();
    const all = [...l.chunks, ...l.regexAtoms, l.chunkSentence, l.shortSentence, l.caption, l.longOrigin, l.shortOrigin, l.image];
    const links = resolveDerivedOrigins(db, await nodesOf(all));

    for (const chunk of l.chunks) expect(links.get(chunk)).toEqual({ derivedId: chunk, kind: "chunk", originId: l.longOrigin });
    for (const atom of l.regexAtoms) expect(links.get(atom)).toEqual({ derivedId: atom, kind: "regex_fragment", originId: l.longOrigin });
    expect(links.get(l.chunkSentence)).toEqual({ derivedId: l.chunkSentence, kind: "llm_sentence", originId: l.longOrigin });
    expect(links.get(l.shortSentence)).toEqual({ derivedId: l.shortSentence, kind: "llm_sentence", originId: l.shortOrigin });
    expect(links.get(l.caption)).toEqual({ derivedId: l.caption, kind: "image_caption", originId: l.image });
    // 원본은 결과에 없다(키 = 파생물).
    for (const origin of [l.longOrigin, l.shortOrigin, l.image]) expect(links.has(origin)).toBe(false);

    const sql = sqlOrigins();
    for (const [id, link] of links) expect(sql.get(id)).toBe(link.originId);
    for (const origin of [l.longOrigin, l.shortOrigin, l.image]) expect(sql.get(origin)).toBe(origin);
  }, 60_000);

  test("흡수로 원본에도 계보 엣지가 붙으면 첫 원본에서 멈춘다", async () => {
    const l = await buildLineage();
    // 짧은 메모 원본이 긴 글 원본에 흡수된 경우(원본 → 원본 엣지). 저장소의 흡수 통로로 만든다.
    await store.absorbInput(l.shortOrigin, { kind: "derived", parentId: l.longOrigin, relation: "merged_into", edgeProvenance: "system" });
    expect(lineageEdges(l.shortOrigin)).toEqual([{ relation: "merged_into", target: l.longOrigin }]);

    const links = resolveDerivedOrigins(db, await nodesOf([l.shortSentence]));
    expect(links.get(l.shortSentence)?.originId).toBe(l.shortOrigin);
    expect(sqlOrigins().get(l.shortSentence)).toBe(l.shortOrigin);
    expect(sqlOrigins().get(l.shortOrigin)).toBe(l.shortOrigin);
  }, 60_000);

  test("같은 걸음 수에 원본이 둘이면 가장 작은 id", async () => {
    const l = await buildLineage();
    // 짧은 메모의 추출 문장이 긴 글 원본에도 흡수돼 부모가 둘(둘 다 한 걸음)이 된다.
    await store.absorbInput(l.shortSentence, { kind: "derived", parentId: l.longOrigin, relation: "merged_into", edgeProvenance: "system" });
    const expected = Math.min(l.longOrigin, l.shortOrigin);
    expect(resolveDerivedOrigins(db, await nodesOf([l.shortSentence])).get(l.shortSentence)?.originId).toBe(expected);
    expect(sqlOrigins().get(l.shortSentence)).toBe(expected);
  }, 60_000);
});

describe("resolveDerivedOrigins — 원본이 없는 경우", () => {
  test("부모 없는 추출 문장은 원본 null(지어내지 않는다), SQL 조각은 NULL", async () => {
    const orphan = await store.addNode({ content: "부모 없는 문장", sourceType: "llm_extract" });
    const links = resolveDerivedOrigins(db, await nodesOf([orphan]));
    expect(links.get(orphan)).toEqual({ derivedId: orphan, kind: "llm_sentence", originId: null });
    expect(sqlOrigins().get(orphan)).toBeNull();
  }, 60_000);

  test("파생물끼리 순환하고 원본이 없으면 끝나고 null", async () => {
    const a = await store.addNode({ content: "순환 문장 하나", sourceType: "llm_extract" });
    const b = await store.addNode({ content: "순환 문장 둘", sourceType: "llm_extract" });
    for (const [source, target] of [[a, b], [b, a]] as const) {
      await store.addEdge({ sourceId: source, targetId: target, relation: "merged_into", provenance: "system", sourceNodeId: null, weight: 1 });
    }
    const links = resolveDerivedOrigins(db, await nodesOf([a, b]));
    expect(links.get(a)?.originId).toBeNull();
    expect(links.get(b)?.originId).toBeNull();
    expect(sqlOrigins().get(a)).toBeNull();
  }, 60_000);

  test("파생물이 없으면 질의하지 않고 빈 Map", async () => {
    const origin = await store.addNode({ content: "그냥 원본 메모", sourceType: "user_explicit" });
    const nodes = await nodesOf([origin]);
    let queries = 0;
    const realQuery = db.query.bind(db);
    db.query = ((sql: string) => {
      queries += 1;
      return realQuery(sql);
    }) as typeof db.query;
    expect(resolveDerivedOrigins(db, nodes).size).toBe(0);
    db.query = realQuery;
    expect(queries).toBe(0);
  }, 60_000);

  test("originIdSql 은 SQL 별칭 모양이 아닌 값을 거부한다", () => {
    expect(() => originIdSql("kn; DROP TABLE x")).toThrow();
  });
});
