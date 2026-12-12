/**
 * mcp/guidance-names.int.test.ts — 문구에 적힌 도구·인자·응답 칸 이름이 실제로 있는지 대조한다
 * (2026-12-08 단계 E 설계 8.5, 판정 R54, 작업 E4).
 *
 * 실제 bge-m3 + 실제 SQLite + 실제 SDK 클라이언트 + 실제 인증 게이트(mock 없음). 글은 모두 지어낸 것이다.
 *
 * 1. 이름 모음은 코드와 실제 응답에서만 뽑는다: tools/list 의 도구 이름, 입력 스키마의 속성 이름·enum 값·const 값
 *    (중첩 포함), 실제 호출 응답(오류 응답의 details 포함)의 모든 키와 `^[a-z][A-Za-z0-9_]*$` 꼴 문자열 값. 스키마의
 *    description 은 대조 대상(인자 설명)이라 모음에 넣지 않는다 — 넣으면 문구가 자기 자신을 근거로 통과한다.
 * 2. 위로 뽑을 수 없는 낱말만 NAME_ALLOWLIST 에 이유와 함께 둔다.
 * 3. 대상 문구(지침 두 scope, 안내 두 scope × 설정 네 조합, 도구 설명 두 scope, 인자 설명)에서 설계 8.5 의 정규식으로
 *    낱말을 뽑아 모음에 없으면 실패하고 그 낱말을 보인다. 이름이 틀렸으면 문구를, 정당한 낱말이면 모음 쪽을 고친다.
 *
 * 충돌 쌍은 저장 뒤 판정 대기열이 만드는 엣지라(판정 R80) contradicts 엣지를 저장소 함수(addEdge)로 직접 넣고, 같은
 * 글을 다시 저장해 이미 열린 충돌이 저장 응답의 후보 칸에 실리게 한다(설계 1장 "충돌 쌍이 필요한 시험").
 */
import { TEST_CLEANUP_SCHEDULE } from "../test-utils/cleanup-schedule.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
import { ContextAssembler } from "../memory/context-assembler.ts";
import { RegexL0Extractor } from "../memory/regex-l0/extractor.ts";
import { SseTokenStore, type TokenScope } from "../federation/sse-tokens.ts";
import { createAuthGate } from "../server-internal/auth-gate.ts";
import { UNSCORED_RANK } from "../server-internal/routes/search-post-process.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import { CONFLICT_MODES } from "../settings/memory-settings-types.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND } from "../server-internal/cleanup-external/conflict-merge-payload.ts";
import { regexFingerprint } from "../memory/cleanup-deep-pass/stage-fingerprint.ts";
import { buildMcpInstructions } from "./instructions.ts";
import { buildUsageGuideText, type UsageGuideBehavior } from "./usage-guide.ts";
import { registerMcpRoutes } from "./server.ts";

/** 설계 8.5 의 3 — 앞뒤 경계가 있는 camelCase·snake_case 낱말(`PostgreSQL` 안의 `ostgreSQL` 은 뽑지 않는다). */
const NAME_TOKEN = /(?<![A-Za-z0-9_])(?:[a-z][a-z0-9]*(?:[A-Z][A-Za-z0-9]*)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?![A-Za-z0-9_])/g;
/** 응답 문자열 값 가운데 이름으로 모을 꼴(설계 8.5 의 1). */
const NAME_VALUE = /^[a-z][A-Za-z0-9_]*$/;

/**
 * 코드·응답에서 뽑을 수 없는 낱말과 그 이유(설계 8.5 의 2). 낱말을 더할 때는 반드시 이유를 단다.
 */
const NAME_ALLOWLIST: Readonly<Record<string, string>> = {
  // 정리 제안 payload 칸 — payload 는 z.record 자유 객체라 입력 스키마에 칸 이름이 없고, 서버 검사
  // (cleanup-external/proposals.ts validateProposalPayload 등)는 손으로 짠 검사라 내보낸 스키마가 없다.
  personId: "정리 제안 personLink payload 칸(proposals.ts 손 검사, 내보낸 스키마 없음)",
  sourceNodeId: "정리 제안 regexStrengthen payload 칸(proposals.ts 손 검사, 내보낸 스키마 없음)",
  survivorId: "정리 제안 memory_merge payload 칸(conflict-merge-payload.ts 손 검사, 내보낸 스키마 없음)",
  pairKey: "정리 제안 conflict_resolve·memory_merge payload 칸(conflict-merge-payload.ts 손 검사, 내보낸 스키마 없음)",
  fingerprintGuard: "정리 제안 conflict_resolve·memory_merge payload 칸(conflict-merge-payload.ts 손 검사, 내보낸 스키마 없음)",
  positionPreserved: "검색 응답 줄 칸(reranker.ts RerankedResult). 이 시험은 리랭커 없이 돌아 응답에 실리지 않는다",
};

const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;

let embedder: Bgem3Embedder;
let tmpDir: string;
let db: Database;
let store: SqliteMemoryStore;
let server: ReturnType<typeof Bun.serve>;
let tokens: SseTokenStore;
const clients: Client[] = [];

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  tmpDir = mkdtempSync(join(tmpdir(), "bara-mcp-names-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
  tokens = new SseTokenStore(join(tmpDir, "tokens.json"));
  const app = new Hono({ strict: false });
  app.use("*", createAuthGate({
    sseTokens: tokens,
    remoteAddrOf: () => "127.0.0.1",
    getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  registerMcpRoutes(app, {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(),
    regexL0: new RegexL0Extractor({ patternPaths: [], boosterPaths: [], langs: ["ko"] }),
    getSettings: () => settings,
  });
  server = Bun.serve({ port: 0, fetch: app.fetch, idleTimeout: 120 });
});

afterAll(async () => {
  for (const client of clients.splice(0)) await client.close();
  server?.stop(true);
  db?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

async function connect(scope: TokenScope): Promise<Client> {
  const client = new Client({ name: `names-${scope}`, version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${tokens.issueToken(`names-${scope}`, undefined, undefined, scope)}` } },
  }));
  clients.push(client);
  return client;
}

type ToolList = Awaited<ReturnType<Client["listTools"]>>["tools"];

/** 입력 스키마에서 속성 이름·enum·const 를 모으고 description 은 대조 대상으로 따로 모은다. */
function walkSchema(node: unknown, names: Set<string>, descriptions: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) walkSchema(item, names, descriptions);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  if (obj.properties && typeof obj.properties === "object") {
    for (const key of Object.keys(obj.properties as object)) names.add(key);
  }
  if (Array.isArray(obj.enum)) for (const value of obj.enum) if (typeof value === "string") names.add(value);
  if (typeof obj.const === "string") names.add(obj.const);
  if (typeof obj.description === "string") descriptions.push(obj.description);
  for (const value of Object.values(obj)) walkSchema(value, names, descriptions);
}

/** 응답 JSON 의 모든 키와 이름 꼴 문자열 값. */
function walkResponse(node: unknown, names: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) walkResponse(item, names);
    return;
  }
  if (typeof node === "string") {
    if (NAME_VALUE.test(node)) names.add(node);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    names.add(key);
    walkResponse(value, names);
  }
}

interface Collected {
  /** 코드·실제 응답에서 뽑은 이름 모음(허용 목록 제외). */
  names: Set<string>;
  /** 대조 대상 문구 — 이름표와 본문. */
  texts: Array<{ label: string; text: string }>;
}

/** 지어낸 regexStrengthen 후보 — 사람 메모 원문 + 추출 자식(tools-cleanup.int.test.ts 와 같은 씨앗). */
function insertRegexMissed(content: string, atomic: string): number {
  const rawId = Number(db.prepare(
    "INSERT INTO knowledge_nodes (content, source_type, created_at) VALUES (?, 'auto_capture', '2026-07-19 10:00:00')",
  ).run(content).lastInsertRowid);
  const childId = Number(db.prepare(
    "INSERT INTO knowledge_nodes (content, source_type, created_at) VALUES (?, 'llm_extract', '2026-07-19 10:00:01')",
  ).run(atomic).lastInsertRowid);
  db.prepare(
    "INSERT INTO knowledge_edges (source_id, target_id, relation, provenance, source_node_id) VALUES (?, ?, 'merged_into', 'user_input', NULL)",
  ).run(childId, rawId);
  return rawId;
}

/** 지어낸 lensDraft 후보 — 빈 칸이 있는 자료 엔티티 하나와 근거 노드. */
async function seedLensDraftEntity(name: string): Promise<void> {
  const entity = await store.entitiesRepo.findOrCreateEntity("material", name);
  const nodeId = await store.addNode({ content: "이 자료의 주제는 별자리 지도 그리기다.", sourceType: "llm_extract" });
  const conceptId = await store.findOrCreateTagConcept(`근거_${nodeId}`);
  db.prepare(
    `INSERT INTO entity_concept_edges (entity_id, concept_id, role, provenance, source_node_id, created_at)
     VALUES (?, ?, 'has_attribute', 'evolver', ?, datetime('now','localtime'))`,
  ).run(entity.id, conceptId, nodeId);
}

/** 장면에서만 쓰는 작은 조각 크기 — 긴 글 하나를 여러 조각으로 나누게 한다(기본 설정은 2000 토큰). */
const SCENE_CHUNK_TOKEN_CAP = 120;
const SCENE_MIN_CHUNK_TOKENS = 16;

/** 조각으로 나뉠 만큼 긴 지어낸 글. 마지막 문단만 벌통 이야기라 그 조각이 맞는다. */
const LONG_DOCUMENT = [
  "올해 텃밭 일지를 정리한다. 봄에는 상추와 쑥갓을 먼저 심었고, 비가 잦아 물주기를 줄였다. 이웃이 준 퇴비를 두 번 나눠 넣었다.",
  "여름에는 오이 지지대를 세우고 곁순을 땄다. 장마 뒤에 잎마름이 번져 아래 잎을 모두 걷어 냈다. 고추는 열매가 늦게 달렸다.",
  "가을에는 배추 모종을 옮겨 심고 무 씨앗을 뿌렸다. 벌레가 많아 한랭사를 씌웠고, 서리 전에 고구마를 모두 캐서 말렸다.",
  "겨울 준비로 벌통 두 개를 남쪽 담 아래로 옮겼다. 벌통 겨울나기를 위해 짚과 스티로폼 보온재로 감싸고 출입구를 좁혔다. 설탕물은 십일월 말까지 주었다.",
].join("\n\n");

let collected: Promise<Collected> | undefined;

/** 설계 8.5 의 장면을 한 번 돌려 이름 모음과 대조 문구를 만든다(시험끼리 공유). */
function collect(): Promise<Collected> {
  collected ??= runScenes();
  return collected;
}

async function runScenes(): Promise<Collected> {
  const names = new Set<string>();
  const texts: Collected["texts"] = [];
  const writer = await connect("mcp-standard");
  const reader = await connect("read-only");

  for (const [scope, client] of [["mcp-standard", writer], ["read-only", reader]] as const) {
    const tools: ToolList = (await client.listTools()).tools;
    for (const tool of tools) {
      names.add(tool.name);
      if (tool.description) texts.push({ label: `${scope} tool ${tool.name}`, text: tool.description });
      const argDescriptions: string[] = [];
      walkSchema(tool.inputSchema, names, argDescriptions);
      argDescriptions.forEach((text, i) => texts.push({ label: `${scope} args ${tool.name}#${i}`, text }));
    }
  }

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await writer.callTool({ name, arguments: args });
    const text = (result.content as Array<{ type: string; text: string }>)[0]!.text;
    // SDK 의 입력 검증 실패는 JSON 이 아닌 글로 돌아온다 — 장면이 잘못 짜인 것이라 그 글을 그대로 보인다.
    if (!text.startsWith("{")) throw new Error(`${name} 응답이 JSON 이 아님: ${text}`);
    const data = JSON.parse(text);
    walkResponse(data, names);
    return { error: result.isError === true, data };
  };
  const ok = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await call(name, args);
    expect(`${name}: ${res.error ? JSON.stringify(res.data) : "ok"}`).toBe(`${name}: ok`);
    return res.data;
  };

  // 저장(일반·선호·결정)과 중복 저장 — 중복 거절 응답의 details(existingId 등)도 모은다.
  const general = await ok("store_memory", { content: "#일상:텃밭, 방울토마토 모종은 사월 셋째 주에 옮겨 심었다." });
  await ok("save_preference", { content: "답변은 표보다 짧은 문단으로 받는 것을 좋아한다.", facet: "communication" });
  const decision = await ok("save_decision", { content: "텃밭 물주기는 아침 일곱 시 한 번으로 정하기로 했다. 저녁 물주기는 곰팡이 때문에 뺐다." });
  const duplicate = await call("save_decision", { content: "텃밭 물주기는 아침 일곱 시 한 번으로 정하기로 했다. 저녁 물주기는 곰팡이 때문에 뺐다!" });
  expect(`duplicate: ${duplicate.error} ${duplicate.data.code}`).toBe("duplicate: true DUPLICATE");
  // 깨진 태그(쉼표 없음 — 본문이 값에 먹힘)와 태그만 남은 글(엔티티 선언).
  const broken = await ok("store_memory", { content: "#일상:산책 저녁마다 강둑을 삼십 분 걸었다", force: true });
  expect(Array.isArray(broken.hashtagWarnings)).toBe(true);
  const patch = await ok("store_memory", { content: "#작품:별빛정원 #장르:동화" });
  expect(patch.type).toBe("entity_patch");

  // 충돌 쌍: 엣지를 직접 넣고 같은 글을 다시 저장해 열린 충돌이 후보 칸에 실리게 한다.
  const older = await ok("store_memory", { content: "동네 도서관 휴관일은 매주 월요일이다.", force: true });
  const newer = await ok("store_memory", { content: "동네 도서관 휴관일은 매주 화요일로 바뀌었다.", force: true });
  await store.addEdge({ sourceId: newer.id, targetId: older.id, relation: "contradicts", provenance: "system", sourceNodeId: newer.id, weight: 0.9 });
  const resaved = await ok("store_memory", { content: "동네 도서관 휴관일은 매주 월요일이다.", force: true });
  expect(resaved.conflictCandidates.length).toBeGreaterThan(0);

  // 조각으로 나뉘는 긴 글(index 접기의 matchedVia, recall_context 의 matchedParts 칸)과 사건 날짜가 있는 글(eventDate).
  settings.chunking.tokenCap = SCENE_CHUNK_TOKEN_CAP;
  settings.chunking.minChunkTokens = SCENE_MIN_CHUNK_TOKENS;
  try {
    await ok("store_memory", { content: LONG_DOCUMENT, force: true });
  } finally {
    settings.chunking.tokenCap = MEMORY_DEFAULTS.chunking.tokenCap;
    settings.chunking.minChunkTokens = MEMORY_DEFAULTS.chunking.minChunkTokens;
  }
  await ok("store_memory", { content: "#날짜:2026-11-20, 마을 장터에서 모종 나눔 행사가 열렸다.", force: true });
  const folded = await ok("search_memory", { query: "벌통 겨울나기 보온재", responseMode: "index" });
  expect(folded.results.some((row: { matchedVia?: unknown }) => row.matchedVia !== undefined)).toBe(true);
  const recalled = await ok("recall_context", { query: "벌통 겨울나기 보온재" });
  expect(recalled.memories.some((m: { matchedPartIds?: unknown }) => m.matchedPartIds !== undefined)).toBe(true);
  const evented = await ok("search_memory", { query: "모종 나눔 행사", responseMode: "index", autoDateRange: false });
  expect(evented.results.some((row: { eventDate?: unknown }) => row.eventDate !== undefined)).toBe(true);

  // 검색 두 모드, 날짜 말 질의(dateRange), 종류·상태 필터.
  await ok("search_memory", { query: "텃밭 물주기 시간", responseMode: "index" });
  await ok("search_memory", { query: "텃밭 물주기 시간", contextBudget: 500 });
  const dated = await ok("search_memory", { query: "오늘 정한 텃밭 물주기", responseMode: "index" });
  expect(dated.appliedFilters.dateRange).toBeDefined();
  await ok("search_memory", { query: "도서관 휴관일", inputKind: ["general"], status: ["active", "disputed"] });

  // 조회 도구.
  await ok("get_memory", { id: older.id });
  await ok("get_memory", { ids: [older.id, decision.id, 999_999] });
  await ok("list_recent", {});
  await ok("list_recent", { openConflicts: true });
  await ok("get_profile", {});
  await ok("recall_context", { query: "텃밭 물주기" });
  await ok("bara_doctor");
  await ok("get_usage_guide");

  // 수정 도구 3종과 충돌 아님.
  const fresh = await ok("get_memory", { id: general.id });
  const revision = fresh.memory.sharedMemory.revision as number;
  await ok("update_memory", { id: general.id, expectedRevision: revision, requestId: "names-update-1", tags: "#일상:텃밭" });
  const stale = await call("update_memory", { id: general.id, expectedRevision: revision, requestId: "names-update-2", content: "다른 문장" });
  expect(stale.error).toBe(true);
  await ok("dismiss_conflict", { memoryId: older.id, otherId: newer.id, reason: "둘 다 다른 시기의 사실" });
  const replacement = await ok("store_memory", { content: "방울토마토 모종은 사월 넷째 주에 옮겨 심었다고 다시 확인했다.", force: true });
  const latest = await ok("get_memory", { id: general.id });
  await ok("supersede_memory", {
    id: general.id, replacementId: replacement.id, expectedRevision: latest.memory.sharedMemory.revision, requestId: "names-supersede-1",
  });
  const toRetract = await ok("get_memory", { id: broken.id });
  await ok("retract_memory", { id: broken.id, expectedRevision: toRetract.memory.sharedMemory.revision, requestId: "names-retract-1" });

  // 정리 도구 4종(지어낸 후보).
  const rawId = insertRegexMissed("이거 정말 처음 알았어", "이거 정말");
  await seedLensDraftEntity("빈칸자료");
  const regex = await ok("cleanup_list_candidates", { stage: "regexStrengthen" });
  await ok("cleanup_list_candidates", { stage: "lensDraft" });
  await ok("cleanup_list_candidates", { stage: "personLink" });
  await ok("cleanup_list_candidates", { stage: "entityRegister" });
  const candidate = regex.candidates[0];
  await call("cleanup_submit_proposal", {
    candidate: {
      stage: "regexStrengthen", targetKey: String(rawId), inputFingerprint: regexFingerprint({ content: "이거 정말 처음 알았어" }),
      stageVersion: candidate.stageVersion,
    },
    kind: "regex_pattern_add",
    payload: {
      pattern: "(.+)\\s+처음 알았어", score: 1, category: "fact", polarity: "neutral",
      exampleInput: "이거 정말 처음 알았어", exampleExtracted: "이거 정말", description: "처음 알았다는 사실",
    },
  });
  const lens = await ok("cleanup_list_candidates", { stage: "lensDraft" });
  const lensCandidate = lens.candidates[0];
  await ok("cleanup_report_no_finding", {
    stage: "lensDraft", targetKey: lensCandidate.targetKey, inputFingerprint: lensCandidate.inputFingerprint, stageVersion: lensCandidate.stageVersion,
  });
  await call("cleanup_run_status", { runId: "names-run-1" });

  // 이 시험은 리랭커 없이 돌아 상한 밖 줄 칸(rerankScored)이 응답에 안 실린다 — 그 칸은 코드 상수에서 뽑는다.
  for (const key of Object.keys(UNSCORED_RANK)) names.add(key);
  // 새 정리 두 단계의 제안 종류는 이 시험이 후보 목록을 부르지 않아 응답에 안 실린다 — 코드 상수에서 뽑는다.
  names.add(CONFLICT_RESOLVE_KIND);
  names.add(MEMORY_MERGE_KIND);

  // 대조 문구: 지침 두 scope, 안내 두 scope × 설정 네 조합.
  for (const scope of ["mcp-standard", "read-only"] as const) {
    texts.push({ label: `${scope} instructions`, text: buildMcpInstructions(scope) });
    for (const conflictMode of CONFLICT_MODES) {
      for (const aiRecordsDecompose of [false, true]) {
        const behavior: UsageGuideBehavior = { conflictMode, aiRecordsDecompose };
        texts.push({ label: `${scope} guide ${JSON.stringify(behavior)}`, text: buildUsageGuideText(scope, behavior) });
      }
    }
  }
  return { names, texts };
}

/** 문구에서 뽑은 낱말 중 모음·허용 목록에 없는 것(낱말 → 처음 나온 문구 이름표). */
function unknownNames(texts: Collected["texts"], names: ReadonlySet<string>): Map<string, string> {
  const unknown = new Map<string, string>();
  for (const { label, text } of texts) {
    for (const match of text.matchAll(NAME_TOKEN)) {
      const word = match[0];
      if (names.has(word) || word in NAME_ALLOWLIST || unknown.has(word)) continue;
      unknown.set(word, label);
    }
  }
  return unknown;
}

const TIMEOUT_MS = 600_000;

describe("문구-스키마 대조(단계 E 설계 8.5)", () => {
  test("지침·안내·도구 설명·인자 설명의 이름이 모두 코드나 실제 응답에 있다", async () => {
    const { names, texts } = await collect();
    expect(texts.length).toBeGreaterThan(40);
    const unknown = [...unknownNames(texts, names)].map(([word, label]) => `${word} (${label})`);
    expect(unknown).toEqual([]);
  }, TIMEOUT_MS);

  test("허용 목록의 낱말은 코드·응답에서 뽑을 수 없는 것만이고 문구에 실제로 쓰인다", async () => {
    const { names, texts } = await collect();
    for (const word of Object.keys(NAME_ALLOWLIST)) {
      expect(`${word} in names: ${names.has(word)}`).toBe(`${word} in names: false`);
      const used = texts.some(({ text }) => [...text.matchAll(NAME_TOKEN)].some((m) => m[0] === word));
      expect(`${word} used: ${used}`).toBe(`${word} used: true`);
    }
  }, TIMEOUT_MS);

  test("일부러 틀린 이름은 걸린다(search_memories, matchedVias, since_date)", async () => {
    const { names } = await collect();
    const wrong = unknownNames([{ label: "injected", text: "Call search_memories, read matchedVias and pass since_date." }], names);
    expect([...wrong.keys()].sort()).toEqual(["matchedVias", "search_memories", "since_date"]);
  }, TIMEOUT_MS);

  test("낱말 뽑기는 앞뒤 경계를 지킨다(PostgreSQL 안의 ostgreSQL 은 뽑지 않는다)", () => {
    expect([..."PostgreSQL and savedDate".matchAll(NAME_TOKEN)].map((m) => m[0])).toEqual(["savedDate"]);
  });
});
