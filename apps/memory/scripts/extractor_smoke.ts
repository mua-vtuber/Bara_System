/**
 * Extractor smoke 스크립트 — 실제 Ollama + embedder + sqlite 전 경로 한 사이클.
 *
 * 사용: `bun run apps/memory/scripts/extractor_smoke.ts [text]`
 *
 * 이 스크립트는 `data/memory-settings.json` 의 embedding/llm 설정을 그대로 활용.
 * settings 파일 부재 시 현 운영 디폴트 (bge-m3 1024dim + qwen3:4b-instruct +
 * ollamaUrl 127.0.0.1:11434)를 사용한다. MEMORY_DB_PATH 만 이 smoke 한정 부트스트랩
 * env 로 유지 (DB 위치 결정).
 *
 * 회귀 테스트 아닌 새 환경 셋업 sanity 진단용. 결과는 콘솔 출력 후 종료.
 * 추출기는 저장 뒤 충돌 검사 대기열을 반드시 받는다(작업 C-3c) — 같은 LLM 으로 판정기를 만들어 운영 조립처럼 넘기고,
 * 추출 뒤 대기열을 비울 때까지 기다린다.
 */

import { openMemoryDatabase } from "../src/db/migrations.ts";
import { SqliteMemoryStore } from "../src/db/store.ts";
import { conflictThresholdsOf, createEmbedder } from "../src/embedding/factory.ts";
import { OllamaClient } from "../src/llm/ollama-client.ts";
import { ConflictChecker } from "../src/memory/conflict-checker.ts";
import { createConflictJudge } from "../src/memory/conflict-judge.ts";
import { ConflictScanQueue } from "../src/memory/conflict-scan-queue.ts";
import { MemoryExtractor } from "../src/memory/extractor.ts";
import { resolveModelSentinel } from "../src/server.ts";
import { readConflictJudgeAiRecords } from "../src/settings/memory-settings-slots.ts";
import { describeInputSource } from "../src/memory/node-sources/source-ref.ts";
import { getMemorySettings, resolveSettingsFilePaths } from "../src/settings/memory-settings.ts";

const text =
  process.argv[2] ??
  "나는 Bun을 Node보다 선호한다. RTX 4080S를 쓰고 있고 Phase 2.1 작업 중이다.";

console.log("[smoke] preparing dependencies...");
const { settingsPath, secretsPath } = resolveSettingsFilePaths(process.env);
const settings = getMemorySettings(settingsPath, secretsPath);
const dbPath = process.env.MEMORY_DB_PATH ?? ":memory:";
const db = openMemoryDatabase(dbPath);
const embedder = createEmbedder({ model: settings.db.embeddingModel });
await embedder.load();
const store = new SqliteMemoryStore(db, embedder);
const llm = new OllamaClient({
  baseUrl: settings.llm.extractor.ollamaUrl,
  model: settings.llm.extractor.ollamaModel,
});
const simLow = resolveModelSentinel(
  settings.search.conflictCheckMin,
  conflictThresholdsOf(settings.db.embeddingModel).conflictLow,
);
const aiRecordsDecompose = () => settings.extractor.aiRecords.decompose === true;
const conflictScan = new ConflictScanQueue({
  store,
  checker: new ConflictChecker(store, { simLow, mode: settings.search.conflictMode, aiRecordsDecompose }),
  embedder,
  judge: createConflictJudge(llm, {
    disabledReason: null,
    forceJsonFormat: settings.llm.extractor.forceJsonFormat,
    maxOutputTokens: settings.llm.extractor.maxOutputTokens,
    provider: "ollama",
  }),
  simLow,
  aiRecordsDecompose,
  conflictJudgeAiRecords: () => readConflictJudgeAiRecords(settings.llm.extractor),
  retryPolicy: () => settings.llm.extractor.backfill,
});
const extractor = new MemoryExtractor(llm, store, embedder, {
  conflictScan,
  maxOutputTokens: settings.llm.extractor.maxOutputTokens,
});

console.log(`[smoke] LLM = ${llm.name}`);
console.log(`[smoke] input text:\n  "${text}"`);

const started = performance.now();
// 저장된 원문 없이 추출만 확인한다 — 자식은 이 입력의 직접 출처를 받는다(WP-B1-20T 설계 6.2).
const smokeInput = { text, author: "owner", platform: "smoke" };
const result = await extractor.extractAndStore(smokeInput, {
  childSource: describeInputSource({ source: smokeInput.platform, author: smokeInput.author }),
});
const elapsedMs = Math.round(performance.now() - started);
await conflictScan.stop(); // 대기열에 넣은 충돌 검사가 끝날 때까지 기다린다

console.log(`[smoke] elapsed: ${elapsedMs}ms`);
console.log("[smoke] result:");
console.log(JSON.stringify(result, null, 2));

if (result.storedNodeIds.length === 0 && result.bumpedNodeIds.length === 0) {
  console.error("[smoke] FAILED — nothing was stored or bumped.");
  process.exit(1);
}

console.log(`\n[smoke] OK — stored ${result.storedNodeIds.length}, bumped ${result.bumpedNodeIds.length}`);

db.close();
