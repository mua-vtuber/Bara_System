/**
 * ingest-duplicate-attribution.test.ts — POST /ingest 의 유사 중복 409·force·작성자 규칙 (2026-12-08 단계 B 설계 5.3).
 *
 * 펫이 쓰는 /ingest 글 갈래가 POST /memories 와 같은 유사 중복 검사를 받고(거절은 쓰기 전이라 409 +
 * X-Ingest-Retryable: true), force 로 넘을 수 있으며, 작성자는 POST /memories 와 같은 규칙(resolveRestAttribution)
 * 으로 정해지는지를 실제 HTTP 요청으로 확인한다. 이미지·문서 갈래도 같은 작성자 값을 쓴다.
 *
 * 구성: Bun.serve loopback + fetch → createAuthGate(SseTokenStore 임시 파일) → buildMemoryApi 라우트 →
 * bun:sqlite(:memory:) + 실제 bge-m3 + 실제 SigLIP 2(이미지 갈래) + 실제 AssetStore(임시 폴더). 가짜 객체 없음.
 * 시험 글은 모두 지어낸 글이다.
 */

import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { createImageEmbedder } from "../../embedding/factory.ts";
import type { ImageEmbedder } from "../../embedding/types.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { AssetStore } from "../../assets/asset-store.ts";
import { SseTokenStore } from "../../federation/sse-tokens.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { buildMemoryApi } from "../../server.ts";
import { createAuthGate } from "../auth-gate.ts";

/** 펫이 등록하는 어댑터 id(apps/pet service/client.ts 의 adapter-enroll)와 그 권한. */
const PET_ID = "bara-pet";
const PET_SCOPE = "mcp-standard";
/** 디스코드 봇처럼 다른 사람의 글을 중계하는 전체 권한 어댑터. */
const BOT_ID = "discord-bot";

const PNG_FIXTURE = join(import.meta.dir, "..", "..", "memory", "image-preserve", "__fixtures__", "static-small.png");

/** 지어낸 메모 — 두 번째는 끝 글자만 다르다(유사 중복 거절 대상). */
const MEMO = "가상 등대 마을의 수요 장터는 오후 네 시에 열린다. 장터 입구에서는 바다소금 빵을 판다. 비가 오면 장터는 다음 날로 미룬다.";
const NEAR_MEMO = `${MEMO.slice(0, -1)}!`;

type Json = Record<string, unknown>;
type Caller = "pet" | "bot";

let embedder: Bgem3Embedder;
let imageEmbedder: ImageEmbedder;
let dir: string;
let db: Database;
let store: SqliteMemoryStore;
let settings: MemorySettings;
let server: ReturnType<typeof Bun.serve>;
const tokens = {} as Record<Caller, string>;

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  imageEmbedder = createImageEmbedder();
}, 180_000);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bara-ingest-duplicate-attribution-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  // 기본 설정 사본(Bx1 관례). 이 조립에는 regexL0 가 없어 정규식 켜짐 차이가 동작을 바꾸지 않는다.
  settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  const inner = buildMemoryApi({
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store,
    retriever: new HybridRetriever(store, embedder),
    assembler: new ContextAssembler(),
    assetStore: new AssetStore(join(dir, "assets")),
    imageEmbedder,
    getSettings: () => settings,
  });
  const sseTokens = new SseTokenStore(join(dir, "tokens.json"));
  tokens.pet = sseTokens.issueToken(PET_ID, undefined, undefined, PET_SCOPE);
  tokens.bot = sseTokens.issueToken(BOT_ID, undefined, undefined, "full");
  const outer = new Hono({ strict: false });
  outer.use("*", createAuthGate({
    sseTokens,
    remoteAddrOf: () => "127.0.0.1",
    getMcpBodyLimit: () => settings.security.maxTextBytes,
  }));
  outer.route("/", inner);
  server = Bun.serve({ port: 0, fetch: outer.fetch });
});

afterEach(() => {
  server.stop(true);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function request(caller: Caller, method: string, path: string, body?: Json) {
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[caller]}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as Json };
}

const ingestText = (caller: Caller, data: string, extra: Json = {}) =>
  request(caller, "POST", "/ingest", { source: "pet", content: { type: "text", data }, ...extra });

const nodeCount = () => (db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get() as { n: number }).n;
const originCount = () =>
  (db.query("SELECT COUNT(*) AS n FROM knowledge_nodes WHERE source_type = 'auto_capture'").get() as { n: number }).n;

describe("POST /ingest 글 갈래 — 유사 중복 409 와 force (단계 B 설계 5.3)", () => {
  test("유사 중복은 409 와 기존 id", async () => {
    const first = await ingestText("pet", MEMO);
    expect(first.status).toBe(201);
    const firstId = first.body.originNodeId as number;

    const requestId = "5b0f8e2a-7c41-4d8e-9f3a-2b6c1d4e8a90";
    const second = await ingestText("pet", NEAR_MEMO, { requestId });
    expect(second.status).toBe(409);
    expect(second.headers.get("X-Ingest-Retryable")).toBe("true");
    expect(second.body).toMatchObject({
      code: "DUPLICATE",
      details: { existingId: firstId, excerpt: expect.any(String), existingCreatedAt: expect.any(String) },
    });
    const details = second.body.details as { similarity: number };
    expect(details.similarity).toBeGreaterThan(0.9);
    expect(typeof second.body.message).toBe("string");
    expect(originCount()).toBe(1);
    // 쓰기 전 거절이라 접수 기록이 풀려, 같은 requestId 의 결과는 "모름"이고 그대로 다시 보낼 수 있다.
    const status = await request("pet", "GET", `/ingest/status/${requestId}`);
    expect(status.body).toEqual({ state: "unknown" });
  });

  test("force true 면 저장", async () => {
    const first = await ingestText("pet", MEMO);
    expect(first.status).toBe(201);
    const forced = await ingestText("pet", NEAR_MEMO, { force: true });
    expect(forced.status).toBe(201);
    expect(forced.body.originNodeId).not.toBe(first.body.originNodeId);
    expect(originCount()).toBe(2);
  });

  test("설정 duplicateCheck.enabled false 면 검사 안 함", async () => {
    settings.writeGuard.duplicateCheck.enabled = false;
    expect((await ingestText("pet", MEMO)).status).toBe(201);
    const second = await ingestText("pet", NEAR_MEMO);
    expect(second.status).toBe(201);
    expect(originCount()).toBe(2);
  });

  test("force 가 불리언이 아니면 아무것도 쓰기 전에 400", async () => {
    const res = await ingestText("pet", MEMO, { force: "yes" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("force must be a boolean");
    expect(nodeCount()).toBe(0);
  });
});

describe("POST /ingest 작성자 — POST /memories 와 같은 규칙 (단계 B 설계 5.3)", () => {
  test("제한 토큰 저장의 작성자는 어댑터 id", async () => {
    const res = await ingestText("pet", MEMO);
    expect(res.status).toBe(201);
    const node = (await store.getNode(res.body.originNodeId as number))!;
    expect(node.author).toBe(PET_ID);
    expect(node.metadata.user_id).toBe("");
    // 자기 어댑터 id 를 신고하는 것은 허용된다.
    const self = await ingestText("pet", "가상 천문대의 망원경 덮개는 해 질 녘에 연다.", { attribution: { author: PET_ID } });
    expect(self.status).toBe(201);
    expect((await store.getNode(self.body.originNodeId as number))!.author).toBe(PET_ID);
  });

  test("제한 토큰이 다른 작성자를 신고하면 403", async () => {
    const otherAuthor = await ingestText("pet", MEMO, { attribution: { author: "다른 사람" } });
    expect(otherAuthor.status).toBe(403);
    expect(otherAuthor.body).toEqual({ code: "FORBIDDEN", error: "제한 토큰은 attribution.author를 지정할 수 없습니다" });
    const otherUser = await ingestText("pet", MEMO, { attribution: { userId: "someone-else" } });
    expect(otherUser.status).toBe(403);
    expect(otherUser.body).toEqual({ code: "FORBIDDEN", error: "제한 토큰은 attribution.userId를 지정할 수 없습니다" });
    expect(nodeCount()).toBe(0);
  });

  test("전체 권한 토큰이 신고한 작성자·사용자 id 는 그대로 저장된다", async () => {
    const res = await ingestText("bot", MEMO, { source: "discord", attribution: { author: "가상 중계 사용자", userId: "discord-user-7" } });
    expect(res.status).toBe(201);
    const node = (await store.getNode(res.body.originNodeId as number))!;
    expect(node.author).toBe("가상 중계 사용자");
    expect(node.metadata.user_id).toBe("discord-user-7");
  });

  test("이미지·문서 갈래도 같은 작성자 규칙을 따른다", async () => {
    // 문서 갈래 — 파일 이름이 붙은 .md 는 자산 보존·documents 흐름을 탄다.
    const doc = await request("pet", "POST", "/ingest", {
      source: "pet",
      content: { type: "text", data: "# 가상 정원 일지\n\n고사리 화분은 월요일마다 물을 준다.", originalName: "garden.md" },
    });
    expect(doc.status).toBe(201);
    const docAuthors = db.query("SELECT DISTINCT author FROM knowledge_nodes").all() as Array<{ author: string }>;
    expect(docAuthors).toEqual([{ author: PET_ID }]);
    const docForbidden = await request("pet", "POST", "/ingest", {
      source: "pet",
      content: { type: "text", data: "# 다른 일지\n\n선인장은 한 달에 한 번 물을 준다.", originalName: "cactus.md" },
      attribution: { author: "다른 사람" },
    });
    expect(docForbidden.status).toBe(403);

    // 이미지 갈래.
    const before = nodeCount();
    const image = await request("pet", "POST", "/ingest", {
      source: "pet",
      content: { type: "image", data: readFileSync(PNG_FIXTURE).toString("base64"), mimeType: "image/png", originalName: "tile.png" },
    });
    expect(image.status).toBe(201);
    const imageNodeId = (image.body.images as Array<{ nodeId: number }>)[0]!.nodeId;
    expect((await store.getNode(imageNodeId))!.author).toBe(PET_ID);
    expect(nodeCount()).toBeGreaterThan(before);
    const imageForbidden = await request("pet", "POST", "/ingest", {
      source: "pet",
      content: { type: "image", data: readFileSync(PNG_FIXTURE).toString("base64"), mimeType: "image/png", originalName: "tile2.png" },
      attribution: { userId: "someone-else" },
    });
    expect(imageForbidden.status).toBe(403);
    expect(imageForbidden.body.error).toBe("제한 토큰은 attribution.userId를 지정할 수 없습니다");
  }, 180_000);
});
