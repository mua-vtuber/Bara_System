/**
 * ingest-conflicts.int.test.ts — POST /ingest 글 응답의 충돌 칸(2026-12-08 단계 C 4.5·4.6, 작업 C-3 → 16.9.5, 작업 C-3b).
 *
 * buildMemoryApi 라우트 + bun:sqlite(:memory:) + 실제 bge-m3 + 실제 AssetStore(임시 폴더) + 실제 ConflictScanQueue.
 * 가짜 객체 없음. 대기열은 운영 조립(server.ts)처럼 deps.conflictScan 으로 넣는다. 판정은 실제 로컬 Ollama 로 돌고,
 * 없으면 이유를 적은 경고와 함께 그 시험만 건너뛴다. 시험 글은 모두 지어낸 글이다.
 * 실측(bge-m3): 두 한 문장 글의 유사도 0.811.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { DEFAULT_EMBEDDER_MODEL, EMBEDDING_CONFLICT_THRESHOLDS } from "../../embedding/factory.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { ConflictChecker } from "../../memory/conflict-checker.ts";
import { ConflictScanQueue } from "../../memory/conflict-scan-queue.ts";
import {
  createOllamaConflictJudge,
  ollamaJudgeAvailable,
  ollamaJudgeSkipMessage,
} from "../../test-utils/conflict-judge-ollama.ts";
import { AssetStore } from "../../assets/asset-store.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { buildMemoryApi } from "../../server.ts";

const FIRST = "가상 은빛 고개 도서관은 월요일마다 문을 닫는다.";
const SECOND = "가상 은빛 고개 도서관은 월요일에도 문을 연다.";

type Json = Record<string, unknown>;

let embedder: Bgem3Embedder;
let dir: string;
let db: Database;
let store: SqliteMemoryStore;

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
}, 180_000);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bara-ingest-conflicts-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function conflictScanQueue(): ConflictScanQueue {
  const band = EMBEDDING_CONFLICT_THRESHOLDS[DEFAULT_EMBEDDER_MODEL];
  const checker = new ConflictChecker(store, {
    simLow: band.conflictLow, aiRecordsDecompose: () => false,
  });
  return new ConflictScanQueue({
    store, checker, embedder, simLow: band.conflictLow, judge: createOllamaConflictJudge(),
    conflictJudgeAiRecords: () => "auto", aiRecordsDecompose: () => false,
    retryPolicy: () => ({ maxAttempts: 2, retryDelayMin: 10, retryMaxDelayMin: 60 }),
  });
}

function buildApp(queue: ConflictScanQueue | null): Hono {
  const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  return buildMemoryApi({
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store,
    retriever: new HybridRetriever(store, embedder),
    assembler: new ContextAssembler(),
    assetStore: new AssetStore(join(dir, "assets")),
    getSettings: () => settings,
    ...(queue !== null ? { conflictScan: queue } : {}),
  });
}

async function skipWithoutOllama(name: string): Promise<boolean> {
  if (await ollamaJudgeAvailable()) return false;
  console.warn(ollamaJudgeSkipMessage(name));
  return true;
}

async function ingestText(app: Hono, data: string): Promise<{ status: number; body: Json }> {
  const res = await app.request("/ingest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: "pet", content: { type: "text", data } }),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

describe("POST /ingest 글 응답의 충돌 칸 (단계 C 16.9.5)", () => {
  test("/ingest 는 queued — 응답은 판정을 기다리지 않고, 판정 뒤 같은 글 재입력에 열린 충돌이 실린다", async () => {
    if (await skipWithoutOllama("/ingest queued")) return;
    const queue = conflictScanQueue();
    const app = buildApp(queue);
    const first = await ingestText(app, FIRST);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ conflictCheck: "queued", conflictCandidates: [], conflictCandidateTotal: 0 });
    await queue.drain();

    const second = await ingestText(app, SECOND);
    expect(second.status).toBe(201);
    expect(second.body).toMatchObject({ conflictCheck: "queued", conflictCandidateTotal: 0 });
    // 기존 칸은 그대로 있다(칸이 늘었을 뿐).
    expect(second.body).toMatchObject({ ok: true, type: "text", cacheHit: false });
    await queue.drain();

    const again = await ingestText(app, SECOND);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ cacheHit: true, conflictCheck: "skipped", conflictCandidateTotal: 1 });
    const candidates = again.body.conflictCandidates as Array<Json>;
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ id: first.body.originNodeId, excerpt: FIRST, matchedNodeId: second.body.originNodeId });
  }, 300_000);

  test("대기열을 넣지 않은 조립은 failed 와 경고(판정 R83)", async () => {
    const app = buildApp(null);
    const saved = await ingestText(app, FIRST);
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ conflictCheck: "failed", conflictCandidates: [], conflictCandidateTotal: 0 });
    expect(saved.body.warnings).toContain("conflict check failed: conflict scan queue not wired");
  });
});
