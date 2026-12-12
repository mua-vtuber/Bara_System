/**
 * server-boot-reranker-floor.test.ts — 리랭커 점수 하한을 정할 수 없으면 서버 시작이 멈춘다(단계 D 설계 6.5, 작업 D1b).
 *
 * 등록 안 된 리랭커 모델인데 사용자 하한(search.resultFloor.rerankerAbsolute)도 없으면(-1) createMemoryApi 가
 * 리랭커 모델을 내려받기 전에 두 키 이름을 적은 오류로 멈춰야 한다 — 검색마다 실패하거나 하한 없이 조용히 도는 대신.
 *
 * 실 SQLite(:memory:) + 실 Bgem3Embedder 부팅 경로(mock 객체 없음). 모델 이름은 지어낸 것이다.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryApi } from "./server.ts";
import { MEMORY_DEFAULTS } from "./settings/memory-schema.ts";
import type { MemorySettings } from "./settings/memory-settings.ts";

const UNREGISTERED_RERANKER = "example-org/unregistered-reranker";
const dir = mkdtempSync(join(tmpdir(), "bara-boot-reranker-floor-"));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("createMemoryApi — 리랭커 하한 확정", () => {
  test("미등록 리랭커 모델 + 사용자 하한 없음 → 두 키 이름을 적은 오류로 시작 실패", async () => {
    const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
    settings.reranker.enabled = true;
    settings.reranker.model = UNREGISTERED_RERANKER;
    settings.search.resultFloor.rerankerAbsolute = -1;
    settings.db.embeddingModel = "bge-m3";
    settings.backup.dir = join(dir, "backups");

    const boot = createMemoryApi({
      dbPath: ":memory:",
      assetDir: join(dir, "assets"),
      sseTokenFilePath: join(dir, "sse-tokens.json"),
      settingsFilePath: join(dir, "memory-settings.json"),
      llmProvider: "none",
      settings,
    });
    await expect(boot).rejects.toThrow(/reranker\.model="example-org\/unregistered-reranker"/);
    await expect(boot).rejects.toThrow(/search\.resultFloor\.rerankerAbsolute/);
  }, 120_000);
});
