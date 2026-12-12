/**
 * conflict-scan-llm-sentence.int.test.ts — 추출 문장 대상(llm_sentence)과 추출 길의 대기열 넣기
 * (2026-12-08 단계 C 설계 16.10.3, 작업 C-3c).
 *
 *  - llm_sentence: 자기 원본(single_claim)과 주장이 같은 추출 문장은 대상이 아니다(same_as_origin). 다른 주장인 추출
 *    문장은 대상이고 엣지·표지가 그 문장에 붙는다. 재분해가 켜지면 AI 기록의 추출 문장이 대상이고 원본은 아니다.
 *  - 추출 길: 한 문장이 모순인 사람 메모는 저장 응답 때 엣지 0, 대기열 drain() 뒤 1. 모순 없는 같은 주제 메모는 drain
 *    뒤에도 0(실제 로컬 Ollama 판정 — 없으면 이유를 적고 건너뛴다).
 *  - H2 회귀: 판정기가 닿지 않을 때 추출 → 다시 추출(재사용) → 정상 판정기 주기 검사가 그 문장을 집어 엣지 1·표지.
 *  - immediate 모드: 저장 응답 안 판정 호출 0(실제 OllamaClient 의 chatDetailed 를 감싼 계수기가 callLabel 로 센다).
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 MemoryExtractor·saveTextInput·대기열. 추출 LLM 은 테스트 안 루프백
 * 서버(prompt-ollama-chat-server)가 정해 둔 항목을 돌려준다. 글은 모두 지어낸 것이다.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { rowToNode } from "../db/store-internal/helpers.ts";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import { OllamaClient } from "../llm/ollama-client.ts";
import { LLM_CALL_LABELS } from "../llm/call-labels.ts";
import type { ObservableLlmClient } from "../llm/types.ts";
import { saveTextInput } from "../server-internal/save-input.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { AI_AUTHORED_PLATFORM } from "./ai-authored.ts";
import { createConflictJudge, type ConflictJudgeAvailability } from "./conflict-judge.ts";
import type { ConflictScanQueue } from "./conflict-scan-queue.ts";
import {
  conflictScanCoveringOriginKindsJson, conflictScanTargetKind, conflictScanTargetVerdictInDb, listConflictScanTargetIds,
  readConflictScanMark,
} from "./conflict-scan-targets.ts";
import { CONFLICT_SCAN_SKIP_METADATA_KEY, conflictScanSkipCurrentSql } from "./conflict-scan-skip.ts";
import { aiAuthoredNodeIds } from "./conflict-sentence-vectors.ts";
import { MemoryExtractor, originExtractionLineage } from "./extractor.ts";
import { isCurrentMemory, readSharedMemory } from "./shared-memory-contract.ts";
import { updateSharedMemory } from "./shared-memory-mutations.ts";
import { getMemoryVisibilitySnapshot } from "./shared-memory-read.ts";
import type { MemoryType } from "./types.ts";
import {
  createOllamaConflictJudge, OLLAMA_JUDGE_MODEL, ollamaJudgeAvailable, ollamaJudgeSkipMessage,
} from "../test-utils/conflict-judge-ollama.ts";
import {
  startConflictJudgeChatServer, verdictReply, type ConflictJudgeChatServer,
} from "../test-utils/conflict-judge-chat-server.ts";
import { chatServerConflictJudge, createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";
import {
  startPromptOllamaChatServer, type ExtractionReply, type PromptOllamaChatServer,
} from "../test-utils/prompt-ollama-chat-server.ts";

const OWNER = "owner";
const AI_AUTHOR = "test-ai-client";
// 판정 실측 쌍(test-utils/conflict-judge-pairs.ts)의 C 하나·S 하나 — 기존 메모와 새 메모의 추출 문장.
const EXISTING = "배포는 금요일 오후에 한다.";
const CONTRADICTING_CHILD = "배포는 금요일에는 절대 하지 않는다.";
const CONTRADICTING_MEMO = `${CONTRADICTING_CHILD} 회의록은 공유 폴더에 올린다.`;
const COMPATIBLE_CHILD = "배포 전에는 변경 목록을 정리해 둔다.";
const COMPATIBLE_MEMO = `${COMPATIBLE_CHILD} 회의록은 공유 폴더에 올린다.`;
const REPLIES: ExtractionReply[] = [
  { source: CONTRADICTING_MEMO, items: [{ content: CONTRADICTING_CHILD, memoryType: "fact", importance: 0.8 }] },
  { source: COMPATIBLE_MEMO, items: [{ content: COMPATIBLE_CHILD, memoryType: "fact", importance: 0.8 }] },
];
/** 닿지 않는 판정기 주소(포트 1 — 연결 거부). */
const UNREACHABLE_JUDGE_URL = "http://127.0.0.1:1";

let embedder: Bgem3Embedder;
let ollamaUp = false;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
  ollamaUp = await ollamaJudgeAvailable();
});

let db: Database;
let store: SqliteMemoryStore;
let llm: PromptOllamaChatServer;
const queues: ConflictScanQueue[] = [];
const judgeServers: ConflictJudgeChatServer[] = [];
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  llm = startPromptOllamaChatServer(REPLIES);
});
afterEach(async () => {
  for (const q of queues.splice(0)) await q.stop();
  for (const s of judgeServers.splice(0)) s.stop();
  llm.stop();
  db.close();
});

function queueWith(judge: ConflictJudgeAvailability, aiRecordsDecompose: () => boolean = () => false): ConflictScanQueue {
  const q = createTestConflictScan(store, embedder, { judge, mode: "hide", aiRecordsDecompose });
  queues.push(q);
  return q;
}

function contradictingChatJudge(): ConflictJudgeChatServer {
  const server = startConflictJudgeChatServer(() => verdictReply("contradiction"));
  judgeServers.push(server);
  return server;
}

function extractorWith(conflictScan: ConflictScanQueue): MemoryExtractor {
  return new MemoryExtractor(new OllamaClient({ baseUrl: llm.url, model: "test-model" }), store, embedder, { conflictScan });
}

function immediateSettings(): MemorySettings["llm"]["extractor"] {
  const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  settings.llm.extractor.enabled = true;
  settings.llm.extractor.mode = "immediate";
  return settings.llm.extractor;
}

/** 사람 메모를 대시보드 저장 통로로 저장하고 즉시 추출한다(운영 저장 경로와 같은 함수). */
function saveHumanMemo(content: string, extractor: MemoryExtractor, conflictScan: ConflictScanQueue) {
  return saveTextInput(store, {
    content, source: "dashboard:manual", author: OWNER, memoryType: "fact", aiRecordsDecompose: false,
    duplicateCheck: { enabled: false }, extractor, extractorSettings: immediateSettings(), conflictScan,
  });
}

function addHuman(content: string, memoryType: MemoryType = "fact"): Promise<number> {
  return store.addNode({ content, memoryType, sourceType: "user_explicit", author: OWNER });
}

/** 원본 아래에 추출 문장(llm_extract)을 merged_into 로 붙인다. */
async function addChild(origin: number, content: string, author = OWNER): Promise<number> {
  const child = await store.addNode({ content, memoryType: "fact", sourceType: "llm_extract", author });
  await store.addEdge({ sourceId: child, targetId: origin, relation: "merged_into", provenance: "system", sourceNodeId: origin, weight: 1 });
  return child;
}

function nodeOf(id: number) {
  return rowToNode(db.query("SELECT * FROM knowledge_nodes WHERE id = ?").get(id) as KnowledgeNodeRow);
}

function targetContext(id: number, aiRecordsDecompose: boolean) {
  return {
    aiAuthored: aiAuthoredNodeIds(db, [id]).has(id), aiRecordsDecompose,
    visible: getMemoryVisibilitySnapshot(db).isAllowed(id),
  };
}

function targetIds(aiRecordsDecompose: boolean): number[] {
  return listConflictScanTargetIds(db, {
    limit: 100, blockedAt: new Date().toISOString(), aiRecordsDecompose, aiRecordsJudging: true,
  });
}

/** 대상 목록 SQL 의 대상 아님 거르기가 그 행을 빼는가. */
function skipCurrent(id: number, aiRecordsDecompose: boolean): boolean {
  return (db.query(`SELECT ${conflictScanSkipCurrentSql("kn")} AS ok FROM knowledge_nodes kn WHERE kn.id = ?`)
    .get(conflictScanCoveringOriginKindsJson(db, aiRecordsDecompose), id) as { ok: number }).ok === 1;
}

function contradicts(): Array<{ source_id: number; target_id: number }> {
  return db.query("SELECT source_id, target_id FROM knowledge_edges WHERE relation = 'contradicts' ORDER BY id")
    .all() as Array<{ source_id: number; target_id: number }>;
}

function idOf(content: string): number {
  return (db.query("SELECT id FROM knowledge_nodes WHERE content = ?").get(content) as { id: number }).id;
}

describe("llm_sentence 대상(설계 16.10.3)", () => {
  test("자기 원본(single_claim)과 주장이 같은 추출 문장은 대상이 아니다(same_as_origin) — 원본이 대상이다", async () => {
    const origin = await addHuman(EXISTING);
    // 저장소는 본문이 똑같은 글을 새로 만들지 않으므로(같은 id 를 돌려준다), 주장 해시만 같은 글(태그만 붙음)로 만든다.
    const child = await addChild(origin, `${EXISTING} #일정`);
    expect(child).not.toBe(origin);

    expect(conflictScanTargetKind(nodeOf(child), targetContext(child, false))).toBe("llm_sentence");
    expect(conflictScanTargetVerdictInDb(db, nodeOf(child), targetContext(child, false)))
      .toEqual({ kind: null, reason: "same_as_origin" });
    const ids = targetIds(false);
    expect(ids).toContain(origin);
    expect(ids).not.toContain(child);

    // 넣기는 순수 판정이라 받지만, 처리하는 고르기가 같은 주장으로 보고 판정도 표지도 쓰지 않는다.
    const server = contradictingChatJudge();
    const q = queueWith(chatServerConflictJudge(server.url));
    expect(q.enqueue(child).status).toBe("queued");
    await q.drain();
    expect(server.requests()).toHaveLength(0);
    expect(readConflictScanMark(nodeOf(child))).toBeNull();
  }, 60_000);

  test("다른 주장인 추출 문장은 대상이고 엣지·숨김·표지가 그 문장에 붙는다", async () => {
    const existing = await addHuman(EXISTING);
    const origin = await addHuman(CONTRADICTING_MEMO);
    const child = await addChild(origin, CONTRADICTING_CHILD);
    expect(targetIds(false)).toContain(child);

    const server = contradictingChatJudge();
    const q = queueWith(chatServerConflictJudge(server.url));
    expect(q.enqueue(child).status).toBe("queued");
    await q.drain();

    expect(contradicts()).toEqual([{ source_id: child, target_id: existing }]);
    expect(readSharedMemory(nodeOf(child).metadata).status).toBe("disputed"); // hide + 같은 작성자
    expect(readSharedMemory(nodeOf(origin).metadata).status).toBe("active");
    expect(readConflictScanMark(nodeOf(child))).not.toBeNull();
    expect(readConflictScanMark(nodeOf(origin))).toBeNull();
    expect(targetIds(false)).not.toContain(child);
  }, 60_000);

  test("재분해가 켜지면 AI 기록의 추출 문장이 대상이고 원본은 아니다", async () => {
    const aiOrigin = await store.addNode({
      content: CONTRADICTING_MEMO, memoryType: "fact", sourceType: "user_explicit", author: AI_AUTHOR, platform: AI_AUTHORED_PLATFORM,
    });
    const child = await addChild(aiOrigin, CONTRADICTING_CHILD, AI_AUTHOR);

    expect(conflictScanTargetKind(nodeOf(child), targetContext(child, true))).toBe("llm_sentence");
    expect(conflictScanTargetKind(nodeOf(aiOrigin), targetContext(aiOrigin, true))).toBeNull();
    const on = targetIds(true);
    expect(on).toContain(child);
    expect(on).not.toContain(aiOrigin);
    // 재분해가 꺼지면 원본이 문장으로 나뉘어 검사받는다(ai_sentences).
    expect(conflictScanTargetKind(nodeOf(aiOrigin), targetContext(aiOrigin, false))).toBe("ai_sentences");
  }, 60_000);

  test("재분해가 꺼지면 AI 기록의 옛 추출 문장은 원본이 맡는다 — 같은 주장을 두 번 판정하지 않는다(작업 Cx2)", async () => {
    const existing = await addHuman(EXISTING);
    const aiOrigin = await store.addNode({
      content: CONTRADICTING_MEMO, memoryType: "fact", sourceType: "user_explicit", author: AI_AUTHOR, platform: AI_AUTHORED_PLATFORM,
    });
    const child = await addChild(aiOrigin, CONTRADICTING_CHILD, AI_AUTHOR);

    expect(conflictScanTargetVerdictInDb(db, nodeOf(child), targetContext(child, false)))
      .toEqual({ kind: null, reason: "same_as_origin" });
    const off = targetIds(false);
    expect(off).toContain(aiOrigin);
    expect(off).not.toContain(child);
    // 대상 아님 표시가 남아 다음 회차부터 SQL 이 뺀다. 맡는 원본이 AI 기록(ai_sentences)이라 재분해가 꺼져 있을 때만
    // 맞는 표시다 — 켜지면 그 원본이 대상이 아니어서 맡는 원본 JSON 에서 빠진다.
    expect(nodeOf(child).metadata[CONFLICT_SCAN_SKIP_METADATA_KEY]).toMatchObject({
      reason: "same_as_origin", origins: [{ id: aiOrigin, memoryType: "fact", kind: "ai_sentences" }],
    });
    expect(skipCurrent(child, false)).toBe(true);
    expect(skipCurrent(child, true)).toBe(false);
    expect(targetIds(true)).toContain(child);

    // 판정은 원본 쪽에서 한 번만 — 원본의 문장 하나가 기존 메모와 모순이고, 엣지는 원본에 붙는다.
    const server = contradictingChatJudge();
    const q = queueWith(chatServerConflictJudge(server.url));
    expect(q.enqueue(child).status).toBe("queued");
    expect(q.enqueue(aiOrigin).status).toBe("queued");
    await q.drain();
    // 원본의 모순 문장 한 쌍을 두 순서로 물은 2번뿐이다(추출 문장까지 판정했다면 4번).
    expect(server.requests()).toHaveLength(2);
    expect(contradicts()).toEqual([{ source_id: aiOrigin, target_id: existing }]);
    expect(readConflictScanMark(nodeOf(child))).toBeNull();
  }, 60_000);

  test("원본이 맡는 추출 문장의 표시는 맡는 원본의 근거가 바뀌면 맞지 않아 다시 판정한다(작업 Cx2)", async () => {
    const origin = await addHuman(EXISTING);
    const child = await addChild(origin, `${EXISTING} #일정`);
    expect(targetIds(false)).not.toContain(child);
    expect(skipCurrent(child, false)).toBe(true);
    // 원본 종류가 fact·preference 밖이 되면 원본은 single_claim 이 아니다 — 추출 문장이 다시 대상이다.
    db.query("UPDATE knowledge_nodes SET memory_type = 'insight' WHERE id = ?").run(origin);
    expect(skipCurrent(child, false)).toBe(false);
    expect(targetIds(false)).toContain(child);
    expect(targetIds(false)).not.toContain(origin);
  }, 60_000);
});

describe("원본이 맡는 추출 문장의 표시 — 원본이 대상에서 빠지면 다음 회차에 다시 읽는다(작업 Cx3)", () => {
  /** 맡지 않지만 추출 문장을 기본 조회에 보이게 받쳐 주는 두 번째 원본(여러 문장 사람 메모 — not_checkable). */
  const SUPPORT_MEMO = "가상 등대 마을 장터는 토요일에 열린다. 배포 공지는 장터 게시판에도 붙인다.";
  const CHILD = `${EXISTING} #일정`;

  /**
   * 사람 한 문장 원본(EXISTING)과 여러 문장 사람 메모 아래에 같은 추출 문장이 붙은 모양(추출 재사용이 같은 문장을 두
   * 원본에 잇는 경우). 첫 회차에 주장이 같은 원본이 맡는다는 표시(same_as_origin)가 붙고 SQL 이 그 문장을 뺀다.
   */
  async function coveredChild(originMetadata?: Record<string, unknown>) {
    const origin = await store.addNode({
      content: EXISTING, memoryType: "fact", sourceType: "user_explicit", author: OWNER,
      ...(originMetadata !== undefined ? { metadata: originMetadata } : {}),
    });
    const support = await addHuman(SUPPORT_MEMO);
    const child = await addChild(origin, CHILD);
    await store.addEdge({ sourceId: child, targetId: support, relation: "merged_into", provenance: "system", sourceNodeId: support, weight: 1 });
    const first = targetIds(false);
    expect(first).toContain(origin);
    expect(first).not.toContain(child);
    expect(nodeOf(child).metadata[CONFLICT_SCAN_SKIP_METADATA_KEY]).toMatchObject({
      reason: "same_as_origin", origins: [{ id: origin, memoryType: "fact", kind: "single_claim" }],
    });
    expect(skipCurrent(child, false)).toBe(true);
    return { origin, support, child };
  }

  function contentHashOf(id: number): string | null {
    return (db.query("SELECT content_hash FROM knowledge_nodes WHERE id = ?").get(id) as { content_hash: string | null }).content_hash;
  }

  test("(가) 원본의 validUntil 을 어제로 고치면(update_memory 와 같은 함수) 추출 문장이 다시 대상이다", async () => {
    const { origin, child } = await coveredChild();
    const hashBefore = contentHashOf(origin);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    await updateSharedMemory(store, {
      nodeId: origin, content: EXISTING, validUntil: yesterday, expectedRevision: 0, requestId: "cx3-expire-origin", actor: OWNER,
    });

    // 본문·종류는 그대로라 옛 SQL 조건(content_hash·memory_type·active)만으로는 표시가 계속 맞는 것으로 읽혔다.
    expect(contentHashOf(origin)).toBe(hashBefore);
    expect(readSharedMemory(nodeOf(origin).metadata).status).toBe("active");
    expect(isCurrentMemory(nodeOf(origin).metadata)).toBe(false);
    expect(getMemoryVisibilitySnapshot(db).isAllowed(child)).toBe(true);
    expect(JSON.parse(conflictScanCoveringOriginKindsJson(db, false))).toEqual({});
    expect(skipCurrent(child, false)).toBe(false);
    const ids = targetIds(false);
    expect(ids).toContain(child);
    expect(ids).not.toContain(origin);
  }, 60_000);

  test("(나) 원본이 근거로 든 기억이 지워져 원본이 기본 조회에서 안 보이면 추출 문장이 다시 대상이다", async () => {
    const evidence = await addHuman("가상 등대 마을 회관 게시판에 배포 일정이 붙어 있다.");
    const { origin, child } = await coveredChild({ sharedMemory: { evidenceRefs: [evidence] } });

    await store.deleteNode(evidence);

    // 원본 자신은 active 이고 유효기간 안이다 — 기본 조회 보임만 바뀌었다(근거가 없어 받쳐 주는 것이 없음).
    expect(readSharedMemory(nodeOf(origin).metadata).status).toBe("active");
    expect(isCurrentMemory(nodeOf(origin).metadata)).toBe(true);
    const visibility = getMemoryVisibilitySnapshot(db);
    expect(visibility.isAllowed(origin)).toBe(false);
    expect(visibility.isAllowed(child)).toBe(true);
    expect(JSON.parse(conflictScanCoveringOriginKindsJson(db, false))).toEqual({});
    expect(skipCurrent(child, false)).toBe(false);
    const ids = targetIds(false);
    expect(ids).toContain(child);
    expect(ids).not.toContain(origin);
  }, 60_000);

  test("(다) 원본이 그대로면 추출 문장은 회차마다 계속 빠진다 — 같은 주장을 두 번 판정하지 않는다", async () => {
    const { origin, child } = await coveredChild();

    expect(JSON.parse(conflictScanCoveringOriginKindsJson(db, false))).toEqual({ [String(origin)]: "single_claim" });
    for (let cycle = 0; cycle < 2; cycle += 1) {
      const ids = targetIds(false);
      expect(ids).toContain(origin);
      expect(ids).not.toContain(child);
      expect(skipCurrent(child, false)).toBe(true);
    }
    // 판정 때 종류를 적지 않은 표시는 맞춰 볼 근거가 없어 맞지 않는 것으로 본다 — 조용히 빼지 않는다.
    db.query(`UPDATE knowledge_nodes SET metadata_json = json_remove(metadata_json, '$.${CONFLICT_SCAN_SKIP_METADATA_KEY}.origins[0].kind')
               WHERE id = ?`).run(child);
    expect(skipCurrent(child, false)).toBe(false);
  }, 60_000);
});

describe("추출 길 — 저장 응답 밖에서 실제 Ollama 가 판정한다", () => {
  test("한 문장이 모순인 사람 메모: 저장 응답 때 엣지 0, drain 뒤 1", async () => {
    if (!ollamaUp) {
      console.warn(ollamaJudgeSkipMessage("추출 길 모순 메모"));
      return;
    }
    const existing = await addHuman(EXISTING);
    const q = queueWith(createOllamaConflictJudge());

    const saved = await saveHumanMemo(CONTRADICTING_MEMO, extractorWith(q), q);

    expect(saved.extracted).toHaveLength(1);
    expect(contradicts()).toEqual([]);
    await q.drain();
    expect(contradicts()).toEqual([{ source_id: idOf(CONTRADICTING_CHILD), target_id: existing }]);
  }, 120_000);

  test("모순 없는 같은 주제 메모: drain 뒤에도 엣지 0", async () => {
    if (!ollamaUp) {
      console.warn(ollamaJudgeSkipMessage("추출 길 양립 메모"));
      return;
    }
    await addHuman(EXISTING);
    const q = queueWith(createOllamaConflictJudge());

    const saved = await saveHumanMemo(COMPATIBLE_MEMO, extractorWith(q), q);

    expect(saved.extracted).toHaveLength(1);
    await q.drain();
    expect(contradicts()).toEqual([]);
  }, 120_000);
});

describe("H2 회귀 — 판정 실패 뒤 다시 추출해도 주기 검사가 집는다", () => {
  test("판정기가 닿지 않을 때 추출 → 다시 추출(재사용) → 정상 판정기 주기 검사가 엣지 1·표지", async () => {
    const existing = await addHuman(EXISTING);
    const unreachable = queueWith(createConflictJudge(new OllamaClient({ baseUrl: UNREACHABLE_JUDGE_URL, model: OLLAMA_JUDGE_MODEL }), {
      disabledReason: null, forceJsonFormat: MEMORY_DEFAULTS.llm.extractor.forceJsonFormat,
      maxOutputTokens: MEMORY_DEFAULTS.llm.extractor.maxOutputTokens, provider: "ollama",
    }));
    const extractor = extractorWith(unreachable);

    const saved = await saveHumanMemo(CONTRADICTING_MEMO, extractor, unreachable);
    const child = idOf(CONTRADICTING_CHILD);
    expect(saved.extracted).toEqual([child]);
    await unreachable.drain();
    expect(contradicts()).toEqual([]);
    expect(readConflictScanMark(nodeOf(child))).toBeNull();
    // 판정기에 닿지 못한 것(연결 거부)은 서버 전체 갈래(judge_unavailable)라 실패 기록에 세지 않는다(설계 16.9.3, R83).
    expect((db.query("SELECT COUNT(*) AS n FROM backfill_attempts WHERE kind = 'conflict_scan'").get() as { n: number }).n)
      .toBe(0);

    // 같은 원문을 다시 추출하면 같은 문장은 재사용되어 새로 넣는 것이 없다.
    const input = { text: CONTRADICTING_MEMO, author: OWNER, platform: "dashboard:manual", skipHashtagWiring: true };
    const again = await extractor.storeExtraction(await extractor.prepareExtraction(input), input,
      { lineage: originExtractionLineage(saved.originNodeId!) });
    expect(again.storedNodeIds).toEqual([]);
    expect(again.conflictScanQueued).toBe(0);
    await unreachable.drain();

    // 표지가 없으므로 정상 판정기의 주기 검사가 그 문장을 집는다.
    const server = contradictingChatJudge();
    const healthy = queueWith(chatServerConflictJudge(server.url));
    const cycle = await healthy.runCycle();
    expect(cycle.edgesCreated).toBe(1);
    // 기존 메모도 표지 없는 한 문장 원본이라 같은 회차의 대상이다 — 먼저 집힌 쪽이 새 쪽이 되어 엣지 방향은 정해 두지
    // 않는다. 같은 쌍은 한 번만 쓴다(엣지 1). 추출 문장에는 표지가 붙어 다시 집히지 않는다.
    const edges = contradicts();
    expect(edges).toHaveLength(1);
    expect([edges[0]!.source_id, edges[0]!.target_id].sort((a, b) => a - b)).toEqual([existing, child].sort((a, b) => a - b));
    expect(readConflictScanMark(nodeOf(child))).not.toBeNull();
  }, 120_000);
});

describe("immediate 모드 — 저장 응답 안 판정 호출 0(설계 16.10.3 M6)", () => {
  test("즉시 추출 저장이 끝날 때 끝난 판정 호출이 0이고, 판정은 대기열에서 돈다", async () => {
    await addHuman(EXISTING);
    const server = contradictingChatJudge();
    // 끝난 판정 호출 수를 callLabel 로 센다. 판정 호출은 문(gate)이 열릴 때까지 끝나지 않는다 — 저장이 판정을 기다린다면
    // 저장이 끝나지 않아 시험이 시간 초과로 실패한다. 대기열은 저장과 따로 돌아 호출을 먼저 시작할 수는 있다.
    const calls = new Map<string, number>();
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const client = new OllamaClient({ baseUrl: server.url, model: "test-judge" });
    const counted = Object.create(client) as ObservableLlmClient;
    counted.chatDetailed = async (messages, options) => {
      await gate;
      const reply = await client.chatDetailed(messages, options);
      const label = options?.callLabel ?? "(none)";
      calls.set(label, (calls.get(label) ?? 0) + 1);
      return reply;
    };
    const q = queueWith(createConflictJudge(counted, {
      disabledReason: null, forceJsonFormat: MEMORY_DEFAULTS.llm.extractor.forceJsonFormat,
      maxOutputTokens: MEMORY_DEFAULTS.llm.extractor.maxOutputTokens, provider: "ollama",
    }));

    const saved = await saveHumanMemo(CONTRADICTING_MEMO, extractorWith(q), q);

    expect(saved.immediateExtractionRan).toBe(true);
    expect(calls.get(LLM_CALL_LABELS.conflictJudge) ?? 0).toBe(0);
    expect(contradicts()).toEqual([]);
    openGate();
    await q.drain();
    expect(calls.get(LLM_CALL_LABELS.conflictJudge) ?? 0).toBeGreaterThan(0);
    expect(contradicts()).toHaveLength(1);
  }, 120_000);
});
