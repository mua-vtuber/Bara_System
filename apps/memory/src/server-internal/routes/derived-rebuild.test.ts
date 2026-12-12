/**
 * server-internal/routes/derived-rebuild.test.ts — 파생물 다시 만들기 REST(2026-12-08 단계 F 설계 3.6·3.9 의 8, 작업 F1a).
 *
 * 실제 buildMemoryApi + 실제 파일 SQLite + 실제 bge-m3 + 실제 MemoryExtractor·OllamaClient(시험 안 로컬 HTTP 서버). 미리보기,
 * 시작(202)·도는 중 409·상태 읽기, 추출 모델·정규식 추출기·설정 배선이 없을 때 503 과 키 이름을 본다. 시험 글은 지어낸 글이다.
 */

import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { join } from "node:path";
import { startTestBackupWiring, type TestBackupWiring } from "../../test-utils/backup-wiring.ts";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { buildMemoryApi } from "../../server.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings-types.ts";
import { extractionReply } from "../../test-utils/derived-rebuild-chat-server.ts";
import {
  ageDerivatives,
  disposeRebuildHarnesses,
  lineageChildren,
  makeRebuildHarness,
  runBackfill,
  saveOrigin,
  type RebuildHarness,
} from "../../test-utils/derived-rebuild-harness.ts";
import { DERIVED_REBUILD_ROUTE_BASE } from "./derived-rebuild.ts";

const MEMO = "회의 메모를 정리했다. 앞으로 디스코드 봇 자동 추출 끄기로 확정. 회의록은 앞으로 공용 위키에 올리기로 확정했다.";
const JSON_HEADERS = { "content-type": "application/json" };
const POLL_INTERVAL_MS = 20;
const POLL_LIMIT = 500;

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});
const wirings: TestBackupWiring[] = [];
afterEach(async () => {
  while (wirings.length > 0) await wirings.pop()!.stop();
  await disposeRebuildHarnesses();
});

function settingsFor(h: RebuildHarness, regexEnabled = true): MemorySettings {
  const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  settings.extractor.regex.enabled = regexEnabled;
  settings.extractor.aiRecords.decompose = h.decompose;
  return settings;
}

/** 실행(POST /runs)은 실행 전 백업 회차를 돌린다(판정 R106-6) — 시험 DB 파일에 실제 백업 스케줄러를 붙인다. backup: false 면 배선하지 않는다. */
function appFor(h: RebuildHarness, opts: { extractor?: boolean; regexL0?: boolean; settings?: boolean; regexEnabled?: boolean; backup?: boolean } = {}): Hono {
  const wiring = opts.backup === false ? null : startTestBackupWiring(join(h.dir, "bara.sqlite"), h.dir);
  if (wiring !== null) wirings.push(wiring);
  return buildMemoryApi({
    ...(wiring === null ? {} : { backup: wiring.backup }),
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store: h.store,
    retriever: new HybridRetriever(h.store, embedder),
    assembler: new ContextAssembler(),
    ...(opts.extractor === false ? {} : { extractor: h.extractor }),
    ...(opts.regexL0 === false ? {} : { regexL0: h.regexL0 }),
    ...(opts.settings === false ? {} : { getSettings: () => settingsFor(h, opts.regexEnabled ?? true) }),
  });
}

async function startRun(app: Hono, body: unknown): Promise<Response> {
  return app.request(`${DERIVED_REBUILD_ROUTE_BASE}/runs`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
}

async function waitDone(app: Hono, jobId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < POLL_LIMIT; i += 1) {
    const res = await app.request(`${DERIVED_REBUILD_ROUTE_BASE}/runs/${jobId}`);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    if (body.state !== "running") return body;
    await Bun.sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`작업 ${jobId} 이(가) ${POLL_LIMIT * POLL_INTERVAL_MS}ms 안에 끝나지 않았다`);
}

async function seed(h: RebuildHarness): Promise<number> {
  const origin = await saveOrigin(h, MEMO);
  h.extract = () => extractionReply([{ content: "디스코드 봇 자동 추출을 끈다" }]);
  expect(await runBackfill(h)).toMatchObject({ failures: 0 });
  ageDerivatives(h);
  return origin;
}

describe("파생물 다시 만들기 REST", () => {
  test("8. mode=all 인데 추출 모델이 없으면 503 과 키 이름(llm.extractor), 미리보기는 준비 안 됨을 알린다, 지우기만은 시작된다", async () => {
    const h = makeRebuildHarness(embedder);
    await seed(h);
    const app = appFor(h, { extractor: false });
    const res = await startRun(app, { mode: "all" });
    expect(res.status).toBe(503);
    expect((await res.json() as { error: string }).error).toContain("llm.extractor");
    const previewRes = await app.request(`${DERIVED_REBUILD_ROUTE_BASE}/preview?mode=all`);
    expect(previewRes.status).toBe(200);
    expect(await previewRes.json()).toMatchObject({ units: 1, extractorReady: false, extractorMissingKey: "llm.extractor" });
    const clear = await startRun(app, { mode: "ai_clear_only" });
    expect(clear.status).toBe(202);
    const started = await clear.json() as { jobId: string; backupRound: string };
    expect(started.backupRound).toMatch(/^round-/);
    expect(await waitDone(app, started.jobId)).toMatchObject({ state: "completed", processed: 0 });
  }, 180_000);

  test("실행 전 백업 배선이 없으면 503 과 키 이름(backup.enabled)이고 작업이 시작되지 않는다", async () => {
    const h = makeRebuildHarness(embedder);
    await seed(h);
    const app = appFor(h, { extractor: false, backup: false });
    const res = await startRun(app, { mode: "ai_clear_only" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "OPS_REPAIR_BACKUP_UNAVAILABLE", error: expect.stringContaining("backup.enabled") });
    const previewRes = await app.request(`${DERIVED_REBUILD_ROUTE_BASE}/preview?mode=ai_clear_only`);
    expect(previewRes.status).toBe(200);
  }, 180_000);

  test("정규식 추출이 켜져 있는데 추출기가 없으면 503(extractor.regex.enabled), 설정 배선이 없으면 503", async () => {
    const h = makeRebuildHarness(embedder);
    const noRegex = await startRun(appFor(h, { regexL0: false }), { mode: "all" });
    expect(noRegex.status).toBe(503);
    expect((await noRegex.json() as { error: string }).error).toContain("extractor.regex.enabled");
    const noSettings = await startRun(appFor(h, { settings: false }), { mode: "all" });
    expect(noSettings.status).toBe(503);
    expect((await (await appFor(h, { settings: false }).request(`${DERIVED_REBUILD_ROUTE_BASE}/preview`)).status)).toBe(503);
  }, 60_000);

  test("잘못된 mode·maxUnits 는 400, 모르는 작업은 404", async () => {
    const h = makeRebuildHarness(embedder);
    const app = appFor(h);
    expect((await startRun(app, { mode: "everything" })).status).toBe(400);
    expect((await startRun(app, { mode: "all", maxUnits: 0 })).status).toBe(400);
    expect((await app.request(`${DERIVED_REBUILD_ROUTE_BASE}/preview?mode=everything`)).status).toBe(400);
    expect((await app.request(`${DERIVED_REBUILD_ROUTE_BASE}/runs/derived-rebuild-0`)).status).toBe(404);
  }, 60_000);

  test("미리보기 → 시작 202 → 도는 동안 두 번째 시작은 409 → 끝난 상태에 처리 수와 옮기기 수치", async () => {
    const h = makeRebuildHarness(embedder);
    const origin = await seed(h);
    const old = lineageChildren(h, origin);
    const app = appFor(h);
    const previewRes = await app.request(`${DERIVED_REBUILD_ROUTE_BASE}/preview?mode=all`);
    expect(await previewRes.json()).toMatchObject({
      mode: "all", units: 1, derivedToTrash: old.length, unitsToRebuild: 1, extractorReady: true, extractorMissingKey: null,
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.extract = async () => {
      await gate;
      return extractionReply([{ content: "디스코드 봇의 자동 추출은 꺼 둔다" }]);
    };
    const res = await startRun(app, { mode: "all", maxUnits: 5 });
    expect(res.status).toBe(202);
    const { jobId } = await res.json() as { jobId: string };
    expect((await startRun(app, { mode: "all" })).status).toBe(409);
    release();
    const done = await waitDone(app, jobId);
    expect(done).toMatchObject({
      jobId, mode: "all", state: "completed", processed: 1, rebuilt: 1, clearedOnly: 0, rechunked: 0, discarded: 0,
      failures: [], stopReason: null,
    });
    expect(done.transfer).toMatchObject({ dismissalsWritten: 0, edgesMoved: 0, edgesMerged: 0 });
    expect(await (await app.request(`${DERIVED_REBUILD_ROUTE_BASE}/preview?mode=all`)).json()).toMatchObject({ units: 0 });
  }, 180_000);
});
