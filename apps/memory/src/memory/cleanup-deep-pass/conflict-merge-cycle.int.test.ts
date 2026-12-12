/**
 * conflict-merge-cycle.int.test.ts — 서버 자체 정리 회차의 충돌 정리·중복 합치기 단계(2026-12-08 단계 F 설계 6.2·6.5).
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 저장소 + 서버와 같은 제안 넣기 묶음(createConflictMergeCycleSink →
 * submitExternalProposal). 정리 AI 자리는 고정 답을 돌려주는 함수 묶음이다(가짜 클래스 아님 — run-cycle-runner.test.ts 와
 * 같은 관례). 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { EMBEDDING_CONFLICT_THRESHOLDS, EMBEDDING_DIMENSIONS } from "../../embedding/factory.ts";
import { EventRepository } from "../../db/store-internal/event-repository.ts";
import type { LlmChatResult, ObservableLlmClient } from "../../llm/types.ts";
import { EventBus } from "../../server-internal/event-bus.ts";
import { createConflictMergeCycleSink } from "../../server-internal/cleanup-external/conflict-merge-cycle-sink.ts";
import { CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND } from "../../server-internal/cleanup-external/conflict-merge-payload.ts";
import { settleConflictScan, snapshotTables } from "../../server-internal/cleanup-apply/test-utils/conflict-merge-fixtures.ts";
import { flaggedPair } from "../../server-internal/cleanup-apply/test-utils/conflict-merge-fixtures.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { ContextAssembler } from "../context-assembler.ts";
import { resolveConflictBand } from "../conflict-band.ts";
import { HybridRetriever } from "../retriever.ts";
import { CleanupRunsLedger } from "./cleanup-runs-ledger.ts";
import { CONFLICT_RESOLVE_LEDGER_STAGE, MEMORY_MERGE_LEDGER_STAGE, MEMORY_MERGE_SCAN_LEDGER_STAGE, pairKeyOf } from "./conflict-merge-candidate-query.ts";
import { createRunCycle, type RunCycleDeps } from "./run-cycle-runner.ts";
import { getStageResult } from "./stage-results-ledger.ts";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
let settings: MemorySettings;
let ledger: CleanupRunsLedger;

beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
  settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  ledger = new CleanupRunsLedger(db);
});
afterEach(() => db.close());

/** 사용자 메시지의 쌍 줄에서 pairKey·두 id 를 읽는다(회차가 보낸 그대로). */
function pairsIn(user: string): Array<{ pairKey: string; left: { id: number }; right: { id: number } }> {
  return user.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
}

/** 정리 AI 자리 — 단계마다(지시문 첫 줄로 가른다) 답을 만든다. 부른 사용자 글을 calls 에 남긴다. */
function answerClient(answer: (system: string, user: string) => string, calls: string[] = []): ObservableLlmClient {
  return {
    name: "fixture",
    chat: async () => "unused",
    chatDetailed: async (messages): Promise<LlmChatResult> => {
      const system = messages.find((m) => m.role === "system")?.content ?? "";
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      calls.push(user);
      return { text: answer(system, user), stopReason: "stop", usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
  } as ObservableLlmClient;
}

const isConflictPrompt = (system: string) => system.includes("서로 모순인지");

function makeDeps(client: ObservableLlmClient): RunCycleDeps {
  return {
    store, embedder, regexL0: undefined, eventBus: new EventBus(new EventRepository(db)), cleanupObservable: client, ledger,
    budgetConfig: { ...MEMORY_DEFAULTS.cleanupDeepPass.budget },
    reliability: { circuitBreakerThreshold: 5, retryMaxPerCall: 0, retryBaseDelayMs: 0, maxAttemptsPerTarget: 3, staleRunReclaimMs: 3600000 },
    regexStage: { batchSize: 20, overmatchThreshold: 0.3, overmatchSampleSize: 100 },
    summaryStage: { atomicThreshold: 3, batchSize: 20, relationConfidenceThreshold: 0.7, firstParagraphMaxChars: 300 },
    personLinkStage: { batchSize: 50, autoApply: true },
    lensDraftStage: { batchSize: 20 },
    entityRegisterStage: { batchSize: 10, autoApply: true },
    conflictResolveStage: { batchSize: MEMORY_DEFAULTS.cleanupDeepPass.conflictResolve.batchSize },
    duplicateMergeStage: { batchSize: MEMORY_DEFAULTS.cleanupDeepPass.duplicateMerge.batchSize },
    conflictMergeSink: createConflictMergeCycleSink({
      cleanupSchedule: TEST_CLEANUP_SCHEDULE,
      store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings,
      conflictBand: resolveConflictBand(settings.search, EMBEDDING_CONFLICT_THRESHOLDS["bge-m3"]),
    }),
    relationAutoApply: false,
    regexStageOn: false, summaryStageOn: false, personLinkStageOn: false, lensDraftStageOn: false, entityRegisterStageOn: false,
    conflictResolveStageOn: true, duplicateMergeStageOn: true,
  };
}

/** 거의 같은 원본 두 개(같은 프로젝트 없음, 충돌 검사 끝난 표시). */
async function duplicatePair(label: string): Promise<{ a: number; b: number }> {
  const a = await store.addNode({ content: `가상 도시 ${label}의 시립 도서관은 매주 월요일에 쉰다.` });
  const b = await store.addNode({ content: `가상 도시 ${label} 시립 도서관은 매주 월요일마다 쉰다.` });
  settleConflictScan(db, a);
  settleConflictScan(db, b);
  return { a, b };
}

function proposals(kind: string): Array<{ payload: Record<string, unknown>; status: string }> {
  return (db.query("SELECT payload_json, status FROM cleanup_proposals WHERE kind = ? ORDER BY created_at").all(kind) as Array<{ payload_json: string; status: string }>)
    .map((r) => ({ payload: JSON.parse(r.payload_json) as Record<string, unknown>, status: r.status }));
}

async function runAll(deps: RunCycleDeps, options: { dryRun?: boolean } = {}) {
  const { runId } = ledger.startRun({ trigger: "manual", options });
  await createRunCycle(deps)({ runId, ...options });
  const row = ledger.getRun(runId);
  if (row === null) throw new Error(`run ${runId} 행이 없음`);
  return row;
}

describe("서버 회차의 두 단계 — 제안만 넣는다(설계 6.2, 4.2 테스트 6, 판정 R61 가)", () => {
  test("두 단계를 돌리면 제안 2개와 원장 completed 만 생기고 기억 행·엣지는 그대로다", async () => {
    const conflict = await flaggedPair(store, "호수");
    const dup = await duplicatePair("바람시");
    const before = snapshotTables(db);
    const calls: string[] = [];
    const client = answerClient((system, user) => JSON.stringify(pairsIn(user).map((p) => isConflictPrompt(system)
      ? { pairKey: p.pairKey, decision: "right_newer", reason: "오른쪽 본문이 더 나중 사실을 말한다." }
      : { pairKey: p.pairKey, survivorId: p.left.id, reason: "두 글이 같은 사실을 적었다." })), calls);

    const row = await runAll(makeDeps(client));
    expect(row.status).toBe("completed");
    expect(calls).toHaveLength(2);
    expect(snapshotTables(db)).toEqual(before);

    const conflictKey = pairKeyOf(conflict.older, conflict.newer);
    const cr = proposals(CONFLICT_RESOLVE_KIND);
    expect(cr).toHaveLength(1);
    expect(cr[0]!.status).toBe("pending");
    expect(cr[0]!.payload).toMatchObject({ pairKey: conflictKey, decision: "right_newer" });
    const mm = proposals(MEMORY_MERGE_KIND);
    expect(mm).toHaveLength(1);
    expect(mm[0]!.payload).toMatchObject({ pairKey: pairKeyOf(dup.a, dup.b), survivorId: Math.min(dup.a, dup.b), mergedId: Math.max(dup.a, dup.b) });
    expect(getStageResult(db, CONFLICT_RESOLVE_LEDGER_STAGE, conflictKey)?.status).toBe("completed");
    expect(getStageResult(db, MEMORY_MERGE_LEDGER_STAGE, pairKeyOf(dup.a, dup.b))?.status).toBe("completed");

    const stages = row.aggregates?.stageAggregates ?? [];
    expect(stages.map((s) => [s.stage, s.processed, s.completed, s.proposed])).toEqual([
      ["conflictResolve", 1, 1, 1],
      ["duplicateMerge", 1, 1, 1],
    ]);

    // 같은 쌍은 다시 과금하지 않는다 — 두 번째 회차는 후보가 없어 호출 0.
    await runAll(makeDeps(client));
    expect(calls).toHaveLength(2);
  });

  test("판단하지 않아 뺀 쌍은 무산출, 검사를 못 넘는 답은 결정적 실패로 원장에 남고 제안은 없다", async () => {
    const kept = await flaggedPair(store, "숲길");
    const bad = await flaggedPair(store, "강변");
    const badKey = pairKeyOf(bad.older, bad.newer);
    const client = answerClient((system, user) => isConflictPrompt(system)
      ? JSON.stringify(pairsIn(user).filter((p) => p.pairKey === badKey).map((p) => ({ pairKey: p.pairKey, decision: "retract_left", reason: "지어낸 이유" })))
      : "[]");
    const row = await runAll(makeDeps(client));
    expect(proposals(CONFLICT_RESOLVE_KIND)).toHaveLength(0);
    expect(getStageResult(db, CONFLICT_RESOLVE_LEDGER_STAGE, pairKeyOf(kept.older, kept.newer))?.status).toBe("completed_noop");
    const failed = getStageResult(db, CONFLICT_RESOLVE_LEDGER_STAGE, badKey);
    expect(failed?.status).toBe("retryable_failure");
    expect(failed?.lastError).toContain("decision");
    const cr = row.aggregates?.stageAggregates.find((s) => s.stage === "conflictResolve");
    expect([cr?.completedNoop, cr?.failures]).toEqual([1, 1]);
    // 무산출이 하나라도 있으면 전부 실패가 아니다.
    expect(row.status).toBe("completed");
  });

  test("두 단계의 답이 모두 쓸 수 없으면 회차는 failed(F2c isRunAllFailed 가 그대로 적용)", async () => {
    await flaggedPair(store, "언덕");
    await duplicatePair("물빛시");
    const row = await runAll(makeDeps(answerClient(() => "판단할 수 없습니다")));
    expect(row.status).toBe("failed");
    expect(row.aggregates?.stopReason).toContain("conflictResolve, duplicateMerge");
    expect(proposals(CONFLICT_RESOLVE_KIND)).toHaveLength(0);
    expect(proposals(MEMORY_MERGE_KIND)).toHaveLength(0);
  });

  test("꺼진 단계는 돌지 않고, 몫은 다른 단계로 넘어가지 않는다(배분은 설정 그대로)", async () => {
    await flaggedPair(store, "들판");
    const calls: string[] = [];
    const deps = makeDeps(answerClient(() => "[]", calls));
    deps.conflictResolveStageOn = false;
    const row = await runAll(deps);
    expect(calls).toHaveLength(0);
    expect((row.aggregates?.stageAggregates ?? []).map((s) => s.stage)).toEqual(["duplicateMerge"]);
  });
});

describe("dryRun — 쌍당 입력 토큰(설계 6.4)", () => {
  test("지어낸 열린 충돌 쌍 5개의 후보 수·추정 입력 토큰을 세고 LLM 은 부르지 않는다", async () => {
    for (const label of ["가람", "나래", "다솜", "라온", "마루"]) await flaggedPair(store, label);
    const calls: string[] = [];
    const deps = makeDeps(answerClient(() => { throw new Error("dryRun 에서 LLM 이 불렸다"); }, calls));
    deps.duplicateMergeStageOn = false;
    const row = await runAll(deps, { dryRun: true });
    const est = row.aggregates?.stageAggregates.find((s) => s.stage === "conflictResolve");
    expect(est?.processed).toBe(5);
    expect(est?.estimatedInputTokens).toBeGreaterThan(0);
    console.log(`[F1d dryRun] 충돌 쌍 5개 — 추정 입력 ${est?.estimatedInputTokens} 토큰(호출 1번, 쌍당 평균 ${(est!.estimatedInputTokens / 5).toFixed(1)})`);
    expect(calls).toHaveLength(0);
  });

  test("중복 합치기 dryRun 은 훑기 표시(memory_merge_scan)를 포함해 단계 원장에 아무것도 쓰지 않는다(판정 R100)", async () => {
    const dup = await duplicatePair("새벽시");
    // 가까운 이웃이 없는 원본 — 실제 회차라면 "쌍이 전부 처리됨"으로 보고 훑기 표시를 쓴다.
    const lonely = await store.addNode({ content: "가상 행성 오르펜의 위성 궤도는 열두 시간마다 한 바퀴 돈다." });
    settleConflictScan(db, lonely);
    const ledgerRows = (stage?: string) => (stage === undefined
      ? db.query("SELECT COUNT(*) AS n FROM cleanup_stage_results").get()
      : db.query("SELECT COUNT(*) AS n FROM cleanup_stage_results WHERE stage = ?").get(stage)) as { n: number };
    const calls: string[] = [];
    const deps = makeDeps(answerClient(() => "[]", calls));
    deps.conflictResolveStageOn = false;

    const dry = await runAll(deps, { dryRun: true });
    const est = dry.aggregates?.stageAggregates.find((s) => s.stage === "duplicateMerge");
    expect(est?.processed).toBe(1);
    expect(calls).toHaveLength(0);
    expect(ledgerRows().n).toBe(0);

    // 같은 준비로 실제 회차를 돌리면 표시가 생긴다 — 위 0 이 "표시할 원본이 없어서"가 아님을 보인다.
    await runAll(deps);
    expect(ledgerRows(MEMORY_MERGE_SCAN_LEDGER_STAGE).n).toBeGreaterThan(0);
    expect(getStageResult(db, MEMORY_MERGE_LEDGER_STAGE, pairKeyOf(dup.a, dup.b))?.status).toBe("completed_noop");
  });
});
