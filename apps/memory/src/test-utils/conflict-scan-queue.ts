/**
 * test-utils/conflict-scan-queue.ts — 시험이 운영 조립처럼 실제 저장 뒤 충돌 검사 대기열을 만드는 도움(작업 C-3c, 판정 R84).
 *
 * 추출기·편집 경로는 대기열을 반드시 받는다(C-3c). 충돌 판정을 보지 않는 시험은 판정기가 꺼진 실제 대기열을 넘긴다 —
 * enqueue 가 "disabled" 를 돌려주고 판정 호출도 배경 작업도 없다. 판정을 보는 시험은 judge 칸에 실제 Ollama 판정기
 * (test-utils/conflict-judge-ollama.ts)나 실제 HTTP 판정 서버로 만든 판정기를 넘긴다. 가짜 대기열 클래스는 만들지 않는다.
 * 1차 거름 하한은 embedding/factory.ts 의 모델 맵에서 읽는다(임계 리터럴을 시험에 두지 않는다). 운영 코드는 이 파일을
 * 가져오지 않는다.
 */
import type { SqliteMemoryStore } from "../db/store.ts";
import { DEFAULT_EMBEDDER_MODEL, EMBEDDING_CONFLICT_THRESHOLDS } from "../embedding/factory.ts";
import type { Embedder } from "../embedding/types.ts";
import { OllamaClient } from "../llm/ollama-client.ts";
import { ConflictChecker } from "../memory/conflict-checker.ts";
import { createConflictJudge, type ConflictJudgeAvailability } from "../memory/conflict-judge.ts";
import { ConflictScanQueue, type ConflictScanQueueDeps } from "../memory/conflict-scan-queue.ts";
import { CONFLICT_JUDGE_DISABLED_BY_PROVIDER_NONE } from "../server-internal/conflict-scan-wiring.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { ConflictMode } from "../settings/memory-settings-types.ts";

const EXTRACTOR = MEMORY_DEFAULTS.llm.extractor;

/** 기본 글 모델(bge-m3)의 충돌 1차 거름 하한 — factory 맵이 단일 출처. */
export const TEST_CONFLICT_SIM_LOW = EMBEDDING_CONFLICT_THRESHOLDS[DEFAULT_EMBEDDER_MODEL].conflictLow;

/** 공급자 none 조립과 같은 꺼진 판정기(판정 호출이 없다). */
export function disabledConflictJudge(): ConflictJudgeAvailability {
  return createConflictJudge(null, {
    disabledReason: CONFLICT_JUDGE_DISABLED_BY_PROVIDER_NONE,
    disabledCause: "provider_none",
    forceJsonFormat: EXTRACTOR.forceJsonFormat,
    maxOutputTokens: EXTRACTOR.maxOutputTokens,
    provider: "none",
  });
}

export interface TestConflictScanOptions {
  /** 판정기. 기본은 꺼진 판정기. */
  judge?: ConflictJudgeAvailability;
  /** 엣지 쓰기 검사기. 기본은 mode·aiRecordsDecompose 로 새로 만든다. */
  checker?: ConflictChecker;
  mode?: ConflictMode;
  /** 1차 거름 하한. 기본 TEST_CONFLICT_SIM_LOW(factory 맵). 좁은 하한을 일부러 주입하는 시험만 쓴다. */
  simLow?: number;
  aiRecordsDecompose?: () => boolean;
  conflictJudgeAiRecords?: ConflictScanQueueDeps["conflictJudgeAiRecords"];
  budget?: ConflictScanQueueDeps["budget"];
  clock?: ConflictScanQueueDeps["clock"];
}

/** 운영 조립(conflict-scan-wiring.ts)과 같은 칸으로 실제 대기열을 만든다. 판정기가 있으면 시험 끝에 stop() 한다. */
export function createTestConflictScan(
  store: SqliteMemoryStore,
  embedder: Embedder,
  options: TestConflictScanOptions = {},
): ConflictScanQueue {
  const aiRecordsDecompose = options.aiRecordsDecompose ?? (() => false);
  const simLow = options.simLow ?? TEST_CONFLICT_SIM_LOW;
  const checker = options.checker ?? new ConflictChecker(store, {
    simLow,
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    aiRecordsDecompose,
  });
  return new ConflictScanQueue({
    store,
    checker,
    embedder,
    judge: options.judge ?? disabledConflictJudge(),
    simLow,
    aiRecordsDecompose,
    conflictJudgeAiRecords: options.conflictJudgeAiRecords ?? (() => "auto"),
    retryPolicy: () => EXTRACTOR.backfill,
    ...(options.budget !== undefined ? { budget: options.budget } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });
}

/**
 * 실제 OllamaClient 가 시험용 판정 HTTP 서버(test-utils/conflict-judge-chat-server.ts)를 부르는 실제 판정기.
 * 판정 값을 시험이 정해야 하는 경우(합성 벡터·처리 방식 확인)에 쓴다.
 */
export function chatServerConflictJudge(url: string): ConflictJudgeAvailability {
  return createConflictJudge(new OllamaClient({ baseUrl: url, model: CHAT_SERVER_JUDGE_MODEL }), {
    disabledReason: null,
    forceJsonFormat: EXTRACTOR.forceJsonFormat,
    maxOutputTokens: EXTRACTOR.maxOutputTokens,
    provider: "ollama",
  });
}

/** 시험용 판정 서버가 응답에 싣는 모델 이름과 같은 값. */
export const CHAT_SERVER_JUDGE_MODEL = "test-judge";
