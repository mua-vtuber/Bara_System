/**
 * conflict-judge-off.int.test.ts — 판정 AI(저장 뒤 충돌 판정기)가 꺼진 서버에서 충돌 정리·중복 합치기 후보가 사유 없이 0건으로
 * 끝나지 않는지(2026-12-08 결점 수정 판정 R110, 작업 Jx1). 후보 조회 응답·서버 정리 회차 결과·doctor 세 자리를 본다.
 * 판정기가 켜져 있으면 세 자리 모두 예전과 같아야 한다(알림 칸 없음, 판정 대기 쌍은 그대로 빠짐).
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 대기열(createTestConflictScan) + 서버와 같은 제안 넣기 묶음. 켜진 판정기는 실제
 * OllamaClient 로 만든 판정기지만 후보 조회·회차·doctor 는 판정을 부르지 않는다. 유사도를 맞춰야 하는 행은 임베딩을 데이터로
 * 넣는다(duplicate-merge-candidates.int.test.ts 와 같은 방식). 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { EMBEDDING_CONFLICT_THRESHOLDS, EMBEDDING_DIMENSIONS } from "../../embedding/factory.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { EventRepository } from "../../db/store-internal/event-repository.ts";
import type { LlmChatResult, ObservableLlmClient } from "../../llm/types.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { resolveConflictBand } from "../../memory/conflict-band.ts";
import { createConflictJudge } from "../../memory/conflict-judge.ts";
import type { ConflictScanQueue } from "../../memory/conflict-scan-queue.ts";
import { CONFLICT_JUDGE_OFF_CODE, CONFLICT_JUDGE_SETTING_KEY, type ConflictJudgeOffNotice } from "../../memory/conflict-judge-off.ts";
import { CleanupRunsLedger } from "../../memory/cleanup-deep-pass/cleanup-runs-ledger.ts";
import { pairKeyOf } from "../../memory/cleanup-deep-pass/conflict-merge-candidate-query.ts";
import { formatCycleSummary } from "../../memory/cleanup-deep-pass/cycle-budget.ts";
import { createRunCycle, type RunCycleDeps } from "../../memory/cleanup-deep-pass/run-cycle-runner.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { chatServerConflictJudge, createTestConflictScan } from "../../test-utils/conflict-scan-queue.ts";
import { ConflictChecker } from "../../memory/conflict-checker.ts";
import {
  buildExtractorLlmAndConflictScan, CONFLICT_JUDGE_DISABLED_BY_PROVIDER_NONE, CONFLICT_JUDGE_DISABLED_BY_SETTING,
} from "../conflict-scan-wiring.ts";
import { runDoctor } from "../doctor.ts";
import { EventBus } from "../event-bus.ts";
import type { MemoryApiDeps } from "../types.ts";
import { flaggedPair, settleConflictScan } from "../cleanup-apply/test-utils/conflict-merge-fixtures.ts";
import { listExternalCandidates } from "./candidates.ts";
import { createConflictMergeCycleSink } from "./conflict-merge-cycle-sink.ts";

const DIM = EMBEDDING_DIMENSIONS["bge-m3"];
const EXTRACTOR = MEMORY_DEFAULTS.llm.extractor;
/** 켜진 판정기의 주소 — 이 시험의 경로는 판정을 부르지 않으므로 아무 요청도 가지 않는다. */
const UNUSED_JUDGE_URL = "http://127.0.0.1:9";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
let settings: MemorySettings;
let queue: ConflictScanQueue | null;
let axis = 0;
let serial = 0;

beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: DIM });
  store = new SqliteMemoryStore(db, embedder);
  settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  queue = null;
  axis = 0;
});
afterEach(async () => {
  if (queue !== null) await queue.stop();
  db.close();
});

/** 관리 서버 기본값(llm.extractor.enabled=false)과 같은 꺼진 판정기의 대기열. */
function judgeOffQueue(): ConflictScanQueue {
  queue = createTestConflictScan(store, embedder, {
    judge: createConflictJudge(null, {
      disabledReason: CONFLICT_JUDGE_DISABLED_BY_SETTING,
      disabledCause: "setting_off",
      forceJsonFormat: EXTRACTOR.forceJsonFormat,
      maxOutputTokens: EXTRACTOR.maxOutputTokens,
      provider: "none",
    }),
  });
  return queue;
}

/** 켜진 판정기의 대기열(판정은 부르지 않는다). */
function judgeOnQueue(): ConflictScanQueue {
  queue = createTestConflictScan(store, embedder, { judge: chatServerConflictJudge(UNUSED_JUDGE_URL) });
  return queue;
}

function depsWith(conflictScan: ConflictScanQueue): MemoryApiDeps {
  return {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings,
    conflictBand: resolveConflictBand(settings.search, EMBEDDING_CONFLICT_THRESHOLDS["bge-m3"]),
    conflictScan,
  };
}

/** 쌍마다 겹치지 않는 축 두 개 — first 는 축 i, second 는 cos 만큼 기운 벡터(다른 쌍과 유사도 0). */
function pairVectors(cos: number): [Float32Array, Float32Array] {
  const i = axis++;
  const j = axis++;
  const a = new Float32Array(DIM);
  const b = new Float32Array(DIM);
  a[i] = 1;
  b[i] = cos;
  b[j] = Math.sqrt(1 - cos * cos);
  return [a, b];
}

/** 거의 같은 원본 두 개. settled 면 충돌 검사가 끝난 표시를 쓴다(아니면 판정 대기). */
async function nearDuplicates(settled: boolean): Promise<[number, number]> {
  const [va, vb] = pairVectors(0.97);
  const ids: number[] = [];
  for (const embedding of [va, vb]) {
    serial += 1;
    const id = await store.addNode({ content: `가상 기록 ${serial}번: 지어낸 동네 빵집은 아침 일곱 시에 문을 연다`, embedding });
    if (settled) settleConflictScan(db, id);
    ids.push(id);
  }
  return [ids[0]!, ids[1]!];
}

describe("후보 조회 — 판정 AI 꺼짐(R110)", () => {
  test("중복 합치기: 판정 대기 쌍은 그대로 빼고, 사유·꺼진 설정 키·대기 쌍 수·대기 기억 수를 싣는다", async () => {
    await nearDuplicates(false);
    const list = await listExternalCandidates(depsWith(judgeOffQueue()), "duplicateMerge", 10);
    expect(list.count).toBe(0);
    expect(list.candidates).toEqual([]);
    expect(list.conflictJudgeOff).toMatchObject({
      code: CONFLICT_JUDGE_OFF_CODE,
      settingKey: CONFLICT_JUDGE_SETTING_KEY,
      reason: CONFLICT_JUDGE_DISABLED_BY_SETTING,
      pendingPairs: 1,
      pendingMemories: 2,
    });
    expect(list.conflictJudgeOff!.message).toContain(CONFLICT_JUDGE_SETTING_KEY);
    expect(list.conflictJudgeOff!.message).toContain("판정 대기로 뺀 쌍 1건");
    expect(list.conflictJudgeOff!.message).toContain("충돌 판정을 기다리는 기억 2건");
  });

  test("중복 합치기: 판정이 끝난 쌍은 꺼져 있어도 후보로 나오고, 대기 건수는 0 으로 알린다", async () => {
    const [a, b] = await nearDuplicates(true);
    const list = await listExternalCandidates(depsWith(judgeOffQueue()), "duplicateMerge", 10);
    expect(list.candidates.map((c) => c.targetKey)).toEqual([pairKeyOf(a, b)]);
    expect(list.conflictJudgeOff).toMatchObject({ pendingPairs: 0, pendingMemories: 0 });
  });

  test("충돌 정리: 열린 충돌 쌍은 그대로 후보로 내고, 판정을 기다리는 기억 수를 싣는다(쌍 수 칸은 없다)", async () => {
    const pair = await flaggedPair(store, "가상 호숫가");
    const list = await listExternalCandidates(depsWith(judgeOffQueue()), "conflictResolve", 10);
    expect(list.candidates.map((c) => c.targetKey)).toEqual([pairKeyOf(pair.older, pair.newer)]);
    expect(list.conflictJudgeOff).toMatchObject({
      code: CONFLICT_JUDGE_OFF_CODE, settingKey: CONFLICT_JUDGE_SETTING_KEY, reason: CONFLICT_JUDGE_DISABLED_BY_SETTING, pendingMemories: 2,
    });
    expect("pendingPairs" in list.conflictJudgeOff!).toBe(false);
    expect(list.conflictJudgeOff!.message).toContain("충돌 정리 후보를 새로 만들지 못합니다");
  });

  test("판정 AI 켜짐: 응답에 알림 칸이 없고 판정 대기 쌍은 예전처럼 빠진다", async () => {
    await nearDuplicates(false);
    await flaggedPair(store, "가상 언덕길");
    const deps = depsWith(judgeOnQueue());
    const merge = await listExternalCandidates(deps, "duplicateMerge", 10);
    expect(merge.count).toBe(0);
    expect("conflictJudgeOff" in merge).toBe(false);
    const conflict = await listExternalCandidates(deps, "conflictResolve", 10);
    expect(conflict.count).toBe(1);
    expect("conflictJudgeOff" in conflict).toBe(false);
  });
});

/** 정리 AI 자리 — 이 시험의 회차는 후보가 없어 부르지 않는다. 불리면 시험이 실패하도록 부른 수를 남긴다. */
function recordingClient(calls: string[]): ObservableLlmClient {
  return {
    name: "fixture",
    chat: async () => "unused",
    chatDetailed: async (messages): Promise<LlmChatResult> => {
      calls.push(messages.map((m) => m.content).join("\n"));
      return { text: "[]", stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
  } as ObservableLlmClient;
}

function cycleDeps(conflictScan: ConflictScanQueue, ledger: CleanupRunsLedger, calls: string[]): RunCycleDeps {
  return {
    store, embedder, regexL0: undefined, eventBus: new EventBus(new EventRepository(db)), cleanupObservable: recordingClient(calls), ledger,
    budgetConfig: { ...MEMORY_DEFAULTS.cleanupDeepPass.budget },
    reliability: { circuitBreakerThreshold: 5, retryMaxPerCall: 0, retryBaseDelayMs: 0, maxAttemptsPerTarget: 3, staleRunReclaimMs: 3600000 },
    regexStage: { batchSize: 20, overmatchThreshold: 0.3, overmatchSampleSize: 100 },
    summaryStage: { atomicThreshold: 3, batchSize: 20, relationConfidenceThreshold: 0.7, firstParagraphMaxChars: 300 },
    personLinkStage: { batchSize: 50, autoApply: true },
    lensDraftStage: { batchSize: 20 },
    entityRegisterStage: { batchSize: 10, autoApply: true },
    conflictResolveStage: { batchSize: MEMORY_DEFAULTS.cleanupDeepPass.conflictResolve.batchSize },
    duplicateMergeStage: { batchSize: MEMORY_DEFAULTS.cleanupDeepPass.duplicateMerge.batchSize },
    conflictMergeSink: createConflictMergeCycleSink(depsWith(conflictScan)),
    relationAutoApply: false,
    regexStageOn: false, summaryStageOn: false, personLinkStageOn: false, lensDraftStageOn: false, entityRegisterStageOn: false,
    conflictResolveStageOn: true, duplicateMergeStageOn: true,
  };
}

async function runCycleWith(conflictScan: ConflictScanQueue) {
  const ledger = new CleanupRunsLedger(db);
  const calls: string[] = [];
  const { runId } = ledger.startRun({ trigger: "manual", options: {} });
  await createRunCycle(cycleDeps(conflictScan, ledger, calls))({ runId });
  const row = ledger.getRun(runId);
  if (row === null) throw new Error(`run ${runId} 행이 없음`);
  expect(calls).toEqual([]);
  return row;
}

describe("서버 정리 회차 결과 — 판정 AI 꺼짐(R110)", () => {
  test("두 단계 집계에 알림이 실리고(중복 합치기는 대기 쌍 수까지), 회차는 정상 완료", async () => {
    await nearDuplicates(false);
    const row = await runCycleWith(judgeOffQueue());
    expect(row.status).toBe("completed");
    const stages = row.aggregates?.stageAggregates ?? [];
    const merge = stages.find((s) => s.stage === "duplicateMerge");
    const conflict = stages.find((s) => s.stage === "conflictResolve");
    expect(merge?.processed).toBe(0);
    expect(merge?.conflictJudgeOff).toMatchObject({
      code: CONFLICT_JUDGE_OFF_CODE, settingKey: CONFLICT_JUDGE_SETTING_KEY, pendingPairs: 1, pendingMemories: 2,
    });
    expect(conflict?.conflictJudgeOff).toMatchObject({ code: CONFLICT_JUDGE_OFF_CODE, pendingMemories: 2 });
    expect("pendingPairs" in conflict!.conflictJudgeOff!).toBe(false);
  });

  test("판정 AI 켜짐: 집계에 알림 칸이 없다", async () => {
    await nearDuplicates(false);
    const row = await runCycleWith(judgeOnQueue());
    expect(row.status).toBe("completed");
    for (const stage of row.aggregates?.stageAggregates ?? []) expect("conflictJudgeOff" in stage).toBe(false);
  });

  test("회차 요약 로그 한 줄에 알림 문장이 들어간다", () => {
    const message = "판정 AI 꺼짐 알림 문장(시험용)";
    const line = formatCycleSummary({
      records: [{
        stage: "duplicateMerge", processed: 0, completed: 0, completedNoop: 0, failures: 0, terminal: 0,
        conflictJudgeOff: {
          code: CONFLICT_JUDGE_OFF_CODE, cause: "setting_off", settingKey: CONFLICT_JUDGE_SETTING_KEY, reason: CONFLICT_JUDGE_DISABLED_BY_SETTING,
          pendingMemories: 2, pendingPairs: 1, message,
        },
      }],
      usage: { totalCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, missingUsageCalls: 0 },
      reachedDimensions: [],
      durationMs: 1,
    });
    expect(line).toContain(message);
  });
});

describe("doctor — 판정 AI 꺼짐(R110)", () => {
  test("꺼져 있으면 알림 CONFLICT_JUDGE_OFF 에 꺼진 설정 키·사유·판정 대기 기억 수를 싣는다", async () => {
    await nearDuplicates(false);
    await nearDuplicates(true);
    const report = runDoctor(depsWith(judgeOffQueue()));
    const notice = report.notices.find((n) => n.code === CONFLICT_JUDGE_OFF_CODE);
    expect(notice).toMatchObject({
      code: CONFLICT_JUDGE_OFF_CODE, settingKey: CONFLICT_JUDGE_SETTING_KEY, reason: CONFLICT_JUDGE_DISABLED_BY_SETTING, pendingMemories: 2,
    });
    expect(notice!.message).toContain(CONFLICT_JUDGE_SETTING_KEY);
    expect(notice!.message).toContain("충돌 판정을 기다리는 기억 2건");
  });

  test("켜져 있으면 그 알림이 없다", async () => {
    await nearDuplicates(false);
    const report = runDoctor(depsWith(judgeOnQueue()));
    expect(report.notices.map((n) => n.code)).not.toContain(CONFLICT_JUDGE_OFF_CODE);
  });
});

/** 실제 조립 함수(server.ts 와 같은 길)로 만든 대기열 — 설정을 바꿔 꺼진 이유를 고른다. */
function wiredQueue(provider: "anthropic" | "none", mutate: (s: MemorySettings) => void): ConflictScanQueue {
  mutate(settings);
  const simLow = EMBEDDING_CONFLICT_THRESHOLDS["bge-m3"].conflictLow;
  const checker = new ConflictChecker(store, { simLow, aiRecordsDecompose: () => false });
  queue = buildExtractorLlmAndConflictScan({ store, embedder, settings, provider, checker, simLow }).conflictScan;
  return queue;
}

describe("꺼진 이유가 설정 꺼짐이 아닐 때(판정 R111 Jx2-6)", () => {
  test("실제 조립: 설정이 꺼져 있으면 설정 키와 '켜라' 안내를 싣는다", async () => {
    await nearDuplicates(false);
    const report = runDoctor(depsWith(wiredQueue("none", (s) => { s.llm.extractor.enabled = false; })));
    const notice = report.notices.find((n) => n.code === CONFLICT_JUDGE_OFF_CODE);
    expect(notice).toMatchObject({ cause: "setting_off", settingKey: CONFLICT_JUDGE_SETTING_KEY, reason: CONFLICT_JUDGE_DISABLED_BY_SETTING });
    expect(notice!.message).toContain(`설정 ${CONFLICT_JUDGE_SETTING_KEY} 를 켜고`);
  });

  test("실제 조립: 키가 비어 클라이언트를 못 만들면 설정 키·'켜라' 안내 없이 실제 사유와 공급자 설정 안내를 싣는다", async () => {
    await nearDuplicates(false);
    const deps = depsWith(wiredQueue("anthropic", (s) => {
      s.llm.extractor.enabled = true;
      s.llm.extractor.provider = "anthropic";
      s.llm.extractor.anthropicApiKey = "";
    }));
    const doctor = runDoctor(deps).notices.find((n) => n.code === CONFLICT_JUDGE_OFF_CODE) as ConflictJudgeOffNotice | undefined;
    const merge = (await listExternalCandidates(deps, "duplicateMerge", 10)).conflictJudgeOff;
    const conflict = (await listExternalCandidates(deps, "conflictResolve", 10)).conflictJudgeOff;
    for (const notice of [doctor, merge, conflict]) {
      expect(notice).toMatchObject({ code: CONFLICT_JUDGE_OFF_CODE, cause: "client_unavailable" });
      expect("settingKey" in notice!).toBe(false);
      expect(notice!.reason).toContain("anthropicApiKey");
      expect(notice!.message).toContain(notice!.reason);
      expect(notice!.message).not.toContain(`${CONFLICT_JUDGE_SETTING_KEY} 를 켜고`);
      expect(notice!.message).toContain("공급자");
    }
  });

  test("공급자를 none 으로 받은 조립(설정은 켜짐): 설정 키·'켜라' 안내 없이 공급자 지정 안내를 싣는다", async () => {
    await nearDuplicates(false);
    const deps = depsWith(wiredQueue("none", (s) => { s.llm.extractor.enabled = true; }));
    const notice = (await listExternalCandidates(deps, "duplicateMerge", 10)).conflictJudgeOff;
    expect(notice).toMatchObject({ cause: "provider_none", reason: CONFLICT_JUDGE_DISABLED_BY_PROVIDER_NONE, pendingPairs: 1 });
    expect("settingKey" in notice!).toBe(false);
    expect(notice!.message).not.toContain(`${CONFLICT_JUDGE_SETTING_KEY} 를 켜고`);
    expect(notice!.message).toContain("공급자를 지정");
  });
});
