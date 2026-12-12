/**
 * eval/ops-like/eval-server.ts — 평가용 실제 서버 앱을 프로세스 안에서 띄우고 실제 클라이언트로 붙는다.
 *
 * 준비 방식은 기존 테스트 mcp/tools-cleanup.int.test.ts 의 (f) 케이스(createMemoryApi 실 조립 앱 +
 * createAuthGate + Bun.serve + MCP SDK StreamableHTTPClientTransport)를 그대로 따른다. 다른 점:
 *   - DB 는 :memory: 가 아니라 임시 폴더 안 파일(brief "임시 폴더에 새 DB")
 *   - 운영 순서처럼 인증 게이트 뒤에 본문 한도(createBodyLimit)를 둔다(tools-memory.int.test.ts 양식)
 *   - 펫 /ingest 와 REST /search 도 같은 서버에 HTTP 로 보낸다(각자 연결 토큰)
 *
 * 설정은 운영 기본값(MEMORY_DEFAULTS) 사본 그대로이고, 바꾸는 것은 데이터 폴더(백업 폴더 포함)와
 * 추출 LLM(llmProvider "none" — 끔) 둘뿐이다. 기준값을 재는 실행(단계 H2)만 덮어쓰기(override)를 주어
 * 사본의 몇 칸을 바꾼다. 운영 설정 파일·토큰 파일·DB 는 읽지도 쓰지도 않는다.
 */

import { join } from "node:path";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Database } from "bun:sqlite";
import { createMemoryApi } from "../../server.ts";
import { createAuthGate } from "../../server-internal/auth-gate.ts";
import { createBodyLimit } from "../../server-internal/body-limit.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import type { Embedder } from "../../embedding/types.ts";
import { EVAL_ADAPTERS, EVAL_SERVER_HOST, EVAL_SERVER_IDLE_TIMEOUT_SEC } from "./constants.ts";
import { applySettingsOverride, type SettingsOverride } from "./settings-override.ts";

/** 평가용 서버 손잡이 — 도구 호출·HTTP 요청·DB 읽기·종료. */
export interface EvalServer {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  postJson(path: string, body: unknown, as: "pet" | "ai"): Promise<{ status: number; body: unknown }>;
  /** 실행기가 계보·관찰값을 읽고, 저장 뒤 시각 칸을 옮기는 데 쓰는 같은 DB 연결. */
  db: Database;
  /** 서버가 쓰는 글 임베더(같은 인스턴스) — 임베딩 입력 실험(embedding-input.ts)이 기억 벡터를 다시 계산할 때 쓴다. */
  embedder: Embedder;
  /** 실제로 쓴 설정(운영 기본값 사본) — 보고서에 남긴다. */
  settings: MemorySettings;
  close(): Promise<void>;
}

/**
 * 운영 기본값 사본에서 데이터 폴더만 임시 폴더로 바꾼 설정. override 를 주면(단계 H2 기준값 측정) 그 사본 위에만
 * 덮어쓴다 — MEMORY_DEFAULTS 자체는 바뀌지 않는다(settings-override.ts).
 */
export function evalSettings(dataDir: string, override?: SettingsOverride): MemorySettings {
  const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  if (override !== undefined) applySettingsOverride(settings as unknown as Record<string, unknown>, override);
  settings.backup.dir = join(dataDir, "backups");
  settings.assets.dir = join(dataDir, "assets");
  return settings;
}

export async function startEvalServer(dataDir: string, override?: SettingsOverride): Promise<EvalServer> {
  const settings = evalSettings(dataDir, override);
  const built = await createMemoryApi({
    dbPath: join(dataDir, "memory.db"),
    assetDir: settings.assets.dir,
    sseTokenFilePath: join(dataDir, "sse-tokens.json"),
    settingsFilePath: join(dataDir, "memory-settings.json"),
    // 정적 대시보드는 평가와 무관 — 빈 데이터 폴더를 가리켜 끈다.
    staticDir: dataDir,
    // 추출 LLM 끔 — 같은 입력이면 같은 결과(brief "추출 LLM 은 기본으로 끈다").
    llmProvider: "none",
    settings,
  });

  const outer = new Hono({ strict: false });
  outer.use(
    "*",
    createAuthGate({
      sseTokens: built.sseTokens,
      remoteAddrOf: () => EVAL_SERVER_HOST,
      getMcpBodyLimit: () => settings.security.maxTextBytes,
    }),
  );
  outer.use(
    "*",
    createBodyLimit(() => ({
      maxTextBytes: settings.security.maxTextBytes,
      maxAssetBytes: settings.security.maxAssetBytes,
    })),
  );
  outer.route("/", built.app);
  const server = Bun.serve({
    port: 0,
    hostname: EVAL_SERVER_HOST,
    fetch: outer.fetch,
    idleTimeout: EVAL_SERVER_IDLE_TIMEOUT_SEC,
  });
  const base = `http://${EVAL_SERVER_HOST}:${server.port}`;

  const tokens = {
    ai: built.sseTokens.issueToken(EVAL_ADAPTERS.ai),
    pet: built.sseTokens.issueToken(EVAL_ADAPTERS.pet),
  };
  const client = new Client({ name: EVAL_ADAPTERS.ai, version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${tokens.ai}` } },
    }),
  );

  return {
    async callTool(name, args) {
      return client.callTool({ name, arguments: args });
    },
    async postJson(path, body, as) {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokens[as]}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return { status: res.status, body: parsed };
    },
    db: built.store.getRawDb(),
    embedder: built.embedder,
    settings,
    async close() {
      await client.close();
      server.stop(true);
      await built.documentOcrRuntime.stop();
      built.shutdown();
    },
  };
}
