/**
 * mcp/tools-context.int.test.ts — recall_context 의 맞은 부분 싣기·기억당 상한·프로필 앞부분(단계 E 설계 7.3·7.4).
 *
 * 실제 bge-m3 + 실제 SqliteMemoryStore + Bun.serve + SDK 클라이언트. 가짜 객체 없음.
 * 글은 모두 지어낸 것이다(프로젝트 "등대지기"는 실제 프로젝트가 아니다).
 */
import { TEST_CLEANUP_SCHEDULE } from "../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { HybridRetriever } from "../memory/retriever.ts";
import { CONTEXT_MEMORY_MAX_EST_TOKENS, ContextAssembler, contextTruncationMarker, matchedPartsTag } from "../memory/context-assembler.ts";
import { estimateTokens } from "../memory/token-counter.ts";
import { SseTokenStore } from "../federation/sse-tokens.ts";
import { createAuthGate } from "../server-internal/auth-gate.ts";
import type { MemoryApiDeps } from "../server-internal/types.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { AUTO_CAPTURE_SOURCE_TYPE, REGEX_ATOM_SOURCE } from "../memory/shared-memory-contract.ts";
import { registerMcpRoutes } from "./server.ts";

const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let tmpDir: string;
let db: Database;
let store: SqliteMemoryStore;
let server: ReturnType<typeof Bun.serve>;
let client: Client;

beforeEach(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "bara-mcp-context-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
  const deps: MemoryApiDeps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings,
  };
  const sseTokens = new SseTokenStore(join(tmpDir, "tokens.json"));
  const token = sseTokens.issueToken("claude-code");
  const outer = new Hono({ strict: false });
  outer.use("*", createAuthGate({
    sseTokens, remoteAddrOf: () => "127.0.0.1", getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  const inner = new Hono({ strict: false });
  registerMcpRoutes(inner, deps);
  outer.route("/", inner);
  server = Bun.serve({ port: 0, fetch: outer.fetch, idleTimeout: 60 });
  client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
});

afterEach(async () => {
  await client.close();
  server.stop(true);
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ text: string }>)[0]!.text;
  if (res.isError) throw new Error(`${name} 오류: ${text}`);
  return JSON.parse(text);
}

const ANSWER_PHRASE = "등명기 렌즈 세척은 염분 결정 때문에 매주 화요일 새벽 네 시에 증류수로만 한다";

/** 청크로 나뉘는 긴 운영 일지. 답 구절은 마지막 문단(뒷부분 청크)에만 있다. */
function longLogbook(): string {
  const filler = [
    "등대지기 운영 일지 첫째 문단이다. 이번 분기에는 해안 경비 일정과 보급선 도착 시각을 정리하고, 계단 난간의 녹을 벗겨 내는 작업 순서를 다시 잡았다. 보급선은 기상 때문에 두 번 늦었고 그때마다 연료 재고를 손으로 세어 장부에 옮겼다.",
    "둘째 문단에서는 무전기 배터리 교체 주기를 다룬다. 겨울철에는 배터리가 빨리 닳아서 예비 배터리 네 개를 늘 충전해 두기로 했다. 충전기는 발전실 선반 위에 두고, 충전이 끝나면 날짜를 꼬리표에 적는다.",
    "셋째 문단은 방문객 안내 순서다. 주말 오후에만 전망대를 열고, 한 번에 열두 명까지만 올라가게 한다. 계단이 좁아서 내려오는 사람이 먼저 지나가도록 중간 층 쉼터에서 기다리게 한다.",
    "넷째 문단은 안개 경보 절차를 적는다. 시야가 오백 미터 아래로 떨어지면 무적을 울리고, 해양 관제실에 시각과 시정을 무전으로 알린다. 안개가 걷히면 다시 알리고 장부에 끝난 시각을 남긴다.",
    "다섯째 문단은 발전기 점검이다. 매달 첫 월요일에 비상 발전기를 삼십 분 돌려 보고, 냉각수 수위와 오일 색을 확인한다. 이상이 있으면 정비 업체에 사진을 보내고 부품 번호를 장부에 적는다.",
    "여섯째 문단은 비상 연락망을 정리한다. 관제실, 보급 담당, 의료 지원 세 곳의 번호를 출입문 안쪽에 붙이고, 바뀌면 그날 바로 고친다. 연락이 닿지 않으면 다음 순번으로 넘어간다.",
  ];
  const tail = `일곱째 문단은 등명기 관리다. ${ANSWER_PHRASE}. 수돗물을 쓰면 물때가 남아 빛이 퍼지기 때문이다. 세척 뒤에는 마른 극세사 천으로 한 방향으로만 닦는다.`;
  return `#프로젝트:운영, #운영:등대지기, #AI기록, ${[...filler, ...filler.map((p) => p.replace("문단", "보충 문단")), tail].join("\n\n")}`;
}

test("긴 글의 뒷부분 청크에만 답이 있는 질의 — memoryBlock 에 답 구절, 줄 머리는 원본 id, [맞은 부분 #…]", async () => {
  const saved = await call("store_memory", { content: longLogbook() });
  const originId = saved.id as number;
  const chunkIds = (db.query("SELECT id FROM knowledge_nodes WHERE source_type = 'document_chunk' ORDER BY id").all() as Array<{ id: number }>)
    .map((r) => r.id);
  expect(chunkIds.length).toBeGreaterThan(1);

  // 사슬이 프로젝트 "등대지기"를 만들므로 그 범위로 묻는다(R87 — 범위가 있는 문항).
  const out = await call("recall_context", { query: "등명기 렌즈는 언제 무엇으로 세척하기로 했지?", scope: { projectId: "등대지기" } });
  expect(out.memoryBlock).toContain(ANSWER_PHRASE);
  const line = (out.memoryBlock as string).split("\n").find((l) => l.startsWith(`- [#${originId} `));
  expect(line).toBeDefined();
  const memory = (out.memories as Array<{ id: number; matchedPartIds?: number[]; matchedPartsOmitted?: number; inputKind: string | null }>)
    .find((m) => m.id === originId)!;
  expect(memory.inputKind).toBe("general");
  expect(memory.matchedPartIds!.length).toBeGreaterThan(0);
  expect(memory.matchedPartIds!.every((id) => chunkIds.includes(id))).toBe(true);
  expect(typeof memory.matchedPartsOmitted).toBe("number");
  expect(line).toContain(matchedPartsTag(memory.matchedPartIds!, memory.matchedPartsOmitted!));
  // 청크 id 는 줄 머리가 되지 않는다(원본 한 줄로 접힘).
  for (const id of chunkIds) expect(out.memoryBlock).not.toContain(`- [#${id} `);
  expect("includedIds" in out).toBe(false);
  expect(Array.isArray(out.truncatedIds)).toBe(true);
  expect(Array.isArray(out.frontTruncatedIds)).toBe(true);
  expect(Array.isArray(out.budgetOmittedIds)).toBe(true);
});

const TAIL_ANSWER = "무적 시험 운전은 매달 셋째 목요일 오후 두 시에 십 분만 한다";

/** 청크로 나뉘지 않을 만큼(청크 상한 아래)이지만 기억당 상한보다 긴 글. 답 구절은 끝 근처에만 있다. */
function longNoteWithoutChunks(): string {
  const filler = [
    "등대 아래 창고에는 예비 전구와 퓨즈를 상자별로 나눠 두었다. 상자 겉면에 들어온 날짜를 적고, 오래된 것부터 꺼내 쓴다.",
    "보급선이 늦는 주에는 식수 통을 하나씩 아껴 쓰고, 빗물 받이 통의 뚜껑이 잘 닫혔는지 아침마다 본다.",
    "계단 난간은 바닷바람에 녹이 잘 슬어서 봄과 가을에 한 번씩 사포로 문지르고 방청 도료를 얇게 바른다.",
    "방문객 명부는 출입문 옆 책상 서랍에 두고, 하루가 끝나면 인원 수를 세어 장부 맨 아래 칸에 옮겨 적는다.",
    "겨울에는 발전실 문틈으로 찬바람이 들어와서 문풍지를 새로 붙이고, 난로 연료는 두 주 치를 미리 들여 놓는다.",
  ];
  const body = [filler, filler.map((p) => p.replace("등대", "섬")), filler.map((p) => p.replace("등대", "곶"))].map((ps) => ps.join(" ")).join(" ");
  return `${body} 끝으로 소리 신호 관리 메모다. ${TAIL_ANSWER}. 이웃 어촌에 미리 알린 시간이라 바꾸지 않는다.`;
}

test("청크 없는 긴 글의 끝 근처에만 답이 있는 질의 — 질의어 주변이 남아 memoryBlock 에 답 구절", async () => {
  const content = longNoteWithoutChunks();
  const saved = await call("store_memory", { content });
  const originId = saved.id as number;
  const chunkCount = (db.query("SELECT COUNT(*) AS n FROM knowledge_nodes WHERE source_type = 'document_chunk'").get() as { n: number }).n;
  expect(chunkCount).toBe(0);
  // 기억당 상한보다 길어야 자르기가 일어난다(시험 자료 자체의 전제).
  expect(estimateTokens(content)).toBeGreaterThan(CONTEXT_MEMORY_MAX_EST_TOKENS + 200);

  const out = await call("recall_context", { query: "무적 시험 운전은 언제 하기로 했지?" });
  expect(out.memoryBlock).toContain(TAIL_ANSWER);
  expect(out.memoryBlock).toContain(contextTruncationMarker(originId));
  expect(out.truncatedIds).toContain(originId);
  expect(out.frontTruncatedIds).not.toContain(originId);
  // 글 맨 앞부분은 잘려 나갔다(앞에서부터 자르지 않았다).
  expect(out.memoryBlock).not.toContain("등대 아래 창고에는 예비 전구와");
});

const CLOSING_ANSWER = "무적 운전은 매달 셋째 목요일 오후 두 시로 못 박았다";

test("첫머리에 질의어가 몰리고 답은 글 끝 한 문장에만 있는 글 — 첫머리와 함께 끝 문장도 실린다(판정 R108 뒤처리 Hx1)", async () => {
  // 첫머리는 질의 낱말(등대·소리·신호·점검)을 고루 되풀이하고, 답 문장에는 드문 질의어(무적·운전)만 든다.
  const opening = "등대 소리 신호 점검 회의 기록이다. 소리 신호 장비와 점검 순서, 회의 참석자를 적는다.";
  const content = `${opening} ${longNoteWithoutChunks().split(" 끝으로")[0]} ${CLOSING_ANSWER}.`;
  const saved = await call("store_memory", { content });
  const originId = saved.id as number;
  expect(estimateTokens(content)).toBeGreaterThan(CONTEXT_MEMORY_MAX_EST_TOKENS + 200);

  const out = await call("recall_context", { query: "등대 소리 신호 점검 회의에서 무적 시험 운전 날짜를 어떻게 정했어" });
  expect(out.truncatedIds).toContain(originId);
  expect(out.memoryBlock).toContain(CLOSING_ANSWER);
  expect(out.memoryBlock).toContain("등대 소리 신호 점검 회의 기록이다");
});

test("프로필 앞부분에는 직접 저장 선호만 — 정규식 조각 preference 는 오르지 않는다", async () => {
  await call("save_preference", { content: "보고는 세 문장 안으로 짧게 쓴다", facet: "communication" });
  const fragment = await store.addNode({
    content: "초록색 등대 그림이 마음에 들어", memoryType: "preference", sourceType: AUTO_CAPTURE_SOURCE_TYPE,
    metadata: { inputKind: "memo", source: REGEX_ATOM_SOURCE },
  });
  const out = await call("recall_context", {});
  expect(out.profileCount).toBe(1);
  expect(out.memoryBlock).toContain("보고는 세 문장 안으로 짧게 쓴다");
  expect(out.memoryBlock).not.toContain("초록색 등대 그림이 마음에 들어");
  expect((out.memories as Array<{ id: number }>).some((m) => m.id === fragment)).toBe(false);
  expect(out.memories[0].inputKind).toBe("preference");
  expect(out.memories[0].derivedKind).toBeUndefined();
  expect("includedIds" in out).toBe(false);
});
