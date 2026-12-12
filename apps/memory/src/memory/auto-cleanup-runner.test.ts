/**
 * runAutoCleanup 단위 테스트 — Phase 5.7.3 W2.
 *
 * 옛 evolver.test.ts 안 단계 1+2+3+5 단위 모방. 단계 4 (purgeOldArchive +
 * soonToPurgeCount) 단위는 trash-manager.test.ts 가 담당하므로 본 파일에서
 * 제외.
 *
 * 결정성 확보 전략 = evolver.test.ts 와 동일:
 *  - Bgem3Embedder.load() 호출 안 함 — addNode 에 embedding 직접 주입.
 *  - last_accessed_at 직접 UPDATE — Date.now() 의존 없이 오래된 노드 재현.
 *  - unit vector 직접 주입으로 cosine sim 값 결정론적 제어.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { autoTrashExemptionOf, runAutoCleanup } from "./auto-cleanup-runner.ts";
import type { MemoryNode } from "./types.ts";

// bge-m3 임베딩 dim — 기준 스키마 vec_nodes float[1024] 와 정합.
const DIM = 1024;

/** 단위 벡터 e_i (i번째 축만 1.0). */
function basisVector(index: number): Float32Array {
  const v = new Float32Array(DIM);
  v[index] = 1.0;
  return v;
}

/**
 * basis e0 와 cosine sim = `targetSim` 인 unit vector.
 * 구성: [targetSim, sqrt(1 - targetSim²), 0, ..., 0].
 */
function unitVectorWithSim(targetSim: number): Float32Array {
  const v = new Float32Array(DIM);
  v[0] = targetSim;
  v[1] = Math.sqrt(1 - targetSim * targetSim);
  return v;
}

/**
 * e0-e1 평면 안 각도 `angleRad` 의 unit vector — e0 와 cosine sim =
 * cos(angleRad), 두 평면 벡터끼리 sim = cos(각도 차). 세 노드 이상의
 * 짝별 sim 을 결정론적으로 갈라 배치할 때 쓴다.
 */
function planeUnitVector(angleRad: number): Float32Array {
  const v = new Float32Array(DIM);
  v[0] = Math.cos(angleRad);
  v[1] = Math.sin(angleRad);
  return v;
}

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;

beforeAll(() => {
  embedder = new Bgem3Embedder(); // load() 호출 안 함 — embedding 직접 주입
});

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});

afterEach(() => {
  db.close();
});

describe("runAutoCleanup", () => {
  test("빈 DB 가동 시 summary = clusterEdgesAdded:0 + nodesArchived:0 + durationMs 측정값", async () => {
    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    expect(summary.clusterEdgesAdded).toBe(0);
    expect(summary.nodesArchived).toBe(0);
    expect(typeof summary.startedAt).toBe("string");
    expect(summary.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(typeof summary.durationMs).toBe("number");
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("임계값 이하 노드 → 휴지통 이동 + 활동 로그 한 줄 추가", async () => {
    // 1년 전 접근 + 낮은 importance = 가치 점수 임계값 이하
    const past = new Date(Date.now() - 365 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    // 직접 저장한 원본은 자동으로 휴지통에 가지 않으므로 후보는 정규식 조각으로 쓴다
    const id = await store.addNode({
      content: "낡은 메모",
      memoryType: "fact",
      sourceType: "auto_capture",
      metadata: { source: "regex" },
      importance: 0.3,
      embedding: basisVector(0),
    });
    db.prepare("UPDATE knowledge_nodes SET last_accessed_at = ? WHERE id = ?").run(past, id);

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    expect(summary.nodesArchived).toBe(1);
    expect(await store.getNode(id)).toBeNull();
    expect((await store.getArchive())[0]!.id).toBe(id);

    // 활동 로그 한 줄 들어감 (source='auto-cleanup' 라벨)
    const acts = await store.getEvolverActivity(5);
    expect(acts.length).toBeGreaterThanOrEqual(1);
    expect(acts[0]!.nodesArchived).toBe(1);
  });

  test("preservedRaw 노드는 임계값 이하라도 보호", async () => {
    const past = new Date(Date.now() - 365 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    const id = await store.addNode({
      content: "원문 raw",
      memoryType: "fact",
      sourceType: "auto_capture",
      importance: 0.3,
      metadata: { preservedRaw: true },
      embedding: basisVector(0),
    });
    db.prepare("UPDATE knowledge_nodes SET last_accessed_at = ? WHERE id = ?").run(past, id);

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    expect(summary.nodesArchived).toBe(0);
    expect(await store.getNode(id)).not.toBeNull();
  });

  test("sim 범위 [0.84, 0.99) 안 노드 짝에 related_to 엣지 추가 (bge-m3 시프트)", async () => {
    // e0 = basisVector(0), unitVectorWithSim(0.9) = [0.9, sqrt(0.19), 0...]
    // dot product = 0.9 → 클러스터 sim 범위 [0.84, 0.99) 안 (bge-m3 시프트)
    const aId = await store.addNode({
      content: "노드 A",
      memoryType: "fact",
      embedding: basisVector(0),
    });
    const bId = await store.addNode({
      content: "노드 B",
      memoryType: "fact",
      embedding: unitVectorWithSim(0.9),
    });

    const summary = await runAutoCleanup(store);

    expect(summary.clusterEdgesAdded).toBe(1);
    const edges = db
      .prepare(
        "SELECT * FROM knowledge_edges WHERE relation = 'related_to' AND source_id IN (?, ?)",
      )
      .all(aId, bId) as Array<Record<string, unknown>>;
    expect(edges).toHaveLength(1);
  });

  test("summary 안 nodesPurged + soonToPurgeCount 필드 X (단계 4 분리)", async () => {
    // 35일 된 archive 노드를 미리 넣어두고 → runAutoCleanup 이 영구 삭제 호출
    // 안 하는지 검증 (= 영구 삭제는 trash-manager.ts 가 담당).
    const oldId = await store.addNode({
      content: "옛 archive 노드",
      importance: 0.1,
      embedding: basisVector(5),
    });
    await store.trashNodes([oldId], "cascade");
    db.prepare("UPDATE knowledge_nodes_archive SET archived_at = ? WHERE id = ?").run(
      new Date(Date.now() - 35 * 24 * 3600 * 1000)
        .toISOString()
        .slice(0, 19)
        .replace("T", " "),
      oldId,
    );

    const summary = await runAutoCleanup(store);

    // AutoCleanupActivitySummary 안 nodesPurged + soonToPurgeCount 필드 X
    expect((summary as unknown as Record<string, unknown>).nodesPurged).toBeUndefined();
    expect((summary as unknown as Record<string, unknown>).soonToPurgeCount).toBeUndefined();

    // 35일 된 archive 노드 = 그대로 잔존 (영구 삭제 안 함)
    const archive = await store.getArchive();
    expect(archive.find((n) => n.id === oldId)).toBeDefined();
  });

  test("valueThreshold 옵션 — 임계값 0 = 어떤 노드도 휴지통 이동 X", async () => {
    const past = new Date(Date.now() - 365 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    const id = await store.addNode({
      content: "낡은 메모",
      memoryType: "fact",
      importance: 0.3,
      embedding: basisVector(0),
    });
    db.prepare("UPDATE knowledge_nodes SET last_accessed_at = ? WHERE id = ?").run(past, id);

    const summary = await runAutoCleanup(store, { valueThreshold: 0 });

    expect(summary.nodesArchived).toBe(0);
    expect(await store.getNode(id)).not.toBeNull();
  });

  test("clusterSimLow/clusterSimHigh 옵션 — 좁힌 범위에 sim 0.9 노드 짝 제외", async () => {
    const aId = await store.addNode({
      content: "노드 A",
      memoryType: "fact",
      embedding: basisVector(0),
    });
    const bId = await store.addNode({
      content: "노드 B",
      memoryType: "fact",
      embedding: unitVectorWithSim(0.9),
    });

    // [0.95, 0.99) 안 sim 0.9 = 범위 밖 → 엣지 0
    const summary = await runAutoCleanup(store, {
      clusterSimLow: 0.95,
      clusterSimHigh: 0.99,
    });

    expect(summary.clusterEdgesAdded).toBe(0);
    const edges = db
      .prepare(
        "SELECT * FROM knowledge_edges WHERE relation = 'related_to' AND source_id IN (?, ?)",
      )
      .all(aId, bId) as Array<Record<string, unknown>>;
    expect(edges).toHaveLength(0);
  });

  test("kNN 클러스터 — sim 범위 안 짝만 이어지고, 짝당 엣지 1개(역방향 중복 0) + source<target 정규화", async () => {
    // e0-e1 평면 각도 배치: A=0°, B=+acos(0.9)≈25.84°, C=−acos(0.85)≈−31.79°.
    // sim(A,B)=0.9(범위 안), sim(A,C)=0.85(범위 안),
    // sim(B,C)=cos(57.63°)≈0.535(범위 밖) — 짝별 판정이 갈리는 3노드 배치.
    const aId = await store.addNode({
      content: "노드 A",
      memoryType: "fact",
      embedding: planeUnitVector(0),
    });
    const bId = await store.addNode({
      content: "노드 B",
      memoryType: "fact",
      embedding: planeUnitVector(Math.acos(0.9)),
    });
    const cId = await store.addNode({
      content: "노드 C",
      memoryType: "fact",
      embedding: planeUnitVector(-Math.acos(0.85)),
    });

    const summary = await runAutoCleanup(store);

    // 범위 안 짝 = (A,B), (A,C) 둘. B-C 는 범위 밖.
    expect(summary.clusterEdgesAdded).toBe(2);
    const edges = db
      .prepare(
        "SELECT source_id, target_id FROM knowledge_edges WHERE relation = 'related_to' ORDER BY source_id, target_id",
      )
      .all() as Array<{ source_id: number; target_id: number }>;
    // kNN 은 짝을 양방향으로 두 번 방문하지만 min→max 정규화로 행은 짝당 1개.
    expect(edges).toHaveLength(2);
    expect(edges).toEqual([
      { source_id: aId, target_id: bId },
      { source_id: aId, target_id: cId },
    ]);
    for (const e of edges) {
      expect(e.source_id).toBeLessThan(e.target_id);
    }
  });

  test("kNN 클러스터 — 다른 (memoryType, platform) 그룹이면 sim 범위 안이라도 엣지 X", async () => {
    await store.addNode({
      content: "discord 글",
      memoryType: "fact",
      platform: "discord",
      embedding: basisVector(0),
    });
    await store.addNode({
      content: "telegram 글",
      memoryType: "fact",
      platform: "telegram",
      embedding: unitVectorWithSim(0.9),
    });
    await store.addNode({
      content: "preference 글",
      memoryType: "preference",
      platform: "discord",
      embedding: unitVectorWithSim(0.85),
    });

    const summary = await runAutoCleanup(store);

    expect(summary.clusterEdgesAdded).toBe(0);
    const count = db
      .prepare(
        "SELECT COUNT(*) AS c FROM knowledge_edges WHERE relation = 'related_to'",
      )
      .get() as { c: number };
    expect(count.c).toBe(0);
  });

  test("kNN 클러스터 — 두 사이클 재가동에도 DB 엣지 행은 짝당 1개 유지 (INSERT OR IGNORE)", async () => {
    await store.addNode({
      content: "노드 A",
      memoryType: "fact",
      embedding: basisVector(0),
    });
    await store.addNode({
      content: "노드 B",
      memoryType: "fact",
      embedding: unitVectorWithSim(0.9),
    });

    await runAutoCleanup(store);
    await runAutoCleanup(store);

    const count = db
      .prepare(
        "SELECT COUNT(*) AS c FROM knowledge_edges WHERE relation = 'related_to'",
      )
      .get() as { c: number };
    expect(count.c).toBe(1);
  });

  test("페이지네이션 — pageSize 초과 노드도 조용히 빠지지 않고 정리 대상에 든다", async () => {
    const past = new Date(Date.now() - 365 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    // 5개 노드, pageSize=2 → 3페이지 순회. 서로 직교 basis 라 클러스터 엣지 0.
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(
        await store.addNode({
          content: `노드 ${i}`,
          memoryType: "fact",
          sourceType: "auto_capture",
          metadata: { source: "regex" },
          importance: 0.9,
          embedding: basisVector(i * 2),
        }),
      );
    }
    // 마지막(5번째) 노드만 낡은 저가치 — 옛 상한 방식이면 페이지 밖에서 누락될 자리.
    const lastId = ids[4]!;
    db.prepare("UPDATE knowledge_nodes SET importance = 0.3, last_accessed_at = ? WHERE id = ?").run(
      past,
      lastId,
    );

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05, pageSize: 2 });

    expect(summary.nodesArchived).toBe(1);
    expect(await store.getNode(lastId)).toBeNull();
    expect((await store.getArchive())[0]!.id).toBe(lastId);
  });

  test("페이지네이션 — 페이지 경계를 넘는 sim 범위 안 짝도 kNN 으로 이어진다", async () => {
    // A(1페이지)와 E(3페이지)가 sim 0.9 짝. 사이 3개는 직교 basis(무관).
    const aId = await store.addNode({
      content: "노드 A",
      memoryType: "fact",
      embedding: basisVector(0),
    });
    for (let i = 0; i < 3; i++) {
      await store.addNode({
        content: `무관 노드 ${i}`,
        memoryType: "fact",
        embedding: basisVector(10 + i * 2),
      });
    }
    const eId = await store.addNode({
      content: "노드 E",
      memoryType: "fact",
      embedding: unitVectorWithSim(0.9),
    });

    const summary = await runAutoCleanup(store, { pageSize: 2 });

    expect(summary.clusterEdgesAdded).toBe(1);
    const edges = db
      .prepare(
        "SELECT source_id, target_id FROM knowledge_edges WHERE relation = 'related_to'",
      )
      .all() as Array<{ source_id: number; target_id: number }>;
    expect(edges).toEqual([{ source_id: aId, target_id: eId }]);
  });

  test("pageSize 0 이하·비정수 = 구체 에러 throw (조용한 무한루프·무처리 방지)", async () => {
    await expect(runAutoCleanup(store, { pageSize: 0 })).rejects.toThrow(
      /pageSize must be a positive integer/,
    );
    await expect(runAutoCleanup(store, { pageSize: 1.5 })).rejects.toThrow(
      /pageSize must be a positive integer/,
    );
  });
});

// ── 단계 D3 — 원본·청크·AI 프로젝트 파생물은 자동 휴지통 후보가 아니다 ─────────────────────

const OLD_ACCESS = new Date(Date.now() - 365 * 24 * 3600 * 1000)
  .toISOString()
  .slice(0, 19)
  .replace("T", " ");

/** 가치 점수가 임계값 아래인 오래된 노드를 만든다. 서로 직교 벡터라 클러스터 엣지는 없다. */
let basisCursor = 0;
async function addOldNode(args: {
  sourceType?: "auto_capture" | "llm_extract" | "document" | "document_chunk" | "image_asset" | "image_caption" | "user_explicit";
  metadata?: Record<string, unknown>;
  platform?: string;
}): Promise<number> {
  const id = await store.addNode({
    content: `오래된 노드 ${basisCursor}`,
    memoryType: "fact",
    importance: 0.3,
    embedding: basisVector(basisCursor * 2),
    ...(args.sourceType ? { sourceType: args.sourceType } : {}),
    ...(args.metadata ? { metadata: args.metadata } : {}),
    ...(args.platform ? { platform: args.platform } : {}),
  });
  basisCursor += 1;
  db.prepare("UPDATE knowledge_nodes SET last_accessed_at = ? WHERE id = ?").run(OLD_ACCESS, id);
  return id;
}

async function link(childId: number, parentId: number, relation: "parent_of" | "merged_into"): Promise<void> {
  await store.addEdge({
    sourceId: childId,
    targetId: parentId,
    relation,
    provenance: "system",
    sourceNodeId: null,
    weight: 1,
  });
}

describe("runAutoCleanup — 자동 휴지통 보호 (단계 D3)", () => {
  beforeEach(() => {
    basisCursor = 0;
  });

  test("직접 쓴 메모는 가치가 낮아도 안 가고, 같은 나이의 정규식 조각은 간다", async () => {
    const origin = await addOldNode({});
    const fragment = await addOldNode({ sourceType: "auto_capture", metadata: { source: "regex" } });

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    expect(await store.getNode(origin)).not.toBeNull();
    expect(await store.getNode(fragment)).toBeNull();
    expect(summary.nodesArchived).toBe(1);
    expect(summary.exemptCounts).toEqual({ protected: 0, origin: 1, chunk: 0, aiProject: 0 });
  });

  test("문서·이미지 원본도 안 가고, 추출 문장과 캡션은 가치대로 간다", async () => {
    const doc = await addOldNode({ sourceType: "document" });
    const image = await addOldNode({ sourceType: "image_asset" });
    const sentence = await addOldNode({ sourceType: "llm_extract" });
    const caption = await addOldNode({ sourceType: "image_caption" });

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    expect(await store.getNode(doc)).not.toBeNull();
    expect(await store.getNode(image)).not.toBeNull();
    expect(await store.getNode(sentence)).toBeNull();
    expect(await store.getNode(caption)).toBeNull();
    expect(summary.exemptCounts.origin).toBe(2);
    expect(summary.nodesArchived).toBe(2);
  });

  test("AI 프로젝트 기억의 추출 문장은 안 가고, 개인 MCP 메모의 추출 문장은 간다", async () => {
    const aiOrigin = await addOldNode({ platform: "mcp" });
    db.prepare("UPDATE knowledge_nodes SET project_id = 'p' WHERE id = ?").run(aiOrigin);
    const aiSentence = await addOldNode({ sourceType: "llm_extract" });
    await link(aiSentence, aiOrigin, "merged_into");

    const personalOrigin = await addOldNode({ platform: "mcp" });
    const personalSentence = await addOldNode({ sourceType: "llm_extract" });
    await link(personalSentence, personalOrigin, "merged_into");

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    expect(await store.getNode(aiSentence)).not.toBeNull();
    expect(await store.getNode(personalSentence)).toBeNull();
    expect(await store.getNode(aiOrigin)).not.toBeNull();
    expect(summary.exemptCounts.aiProject).toBe(1);
    expect(summary.exemptCounts.origin).toBe(2);
    expect(summary.nodesArchived).toBe(1);
  });

  test("AI 프로젝트 보호: 정규식 조각·parent_of 연결·여러 단계 조상도 안 가고 각각 aiProject 로 센다", async () => {
    const aiOrigin = await addOldNode({ platform: "mcp" });
    db.prepare("UPDATE knowledge_nodes SET project_id = 'p' WHERE id = ?").run(aiOrigin);
    // 정규식 조각(auto_capture + metadata.source=regex)이 merged_into 로 AI 원본에 달림
    const regexFragment = await addOldNode({ sourceType: "auto_capture", metadata: { source: "regex" } });
    await link(regexFragment, aiOrigin, "merged_into");
    // parent_of 로 달린 추출 문장
    const parentOfSentence = await addOldNode({ sourceType: "llm_extract" });
    await link(parentOfSentence, aiOrigin, "parent_of");
    // 세 단계: 손자 문장 -> 자식 문장 -> AI 원본
    const child = await addOldNode({ sourceType: "llm_extract" });
    await link(child, aiOrigin, "merged_into");
    const grandchild = await addOldNode({ sourceType: "llm_extract" });
    await link(grandchild, child, "merged_into");
    // 비교용: 개인 메모에 달린 추출 문장은 간다
    const personalOrigin = await addOldNode({ platform: "mcp" });
    const personalSentence = await addOldNode({ sourceType: "llm_extract" });
    await link(personalSentence, personalOrigin, "merged_into");

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    for (const id of [regexFragment, parentOfSentence, child, grandchild]) {
      expect(await store.getNode(id)).not.toBeNull();
    }
    expect(await store.getNode(personalSentence)).toBeNull();
    expect(summary.exemptCounts.aiProject).toBe(4);
    expect(summary.nodesArchived).toBe(1);
  });

  test("aiProject 는 후보로 올랐다가 그 사이 지워진 노드를 세지 않는다", async () => {
    const aiOrigin = await addOldNode({ platform: "mcp" });
    db.prepare("UPDATE knowledge_nodes SET project_id = 'p' WHERE id = ?").run(aiOrigin);
    const aiSentence = await addOldNode({ sourceType: "llm_extract" });
    await link(aiSentence, aiOrigin, "merged_into");
    const personalOrigin = await addOldNode({ platform: "mcp" });
    const kept = await addOldNode({ sourceType: "llm_extract" });
    await link(kept, personalOrigin, "merged_into");
    const vanishing = await addOldNode({ sourceType: "llm_extract" });
    await link(vanishing, personalOrigin, "merged_into");

    // 실제 store 를 그대로 쓰되, 후보 판정 직전에 한 후보 행이 지워지는 상황(다른 요청이 같은 사이에 지움)을 만든다.
    const racing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "filterAutoTrashEligibleIds") {
          return async (ids: readonly number[]) => {
            db.prepare("DELETE FROM knowledge_edges WHERE source_id = ?").run(vanishing);
            db.prepare("DELETE FROM knowledge_nodes WHERE id = ?").run(vanishing);
            return target.filterAutoTrashEligibleIds(ids);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const summary = await runAutoCleanup(racing, { valueThreshold: 0.05 });

    expect(await store.getNode(aiSentence)).not.toBeNull();
    expect(await store.getNode(kept)).toBeNull();
    // 지워진 노드는 AI 프로젝트 보호가 아니다 — aiProject 는 AI 문장 하나뿐.
    expect(summary.exemptCounts.aiProject).toBe(1);
    expect(summary.nodesArchived).toBe(1);
  });

  test("청크 셋(긴 메모·문서·AI 기록)은 오래돼도 안 간다", async () => {
    const memo = await addOldNode({});
    const memoChunk = await addOldNode({ sourceType: "document_chunk" });
    await link(memoChunk, memo, "parent_of");
    const doc = await addOldNode({ sourceType: "document" });
    const docChunk = await addOldNode({ sourceType: "document_chunk" });
    await link(docChunk, doc, "parent_of");
    const ai = await addOldNode({ platform: "mcp" });
    const aiChunk = await addOldNode({ sourceType: "document_chunk" });
    await link(aiChunk, ai, "parent_of");

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    for (const id of [memoChunk, docChunk, aiChunk]) expect(await store.getNode(id)).not.toBeNull();
    expect(summary.nodesArchived).toBe(0);
    expect(summary.exemptCounts).toEqual({ protected: 0, origin: 3, chunk: 3, aiProject: 0 });
  });

  test("사용자가 원본을 휴지통에 보내면 청크도 함께 간다(cascade 경로 확인)", async () => {
    const memo = await addOldNode({});
    const chunk = await addOldNode({ sourceType: "document_chunk" });
    await link(chunk, memo, "parent_of");

    const result = await store.trashNodes([memo], "cascade");

    expect(result.movedIds).toContain(chunk);
    expect(await store.getNode(chunk)).toBeNull();
  });

  test("손 보호 파생물은 안 가고(protected +1), disputed 원본은 안 가고, disputed 개인 파생물은 가치대로 간다", async () => {
    const protectedFragment = await addOldNode({
      sourceType: "auto_capture",
      metadata: { source: "regex", is_protected: true },
    });
    const disputedOrigin = await addOldNode({ metadata: { sharedMemory: { status: "disputed" } } });
    const disputedFragment = await addOldNode({
      sourceType: "auto_capture",
      metadata: { source: "regex", sharedMemory: { status: "disputed" } },
    });

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    expect(await store.getNode(protectedFragment)).not.toBeNull();
    expect(await store.getNode(disputedOrigin)).not.toBeNull();
    expect(await store.getNode(disputedFragment)).toBeNull();
    expect(summary.exemptCounts).toEqual({ protected: 1, origin: 1, chunk: 0, aiProject: 0 });
  });

  test("가치가 충분한 보호 노드는 exemptCounts 에 세지 않는다(후보가 될 뻔한 것만 센다)", async () => {
    await store.addNode({ content: "방금 쓴 메모", importance: 0.9, embedding: basisVector(100) });

    const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });

    expect(summary.exemptCounts).toEqual({ protected: 0, origin: 0, chunk: 0, aiProject: 0 });
  });
});

describe("runAutoCleanup — 읽을 수 없는 보호 기한 (단계 E 설계 6.2)", () => {
  beforeEach(() => {
    basisCursor = 0;
  });

  test("읽을 수 없는 protectUntil 조각은 보호되고, 회차마다 경고는 노드 id 와 값을 담은 한 줄뿐이다", async () => {
    const broken1 = await addOldNode({ sourceType: "auto_capture", metadata: { source: "regex", protectUntil: "내년쯤" } });
    const broken2 = await addOldNode({ sourceType: "auto_capture", metadata: { source: "regex", protectUntil: 12345 } });
    const expired = await addOldNode({ sourceType: "auto_capture", metadata: { source: "regex", protectUntil: "2020-01-31" } });
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
    try {
      const summary = await runAutoCleanup(store, { valueThreshold: 0.05 });
      expect(await store.getNode(broken1)).not.toBeNull();
      expect(await store.getNode(broken2)).not.toBeNull();
      expect(await store.getNode(expired)).toBeNull();
      expect(summary.exemptCounts.protected).toBe(2);
    } finally {
      console.warn = realWarn;
    }
    const lines = warnings.filter((w) => w.includes("[auto-cleanup]"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${broken1}="내년쯤"`);
    expect(lines[0]).toContain(`${broken2}=12345`);
  });
});

describe("filterAutoTrashEligibleIds", () => {
  test("500개 묶음을 넘는 id 목록도 존재하는 노드만 오름차순으로 돌려준다(없는 id 는 빠진다)", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(await store.addNode({ content: `묶음 시험 ${i}`, embedding: basisVector(i * 2) }));
    }
    const asked = Array.from({ length: 1_100 }, (_, i) => i + 1);
    expect(await store.filterAutoTrashEligibleIds(asked)).toEqual(ids);
    expect(await store.filterAutoTrashEligibleIds([])).toEqual([]);
  });
});

describe("autoTrashExemptionOf", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  function nodeOf(over: { sourceType: MemoryNode["sourceType"]; metadata?: Record<string, unknown> }): MemoryNode {
    return { sourceType: over.sourceType, metadata: over.metadata ?? {} } as MemoryNode;
  }

  test("설계 11.2 표의 각 줄", () => {
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "auto_capture", metadata: { source: "regex", is_protected: true } }), now)).toBe("protected");
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "user_explicit" }), now)).toBe("protected");
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "auto_capture" }), now)).toBe("origin");
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "document" }), now)).toBe("origin");
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "image_asset" }), now)).toBe("origin");
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "document_chunk" }), now)).toBe("chunk");
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "auto_capture", metadata: { source: "regex" } }), now)).toBeNull();
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "llm_extract" }), now)).toBeNull();
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "image_caption" }), now)).toBeNull();
  });

  test("보호가 청크·원본 판정보다 먼저다", () => {
    expect(autoTrashExemptionOf(nodeOf({ sourceType: "document_chunk", metadata: { is_protected: true } }), now)).toBe("protected");
  });
});
