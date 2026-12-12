import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../../embedding/factory.ts";
import { openMemoryDatabase } from "../migrations.ts";
import { SqliteMemoryStore } from "../store.ts";
import { EntityTypeRegistryDb } from "./entity-type-registry-db.ts";
import { EntitiesRepository } from "./entities-repository.ts";
import { sanitizeFtsQuery, sanitizeTrigramQuery } from "./fts.ts";

// 실제 SQLite + 실제 bge-m3 (mock 금지). 시험 글은 전부 새로 지어낸 것이다.
let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

describe("sanitize — 연산자 낱말과 따옴표", () => {
  test("AND/OR/NOT 낱말도 따옴표로 감싸 글자로 읽게 한다", () => {
    expect(sanitizeFtsQuery("NOT a drill")).toBe('"NOT"* OR "a"* OR "drill"*');
    expect(sanitizeTrigramQuery("rock AND roll")).toBe('"rock" OR "AND" OR "roll"');
  });

  test("입력의 큰따옴표는 지워져 낱말 안에 남지 않는다", () => {
    const uni = sanitizeFtsQuery('say "hi" NOT');
    expect(uni).toBe('"say"* OR "hi"* OR "NOT"*');
    const tri = sanitizeTrigramQuery('say "hello" NOT"');
    expect(tri).toBe('"say" OR "hello" OR "NOT"');
    // 짝이 맞는지: 큰따옴표 개수는 항상 낱말 수 * 2
    expect((uni.match(/"/g) ?? []).length).toBe(6);
    expect((tri.match(/"/g) ?? []).length).toBe(6);
  });

  test("빈 결과와 3글자 미만 규칙은 그대로", () => {
    expect(sanitizeFtsQuery("...")).toBe("");
    expect(sanitizeTrigramQuery("ab cd")).toBe("");
  });
});

describe("searchByFts — 연산자 낱말 질의", () => {
  let db: Database;
  let store: SqliteMemoryStore;
  let idNot: number;
  let idAnd: number;
  let idCoffee: number;

  beforeEach(async () => {
    db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
    store = new SqliteMemoryStore(db, embedder);
    idNot = await store.addNode({ content: "the fire drill is NOT cancelled today" });
    idAnd = await store.addNode({ content: "salt AND pepper near the stove" });
    idCoffee = await store.addNode({ content: "아침마다 커피를 마신다" });
  });
  afterEach(() => {
    db.close();
  });

  test("AND·OR·NOT·NEAR 만으로 된 질의도 오류 없이 돈다", async () => {
    for (const q of ["AND", "OR", "NOT", "NEAR", "AND OR NOT NEAR"]) {
      await store.searchByFts(q, 10);
    }
  });

  test("연산자 낱말이 든 노드를 찾는다(unicode61)", async () => {
    const hits = await store.searchByFts("NOT", 10);
    expect(hits.some((h) => h.nodeId === idNot)).toBe(true);
    const hits2 = await store.searchByFts("AND", 10);
    expect(hits2.some((h) => h.nodeId === idAnd)).toBe(true);
  });

  test("섞인 질의도 오류 없이 찾는다(trigram 3글자 이상 낱말 포함)", async () => {
    const hits = await store.searchByFts("NOT cancelled drill", 10);
    expect(hits.some((h) => h.nodeId === idNot)).toBe(true);
    const hits2 = await store.searchByFts("salt AND pepper", 10);
    expect(hits2.some((h) => h.nodeId === idAnd)).toBe(true);
  });

  test("한국어 접두 일치가 유지된다", async () => {
    const hits = await store.searchByFts("커피", 10);
    expect(hits.some((h) => h.nodeId === idCoffee)).toBe(true);
  });
});

describe("searchEntitiesByFts — 연산자 낱말 이름", () => {
  let db: Database;
  let repo: EntitiesRepository;

  beforeEach(() => {
    db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
    const registry = new EntityTypeRegistryDb(db);
    registry.addEntityType({ typeName: "vehicle", koName: "탈것", idPrefix: "veh_" });
    repo = new EntitiesRepository(db, embedder, registry);
  });
  afterEach(() => {
    db.close();
  });

  test("이름에 NOT 이 든 항목을 오류 없이 찾는다", async () => {
    const e = await repo.findOrCreateEntity("vehicle", "NOT Fast Wagon");
    const hits = repo.searchEntitiesByFts("NOT", 10);
    expect(hits.some((h) => h.entityId === e.id)).toBe(true);
    // 연산자 낱말만·섞인 질의도 오류 없이 돈다
    repo.searchEntitiesByFts("AND OR NOT", 10);
    repo.searchEntitiesByFts("NOT wagon", 10);
  });
});
