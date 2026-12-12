/**
 * save-input-conflicts.int.test.ts — 저장 직후 충돌 검사 대기열 넣기와 저장 결과의 충돌 후보 칸
 * (2026-12-08 단계 C 설계 4.5·4.6·16.1, 작업 C-3 → 16.9.4·16.9.5·16.9.9·16.10.8, 판정 R79·R80·R83, 작업 C-3b).
 *
 * 실제 bun:sqlite(+sqlite-vec) + 실제 bge-m3 + 실제 ConflictScanQueue 로 saveTextInput 과 저장 라우트(POST /memories,
 * POST /memories/:id/append, PATCH /memories/by-source 의 나누기)를 부른다(가짜 객체 없음). 판정이 필요한 시험은 실제
 * 로컬 Ollama 로 돌고, 없으면 이유를 적은 경고와 함께 그 시험만 건너뛴다. 1차 거름 하한은 factory 맵에서 읽는다.
 * 시험 글은 모두 지어낸 글이다.
 *
 * 저장 응답은 판정을 기다리지 않는다 — 새로 찾은 충돌은 drain() 뒤 엣지로 나타나고, 그 뒤 같은 글 재입력의 후보 칸에 실린다.
 *
 * 저장 라우트 묶음(이어 쓰기·나누기)은 "길이 대기열로 넘긴다"만 본다 — 판정이 끝나는지는 이 묶음의 관심이 아니다. 그래서
 * 판정은 시험 파일이 띄운 HTTP 판정 서버(test-utils/conflict-judge-chat-server.ts, 늘 compatible)를 실제 OllamaClient 가
 * 부르고, 넣은 id 는 실제 대기열 인스턴스의 enqueue 를 감싸 기록한다(작업 Cx2 — 실제 로컬 모델의 응답이 출력 한도까지
 * 쉼표만 늘어놓아 판정이 실패하면 표지가 붙지 않아 시험이 길과 무관하게 떨어지던 것을 없앤다).
 */
import { TEST_CLEANUP_SCHEDULE } from "../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { DEFAULT_EMBEDDER_MODEL, EMBEDDING_CONFLICT_THRESHOLDS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { ConflictChecker } from "../memory/conflict-checker.ts";
import { createConflictJudge, type ConflictJudgeAvailability } from "../memory/conflict-judge.ts";
import { ConflictScanQueue } from "../memory/conflict-scan-queue.ts";
import { readConflictScanMark } from "../memory/conflict-scan-targets.ts";
import { HybridRetriever } from "../memory/retriever.ts";
import { ContextAssembler } from "../memory/context-assembler.ts";
import type { MemoryType } from "../memory/types.ts";
import type { InputKind } from "../memory/input-kind.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import {
  createOllamaConflictJudge,
  ollamaJudgeAvailable,
  ollamaJudgeSkipMessage,
} from "../test-utils/conflict-judge-ollama.ts";
import { buildMemoryApi } from "../server.ts";
import { saveTextInput, type SaveTextInputArgs } from "./save-input.ts";
import { CONFLICT_SCAN_QUEUE_NOT_WIRED, SAVE_CONFLICT_CANDIDATE_LIMIT } from "./save-input-conflicts.ts";
import { startConflictJudgeChatServer, verdictReply, type ConflictJudgeChatServer } from "../test-utils/conflict-judge-chat-server.ts";
import { chatServerConflictJudge } from "../test-utils/conflict-scan-queue.ts";
import type { ConflictScanEnqueueResult } from "../memory/conflict-scan-queue.ts";

const BAND = EMBEDDING_CONFLICT_THRESHOLDS[DEFAULT_EMBEDDER_MODEL];
/** 저장 응답 발췌의 길이 한도(설계 4.6 "excerpt.length<=120" — truncateExcerpt 가 자르는 길이). */
const EXCERPT_LIMIT = 120;
const POLICY = { maxAttempts: 2, retryDelayMin: 10, retryMaxDelayMin: 60 };
const JSON_HEADERS = { "Content-Type": "application/json" };
const NOT_WIRED_WARNING = `conflict check failed: ${CONFLICT_SCAN_QUEUE_NOT_WIRED}`;
const DISABLED_REASON = "llm.extractor.enabled 가 false";

const KOREAN = "답변은 한국어로 해 주세요";
const ENGLISH = "앞으로 답변은 영어로 받고 싶다";
const OTHER_PREFERENCES = ["답변은 존댓말로 해 주세요", ENGLISH, "답변은 표로 정리해 주세요", "답변은 짧게 요약해서 주세요"];

/** 같은 주제를 여러 문장으로 쓴 사람 메모 — 대상 아님(그 추출 문장이 C-2 의 자식 검사를 받는다, 16.7.4). */
const MULTI_A = "가상 은빛 고개 도서관은 월요일마다 문을 닫는다. 대출 기한은 두 주다. 열람실은 저녁 아홉 시까지 연다.";
const MULTI_B = "가상 은빛 고개 도서관은 월요일에도 문을 연다. 대출 기한은 세 주로 늘었다. 열람실은 저녁 여덟 시에 닫는다.";
const SINGLE_A = "가상 은빛 고개 도서관은 월요일마다 문을 닫는다.";
const SINGLE_B = "가상 은빛 고개 도서관은 월요일에도 문을 연다.";

let embedder: Bgem3Embedder;
let ollamaUp = false;
let db: Database;
let store: SqliteMemoryStore;

beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  ollamaUp = await ollamaJudgeAvailable();
}, 180_000);

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});

afterEach(() => db.close());

function skipWithoutOllama(name: string): boolean {
  if (ollamaUp) return false;
  console.warn(ollamaJudgeSkipMessage(name));
  return true;
}

const DISABLED_JUDGE: ConflictJudgeAvailability = createConflictJudge(null, {
  disabledReason: DISABLED_REASON, disabledCause: "setting_off", forceJsonFormat: false,
  maxOutputTokens: MEMORY_DEFAULTS.llm.extractor.maxOutputTokens, provider: "none",
});

/** 실제 대기열 — 판정기는 기본이 실제 Ollama(판정 호출이 없는 시험은 Ollama 가 없어도 된다). */
function queue(judge: ConflictJudgeAvailability = createOllamaConflictJudge()): ConflictScanQueue {
  const checker = new ConflictChecker(store, {
    simLow: BAND.conflictLow, mode: "flag", aiRecordsDecompose: () => false,
  });
  return new ConflictScanQueue({
    store, checker, embedder, simLow: BAND.conflictLow, judge, conflictJudgeAiRecords: () => "auto",
    aiRecordsDecompose: () => false, retryPolicy: () => POLICY,
  });
}

function contradictsCount(): number {
  return (db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts'").get() as { n: number }).n;
}

function save(
  content: string,
  memoryType: MemoryType,
  inputKind: InputKind,
  conflictScan: ConflictScanQueue | undefined,
  extra: Partial<SaveTextInputArgs> = {},
) {
  return saveTextInput(store, {
    content, source: "test:conflicts", author: "", memoryType, inputKind,
    aiRecordsDecompose: false, duplicateCheck: { enabled: false },
    ...(conflictScan !== undefined ? { conflictScan } : {}),
    ...extra,
  });
}

async function markOf(id: number) {
  return readConflictScanMark((await store.getNode(id))!);
}

/** 두 노드 사이에 열린 contradicts 엣지를 직접 넣는다(16.10.9 F (4) — 후보 칸 모양만 보는 시험). */
function insertContradicts(sourceId: number, targetId: number, weight: number): void {
  db.query(
    `INSERT INTO knowledge_edges (source_id, target_id, relation, weight, provenance) VALUES (?, ?, 'contradicts', ?, 'system')`,
  ).run(sourceId, targetId, weight);
}

describe("저장 직후 대기열 넣기 (단계 C 16.9.5)", () => {
  test("한 문장 선호 → queued, 저장 응답 안의 엣지 수 변화 0, drain() 뒤 판정된 엣지, 재입력에 그 충돌이 실린다", async () => {
    if (skipWithoutOllama("한 문장 선호 queued")) return;
    const q = queue();
    const first = await save(KOREAN, "preference", "preference", q);
    expect(first.conflictCheck).toBe("queued");
    expect(first.conflictCandidates).toEqual([]);
    expect(first.conflictCandidateTotal).toBe(0);
    await q.drain();

    const before = contradictsCount();
    const second = await save(ENGLISH, "preference", "preference", q);
    expect(second.cacheHit).toBe(false);
    expect(second.conflictCheck).toBe("queued");
    expect(second.warnings).toEqual([]);
    expect(contradictsCount()).toBe(before);
    expect(second.conflictCandidates).toEqual([]);
    await q.drain();
    expect(contradictsCount()).toBe(before + 1);
    expect((await markOf(second.originNodeId!))?.status).toBe("complete");

    const again = await save(ENGLISH, "preference", "preference", q);
    expect(again.cacheHit).toBe(true);
    expect(again.conflictCheck).toBe("skipped");
    expect(again.conflictCandidateTotal).toBe(1);
    const candidate = again.conflictCandidates![0]!;
    expect(candidate.id).toBe(first.originNodeId!);
    expect(candidate.matchedNodeId).toBe(second.originNodeId!);
    expect(candidate.similarity).toBeGreaterThanOrEqual(BAND.conflictLow);
    expect(candidate.excerpt).toBe(KOREAN);
    expect(candidate.excerpt.length).toBeLessThanOrEqual(EXCERPT_LIMIT);
    expect(typeof candidate.createdAt).toBe("string");
  }, 300_000);

  test("판정기 없음 → disabled + 경고, 대기열에 넣지 않는다", async () => {
    const q = queue(DISABLED_JUDGE);
    const saved = await save(KOREAN, "preference", "preference", q);
    expect(saved.conflictCheck).toBe("disabled");
    expect(saved.warnings).toContain(`conflict check disabled: ${DISABLED_REASON}`);
    expect(q.isRunning()).toBe(false);
    await q.drain();
    expect(await markOf(saved.originNodeId!)).toBeNull();
  });

  test("대기열이 없는 저장 → failed + 경고(판정 R83). 저장은 남는다", async () => {
    const saved = await save(KOREAN, "preference", "preference", undefined);
    expect(saved.conflictCheck).toBe("failed");
    expect(saved.warnings).toContain(NOT_WIRED_WARNING);
    expect(saved.conflictCandidates).toEqual([]);
    expect(saved.conflictCandidateTotal).toBe(0);
    expect(await store.getNode(saved.originNodeId!)).not.toBeNull();
  });

  test("대기열 넣기 중 예외는 failed 와 경고로 알리고 저장은 남는다", async () => {
    const q = queue();
    // 실제 인스턴스의 enqueue 를 감싸 예외를 내게 한다(가짜 클래스 아님).
    q.enqueue = () => { throw new Error("대기열 시험용 실패"); };
    const saved = await save(ENGLISH, "preference", "preference", q);
    expect(saved.conflictCheck).toBe("failed");
    expect(saved.warnings).toContain("conflict check failed: 대기열 시험용 실패");
    expect(await store.getNode(saved.originNodeId!)).not.toBeNull();
  });

  test("멈추는 중인 대기열 → failed + 경고", async () => {
    const q = queue();
    await q.stop();
    const saved = await save(KOREAN, "preference", "preference", q);
    expect(saved.conflictCheck).toBe("failed");
    expect(saved.warnings).toContain("conflict check failed: conflict scan queue is stopping");
  });

  test("여러 문장 사람 fact 는 skipped, 한 문장 fact·여러 문장 preference 는 queued, 질문은 skipped", async () => {
    const q = queue(DISABLED_JUDGE);
    expect((await save(MULTI_A, "fact", "memo", q)).conflictCheck).toBe("skipped");
    expect((await save(MULTI_B, "fact", "memo", q)).conflictCheck).toBe("skipped");
    const live = queue();
    expect((await save(SINGLE_A, "fact", "memo", live)).conflictCheck).toBe("queued");
    expect((await save(`${KOREAN}. 설명은 짧게 해 주세요.`, "preference", "preference", live)).conflictCheck).toBe("queued");
    expect((await save(SINGLE_B, "fact", "question", live)).conflictCheck).toBe("skipped");
    live.stopAccepting();
  });

  test("후보는 열린 충돌에서 3개까지, 전체 수는 따로, 유사도 내림차순", async () => {
    const ids: number[] = [];
    for (const content of OTHER_PREFERENCES) ids.push((await save(content, "preference", "preference", undefined)).originNodeId!);
    const korean = (await save(KOREAN, "preference", "preference", undefined)).originNodeId!;
    const weights = [0.797, 0.751, 0.724, 0.678];
    ids.forEach((id, index) => insertContradicts(korean, id, weights[index]!));
    const again = await save(KOREAN, "preference", "preference", queue(DISABLED_JUDGE));
    expect(again.cacheHit).toBe(true);
    expect(again.conflictCheck).toBe("skipped");
    expect(again.conflictCandidates).toHaveLength(SAVE_CONFLICT_CANDIDATE_LIMIT);
    expect(again.conflictCandidateTotal).toBe(OTHER_PREFERENCES.length);
    expect(again.conflictCandidates!.map((view) => view.similarity)).toEqual(weights.slice(0, SAVE_CONFLICT_CANDIDATE_LIMIT));
    expect(again.conflictCandidates!.map((view) => view.id)).toEqual(ids.slice(0, SAVE_CONFLICT_CANDIDATE_LIMIT));
  });

  test("중복 거절로 끝난 저장은 대기열에 넣지 않는다", async () => {
    const q = queue(DISABLED_JUDGE);
    await save(KOREAN, "preference", "preference", q);
    const enqueued: number[] = [];
    const original = q.enqueue.bind(q);
    q.enqueue = (id: number) => {
      enqueued.push(id);
      return original(id);
    };
    await expect(save(`${KOREAN}!`, "preference", "preference", q, { duplicateCheck: { enabled: true } }))
      .rejects.toThrow();
    expect(enqueued).toEqual([]);
  });
});

describe("저장 라우트마다 대기열을 넘긴다(판정 R83 — 길마다 queued)", () => {
  let judgeServer: ConflictJudgeChatServer | null = null;
  afterEach(() => {
    judgeServer?.stop();
    judgeServer = null;
  });

  /**
   * 실제 대기열 — 판정은 늘 compatible 을 주는 HTTP 판정 서버(실제 OllamaClient + 실제 판정기). 실제 인스턴스의 enqueue 를
   * 감싸 라우트가 넣은 id 와 결과를 기록한다(가짜 클래스 아님). 판정 결과와 무관하게 "넣었다"를 직접 본다.
   */
  function recordingQueue(): { q: ConflictScanQueue; enqueued: Array<{ id: number; result: ConflictScanEnqueueResult }> } {
    judgeServer = startConflictJudgeChatServer(() => verdictReply("compatible"));
    const q = queue(chatServerConflictJudge(judgeServer.url));
    const enqueued: Array<{ id: number; result: ConflictScanEnqueueResult }> = [];
    const original = q.enqueue.bind(q);
    q.enqueue = (id: number) => {
      const result = original(id);
      enqueued.push({ id, result });
      return result;
    };
    return { q, enqueued };
  }

  function api(q: ConflictScanQueue) {
    const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
    settings.llm.extractor.mode = "backfill";
    return buildMemoryApi({
      cleanupSchedule: TEST_CLEANUP_SCHEDULE,
      store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(),
      getSettings: () => settings, conflictScan: q,
    });
  }

  test("POST /memories — 한 문장 선호가 대기열로 가 drain() 뒤 표지가 붙는다", async () => {
    const q = queue();
    const res = await api(q).request("/memories", {
      method: "POST", headers: JSON_HEADERS,
      body: JSON.stringify({ content: KOREAN, platform: "dashboard", author: "owner", memoryType: "preference", force: true }),
    });
    expect(res.status).toBe(201);
    const { id } = await res.json() as { id: number };
    await q.drain();
    expect((await markOf(id))?.status).toBe("complete");
  }, 120_000);

  test("POST /memories/:id/append — 덧붙인 한 문장 메모가 대기열로 간다", async () => {
    const { q, enqueued } = recordingQueue();
    const app = api(q);
    const target = (await save(MULTI_A, "fact", "memo", undefined)).originNodeId!;
    const res = await app.request(`/memories/${target}/append`, {
      method: "POST", headers: JSON_HEADERS,
      body: JSON.stringify({ content: SINGLE_B, author: "owner" }),
    });
    expect(res.status).toBe(201);
    const body = await res.json() as { appendedId: number; warnings: string[] };
    expect(body.warnings).not.toContain(NOT_WIRED_WARNING);
    expect(enqueued).toContainEqual({ id: body.appendedId, result: { status: "queued" } });
    await q.drain();
    expect((await markOf(body.appendedId))?.status).toBe("complete");
  }, 120_000);

  test("PATCH /memories/by-source 나누기 — 나눠 만든 새 기억이 대기열로 간다", async () => {
    const { q, enqueued } = recordingQueue();
    const app = api(q);
    const discord = async (content: string) => {
      const res = await app.request("/memories", {
        method: "POST", headers: JSON_HEADERS,
        body: JSON.stringify({
          content, platform: "discord", author: "owner", force: true,
          metadata: { source: "discord-channel", user_id: "user-1", messageId: "msg-split", channelId: "channel-1", guildId: "guild-1" },
        }),
      });
      expect(res.status).toBe(201);
      return (await res.json() as { id: number }).id;
    };
    const origin = await discord(SINGLE_A);
    const dashboard = await app.request("/memories", {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ content: SINGLE_A, platform: "dashboard", author: "owner", force: true }),
    });
    expect((await dashboard.json() as { id: number }).id).toBe(origin);
    await q.drain();

    const res = await app.request("/memories/by-source", {
      method: "PATCH", headers: JSON_HEADERS,
      body: JSON.stringify({ messageId: "msg-split", platform: "discord", content: SINGLE_B, editor: "discord-owner", source: "discord" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { splits: Array<{ newNodeId: number; reused: boolean }>; warnings: string[] };
    expect(body.splits).toHaveLength(1);
    expect(body.splits[0]!.reused).toBe(false);
    expect(body.warnings).not.toContain(NOT_WIRED_WARNING);
    expect(enqueued).toContainEqual({ id: body.splits[0]!.newNodeId, result: { status: "queued" } });
    await q.drain();
    expect((await markOf(body.splits[0]!.newNodeId))?.status).toBe("complete");
  }, 120_000);
});
