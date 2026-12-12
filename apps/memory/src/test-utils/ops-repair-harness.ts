/**
 * test-utils/ops-repair-harness.ts — 운영 데이터 수리 도구 시험의 공용 준비(시험 전용, 단계 I 작업 I1).
 *
 * 합성 DB(ops-legacy-db.ts)를 한 번 만들어 두고 시험마다 파일째 복사해 연다. 실제 buildMemoryApi 에 실제 백업 스케줄러
 * (backup-wiring.ts)를 붙인 앱을 돌려준다. DB 내용 해시는 모든 일반 표(가상 표의 그림자 표 포함)를 번호 순으로 읽어 만든다.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import { cleanupTempDir } from "../db/wal-test-helpers.ts";
import type { Embedder } from "../embedding/types.ts";
import { ContextAssembler } from "../memory/context-assembler.ts";
import { HybridRetriever } from "../memory/retriever.ts";
import { buildMemoryApi } from "../server.ts";
import type { MemoryApiDeps } from "../server-internal/types.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings-types.ts";
import { startTestBackupWiring, type TestBackupWiring } from "./backup-wiring.ts";
import { TEST_CLEANUP_SCHEDULE } from "./cleanup-schedule.ts";
import { copyOpsLegacyDb, type OpsLegacyDb } from "./ops-legacy-db.ts";
import { OPS_REPAIR_ROUTE_BASE } from "../server-internal/routes/ops-repair.ts";

export interface OpsRepairHarness {
  legacy: OpsLegacyDb;
  app: Hono;
  wiring: TestBackupWiring | null;
}

const harnesses: OpsRepairHarness[] = [];

export function opsRepairApp(
  legacy: OpsLegacyDb,
  embedder: Embedder,
  backup: "real" | "none" | "disabled" | { backupDir: string } = "real",
): OpsRepairHarness {
  const wiring = backup === "none" ? null
    : startTestBackupWiring(legacy.file, legacy.dir, backup === "disabled" ? { enabled: false } : backup === "real" ? {} : { backupDir: backup.backupDir });
  const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  const deps: MemoryApiDeps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store: legacy.store,
    retriever: new HybridRetriever(legacy.store, embedder),
    assembler: new ContextAssembler(),
    getSettings: () => settings,
    ...(wiring === null ? {} : { backup: wiring.backup }),
  };
  const harness = { legacy, app: buildMemoryApi(deps), wiring };
  harnesses.push(harness);
  return harness;
}

export function freshOpsRepairApp(template: OpsLegacyDb, embedder: Embedder, backup?: Parameters<typeof opsRepairApp>[2]): OpsRepairHarness {
  return opsRepairApp(copyOpsLegacyDb(template, embedder), embedder, backup);
}

export async function disposeOpsRepairHarnesses(): Promise<void> {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    if (h.wiring !== null) await h.wiring.stop();
    h.legacy.db.close();
    cleanupTempDir(h.legacy.dir);
  }
}

/** 모든 일반 표의 내용 해시(가상 표 자체는 빼고 그 그림자 표를 읽는다). */
export function dbContentHash(db: Database): string {
  const tables = db.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name",
  ).all() as Array<{ name: string }>;
  const hash = createHash("sha256");
  for (const { name } of tables) {
    hash.update(name);
    const rows = (db.query(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>)
      .map((row) => JSON.stringify(row, (_key, value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value)))
      .sort();
    for (const row of rows) hash.update(row);
  }
  return hash.digest("hex");
}

const JSON_HEADERS = { "content-type": "application/json" };

export async function getPreview(app: Hono, item: string): Promise<Record<string, unknown> & { fingerprint: string; count: number | null; targets: Array<{ id: number | string; warning?: string }> }> {
  const res = await app.request(`${OPS_REPAIR_ROUTE_BASE}/items/${item}`);
  if (res.status !== 200) throw new Error(`미리보기 ${item} 응답 ${res.status}: ${await res.text()}`);
  return await res.json() as never;
}

export async function postItem(app: Hono, item: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(`${OPS_REPAIR_ROUTE_BASE}/items/${item}`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

/** 미리보기 → 그 fingerprint 로 실행. 응답을 돌려준다. */
export async function previewAndExecute(app: Hono, item: string, ids?: Array<number | string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const preview = await getPreview(app, item);
  return postItem(app, item, { execute: true, fingerprint: preview.fingerprint, ...(ids === undefined ? {} : { ids }) });
}
