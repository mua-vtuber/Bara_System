/**
 * backfill-extraction.test.ts — 백필 LLM 호출을 쓰기 잠금 밖으로 옮긴 흐름(WP-B1-07, SL-7·SL-8).
 *
 * LLM 은 테스트 안 로컬 HTTP 서버(Bun.serve)가 Ollama /api/chat 형식으로 지연 응답하고, 실제
 * OllamaClient 가 그 서버를 호출한다. 저장은 실제 SQLite + 실제 bge-m3 임베딩이다.
 *
 * 검증:
 *  1. LLM 이 3초 지연하는 동안 다른 비동기 흐름의 withMemoryMutationLock 작업이 기다리지 않고 끝난다.
 *  2. 준비 뒤 원문이 편집되면 LLM 결과를 저장하지 않고 이유를 로그에 남기며, 원문은 다음 주기 후보다.
 *  3. 준비 뒤 원문이 후보 조건을 벗어나면(다른 흐름이 추출 완료 표시) 결과를 버리고 이유를 남긴다.
 *  4. 추출 한 건에서 자식 N개가 생겨도 가시성 스냅샷 계산은 1회다(countMemoryVisibilityComputations).
 *  5. (2026-12-08 단계 B 설계 4.2 6번) 백필의 기준 시각은 원본 created_at 이다. 날짜로 읽히지 않으면
 *     BackfillCreatedAtInvalidError 로 그 후보 한 건만 실패로 기록되고 다음 후보는 처리된다.
 */

import { TEST_EXTRACTION_BACKFILL_RETRY } from "../test-utils/backfill-retry.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { OllamaClient } from "../llm/ollama-client.ts";
import { startBackfillScheduler } from "../scheduler.ts";
import {
  startDelayedOllamaChatServer,
  type DelayedOllamaChatServer,
} from "../test-utils/delayed-ollama-chat-server.ts";
import { BackfillAttemptsLedger } from "./backfill-attempts/ledger.ts";
import {
  BackfillCreatedAtInvalidError,
  commitBackfillCandidate,
  prepareBackfillCandidate,
} from "./backfill-extraction.ts";
import { MemoryExtractor, originExtractionLineage } from "./extractor.ts";
import { withMemoryMutationLock } from "./shared-memory-mutation-lock.ts";
import { countMemoryVisibilityComputations } from "./shared-memory-read.ts";
import { createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";

const LLM_DELAY_MS = 3_000;
/** 잠금이 비어 있으면 bumpMention 한 번은 LLM 지연보다 훨씬 짧다. */
const LOCK_WAIT_LIMIT_MS = 1_000;
const AUTHOR = "user-a";
const SOURCE_TEXT =
  "나는 매일 아침 커피를 마신다. 나는 주말마다 북한산에 오른다. 나는 저녁마다 추리소설을 읽는다.";
const CHILD_CONTENTS = [
  "나는 매일 아침 커피를 마신다",
  "나는 주말마다 북한산에 오른다",
  "나는 저녁마다 추리소설을 읽는다",
];
/** 중복 흡수(bump) 없이 자식이 모두 새 노드가 되게 하는 임계 — 생성자 옵션으로 넘긴다. */
const NO_DEDUP_SIM = 0.999;

function extractionResponse(contents: readonly string[]): string {
  return JSON.stringify(contents.map((content) => ({ content, memoryType: "fact", importance: 0.6 })));
}

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
let server: DelayedOllamaChatServer | null = null;

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => {
  server?.stop();
  server = null;
  db.close();
});

function extractorFor(url: string): MemoryExtractor {
  return new MemoryExtractor(
    new OllamaClient({ baseUrl: url, model: "test-model" }),
    store,
    embedder,
    { conflictScan: createTestConflictScan(store, embedder), duplicateSim: NO_DEDUP_SIM },
  );
}

async function addCandidate(): Promise<number> {
  return store.addNode({
    content: SOURCE_TEXT,
    sourceType: "auto_capture",
    importance: 0.5,
    author: AUTHOR,
  });
}

function extractChildIds(): number[] {
  return (db.query("SELECT id FROM knowledge_nodes WHERE source_type = 'llm_extract' ORDER BY id").all() as Array<{ id: number }>)
    .map((row) => row.id);
}

function warnings(spy: ReturnType<typeof spyOn>): string[] {
  return spy.mock.calls.map((call: unknown[]) => call.map(String).join(" "));
}

describe("백필 — LLM 호출 동안 쓰기 잠금이 비어 있다", () => {
  test("LLM 3초 지연 중 다른 흐름의 잠금 작업이 기다리지 않고 끝나고, 결과는 그 뒤 저장된다", async () => {
    server = startDelayedOllamaChatServer({ delayMs: LLM_DELAY_MS, content: extractionResponse(CHILD_CONTENTS.slice(0, 1)) });
    const candidate = await addCandidate();
    const other = await store.addNode({ content: "잠금 작업 대상 기억", sourceType: "user_explicit", author: AUTHOR });
    const handle = startBackfillScheduler(extractorFor(server.url), store, { aiRecordsDecompose: () => false, intervalMs: 60_000, batchSize: 5, retry: TEST_EXTRACTION_BACKFILL_RETRY });

    const llmCalled = server.nextRequest();
    let cycleDone = false;
    const cycle = handle.tickNow().then((summary) => { cycleDone = true; return summary; });
    await llmCalled;
    const lockStart = performance.now();
    await withMemoryMutationLock(store, () => store.bumpMention(other));
    const lockWaitMs = performance.now() - lockStart;

    expect(cycleDone).toBe(false);
    expect(lockWaitMs).toBeLessThan(LOCK_WAIT_LIMIT_MS);

    const summary = await cycle;
    await handle.stop();
    expect(summary).toMatchObject({ candidatesFound: 1, processed: 1, storedNodes: 1, failures: 0 });
    const [child] = extractChildIds();
    expect((await store.getNode(child!))?.content).toBe(CHILD_CONTENTS[0]);
    expect((await store.getNode(candidate))?.metadata).toMatchObject({ extracted: 1, extractedTo: [child] });
    expect(db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE source_id = ? AND target_id = ? AND relation = 'merged_into'")
      .get(child!, candidate)).toEqual({ n: 1 });
  }, 30_000);
});

describe("백필 — 잠금 안 재확인이 어긋나면 LLM 결과를 버린다", () => {
  test("준비 뒤 원문 본문이 편집되면 저장하지 않고 이유를 남기며, 원문은 다음 주기 후보다", async () => {
    server = startDelayedOllamaChatServer({ delayMs: LLM_DELAY_MS, content: extractionResponse(CHILD_CONTENTS) });
    const candidate = await addCandidate();
    const handle = startBackfillScheduler(extractorFor(server.url), store, { aiRecordsDecompose: () => false, intervalMs: 60_000, batchSize: 5, retry: TEST_EXTRACTION_BACKFILL_RETRY });
    const warn = spyOn(console, "warn");
    try {
      const llmCalled = server.nextRequest();
      const cycle = handle.tickNow();
      await llmCalled;
      const edited = await withMemoryMutationLock(store, () => store.editNodeContent({
        nodeId: candidate,
        content: "나는 매일 아침 녹차를 마신다. 나는 주말마다 한강에서 자전거를 탄다.",
      }));
      expect(edited?.claimChanged).toBe(true);

      const summary = await cycle;
      await handle.stop();
      // WP-B1-08R (Minor 3) — a discarded prepared result is now counted on the summary (discarded: 1).
      expect(summary).toMatchObject({ candidatesFound: 1, processed: 0, storedNodes: 0, failures: 0, discarded: 1, rechunked: 0 });
      expect(extractChildIds()).toEqual([]);
      const logged = warnings(warn).filter((line) => line.includes(`backfill result discarded for node ${candidate}`));
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("원문 본문이 바뀌었다");
    } finally {
      warn.mockRestore();
    }
    expect(store.nodeRepo.isBackfillCandidateEligible(candidate, { excludeAiAuthored: false })).toBe(true);
    // 2026-10-14 spec 4.3 — 준비 중 후보가 바뀌어 버린 결과는 실패가 아니다. 기록하지 않는다.
    expect(new BackfillAttemptsLedger(db).rows("extraction")).toEqual([]);
    expect((await store.getBackfillCandidates({ limit: 5 })).map((node) => node.id)).toEqual([candidate]);
  }, 30_000);

  test("준비 뒤 다른 흐름이 추출 완료로 표시하면 후보 조건을 벗어나 결과를 버린다", async () => {
    server = startDelayedOllamaChatServer({ delayMs: LLM_DELAY_MS, content: extractionResponse(CHILD_CONTENTS) });
    const candidate = await addCandidate();
    const handle = startBackfillScheduler(extractorFor(server.url), store, { aiRecordsDecompose: () => false, intervalMs: 60_000, batchSize: 5, retry: TEST_EXTRACTION_BACKFILL_RETRY });
    const warn = spyOn(console, "warn");
    try {
      const llmCalled = server.nextRequest();
      const cycle = handle.tickNow();
      await llmCalled;
      await withMemoryMutationLock(store, () => store.markNodeExtracted(candidate, []));

      const summary = await cycle;
      await handle.stop();
      // WP-B1-08R (Minor 3) — a discarded prepared result is now counted on the summary (discarded: 1).
      expect(summary).toMatchObject({ processed: 0, storedNodes: 0, failures: 0, discarded: 1, rechunked: 0 });
      expect(extractChildIds()).toEqual([]);
      const logged = warnings(warn).filter((line) => line.includes(`backfill result discarded for node ${candidate}`));
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("백필 후보 조건을 벗어났다");
    } finally {
      warn.mockRestore();
    }
    expect((await store.getNode(candidate))?.metadata).toMatchObject({ extracted: 1, extractedTo: [] });
  }, 30_000);
});

describe("추출 한 건당 가시성 스냅샷 1회 (SL-8)", () => {
  /**
   * 추출 원문과 같은 작성자·종류이고 FTS 로 자식마다 걸리는, 계보 밖의 기억. 자식의 충돌 검사는 자기
   * 추출 원문을 후보에서 뺀다(WP-B1-20T T3 — 원문을 먼저 저장해도 자식이 자기 원문과 충돌로 이어지지
   * 않게). 그래서 자식마다 가시성 판정까지 가는 후보로 이 기억을 둔다. 백필 후보 종류가 아니라(user_explicit)
   * 백필 주기가 이 기억을 추출하지 않는다.
   */
  async function addOutsideLineageMemory(): Promise<number> {
    return store.addNode({
      content: "나는 매일 저녁 녹차를 마신다. 나는 주말마다 한강에 오른다. 나는 아침마다 신문을 읽는다.",
      sourceType: "user_explicit",
      importance: 0.5,
      author: AUTHOR,
    });
  }

  /**
   * 자식마다 충돌 검사가 가시성 판정까지 가는 조건 — 추출 원문(충돌 후보에서 빠진다) 말고도 같은 작성자·종류의
   * FTS 후보가 있다.
   */
  async function expectEveryChildReachesVisibilityFilter(
    childIds: readonly number[],
    originId: number,
  ): Promise<void> {
    for (const id of childIds) {
      const child = (await store.getNode(id))!;
      const hits = await store.getNodesByIds((await store.ftsSearch(child.content, 10)).map(([hitId]) => hitId));
      expect(hits.some((hit) => hit.id !== id && hit.id !== originId && hit.author === AUTHOR &&
        hit.memoryType === child.memoryType)).toBe(true);
    }
  }

  // C-3c: 추출 저장은 충돌 판정을 하지 않고 새 자식을 대기열에 넣기만 한다. 스냅샷은 후보 확인 때 1회 +
  // 자식을 다 쓴 뒤 대기열 넣기(conflict-scan-queue.ts enqueue 의 대상 판정)가 새 세대로 1회 — 자식 수와 무관하게 2회다.
  test("백필 한 사이클: 자식 3개를 저장해도 스냅샷 계산은 후보 확인 1회 + 대기열 넣기 1회뿐이다", async () => {
    server = startDelayedOllamaChatServer({ delayMs: 0, content: extractionResponse(CHILD_CONTENTS) });
    const candidate = await addCandidate();
    await addOutsideLineageMemory();
    const handle = startBackfillScheduler(extractorFor(server.url), store, { aiRecordsDecompose: () => false, intervalMs: 60_000, batchSize: 5, retry: TEST_EXTRACTION_BACKFILL_RETRY });

    const before = countMemoryVisibilityComputations(store);
    const summary = await handle.tickNow();
    await handle.stop();

    expect(summary).toMatchObject({ processed: 1, storedNodes: CHILD_CONTENTS.length, failures: 0 });
    expect(countMemoryVisibilityComputations(store) - before).toBe(2);
    await expectEveryChildReachesVisibilityFilter(extractChildIds(), candidate);
  }, 60_000);

  test("extractAndStore: 자식 3개를 대기열에 넣는 대상 판정이 스냅샷 1개를 함께 쓴다", async () => {
    server = startDelayedOllamaChatServer({ delayMs: 0, content: extractionResponse(CHILD_CONTENTS) });
    const candidate = await addCandidate();
    await addOutsideLineageMemory();
    const extractor = extractorFor(server.url);

    const before = countMemoryVisibilityComputations(store);
    // 자식은 후보 원문의 파생이다(WP-B1-20T 설계 5.9 — 계보 엣지는 저장소가 자식 저장과 함께 쓴다).
    const result = await extractor.extractAndStore(
      { text: SOURCE_TEXT, author: AUTHOR, skipHashtagWiring: true },
      { lineage: originExtractionLineage(candidate) },
    );

    expect(result.storedNodeIds).toHaveLength(CHILD_CONTENTS.length);
    expect(countMemoryVisibilityComputations(store) - before).toBe(1);
    await expectEveryChildReachesVisibilityFilter(result.storedNodeIds, candidate);
  }, 60_000);
});

describe("백필 기준 시각 — 원본 created_at (설계 4.2 6번)", () => {
  /** 짧은 단일 의미 건너뛰기에 걸리지 않게 절이 여럿인 원문. "내일" 이 들어 있다. */
  const DATED_SOURCE = "내일 창고를 정리하고, 오후에는 서류를 분류하며, 저녁에는 장부를 맞춘다.";
  const DATED_CHILD = "내일 창고를 정리한다";
  /** 설정 시간대 벽시계 문자열 — 저장소가 created_at 에 적는 꼴(nowInZone). */
  const ORIGIN_CREATED_AT = "2026-11-30 10:00:00";

  function datedResponse(): string {
    return JSON.stringify([{ content: DATED_CHILD, memoryType: "fact", importance: 0.6, eventDateText: "내일" }]);
  }

  async function addDatedCandidate(createdAt: string, content: string = DATED_SOURCE): Promise<number> {
    const id = await store.addNode({ content, sourceType: "auto_capture", importance: 0.5, author: AUTHOR });
    db.query("UPDATE knowledge_nodes SET created_at = ? WHERE id = ?").run(createdAt, id);
    return id;
  }

  test("백필은 원본 created_at 을 기준 시각으로 쓴다", async () => {
    server = startDelayedOllamaChatServer({ delayMs: 0, content: datedResponse() });
    const candidate = await addDatedCandidate(ORIGIN_CREATED_AT);
    const extractor = extractorFor(server.url);

    const prepared = await prepareBackfillCandidate(extractor, store, candidate, undefined);
    expect(prepared?.kind).toBe("extract");
    if (prepared?.kind !== "extract" || prepared.extraction === null) throw new Error("추출 준비 결과가 없다");
    // prepareExtraction 에 넘어간 now 는 추출 결과에 그대로 남는다 — 백필이 도는 지금이 아니라 원본 저장 시각.
    expect(prepared.extraction.prepared.now.getTime()).toBe(new Date(ORIGIN_CREATED_AT).getTime());

    const outcome = await commitBackfillCandidate(extractor, store, prepared, { excludeAiAuthored: true });
    expect(outcome.kind).toBe("stored");
    const [child] = extractChildIds();
    expect((await store.getNode(child!))?.eventAt).toBe("2026-12-01");
  }, 60_000);

  test("created_at 이 날짜로 읽히지 않으면 그 후보만 실패로 기록되고 다음 후보는 처리된다", async () => {
    server = startDelayedOllamaChatServer({ delayMs: 0, content: datedResponse() });
    // 후보 조회는 created_at 오름차순이다 — 읽히지 않는 값("0000-..")이 먼저 처리되게 한다.
    // 본문이 같으면 같은 기억으로 흡수되므로 두 후보의 본문을 다르게 둔다.
    const broken = await addDatedCandidate("0000-xx-yy 날짜 아님", "모레 화분을 옮기고, 오후에는 선반을 닦으며, 저녁에는 목록을 고친다.");
    const healthy = await addDatedCandidate(ORIGIN_CREATED_AT);
    expect(broken).not.toBe(healthy);
    const handle = startBackfillScheduler(extractorFor(server.url), store, { aiRecordsDecompose: () => false, intervalMs: 60_000, batchSize: 5, retry: TEST_EXTRACTION_BACKFILL_RETRY });
    const errorSpy = spyOn(console, "error");
    let logged: string[];
    try {
      const summary = await handle.tickNow();
      await handle.stop();
      expect(summary).toMatchObject({ candidatesFound: 2, processed: 1, failures: 1 });
      logged = warnings(errorSpy);
    } finally {
      errorSpy.mockRestore();
    }

    expect(logged.some((line) => line.includes(`backfill failed for node ${broken}`) && line.includes(`백필 후보 ${broken} 의 created_at`))).toBe(true);
    const rows = new BackfillAttemptsLedger(db).rows("extraction");
    expect(rows.map((row) => row.nodeId)).toEqual([broken]);
    expect(rows[0]!.lastError).toContain(`백필 후보 ${broken} 의 created_at`);
    // 실패한 후보는 추출 완료로 표시되지 않고, 다른 후보는 정상 저장됐다.
    expect((await store.getNode(broken))?.metadata.extracted).toBeUndefined();
    expect((await store.getNode(healthy))?.metadata).toMatchObject({ extracted: 1 });
  }, 60_000);

  test("prepareBackfillCandidate 는 읽히지 않는 created_at 에 노드 id 를 담은 오류를 던진다", async () => {
    server = startDelayedOllamaChatServer({ delayMs: 0, content: datedResponse() });
    const broken = await addDatedCandidate("날짜 아님");
    const thrown = await prepareBackfillCandidate(extractorFor(server.url), store, broken, undefined).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(BackfillCreatedAtInvalidError);
    expect((thrown as BackfillCreatedAtInvalidError).nodeId).toBe(broken);
  }, 60_000);
});
