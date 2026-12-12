/**
 * test-utils/derived-rebuild-harness.ts — 파생물 다시 만들기 시험의 공용 조립(2026-12-08 단계 F 설계 3.9, 작업 F1a).
 *
 * 실제 파일 SQLite(WAL) + 실제 bge-m3 + 실제 RegexL0Extractor + 실제 MemoryExtractor·OllamaClient 가 시험 안 로컬 HTTP
 * 서버(test-utils/derived-rebuild-chat-server.ts)를 부른다. 옛 규칙 파생물은 실제 저장 통로(saveTextInput)와 실제 백필
 * 주기로 만든 뒤 규칙 판 표지(DERIVED_RULE_METADATA_KEY)만 SQL 로 걷어 낸다 — 표지가 생기기 전에 저장된 운영 자료와
 * 같은 모양이다. 시험 글은 모두 지어낸 글이다. 운영 코드는 이 파일을 가져오지 않는다.
 */

import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { cleanupTempDir, makeWalTempDir } from "../db/wal-test-helpers.ts";
import type { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { OllamaClient } from "../llm/ollama-client.ts";
import { DERIVED_RULE_METADATA_KEY } from "../memory/derived-node.ts";
import {
  newDerivedRebuildJobStatus,
  runDerivedRebuildJob,
  type DerivedRebuildDeps,
  type DerivedRebuildJobStatus,
} from "../memory/derived-rebuild/run.ts";
import {
  derivedRebuildPreview,
  planDerivedRebuild,
  type DerivedRebuildChunking,
  type DerivedRebuildConfig,
  type DerivedRebuildMode,
  type DerivedRebuildPreview,
} from "../memory/derived-rebuild/plan.ts";
import type { ConflictScanQueue } from "../memory/conflict-scan-queue.ts";
import { MemoryExtractor } from "../memory/extractor.ts";
import { RegexL0Extractor } from "../memory/regex-l0/extractor.ts";
import { startBackfillScheduler, type BackfillCycleSummary } from "../scheduler.ts";
import { derivedRebuildRegexFragments } from "../server-internal/routes/derived-rebuild.ts";
import { saveTextInput } from "../server-internal/save-input.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { ConflictMode } from "../settings/memory-settings-types.ts";
import { TEST_EXTRACTION_BACKFILL_RETRY } from "./backfill-retry.ts";
import { createTestConflictScan, type TestConflictScanOptions } from "./conflict-scan-queue.ts";
import {
  startDerivedRebuildChatServer,
  type ChatReply,
  type DerivedRebuildChatServer,
  type JudgeRequest,
} from "./derived-rebuild-chat-server.ts";

const REGEX_L0_DIR = join(import.meta.dir, "..", "memory", "regex-l0");
export const TEST_AUTHOR = "owner";
/** 긴 글 시험의 청크 기준 — 문단 하나는 한도 아래, 여러 문단 글은 한도 위라 문단마다 청크 하나(backfill-rechunk.test.ts 와 같은 방식). */
export const SMALL_CHUNKING: DerivedRebuildChunking = { tokenCap: 60, minChunkTokens: 1 };
/** 기본 청크 기준 — 운영 기본값(settings.chunking). */
export const DEFAULT_CHUNKING: DerivedRebuildChunking = {
  tokenCap: MEMORY_DEFAULTS.chunking.tokenCap, minChunkTokens: MEMORY_DEFAULTS.chunking.minChunkTokens,
};
/** 시험의 단위당 시도 상한·회로 차단 문턱 — 운영 기본값(cleanupDeepPass.reliability)을 그대로 쓴다. */
export const TEST_RELIABILITY = {
  maxAttemptsPerTarget: MEMORY_DEFAULTS.cleanupDeepPass.reliability.maxAttemptsPerTarget,
  circuitBreakerThreshold: MEMORY_DEFAULTS.cleanupDeepPass.reliability.circuitBreakerThreshold,
};

export type ExtractHandler = (prompt: string, index: number) => ChatReply | Promise<ChatReply>;

export interface RebuildHarness {
  readonly dir: string;
  readonly db: Database;
  readonly store: SqliteMemoryStore;
  readonly server: DerivedRebuildChatServer;
  readonly extractor: MemoryExtractor;
  readonly regexL0: RegexL0Extractor;
  readonly conflictScan: ConflictScanQueue;
  /** 추출 요청 답 — 시험이 단계마다 바꾼다. */
  extract: ExtractHandler;
  /** 충돌 판정 요청 답 — 없으면 판정 요청은 500. */
  judge: ((request: JudgeRequest, index: number) => ChatReply) | undefined;
  /** 다시 만들기의 설정 decompose. */
  decompose: boolean;
  regexEnabled: boolean;
  chunking: DerivedRebuildChunking;
}

export interface RebuildHarnessOptions {
  decompose?: boolean;
  regexEnabled?: boolean;
  conflictMode?: ConflictMode;
  chunking?: DerivedRebuildChunking;
  /** DB 의 벡터 차원 — 임베더와 다르게 열어 결정적 저장 실패를 만드는 시험만 준다. */
  embeddingDim?: number;
  /** 대기열 판정기를 시험 서버로 켠다(test-utils/conflict-scan-queue.ts chatServerConflictJudge). */
  conflictScan?: (store: SqliteMemoryStore, serverUrl: string) => TestConflictScanOptions;
}

const harnesses: RebuildHarness[] = [];

export function makeRebuildHarness(embedder: Bgem3Embedder, options: RebuildHarnessOptions = {}): RebuildHarness {
  const { dir, file } = makeWalTempDir("bara-derived-rebuild-");
  const db = openMemoryDatabase(file, { embeddingDim: options.embeddingDim ?? embedder.dimension });
  const store = new SqliteMemoryStore(db, embedder);
  const regexL0 = new RegexL0Extractor({
    patternPaths: [join(REGEX_L0_DIR, "regex-patterns.yaml")],
    boosterPaths: [join(REGEX_L0_DIR, "booster-dictionary.yaml")],
    langs: ["ko"],
  });
  // 서버 처리기는 하네스 칸을 늦게 읽는다 — 시험이 단계마다 답을 바꾼다.
  const holder: { h?: RebuildHarness } = {};
  const server = startDerivedRebuildChatServer({
    extract: (prompt, index) => holder.h!.extract(prompt, index),
    judge: (request, index) => {
      const judge = holder.h!.judge;
      if (judge === undefined) return { kind: "status", status: 500, body: "judge request not expected by this test" };
      return judge(request, index);
    },
  });
  const scanOptions: TestConflictScanOptions = {
    aiRecordsDecompose: () => holder.h!.decompose,
    ...(options.conflictMode !== undefined ? { mode: options.conflictMode } : {}),
    ...(options.conflictScan?.(store, server.url) ?? {}),
  };
  const conflictScan = createTestConflictScan(store, embedder, scanOptions);
  const extractor = new MemoryExtractor(
    new OllamaClient({ baseUrl: server.url, model: "test-model" }),
    store, embedder, { conflictScan, duplicateSim: 0.999, minImportance: 0 },
  );
  const h: RebuildHarness = {
    dir, db, store, server, extractor, regexL0, conflictScan,
    extract: () => ({ kind: "status", status: 500, body: "extract handler not set by this test" }),
    judge: undefined,
    decompose: options.decompose ?? false,
    regexEnabled: options.regexEnabled ?? true,
    chunking: options.chunking ?? DEFAULT_CHUNKING,
  };
  holder.h = h;
  harnesses.push(h);
  return h;
}

/** 시험 끝 정리 — afterEach 에서 부른다. */
export async function disposeRebuildHarnesses(): Promise<void> {
  for (const h of harnesses.splice(0)) {
    await h.conflictScan.stop();
    h.server.stop();
    h.db.close();
    cleanupTempDir(h.dir);
  }
}

export function rebuildConfig(h: RebuildHarness): DerivedRebuildConfig {
  return { aiRecordsDecompose: h.decompose, extractorModelId: h.extractor.llmName, chunking: h.chunking };
}

export function rebuildDeps(h: RebuildHarness, overrides: Partial<DerivedRebuildDeps> = {}): DerivedRebuildDeps {
  return {
    store: h.store,
    extractor: h.extractor,
    regexFragments: h.regexEnabled ? derivedRebuildRegexFragments(h.regexL0) : null,
    config: rebuildConfig(h),
    reliability: TEST_RELIABILITY,
    ...overrides,
  };
}

export function preview(h: RebuildHarness, mode: DerivedRebuildMode = "all"): DerivedRebuildPreview {
  return derivedRebuildPreview(planDerivedRebuild(h.db, mode, rebuildConfig(h)), { extractorReady: true, extractorMissingKey: null });
}

export async function runRebuild(
  h: RebuildHarness, mode: DerivedRebuildMode = "all", overrides: Partial<DerivedRebuildDeps> = {},
): Promise<DerivedRebuildJobStatus> {
  const status = newDerivedRebuildJobStatus("test-job", mode);
  await runDerivedRebuildJob(rebuildDeps(h, overrides), mode, undefined, status);
  return status;
}

/** 실제 저장 통로로 원본을 저장한다(정규식 조각은 이때 생긴다). AI 기록이면 #AI기록 태그를 단다. */
export async function saveOrigin(h: RebuildHarness, content: string, opts: { aiRecord?: boolean } = {}): Promise<number> {
  const saved = await saveTextInput(h.store, {
    aiRecordsDecompose: true,
    content, source: "discord", author: TEST_AUTHOR, force: true, chunking: h.chunking,
    regexEnabled: h.regexEnabled, regexL0: h.regexL0,
    ...(opts.aiRecord === true ? { hashtags: ["AI기록"] } : {}),
  });
  if (saved.originNodeId === undefined || saved.originNodeId === null) throw new Error("saveOrigin: 원본이 저장되지 않았다");
  return saved.originNodeId;
}

/** 실제 백필 한 주기(AI 기록도 쪼개던 옛 동작). */
export async function runBackfill(h: RebuildHarness): Promise<BackfillCycleSummary> {
  const handle = startBackfillScheduler(h.extractor, h.store, {
    aiRecordsDecompose: () => true,
    intervalMs: 60_000, batchSize: 50, chunking: h.chunking, retry: TEST_EXTRACTION_BACKFILL_RETRY,
  });
  try {
    return await handle.tickNow();
  } finally {
    await handle.stop();
  }
}

/** 지금 있는 파생물의 규칙 판 표지를 걷어 낸다 — 표지 전에 저장된 옛 자료와 같은 모양이 된다. */
export function ageDerivatives(h: RebuildHarness): number {
  return h.db.query(
    `UPDATE knowledge_nodes SET metadata_json = json_remove(metadata_json, '$.${DERIVED_RULE_METADATA_KEY}')
     WHERE metadata_json ->> '$.${DERIVED_RULE_METADATA_KEY}' IS NOT NULL`,
  ).run().changes;
}

export function nodeExists(h: RebuildHarness, id: number): boolean {
  return h.db.query("SELECT 1 FROM knowledge_nodes WHERE id = ?").get(id) !== null;
}

export function archived(h: RebuildHarness, id: number): boolean {
  return h.db.query("SELECT 1 FROM knowledge_nodes_archive WHERE id = ?").get(id) !== null;
}

/** 계보 자식(merged_into·parent_of 로 parent 를 가리키는 노드). */
export function lineageChildren(h: RebuildHarness, parentId: number): number[] {
  return (h.db.query(`SELECT source_id FROM knowledge_edges WHERE target_id = ? AND relation IN ('merged_into', 'parent_of')
    ORDER BY source_id`).all(parentId) as Array<{ source_id: number }>).map((row) => row.source_id);
}

export function nodeRow(h: RebuildHarness, id: number): { content: string; source_type: string; metadata: Record<string, unknown> } {
  const row = h.db.query("SELECT content, source_type, metadata_json FROM knowledge_nodes WHERE id = ?")
    .get(id) as { content: string; source_type: string; metadata_json: string } | null;
  if (row === null) throw new Error(`노드 ${id} 가 없다`);
  return { content: row.content, source_type: row.source_type, metadata: JSON.parse(row.metadata_json) as Record<string, unknown> };
}

export interface LedgerRow { status: string; attempt_count: number; last_error: string | null }

export function ledgerRow(h: RebuildHarness, unitId: number): LedgerRow | null {
  return h.db.query(`SELECT status, attempt_count, last_error FROM cleanup_stage_results
    WHERE stage = 'derived_rebuild' AND target_key = ?`).get(String(unitId)) as LedgerRow | null;
}
