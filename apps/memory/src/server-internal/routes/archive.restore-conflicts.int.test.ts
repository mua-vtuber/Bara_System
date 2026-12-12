/**
 * archive.restore-conflicts.int.test.ts — 휴지통에서 되살린 원본이 다시 충돌 후보가 된다(2026-12-08 단계 C 설계 5.3·5.4,
 * 작업 C-4, 판정 R79·설계 16.9.4).
 *
 * 휴지통 이동은 contradicts 엣지를 지우고(ON DELETE CASCADE) 복원은 엣지를 되살리지 않는다. 복원 라우트가 편집 직후와 같은
 * 재검사(recheckEditedNodeConflicts → 저장 뒤 충돌 검사 대기열)를 타므로, 대기열 drain() 뒤 판정된 엣지가 다시 생긴다.
 * 재검사는 C-2 의 recheckAfterEdit 그대로라 여러 문장 원본은 검사되지 않는다(설계 16.1) — 그래서 한 문장 글로 쓴다.
 *
 * buildMemoryApi 라우트 + bun:sqlite(:memory:) + 실제 bge-m3 + 실제 AssetStore(임시 폴더) + 실제 ConflictScanQueue.
 * 판정은 실제 로컬 Ollama 로 돌고, 없으면 이유를 적은 경고와 함께 그 시험만 건너뛴다. 가짜 객체 없음. 글은 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import type { ConflictScanQueue } from "../../memory/conflict-scan-queue.ts";
import {
  createOllamaConflictJudge, ollamaJudgeAvailable, ollamaJudgeSkipMessage,
} from "../../test-utils/conflict-judge-ollama.ts";
import { createTestConflictScan } from "../../test-utils/conflict-scan-queue.ts";
import { AssetStore } from "../../assets/asset-store.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { buildMemoryApi } from "../../server.ts";

// ingest-conflicts.int.test.ts 와 같은 모순 쌍(실측 bge-m3 유사도 0.811, 실제 판정 "모순").
const FIRST = "가상 은빛 고개 도서관은 월요일마다 문을 닫는다.";
const SECOND = "가상 은빛 고개 도서관은 월요일에도 문을 연다.";

type Json = Record<string, unknown>;

let embedder: Bgem3Embedder;
let dir: string;
let db: Database;
let store: SqliteMemoryStore;
const queues: ConflictScanQueue[] = [];

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
}, 180_000);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bara-restore-conflicts-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});

afterEach(async () => {
  for (const queue of queues.splice(0)) await queue.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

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

async function post(app: Hono, path: string, body?: Json): Promise<{ status: number; body: Json }> {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

function contradictsCount(): number {
  return (db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts'").get() as { n: number }).n;
}

describe("POST /archive/:id/restore 뒤 충돌 재검사", () => {
  test("되살린 원본이 다시 충돌 후보가 된다", async () => {
    if (!(await ollamaJudgeAvailable())) {
      console.warn(ollamaJudgeSkipMessage("되살린 원본이 다시 충돌 후보가 된다"));
      return;
    }
    const queue = createTestConflictScan(store, embedder, { judge: createOllamaConflictJudge() });
    queues.push(queue);
    const app = buildApp(queue);
    const ingest = (data: string) => post(app, "/ingest", { source: "pet", content: { type: "text", data } });

    const first = await ingest(FIRST);
    expect(first.status).toBe(201);
    await queue.drain();
    const second = await ingest(SECOND);
    expect(second.status).toBe(201);
    await queue.drain();
    expect(contradictsCount()).toBe(1);

    const secondId = second.body.originNodeId as number;
    const trashed = await post(app, `/memories/${secondId}/trash`);
    expect(trashed.status).toBe(200);
    expect(contradictsCount()).toBe(0);

    const restored = await post(app, `/archive/${secondId}/restore`);
    expect(restored.status).toBe(200);
    expect((restored.body.restored as Json).id).toBe(secondId);
    expect(restored.body.warnings).toEqual([]);
    await queue.drain();
    const edges = db.query("SELECT source_id, target_id FROM knowledge_edges WHERE relation = 'contradicts'").all();
    expect(edges).toEqual([{ source_id: secondId, target_id: first.body.originNodeId }]);
  }, 300_000);

  test("대기열이 조립되지 않았으면 복원은 200 이고 경고로 알린다", async () => {
    const id = await store.addNode({ content: FIRST });
    await store.trashNodes([id], "cascade");
    const restored = await post(buildApp(null), `/archive/${id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.warnings).toEqual(["conflict check failed: conflict scan queue not wired"]);
  });
});
