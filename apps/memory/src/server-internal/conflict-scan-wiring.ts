/**
 * server-internal/conflict-scan-wiring.ts — 추출 슬롯 LLM 과 저장 뒤 충돌 검사 대기열·판정기 조립
 * (2026-12-08 단계 C 설계 16.9.3·16.9.5·16.9.7, 판정 R79·R80·R83, 작업 C-3b).
 *
 * server.ts 를 더 늘리지 않으려고(16.9.7) 조립을 이 함수 하나로 옮겼다. 판정기는 추출 슬롯(settings.llm.extractor)의
 * 클라이언트를 같이 쓴다 — 새 설정 칸은 없다. 판정기는 서버 시작 때 만들므로 추출 공급자·모델을 바꾸면 재시작 뒤 반영된다
 * (추출 슬롯의 기존 동작과 같다, 16.10.8).
 *
 * LLM 이 없으면 판정기를 사유와 함께 꺼진 상태로 만든다(16.9.5): 슬롯이 꺼져 있으면 `llm.extractor.enabled 가 false`,
 * createMemoryApi 가 공급자를 none 으로 받았으면 그 사실, 클라이언트 구성이 실패했으면 buildLlmClientWithReason 의 사유
 * (키 값은 넣지 않는다). 대기열은 판정기가 꺼져 있어도 반드시 만든다 — 저장 응답이 disabled 와 사유를 싣고, 주기 검사가
 * 회차마다 꺼진 사유를 한 줄 남긴다. 대기열을 만들지 못하면 ConflictScanWiringError 로 부팅이 실패한다(판정 R83).
 */

import type { SqliteMemoryStore } from "../db/store.ts";
import type { Embedder } from "../embedding/types.ts";
import { asObservableLlmClient } from "../llm/observable.ts";
import type { LlmProvider } from "../llm/provider-registry.ts";
import type { LlmClient } from "../llm/types.ts";
import type { ConflictChecker } from "../memory/conflict-checker.ts";
import { createConflictJudge } from "../memory/conflict-judge.ts";
import { CONFLICT_JUDGE_SETTING_KEY, type ConflictJudgeOffCause } from "../memory/conflict-judge-off.ts";
import { ConflictScanQueue } from "../memory/conflict-scan-queue.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { readConflictJudgeAiRecords } from "../settings/memory-settings-slots.ts";
import { buildLlmClientWithReason, EXTRACTOR_ANTHROPIC_MAX_RETRIES } from "./llm-wiring.ts";

/** 추출 슬롯이 꺼져 있을 때의 판정기 꺼짐 사유(설계 16.9.5 문장 그대로). */
export const CONFLICT_JUDGE_DISABLED_BY_SETTING = `${CONFLICT_JUDGE_SETTING_KEY} 가 false`;
/** createMemoryApi 가 공급자를 none 으로 받았을 때(시험·평가 조립)의 사유. */
export const CONFLICT_JUDGE_DISABLED_BY_PROVIDER_NONE = "LLM 공급자가 none 으로 지정됐다(createMemoryApi llmProvider)";

/** 운영 조립이 충돌 검사 대기열을 만들지 못했다 — 부팅을 멈춘다(판정 R83). */
export class ConflictScanWiringError extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super(`저장 뒤 충돌 검사 대기열을 만들지 못했습니다: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "ConflictScanWiringError";
    this.cause = cause;
  }
}

export interface ExtractorLlmAndConflictScanArgs {
  store: SqliteMemoryStore;
  embedder: Embedder;
  settings: MemorySettings;
  provider: LlmProvider | "none";
  /** 엣지 쓰기와 처리 방식을 맡는 검사기(server.ts 가 만든 그 인스턴스). */
  checker: ConflictChecker;
  /** 1차 거름 하한 — search.conflictCheckMin 을 푼 값. */
  simLow: number;
}

/** 추출 슬롯 LLM 을 만들고, 같은 클라이언트로 판정기를 만들어 대기열에 넣는다. 붙은 LLM 과 판정 상태를 로그로 남긴다. */
export function buildExtractorLlmAndConflictScan(
  args: ExtractorLlmAndConflictScanArgs,
): { llm: LlmClient | null; conflictScan: ConflictScanQueue } {
  const { settings, provider } = args;
  const slot = settings.llm.extractor;
  const built = buildLlmClientWithReason(provider, slot, "llm.extractor", {
    anthropicMaxRetries: EXTRACTOR_ANTHROPIC_MAX_RETRIES,
  });
  const llm = built.client;
  if (llm) {
    console.log(`[memory-api] LLM provider attached: ${llm.name}`);
  } else if (provider !== "none") {
    console.warn(`[memory-api] requested provider '${provider}' unavailable — running without extractor`);
  }
  const disabledReason = llm !== null ? null
    : provider === "none" ? (slot.enabled ? CONFLICT_JUDGE_DISABLED_BY_PROVIDER_NONE : CONFLICT_JUDGE_DISABLED_BY_SETTING)
    : built.reason ?? `requested provider '${provider}' unavailable`;
  // 꺼진 이유의 종류 — 알림이 '설정을 켜라'를 설정 꺼짐일 때만 내게 한다(판정 R111 Jx2-6).
  const disabledCause: ConflictJudgeOffCause | undefined = llm !== null ? undefined
    : provider === "none" ? (slot.enabled ? "provider_none" : "setting_off")
    : "client_unavailable";
  let conflictScan: ConflictScanQueue;
  try {
    const judge = createConflictJudge(llm === null ? null : asObservableLlmClient(llm, "llm.extractor"), {
      disabledReason,
      ...(disabledCause !== undefined ? { disabledCause } : {}),
      forceJsonFormat: slot.forceJsonFormat,
      maxOutputTokens: slot.maxOutputTokens,
      provider,
    });
    conflictScan = new ConflictScanQueue({
      store: args.store,
      checker: args.checker,
      embedder: args.embedder,
      judge,
      simLow: args.simLow,
      aiRecordsDecompose: () => settings.extractor.aiRecords.decompose === true,
      conflictJudgeAiRecords: () => readConflictJudgeAiRecords(settings.llm.extractor),
      retryPolicy: () => settings.llm.extractor.backfill,
    });
  } catch (error) {
    throw new ConflictScanWiringError(error);
  }
  console.log(`[memory-api] conflict scan queue ready (${conflictScan.describeJudge()})`);
  return { llm, conflictScan };
}
