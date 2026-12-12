/**
 * conflict-sentence-scan.int.test.ts — 저장 뒤 문장 단위 충돌 검사(2026-12-08 단계 C 16.7.9, 16.8 판정 R74, 작업 C-3b).
 *
 * 실제 bun:sqlite(+sqlite-vec) + 실제 bge-m3 + 실제 로컬 Ollama 판정(설계 16.9.9, 기본 추출 모델). 가짜 객체 없음 — 임베딩
 * 횟수는 실제 임베더를 감싼 계수기로 센다. 판정이 필요한 시험은 Ollama 가 없으면 이유를 적은 경고와 함께 그 시험만
 * 건너뛴다(통과로 세지 않음). 원본 상한(시험 14)은 판정 답을 정해야 수를 셀 수 있어 시험 파일이 띄운 HTTP 서버
 * (test-utils/conflict-judge-chat-server.ts, Ollama /api/chat 모양)를 실제 OllamaClient 로 부른다.
 * 1차 거름 하한은 factory 맵(EMBEDDING_CONFLICT_THRESHOLDS)에서 읽는다. 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { cosineSimilarity } from "../embedding/vector-utils.ts";
import { DEFAULT_EMBEDDER_MODEL, EMBEDDING_CONFLICT_THRESHOLDS } from "../embedding/factory.ts";
import type { Embedder } from "../embedding/types.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { nowKst } from "../db/store-internal/helpers.ts";
import { saveTextInput, type SaveTextInputArgs } from "../server-internal/save-input.ts";
import { OllamaClient } from "../llm/ollama-client.ts";
import { registerBackfillAttemptsRoutes } from "../server-internal/routes/backfill-attempts.ts";
import { BACKFILL_ATTEMPTS_RETRY_PATH } from "./backfill-attempts/contract.ts";
import { ContextAssembler } from "./context-assembler.ts";
import { HybridRetriever } from "./retriever.ts";
import type { ConflictMode } from "../settings/memory-settings-types.ts";
import { AI_AUTHORED_PLATFORM } from "./ai-authored.ts";
import { claimHash } from "./claim-text.ts";
import { ConflictChecker } from "./conflict-checker.ts";
import { BackfillAttemptsLedger } from "./backfill-attempts/ledger.ts";
import { CONFLICT_DISMISSALS_METADATA_KEY } from "./conflict-dismissal.ts";
import {
  ConflictJudgeBudget,
  CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN,
  createConflictJudge,
  type ConflictJudgeAvailability,
} from "./conflict-judge.ts";
import { ConflictScanQueue } from "./conflict-scan-queue.ts";
import type { ConflictJudgeAiRecordsMode } from "../settings/memory-settings-slots.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import {
  createOllamaConflictJudge,
  ollamaJudgeAvailable,
  ollamaJudgeSkipMessage,
} from "../test-utils/conflict-judge-ollama.ts";
import { startConflictJudgeChatServer, verdictReply } from "../test-utils/conflict-judge-chat-server.ts";
import { CONFLICT_SCAN_METADATA_KEY, listConflictScanTargetIds, readConflictScanMark } from "./conflict-scan-targets.ts";
import {
  judgeOriginSentenceConflicts,
  scanOriginSentenceConflicts,
  selectOriginSentenceConflicts,
  writeOriginSentenceConflicts,
  type SentenceConflictScanDeps,
} from "./conflict-sentence-scan.ts";
import { listOpenConflicts } from "./open-conflicts.ts";
import { readSharedMemory } from "./shared-memory-contract.ts";
import type { MemoryType } from "./types.ts";

const THRESHOLDS = EMBEDDING_CONFLICT_THRESHOLDS[DEFAULT_EMBEDDER_MODEL];
const BAND = { simLow: THRESHOLDS.conflictLow };
const POLICY = { maxAttempts: 2, retryDelayMin: 10, retryMaxDelayMin: 60 };
const MINUTE = 60_000;
const AI_AUTHOR = "claude-code";

// AI 여러 문장 기록 — 둘째 문장끼리만 어긋난다(답변 언어). 나머지는 서로 무관한 주제.
const A_OPPOSED = "답변은 한국어로 해 주세요.";
const B_OPPOSED = "앞으로 답변은 영어로 받고 싶다.";
const RECORD_A = `가상 별빛 카페는 아침 여덟 시에 문을 연다. ${A_OPPOSED} 주차장은 건물 뒤편에 있다. 회원 카드는 매달 갱신한다. 고양이 사료는 월초에 주문한다.`;
const RECORD_B = `새 키보드는 다음 주에 배송된다. ${B_OPPOSED} 화분에는 사흘마다 물을 준다. 기차표는 미리 예매한다.`;
/**
 * 같은 주제(가상 별빛 카페)인데 A 와 어긋나는 문장이 없는 여러 문장 기록(설계 16.7.9 시험 3 의 B').
 * A 의 문장을 되풀이하지 않고, A 가 말하지 않은 사실만 더한다.
 */
const RECORD_B_AGREE = "가상 별빛 카페의 창가 자리는 햇빛이 잘 든다. 카페 직원은 세 명이다. 주차장 옆에는 자전거 거치대가 있다. 카페 회원은 음료를 조금 싸게 산다. 고양이 사료는 동네 가게에서 산다.";
/** 다섯 문장 중 한 문장만 A 와 어긋나는 기록. */
const RECORD_B_PARTIAL = `책상 조명은 따뜻한 색으로 바꿨다. 운동은 저녁 일곱 시에 한다. ${B_OPPOSED} 여행 가방은 다락에 있다. 세탁은 토요일에 몰아서 한다.`;
/** A 의 어긋난 문장과 반대인 사람 한 문장 메모. */
const HUMAN_OPPOSED = "답변은 영어로 해 주세요";
/** 시험 12·공용 예산 — 값만 바뀐 높은 유사도 모순 한 쌍(사람 한 문장 fact). */
const CACHE_SHORT = "가상 캐시 서버의 만료 시간은 5분이다";
const CACHE_LONG = "가상 캐시 서버의 만료 시간은 1시간이다";
/** 시험 14 — 같은 가상 등대를 다룬 다섯 문장 AI 기록과 사람 메모 열 개. 문장마다 메모 열 개가 1차 거름을 넘는다. */
// 원본 상한 시험(14)용. 단계 H2 에서 1차 거름(conflictLow)이 0.55 → 0.65 로 올라 다섯 문장만으로는 거름 통과 쌍이 33 으로
// 원본 상한(40)에 못 미쳐, 같은 주제의 문장 셋(문 색·계단 수·근처 새)을 더해 상한을 넘는 원본을 만든다.
const LIGHTHOUSE_RECORD = "가상 등대의 불빛은 이십 초마다 깜빡인다. 가상 등대지기는 매일 저녁 계단을 오른다. 가상 등대의 외벽은 하얀색이다. 가상 등대 앞바다에는 암초가 많다. 가상 등대는 백 년 전에 세워졌다. 가상 등대의 문은 초록색이다. 가상 등대의 계단은 아흔 칸이다. 가상 등대 근처에는 가마우지가 많다.";
const LIGHTHOUSE_NOTES = [
  "가상 등대의 불빛은 멀리서도 보인다", "가상 등대지기는 혼자 산다", "가상 등대의 계단은 백 칸이다",
  "가상 등대 꼭대기에는 큰 렌즈가 있다", "가상 등대는 곶 끝에 서 있다", "가상 등대의 문은 파란색이다",
  "가상 등대 근처에는 갈매기가 많다", "가상 등대는 안개가 끼면 경적을 울린다", "가상 등대 옆에는 작은 창고가 있다",
  "가상 등대의 지붕은 빨간색이다",
];

let embedder: Bgem3Embedder;
let ollamaUp = false;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  ollamaUp = await ollamaJudgeAvailable();
}, 180_000);

/** 실제 판정이 필요한 시험 — Ollama 가 없으면 경고를 남기고 참(호출부가 그 시험을 끝낸다). */
function skipWithoutOllama(name: string): boolean {
  if (ollamaUp) return false;
  console.warn(ollamaJudgeSkipMessage(name));
  return true;
}

/** 실제 Ollama 판정기 — 판정 호출이 없는 시험에서도 운영과 같은 모양을 쓴다(호출이 없으면 Ollama 가 없어도 된다). */
let judge: ConflictJudgeAvailability;
const DISABLED_JUDGE: ConflictJudgeAvailability = createConflictJudge(null, {
  disabledReason: "llm.extractor.enabled 가 false", disabledCause: "setting_off", forceJsonFormat: false,
  maxOutputTokens: MEMORY_DEFAULTS.llm.extractor.maxOutputTokens, provider: "none",
});
const AUTO: () => ConflictJudgeAiRecordsMode = () => "auto";

let db: Database;
let store: SqliteMemoryStore;
let embedCalls: number;
let counted: Embedder;

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  embedCalls = 0;
  counted = countingEmbedder(embedder);
  judge = createOllamaConflictJudge();
});
afterEach(() => db.close());

/** 실제 임베더 메서드를 감싸 호출 수만 센다(인터페이스를 새로 구현하지 않는다). */
function countingEmbedder(base: Embedder): Embedder {
  const wrapped = Object.create(base) as Embedder;
  wrapped.embed = async (text: string) => {
    embedCalls += 1;
    return base.embed(text);
  };
  wrapped.embedBatch = async (texts: string[]) => {
    embedCalls += texts.length;
    return base.embedBatch(texts);
  };
  return wrapped;
}

function checker(mode: ConflictMode = "flag", decompose: () => boolean = () => false): ConflictChecker {
  return new ConflictChecker(store, { ...BAND, mode, aiRecordsDecompose: decompose });
}

function queue(
  c: ConflictChecker,
  opts: { embedder?: Embedder; decompose?: () => boolean; clock?: () => number; judge?: ConflictJudgeAvailability } = {},
): ConflictScanQueue {
  return new ConflictScanQueue({
    store, checker: c, embedder: opts.embedder ?? counted, simLow: BAND.simLow, judge: opts.judge ?? judge,
    conflictJudgeAiRecords: AUTO, aiRecordsDecompose: opts.decompose ?? (() => false), retryPolicy: () => POLICY,
    ...(opts.clock !== undefined ? { clock: opts.clock } : {}),
  });
}

function scanDeps(
  c: ConflictChecker,
  decompose: () => boolean = () => false,
  opts: { judge?: ConflictJudgeAvailability; budget?: ConflictJudgeBudget } = {},
): SentenceConflictScanDeps {
  return {
    store, checker: c, embedder: counted, aiRecordsDecompose: decompose, judge: opts.judge ?? judge,
    simLow: BAND.simLow, conflictJudgeAiRecords: AUTO, budget: opts.budget ?? new ConflictJudgeBudget(),
  };
}

/** MCP 저장 도구와 같은 통로(platform mcp)로 AI 기록을 저장한다. */
function saveAi(
  content: string,
  q: ConflictScanQueue | undefined,
  extra: Partial<SaveTextInputArgs> = {},
) {
  return saveTextInput(store, {
    content, source: AI_AUTHORED_PLATFORM, author: AI_AUTHOR, memoryType: "fact", inputKind: "general",
    aiRecordsDecompose: false, duplicateCheck: { enabled: false },
    ...(q !== undefined ? { conflictScan: q } : {}),
    ...extra,
  });
}

async function addHuman(content: string, memoryType: MemoryType = "preference"): Promise<number> {
  return store.addNode({ content, memoryType, sourceType: "user_explicit", author: "owner" });
}

async function addAi(content: string, memoryType: MemoryType = "fact"): Promise<number> {
  return store.addNode({ content, memoryType, sourceType: "user_explicit", author: AI_AUTHOR, platform: AI_AUTHORED_PLATFORM });
}

type EdgeRow = { source_id: number; target_id: number; weight: number };
function contradicts(): EdgeRow[] {
  return db.query("SELECT source_id, target_id, weight FROM knowledge_edges WHERE relation = 'contradicts' ORDER BY id").all() as EdgeRow[];
}

function attempts(): Array<{ target_key: string; status: string; attempt_count: number }> {
  return db.query("SELECT target_key, status, attempt_count FROM backfill_attempts WHERE kind = 'conflict_scan' ORDER BY target_key").all() as Array<{ target_key: string; status: string; attempt_count: number }>;
}

async function mark(id: number) {
  return readConflictScanMark((await store.getNode(id))!);
}

async function status(id: number): Promise<string> {
  return readSharedMemory((await store.getNode(id))!.metadata).status;
}

function writeMetadata(id: number, patch: Record<string, unknown>): void {
  const row = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(id) as { metadata_json: string | null };
  const metadata = row.metadata_json === null ? {} : JSON.parse(row.metadata_json) as Record<string, unknown>;
  db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(JSON.stringify({ ...metadata, ...patch }), id);
}

/** self 에 "충돌 아님" 기록(상대 other, 두 쪽의 지금 본문 해시)을 붙인다 — 기록을 쓰는 C-5 대신 시험이 칸을 직접 쓴다. */
async function dismiss(selfId: number, otherId: number): Promise<void> {
  const self = (await store.getNode(selfId))!;
  const other = (await store.getNode(otherId))!;
  writeMetadata(selfId, {
    [CONFLICT_DISMISSALS_METADATA_KEY]: [{
      otherId, selfClaimHash: claimHash(self.content), otherClaimHash: claimHash(other.content),
      dismissedAt: nowKst(), actor: "owner",
    }],
  });
}

describe("1·2. AI 여러 문장 기록 쌍", () => {
  async function savePair(mode: ConflictMode, extra: Partial<SaveTextInputArgs> = {}, types: [MemoryType, MemoryType] = ["fact", "fact"]) {
    const c = checker(mode);
    const q = queue(c);
    const a = await saveAi(RECORD_A, q, { ...extra, memoryType: types[0] });
    await q.drain();
    const b = await saveAi(RECORD_B, q, { ...extra, memoryType: types[1] });
    // 여러 문장 AI 기록도 저장 뒤 판정 대기열에 들어간다(16.10.9 E 줄 — "queued").
    expect(a.conflictCheck).toBe("queued");
    expect(b.conflictCheck).toBe("queued");
    await q.drain();
    return { a: a.originNodeId!, b: b.originNodeId!, q, c };
  }

  test("1. hide: B disputed, contradicts B→A 1개(weight 는 하한 이상), 표지 있음, 다음 주기 임베딩 0", async () => {
    if (skipWithoutOllama("1. hide")) return;
    const { a, b, q } = await savePair("hide");
    const edges = contradicts();
    expect(edges.map((e) => [e.source_id, e.target_id])).toEqual([[b, a]]);
    // 상한이 없다(16.9.2) — weight 는 하한 이상만 본다.
    expect(edges[0]!.weight).toBeGreaterThanOrEqual(BAND.simLow);
    // C-M2: 한 문장의 모순으로 여러 문장 기록 전체가 disputed 가 된다(받아들인 차이).
    expect(await status(b)).toBe("disputed");
    expect(await status(a)).toBe("active");
    // C-M4: hide 가 올린 revision 때문에 표지를 못 쓰는 일이 없다.
    expect((await mark(b))?.claimHash).toBe(claimHash(RECORD_B));
    expect((await mark(b))?.status).toBe("complete");
    expect((await mark(b))?.judgeModel).toBe(judge.model!);
    expect((await mark(a))?.claimHash).toBe(claimHash(RECORD_A));
    embedCalls = 0;
    const summary = await q.runCycle();
    expect(summary.candidatesFound).toBe(0);
    expect(embedCalls).toBe(0);
    expect(attempts()).toEqual([]);
  }, 300_000);

  test("1. flag: 둘 다 active, 엣지 1개, listOpenConflicts([B]) 에 A", async () => {
    if (skipWithoutOllama("1. flag")) return;
    const { a, b } = await savePair("flag");
    expect(contradicts().map((e) => [e.source_id, e.target_id])).toEqual([[b, a]]);
    expect(await status(a)).toBe("active");
    expect(await status(b)).toBe("active");
    expect(listOpenConflicts(db, [b]).get(b)).toEqual([a]);
  }, 300_000);

  test("1. insight·episode 로 저장한 AI 기록 쌍도 엣지가 생긴다(C-M1)", async () => {
    if (skipWithoutOllama("1. insight·episode")) return;
    const { a, b } = await savePair("flag", {}, ["insight", "episode"]);
    expect(contradicts().map((e) => [e.source_id, e.target_id])).toEqual([[b, a]]);
  }, 300_000);

  test("2. 같은 프로젝트의 쌍은 엣지 1(insight·episode 포함), 다른 프로젝트에 둔 같은 쌍은 엣지 0", async () => {
    if (skipWithoutOllama("2. 프로젝트")) return;
    const same = await store.findOrCreateProject({ name: "가상 등대 관측" });
    const { a, b } = await savePair("flag", { projectId: same.projectId });
    expect(contradicts().map((e) => [e.source_id, e.target_id])).toEqual([[b, a]]);
    expect(listOpenConflicts(db, [b]).get(b)).toEqual([a]);
    db.query("DELETE FROM knowledge_edges WHERE relation = 'contradicts'").run();

    const other = await store.findOrCreateProject({ name: "가상 해저 탐사" });
    const c = checker();
    const q = queue(c);
    await saveAi(RECORD_B, q, { projectId: other.projectId });
    await q.drain();
    expect(contradicts()).toEqual([]);

    const typed = await store.findOrCreateProject({ name: "가상 구름 정원" });
    const pair = await savePair("flag", { projectId: typed.projectId }, ["insight", "episode"]);
    expect(contradicts().map((e) => [e.source_id, e.target_id])).toEqual([[pair.b, pair.a]]);
  }, 600_000);
});

describe("3·4. 일부 문장 / 시간 방향", () => {
  test("3. 다섯 문장 중 한 문장만 어긋난 B: 엣지 1, matchedText 가 어긋난 문장. 어긋남 없는 B': 엣지 0", async () => {
    if (skipWithoutOllama("3. 일부 문장")) return;
    const c = checker();
    const a = await addAi(RECORD_A);
    await scanOriginSentenceConflicts(scanDeps(c), a);
    const b = await addAi(RECORD_B_PARTIAL);
    const plan = await selectOriginSentenceConflicts(scanDeps(c), b);
    expect(plan.target).toBe("ai_sentences");
    expect(plan.sentences).toBe(5);
    const whole = cosineSimilarity((await store.getVectorById(a))!, (await store.getVectorById(b))!);
    for (const p of plan.pairs) {
      console.log(`[C-3b test 3] B 쌍 상대 ${p.node.id}, 유사도 ${p.similarity.toFixed(3)}, 새 문장 "${p.newText}", 맞은 문장 "${p.matchedText}"`);
    }
    console.log(`[C-3b test 3] B × A 글 전체 유사도 ${whole.toFixed(3)}`);
    const judged = await judgeOriginSentenceConflicts(scanDeps(c), plan);
    console.log(`[C-3b test 3] B 판정: 쌍 ${plan.pairs.length}, 판정 ${judged.judged}, 호출 ${judged.calls}, 모순 ${judged.contradictions.map((p) => `"${p.matchedText}"`).join(", ")}`);
    expect(judged.contradictions.map((p) => p.matchedText)).toEqual([A_OPPOSED]);
    const result = await writeOriginSentenceConflicts(scanDeps(c), judged);
    expect(result.created.map((h) => h.nodeId)).toEqual([a]);
    expect(contradicts().map((e) => [e.source_id, e.target_id])).toEqual([[b, a]]);

    db.query("DELETE FROM knowledge_edges WHERE relation = 'contradicts'").run();
    const agree = await addAi(RECORD_B_AGREE);
    const agreePlan = await selectOriginSentenceConflicts(scanDeps(c), agree);
    for (const p of agreePlan.pairs) {
      console.log(`[C-3b test 3] B' 쌍 상대 ${p.node.id}, 유사도 ${p.similarity.toFixed(3)}, 새 문장 "${p.newText}", 맞은 문장 "${p.matchedText}"`);
    }
    const agreeJudged = await judgeOriginSentenceConflicts(scanDeps(c), agreePlan);
    console.log(`[C-3b test 3] B' 판정: 쌍 ${agreePlan.pairs.length}, 판정 ${agreeJudged.judged}, 호출 ${agreeJudged.calls}, 모순 ${agreeJudged.contradictions.length}`);
    const agreeResult = await writeOriginSentenceConflicts(scanDeps(c), agreeJudged);
    expect(agreeResult.marked).toBe(true);
    expect(agreeResult.created).toEqual([]);
    expect(contradicts()).toEqual([]);
  }, 300_000);

  test("4. A 를 먼저 검사해 표지가 붙은 뒤 사람 한 문장 메모 H 저장 → 주기 검사 한 번 → 엣지 H→A", async () => {
    if (skipWithoutOllama("4. 시간 방향")) return;
    const c = checker();
    const q = queue(c);
    const a = (await saveAi(RECORD_A, q)).originNodeId!;
    await q.drain();
    expect((await mark(a))).not.toBeNull();
    // 대기열을 넘기지 않은 저장은 조용히 넘어가지 않고 "failed" 와 경고를 싣는다(R83) — 주기 검사가 집는다.
    const saved = await saveTextInput(store, {
      content: HUMAN_OPPOSED, source: "dashboard:manual", author: "owner", memoryType: "preference", inputKind: "preference",
      aiRecordsDecompose: false, duplicateCheck: { enabled: false },
    });
    expect(saved.conflictCheck).toBe("failed");
    expect(saved.warnings).toContain("conflict check failed: conflict scan queue not wired");
    const h = saved.originNodeId!;
    expect(contradicts()).toEqual([]);
    const summary = await q.runCycle();
    expect(summary.candidatesFound).toBe(1);
    expect(summary.marked).toBe(1);
    expect(contradicts().map((e) => [e.source_id, e.target_id])).toEqual([[h, a]]);
    expect((await mark(h))?.claimHash).toBe(claimHash(HUMAN_OPPOSED));
  }, 300_000);
});

describe("6. 긴 원본 후보의 FTS 순위(16.7.7 좁아지는 곳 3 실측)", () => {
  test("같은 낱말을 쓰는 무관한 짧은 메모 15개 사이에서 긴 AI 기록의 순위와 엣지", async () => {
    if (skipWithoutOllama("6. FTS 순위")) return;
    const shorts = [
      "회의록 답변은 금요일까지 보내 주세요", "설문 답변은 익명으로 해 주세요", "고객 답변은 정중하게 해 주세요",
      "답변은 메일로 해 주세요", "질문 게시판 답변은 오늘 해 주세요", "시험 답안은 연필로 써 주세요",
      "답변은 짧게 해 주세요", "답변은 표로 정리해 주세요", "후기 답변은 내일 해 주세요",
      "답변은 번호를 붙여 주세요", "답변 기한은 다음 주로 해 주세요", "답변은 존댓말로 해 주세요",
      "문의 답변은 담당자가 해 주세요", "답변은 그림 없이 해 주세요", "답변은 요점만 해 주세요",
    ];
    for (const text of shorts) await addHuman(text, "fact");
    const longRecord = [
      "가상 산호 마을의 축제는 시월 첫 주에 열린다.", "행사장은 항구 앞 광장이다.", "자원봉사자는 오전 아홉 시까지 모인다.",
      "음식 부스는 스무 곳이다.", "불꽃놀이는 밤 열 시에 시작한다.", A_OPPOSED, "비가 오면 실내 체육관으로 옮긴다.",
      "셔틀버스는 삼십 분마다 다닌다.", "기념품은 입구에서 판다.", "마지막 날에는 노래 대회가 있다.",
    ].join(" ");
    const long = await addAi(longRecord);
    const h = await addHuman(HUMAN_OPPOSED);
    const ranked = (await store.ftsSearch(HUMAN_OPPOSED, 50)).map(([id]) => id).filter((id) => id !== h);
    const rank = ranked.indexOf(long) + 1;
    const result = await scanOriginSentenceConflicts(scanDeps(checker()), h);
    const edge = result.created.some((hit) => hit.nodeId === long);
    console.log(`[C-3b test 6] 긴 AI 기록 FTS 순위 ${rank === 0 ? "밖" : rank}/${ranked.length}, 상위 10 안=${rank > 0 && rank <= 10}, 엣지=${edge}, 판정 호출 ${result.calls}`);
    // 실패로 두지 않는다 — 순위가 상위 10 안이면 엣지가 생겨야 하고, 밖이면 엣지가 없다(창을 넓히지 않는다, R71).
    if (rank > 0 && rank <= 10) expect(edge).toBe(true);
    else expect(edge).toBe(false);
  }, 300_000);
});

describe("7~11. 다시 보지 않음·재분해·충돌 아님·고르기·낡은 계획", () => {
  test("7. 표지가 맞으면 주기 검사가 집지 않는다(임베딩 0). 본문을 고치면 다시 집힌다", async () => {
    const c = checker();
    const q = queue(c);
    const a = (await saveAi(RECORD_A, q)).originNodeId!;
    await q.drain();
    embedCalls = 0;
    expect((await q.runCycle()).candidatesFound).toBe(0);
    expect(embedCalls).toBe(0);
    await store.editNodeContent({ nodeId: a, content: `${RECORD_A} 우편함은 일 층에 있다.` });
    embedCalls = 0;
    const again = await q.runCycle();
    expect(again.candidatesFound).toBe(1);
    expect(again.marked).toBe(1);
    expect(embedCalls).toBeGreaterThan(0);
    expect((await mark(a))?.claimHash).toBe(claimHash(`${RECORD_A} 우편함은 일 층에 있다.`));
  }, 120_000);

  test("8. extractor.aiRecords.decompose 가 켜져 있으면 대상 0, 엣지 0", async () => {
    const decompose = () => true;
    const c = checker("flag", decompose);
    const q = queue(c, { decompose });
    const a = await addAi(RECORD_A);
    const b = await addAi(RECORD_B);
    expect(listConflictScanTargetIds(db, { limit: 20, blockedAt: nowKst(), aiRecordsDecompose: true, aiRecordsJudging: true })).toEqual([]);
    expect((await q.runCycle()).candidatesFound).toBe(0);
    expect(q.enqueue(b)).toEqual({ status: "skipped" });
    await q.drain();
    const plan = await selectOriginSentenceConflicts(scanDeps(c, decompose), a);
    expect(plan).toMatchObject({ target: null, skippedReason: "decompose_on", pairs: [] });
    expect(contradicts()).toEqual([]);
    expect(await mark(b)).toBeNull();
  }, 120_000);

  test("9. conflictDismissals 가 있는 A·B 는 엣지 0", async () => {
    if (skipWithoutOllama("9. 충돌 아님")) return;
    const c = checker();
    const a = await addAi(RECORD_A);
    const b = await addAi(RECORD_B);
    await dismiss(b, a);
    const result = await scanOriginSentenceConflicts(scanDeps(c), b);
    expect(result.marked).toBe(true);
    expect(contradicts()).toEqual([]);
  }, 300_000);

  test("9b. 옛 문장 S–X 기록이 있으면 원본–X 엣지 0, S 본문을 고쳐 해시가 바뀌면 다음 검사에서 엣지 1(C-M5)", async () => {
    if (skipWithoutOllama("9b. 옛 문장 기록")) return;
    const c = checker();
    const a = await addAi(RECORD_A);
    const s = await addHuman(A_OPPOSED);
    await store.addEdge({ sourceId: s, targetId: a, relation: "merged_into", provenance: "system", sourceNodeId: a, weight: 1.0 });
    const x = await addHuman(HUMAN_OPPOSED);
    await dismiss(s, x);
    const first = await scanOriginSentenceConflicts(scanDeps(c), a);
    expect(first.marked).toBe(true);
    expect(contradicts()).toEqual([]);
    await store.editNodeContent({ nodeId: s, content: "답변은 한국어로 짧게 해 주세요." });
    const second = await scanOriginSentenceConflicts(scanDeps(c), a);
    expect(second.created.map((hit) => hit.nodeId)).toEqual([x]);
    expect(contradicts().map((e) => [e.source_id, e.target_id])).toEqual([[a, x]]);
  }, 300_000);

  test("10. selectOriginSentenceConflicts 전후 knowledge_edges·metadata_json·backfill_attempts·conflict_judgments 가 같다", async () => {
    const c = checker();
    const a = await addAi(RECORD_A);
    await addAi(RECORD_B);
    const snapshot = () => JSON.stringify([
      db.query("SELECT * FROM knowledge_edges ORDER BY id").all(),
      db.query("SELECT id, metadata_json, updated_at FROM knowledge_nodes ORDER BY id").all(),
      db.query("SELECT * FROM backfill_attempts ORDER BY kind, target_key").all(),
      db.query("SELECT * FROM conflict_judgments ORDER BY pair_key").all(),
    ]);
    const before = snapshot();
    const plan = await selectOriginSentenceConflicts(scanDeps(c), a);
    expect(plan.pairs.map((p) => p.matchedText)).toContain(B_OPPOSED);
    expect(snapshot()).toBe(before);
  }, 120_000);

  test("11. select·judge 뒤 원본을 고치고 write → stale: true, 엣지·표지 0", async () => {
    if (skipWithoutOllama("11. 낡은 계획")) return;
    const c = checker();
    await addAi(RECORD_A);
    const b = await addAi(RECORD_B);
    const plan = await judgeOriginSentenceConflicts(scanDeps(c), await selectOriginSentenceConflicts(scanDeps(c), b));
    expect(plan.contradictions.length).toBe(1);
    await store.editNodeContent({ nodeId: b, content: `${RECORD_B} 우산은 현관 옆에 둔다.` });
    const result = await writeOriginSentenceConflicts(scanDeps(c), plan);
    expect(result).toMatchObject({ stale: true, marked: false, created: [] });
    expect(contradicts()).toEqual([]);
    expect(await mark(b)).toBeNull();
  }, 300_000);

  test("표지는 다른 metadata 칸과 sharedMemory.revision·updated_at 을 바꾸지 않는다", async () => {
    const c = checker();
    const a = await addAi(RECORD_A);
    writeMetadata(a, { note: "보존할 칸" });
    const before = db.query("SELECT metadata_json, updated_at FROM knowledge_nodes WHERE id = ?").get(a) as { metadata_json: string; updated_at: string | null };
    const result = await scanOriginSentenceConflicts(scanDeps(c), a);
    expect(result.marked).toBe(true);
    const after = db.query("SELECT metadata_json, updated_at FROM knowledge_nodes WHERE id = ?").get(a) as { metadata_json: string; updated_at: string | null };
    const { [CONFLICT_SCAN_METADATA_KEY]: markValue, ...rest } = JSON.parse(after.metadata_json) as Record<string, unknown>;
    expect(rest).toEqual(JSON.parse(before.metadata_json));
    expect((markValue as { claimHash: string }).claimHash).toBe(claimHash(RECORD_A));
    expect(after.updated_at).toBe(before.updated_at);
  }, 120_000);
});

describe("12~14. 판정 — 상한 없는 1차 거름·판정기 없음·원본 상한(16.9.9)", () => {
  function servedJudge(url: string, provider: "ollama" | "anthropic" = "ollama"): ConflictJudgeAvailability {
    return createConflictJudge(new OllamaClient({ baseUrl: url, model: "test-judge" }), {
      disabledReason: null, forceJsonFormat: false, maxOutputTokens: MEMORY_DEFAULTS.llm.extractor.maxOutputTokens, provider,
    });
  }

  test("12. 값만 바뀐 높은 유사도 모순(0.85 이상)도 판정을 거쳐 엣지 1", async () => {
    if (skipWithoutOllama("12. 높은 유사도 모순")) return;
    const c = checker();
    const first = await addHuman(CACHE_SHORT, "fact");
    const second = await addHuman(CACHE_LONG, "fact");
    const plan = await selectOriginSentenceConflicts(scanDeps(c), second);
    expect(plan.target).toBe("single_claim");
    expect(plan.pairs.map((p) => p.node.id)).toEqual([first]);
    console.log(`[C-3b test 12] 값 바꿈 쌍 유사도 ${plan.pairs[0]!.similarity.toFixed(3)} (옛 상한 ${THRESHOLDS.conflictHigh})`);
    expect(plan.pairs[0]!.similarity).toBeGreaterThanOrEqual(THRESHOLDS.conflictHigh);
    const result = await writeOriginSentenceConflicts(scanDeps(c), await judgeOriginSentenceConflicts(scanDeps(c), plan));
    expect(result.created.map((hit) => hit.nodeId)).toEqual([first]);
    expect(contradicts().map((e) => [e.source_id, e.target_id])).toEqual([[second, first]]);
  }, 300_000);

  test("13. 판정기 없음 → 저장 응답 disabled + 경고, 엣지 0, 표지 없음, backfill_attempts 0줄, 회차마다 로그 한 줄", async () => {
    const c = checker();
    const q = queue(c, { judge: DISABLED_JUDGE });
    const a = await addAi(RECORD_A);
    const saved = await saveAi(RECORD_B, q);
    expect(saved.conflictCheck).toBe("disabled");
    expect(saved.warnings.some((w) => w.includes("llm.extractor.enabled 가 false"))).toBe(true);
    await q.drain();
    const log = spyOn(console, "log");
    let summary;
    let logged: unknown[][];
    try {
      embedCalls = 0;
      summary = await q.runCycle();
    } finally {
      logged = [...log.mock.calls];
      log.mockRestore();
    }
    const disabledLines = logged.filter((args) => String(args[0]).includes("[conflict-scan] disabled: llm.extractor.enabled 가 false"));
    expect(disabledLines.length).toBe(1);
    expect(summary.disabledReason).toBe("llm.extractor.enabled 가 false");
    expect(summary.candidatesFound).toBe(0);
    expect(embedCalls).toBe(0);
    expect(contradicts()).toEqual([]);
    expect(await mark(a)).toBeNull();
    expect(await mark(saved.originNodeId!)).toBeNull();
    expect(attempts()).toEqual([]);
    await expect(scanOriginSentenceConflicts(scanDeps(c, () => false, { judge: DISABLED_JUDGE }), a))
      .rejects.toThrow("conflict judge unavailable: llm.extractor.enabled 가 false");
  }, 120_000);

  test(`14. 원본 상한: 1차 거름 쌍이 ${CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN} 을 넘는 원본 → 판정 ${CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN}번, 나머지는 pendingPairs·partial 표지, 다음 회차가 결과 기록을 써서 마저 판정`, async () => {
    const server = startConflictJudgeChatServer(() => verdictReply("compatible"));
    try {
      const served = servedJudge(server.url);
      for (const text of LIGHTHOUSE_NOTES) await addHuman(text, "fact");
      const origin = await addAi(LIGHTHOUSE_RECORD);
      const deps = scanDeps(checker(), () => false, { judge: served });
      const plan = await selectOriginSentenceConflicts(deps, origin);
      console.log(`[C-3b test 14] 1차 거름 쌍 ${plan.pairs.length}`);
      expect(plan.pairs.length).toBeGreaterThan(CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN);
      const first = await scanOriginSentenceConflicts(deps, origin);
      expect(first.calls).toBe(CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN);
      expect(first.judged).toBe(CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN);
      expect(first.pendingPairs).toBe(plan.pairs.length - CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN);
      expect(server.requests()).toHaveLength(CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN);
      expect(await mark(origin)).toMatchObject({ status: "partial", pendingPairs: first.pendingPairs, judgeModel: served.model! });
      // partial 표지는 대상 목록에 다시 나온다.
      expect(listConflictScanTargetIds(db, { limit: 20, blockedAt: nowKst(), aiRecordsDecompose: false, aiRecordsJudging: true })).toContain(origin);

      const second = await scanOriginSentenceConflicts(deps, origin);
      expect(second.cachedPairs).toBe(CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN);
      expect(second.calls).toBe(first.pendingPairs);
      expect(second.pendingPairs).toBe(0);
      expect(await mark(origin)).toMatchObject({ status: "complete", pendingPairs: 0 });
      expect(contradicts()).toEqual([]);
    } finally {
      server.stop();
    }
  }, 300_000);

  test("공용 예산: 두 번째 순서 질문 전에 예산이 다 되면 그 쌍은 판정하지 않은 쌍(partial)으로 남고 엣지가 없다", async () => {
    const server = startConflictJudgeChatServer(() => verdictReply("contradiction"));
    try {
      await addHuman(CACHE_SHORT, "fact");
      const second = await addHuman(CACHE_LONG, "fact");
      const budget = new ConflictJudgeBudget(1);
      const result = await scanOriginSentenceConflicts(scanDeps(checker(), () => false, { judge: servedJudge(server.url), budget }), second);
      expect(result).toMatchObject({ calls: 1, judged: 0, pendingPairs: 1, budgetExhausted: true, created: [] });
      expect(await mark(second)).toMatchObject({ status: "partial", pendingPairs: 1 });
      expect(db.query("SELECT COUNT(*) AS n FROM conflict_judgments").get()).toEqual({ n: 0 });
    } finally {
      server.stop();
    }
  }, 120_000);

  test("AI 기록 판정 꺼짐(외부 공급자·auto): AI 기록이 낀 쌍은 보내지 않고 ai_blocked 표지, 저장 응답 disabled", async () => {
    const server = startConflictJudgeChatServer(() => verdictReply("contradiction"));
    try {
      const offHost = servedJudge(server.url, "anthropic");
      const a = await addAi(RECORD_A);
      const b = await addAi(RECORD_B);
      const result = await scanOriginSentenceConflicts(scanDeps(checker(), () => false, { judge: offHost }), b);
      expect(result.calls).toBe(0);
      expect(result.aiBlockedPairs).toBeGreaterThan(0);
      expect(await mark(b)).toMatchObject({ status: "ai_blocked", aiBlockedPairs: result.aiBlockedPairs });
      expect(server.requests()).toEqual([]);
      expect(contradicts()).toEqual([]);
      const q = queue(checker(), { judge: offHost });
      const saved = await saveAi(RECORD_B_PARTIAL, q);
      expect(saved.conflictCheck).toBe("disabled");
      expect(saved.warnings.some((w) => w.includes("llm.extractor.conflictJudgeAiRecords=auto, provider=anthropic"))).toBe(true);
      expect(q.scanStatus()).toMatchObject({ judgeEnabled: true, aiRecordsJudging: "off", aiBlockedTargets: 1 });
      expect(await mark(a)).toBeNull();
    } finally {
      server.stop();
    }
  }, 120_000);

  test("판정한 쌍은 결과 기록에서 다시 쓴다 — 같은 쌍을 다시 검사하면 LLM 을 부르지 않는다", async () => {
    if (skipWithoutOllama("결과 기록")) return;
    const c = checker();
    const a = await addAi(RECORD_A);
    const b = await addAi(RECORD_B);
    const first = await scanOriginSentenceConflicts(scanDeps(c), b);
    expect(first.calls).toBeGreaterThan(0);
    db.query("DELETE FROM knowledge_edges WHERE relation = 'contradicts'").run();
    const again = await scanOriginSentenceConflicts(scanDeps(c), b);
    expect(again.calls).toBe(0);
    expect(again.cachedPairs).toBe(first.judged);
    expect(contradicts().map((e) => [e.source_id, e.target_id])).toEqual([[b, a]]);
  }, 300_000);
});

describe("16.8.3 실패 — 기록 하나의 실패와 서버 전체 원인", () => {
  test("기록 하나의 실패: 벡터 줄을 지운 single_claim → 센 실패 1줄 → 되살린 뒤 표지 → 상한이면 멈춤 → 다시 시도 버튼으로 다시 집힘", async () => {
    let now = Date.UTC(2026, 11, 8, 0, 0, 0);
    const clock = () => now;
    const c = checker();
    const q = queue(c, { clock });
    const h = await addHuman(HUMAN_OPPOSED);
    const key = String(h);
    const saved = new Float32Array((await store.getVectorById(h))!);
    const dropVector = () => db.query("DELETE FROM vec_nodes WHERE node_id = ?").run(h);
    const restoreVector = () => db.query("INSERT INTO vec_nodes (node_id, embedding) VALUES (?, ?)").run(h, new Uint8Array(saved.buffer));

    dropVector();
    q.enqueue(h);
    await q.drain();
    expect(attempts()).toEqual([{ target_key: key, status: "retryable_failure", attempt_count: 1 }]);
    expect(await mark(h)).toBeNull();
    // 다시 시도 시각 전에는 막혀 집히지 않는다.
    expect((await q.runCycle()).candidatesFound).toBe(0);

    now += POLICY.retryDelayMin * MINUTE + MINUTE;
    restoreVector();
    const recovered = await q.runCycle();
    expect(recovered.marked).toBe(1);
    expect(attempts()).toEqual([]);
    expect(await mark(h)).not.toBeNull();

    // 본문을 고쳐 다시 대상이 되게 하고 벡터를 다시 지운다 — 상한(2)까지 실패하면 멈춤.
    await store.editNodeContent({ nodeId: h, content: "답변은 영어로만 해 주세요" });
    dropVector();
    expect((await q.runCycle()).failures).toBe(1);
    now += POLICY.retryDelayMin * MINUTE + MINUTE;
    expect((await q.runCycle()).failures).toBe(1);
    expect(attempts()).toEqual([{ target_key: key, status: "terminal_failure", attempt_count: 2 }]);
    now += POLICY.retryMaxDelayMin * MINUTE * 10;
    expect((await q.runCycle()).candidatesFound).toBe(0);

    // 다시 시도 버튼(POST /api/backfill-attempts/retry)으로 지우면 다음 주기에 다시 집힌다.
    const app = new Hono();
    registerBackfillAttemptsRoutes(app, { cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), conflictScan: q });
    const res = await app.request(BACKFILL_ATTEMPTS_RETRY_PATH, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "conflict_scan", all: true }),
    });
    expect(res.status).toBe(200);
    expect(attempts()).toEqual([]);
    const repicked = await q.runCycle();
    expect(repicked.candidatesFound).toBe(1);
    expect(repicked.failures).toBe(1);
  }, 120_000);

  test("서버 전체 원인: load() 하지 않은 실제 임베더 → 기록 0줄, 회차 멈춤 embedder_not_ready, 표지 0. 적재 뒤 모두 검사", async () => {
    if (skipWithoutOllama("서버 전체 원인")) return;
    const c = checker();
    const unloaded = new Bgem3Embedder();
    const a = await addAi(RECORD_A);
    const b = await addAi(RECORD_B);
    const stopped = await queue(c, { embedder: unloaded }).runCycle();
    expect(stopped.stoppedReason).toBe("embedder_not_ready");
    expect(stopped.serverError).toContain("conflict scan stopped: embedder_not_ready");
    expect(stopped.retry?.cycleStopped).toBe("embedder_not_ready");
    expect(attempts()).toEqual([]);
    expect(await mark(a)).toBeNull();
    expect(await mark(b)).toBeNull();

    const loaded = await queue(c).runCycle();
    expect(loaded.marked).toBe(2);
    expect(await mark(a)).not.toBeNull();
    expect(await mark(b)).not.toBeNull();
  }, 300_000);

  test("서버 전체 원인 — 대기열 길: 기록 0줄, 남은 항목 비움, 표지 0", async () => {
    const c = checker();
    const q = queue(c, { embedder: countingEmbedder(new Bgem3Embedder()) });
    const a = await addAi(RECORD_A);
    const b = await addAi(RECORD_B);
    embedCalls = 0;
    q.enqueue(a);
    q.enqueue(b);
    await q.drain();
    // 첫 항목(A, 다섯 문장)만 임베딩을 시도하고 멈췄다 — 둘째 항목(B, 네 문장)은 비워져 검사 함수가 불리지 않았다.
    expect(embedCalls).toBe(5);
    expect(attempts()).toEqual([]);
    expect(await mark(a)).toBeNull();
    expect(await mark(b)).toBeNull();
    expect(q.isRunning()).toBe(false);
  }, 120_000);

  test("서버 전체 원인 — 판정 AI 에 닿지 못함(연결 거부): 기록 0줄, 회차 멈춤 judge_unavailable, 표지 0", async () => {
    const server = startConflictJudgeChatServer(() => verdictReply("compatible"));
    const url = server.url;
    server.stop();
    const unreachable = createConflictJudge(new OllamaClient({ baseUrl: url, model: "test-judge" }), {
      disabledReason: null, forceJsonFormat: false, maxOutputTokens: MEMORY_DEFAULTS.llm.extractor.maxOutputTokens, provider: "ollama",
    });
    const a = await addAi(RECORD_A);
    const b = await addAi(RECORD_B);
    const summary = await queue(checker(), { judge: unreachable }).runCycle();
    expect(summary.stoppedReason).toBe("judge_unavailable");
    expect(summary.serverError).toContain("conflict scan stopped: judge_unavailable");
    expect(attempts()).toEqual([]);
    expect(await mark(a)).toBeNull();
    expect(await mark(b)).toBeNull();
  }, 120_000);
});

describe("재수정 1 — 목록 읽기·기록 정리의 실패", () => {
  test("표지 모양이 어긋난 원본은 그 원본 하나의 센 실패로 남고, 같은 회차의 다른 대상은 검사된다", async () => {
    if (skipWithoutOllama("표지 모양 실패")) return;
    const c = checker();
    const a = await addAi(RECORD_A);
    const b = await addAi(RECORD_B);
    writeMetadata(a, { [CONFLICT_SCAN_METADATA_KEY]: "깨진 표지" });
    const summary = await queue(c).runCycle();
    expect(summary.candidatesFound).toBe(2);
    expect(summary.failures).toBe(1);
    expect(summary.marked).toBe(1);
    expect(summary.stoppedReason).toBeNull();
    expect(attempts()).toEqual([{ target_key: String(a), status: "retryable_failure", attempt_count: 1 }]);
    const row = db.query("SELECT last_error FROM backfill_attempts WHERE kind = 'conflict_scan'").get() as { last_error: string };
    expect(row.last_error).toContain(`metadata.${CONFLICT_SCAN_METADATA_KEY}`);
    expect(await mark(b)).not.toBeNull();
  }, 300_000);

  test("기록 정리 중 DB 를 쓸 수 없으면(실제 읽기 전용 SQLite) 이름 붙은 오류로 회차를 멈춘다", async () => {
    const c = checker();
    const done = await addAi(RECORD_A);
    await scanOriginSentenceConflicts(scanDeps(c), done);
    const kept = await addAi(RECORD_B);
    const q = queue(c);
    // 이미 표지가 맞는 원본의 지난 실패 줄 — 다음 회차의 기록 정리가 지우려 한다(쓰기).
    new BackfillAttemptsLedger(db).recordCounted(
      { kind: "conflict_scan", targetKey: String(done), nodeId: done, fingerprint: "fp", error: "지어낸 실패", policy: POLICY },
      Date.now(),
    );
    db.exec("PRAGMA query_only = ON");
    let summary;
    try {
      summary = await q.runCycle();
    } finally {
      db.exec("PRAGMA query_only = OFF");
    }
    expect(summary.stoppedReason).toBe("database_unavailable");
    expect(summary.serverError).toContain("conflict scan stopped: database_unavailable");
    expect(summary.candidatesFound).toBe(0);
    expect(await mark(kept)).toBeNull();
  }, 120_000);
});

describe("대기열 동작", () => {
  test("같은 id 를 두 번 넣으면 한 번만 돌고, stop 뒤에는 받지 않는다(failed + 경고)", async () => {
    const c = checker();
    const q = queue(c);
    const a = await addAi(RECORD_A);
    embedCalls = 0;
    expect(q.enqueue(a)).toEqual({ status: "queued" });
    expect(q.enqueue(a)).toEqual({ status: "queued" });
    await q.drain();
    expect(embedCalls).toBe(5);
    await q.stop();
    const b = await addAi(RECORD_B);
    expect(q.enqueue(b)).toEqual({ status: "failed", warning: "conflict check failed: conflict scan queue is stopping" });
    await q.drain();
    expect(await mark(b)).toBeNull();
    expect((await q.runCycle()).candidatesFound).toBe(0);
  }, 120_000);
});
