/**
 * conflict-scan-targets.int.test.ts — 저장 뒤 충돌 검사의 대상 판정·표지·대상 목록(2026-12-08 단계 C 16.7.4).
 * 실제 SQLite + 실제 bge-m3(노드 저장에 임베딩이 필요하다). 글은 모두 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { nowKst } from "../db/store-internal/helpers.ts";
import { AI_AUTHORED_PLATFORM } from "./ai-authored.ts";
import { claimHash } from "./claim-text.ts";
import {
  CONFLICT_SCAN_METADATA_KEY,
  ConflictScanMarkFormatError,
  conflictScanCoveringOriginKindsJson,
  conflictScanFingerprint,
  buildConflictScanMark,
  conflictScanTargetKind,
  conflictScanTargetVerdict,
  countConflictScanMarkStatuses,
  isConflictScanMarkCurrent,
  listConflictScanTargetIds,
  readConflictScanMark,
} from "./conflict-scan-targets.ts";
import { CONFLICT_SCAN_SKIP_METADATA_KEY, conflictScanSkipCurrentSql } from "./conflict-scan-skip.ts";
import { INPUT_KIND_METADATA_KEY } from "./input-kind.ts";
import type { MemoryType, SourceType } from "./types.ts";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
}, 180_000);

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => db.close());

const ONE = "가상 은하 정류장은 밤 열한 시에 닫는다.";
const MANY = "가상 은하 정류장은 밤 열한 시에 닫는다. 표는 자판기에서 산다. 첫차는 새벽 다섯 시다.";
/** 같은 본문은 저장소가 한 노드로 합치므로 경우마다 다른 글을 쓴다. */
let serial = 0;
const one = () => `가상 은하 정류장 ${++serial}번 승강장은 밤 열한 시에 닫는다.`;
const many = () => `가상 은하 정류장 ${++serial}번 승강장은 밤 열한 시에 닫는다. 표는 자판기에서 산다. 첫차는 새벽 다섯 시다.`;

async function add(content: string, opts: {
  memoryType?: MemoryType; ai?: boolean; sourceType?: SourceType; metadata?: Record<string, unknown>;
} = {}): Promise<number> {
  return store.addNode({
    content, memoryType: opts.memoryType ?? "fact", sourceType: opts.sourceType ?? "user_explicit",
    author: opts.ai === true ? "claude-code" : "owner",
    ...(opts.ai === true ? { platform: AI_AUTHORED_PLATFORM } : {}),
    ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
  });
}

async function verdict(id: number, ai: boolean, decompose = false) {
  const node = (await store.getNode(id))!;
  return conflictScanTargetVerdict(node, { aiAuthored: ai, aiRecordsDecompose: decompose, visible: true });
}

function writeMetadata(id: number, patch: Record<string, unknown>): void {
  const row = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(id) as { metadata_json: string | null };
  const metadata = row.metadata_json === null ? {} : JSON.parse(row.metadata_json) as Record<string, unknown>;
  db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(JSON.stringify({ ...metadata, ...patch }), id);
}

describe("conflictScanTargetVerdict — 설계 16.7.4 표", () => {
  test("AI 기록은 종류와 문장 수에 상관없이 ai_sentences, 사람 한 문장 fact·preference 는 single_claim", async () => {
    expect(await verdict(await add(many(), { ai: true, memoryType: "insight" }), true)).toEqual({ kind: "ai_sentences", reason: null });
    expect(await verdict(await add(one(), { ai: true, memoryType: "episode" }), true)).toEqual({ kind: "ai_sentences", reason: null });
    expect(await verdict(await add(one()), false)).toEqual({ kind: "single_claim", reason: null });
    expect(await verdict(await add(one(), { memoryType: "preference" }), false)).toEqual({ kind: "single_claim", reason: null });
  });

  test("여러 문장 사람 메모·fact·preference 밖 종류는 not_checkable", async () => {
    expect(await verdict(await add(many()), false)).toEqual({ kind: null, reason: "not_checkable" });
    expect(await verdict(await add(one(), { memoryType: "insight" }), false)).toEqual({ kind: null, reason: "not_checkable" });
  });

  test("재분해 켜짐·파생물·질문/아이디어·현재 기억 아님·기본 조회 밖", async () => {
    const ai = await add(many(), { ai: true });
    expect(await verdict(ai, true, true)).toEqual({ kind: null, reason: "decompose_on" });
    // 재분해는 AI 기록만 다시 나눈다 — 켜져 있어도 사람 한 문장 메모는 원본이 대상이다(작업 Cx2).
    expect(await verdict(await add(one()), false, true)).toEqual({ kind: "single_claim", reason: null });
    expect(await verdict(await add(many()), false, true)).toEqual({ kind: null, reason: "not_checkable" });
    // 추출 문장(llm_extract)은 C-3c 부터 llm_sentence 대상이다(설계 16.10.3). 그 밖의 파생물(청크)은 그대로 derived.
    expect(await verdict(await add(one(), { sourceType: "llm_extract" }), false)).toEqual({ kind: "llm_sentence", reason: null });
    expect(await verdict(await add(one(), { sourceType: "document_chunk" }), false)).toEqual({ kind: null, reason: "derived" });
    const question = await add(one(), { ai: true, metadata: { [INPUT_KIND_METADATA_KEY]: "question" } });
    expect(await verdict(question, true)).toEqual({ kind: null, reason: "question_or_idea" });
    const idea = await add(one(), { metadata: { [INPUT_KIND_METADATA_KEY]: "idea" } });
    expect(await verdict(idea, false)).toEqual({ kind: null, reason: "question_or_idea" });
    const retracted = await add(one());
    writeMetadata(retracted, { sharedMemory: { status: "retracted", revision: 1, assertionKind: "unknown" } });
    expect(await verdict(retracted, false)).toEqual({ kind: null, reason: "not_current" });
    const hidden = (await store.getNode(await add(one())))!;
    expect(conflictScanTargetVerdict(hidden, { aiAuthored: false, aiRecordsDecompose: false, visible: false }))
      .toEqual({ kind: null, reason: "not_current" });
    expect(conflictScanTargetKind(hidden, { aiAuthored: false, aiRecordsDecompose: false, visible: true })).toBe("single_claim");
  });
});

function contentHashOf(id: number): string | null {
  return (db.query("SELECT content_hash FROM knowledge_nodes WHERE id = ?").get(id) as { content_hash: string | null }).content_hash;
}

/** 판정까지 끝난 표지 모양(설계 16.9.8·16.10.5) — 시험 자료. */
function mark(content: string, id: number, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    claimHash: claimHash(content), contentHash: contentHashOf(id), scannedAt: nowKst(), judgeModel: "ollama:test-judge",
    status: "complete", pendingPairs: 0, aiBlockedPairs: 0, ...patch,
  };
}

const JUDGING_ON = { aiRecordsJudging: true };
const JUDGING_OFF = { aiRecordsJudging: false };

describe("표지와 지문", () => {
  test("complete 표지의 claimHash 가 지금 본문과 같으면 current, 모양이 어긋나면 이름 붙은 오류", async () => {
    const id = await add(ONE);
    const current = async () => isConflictScanMarkCurrent((await store.getNode(id))!, JUDGING_ON);
    expect(await current()).toBe(false);
    writeMetadata(id, { [CONFLICT_SCAN_METADATA_KEY]: mark(ONE, id) });
    expect(await current()).toBe(true);
    writeMetadata(id, { [CONFLICT_SCAN_METADATA_KEY]: mark(ONE, id, { claimHash: "다른 해시" }) });
    expect(await current()).toBe(false);
    // 옛 모양(claimHash·scannedAt 만)은 판정 모델·status 가 없어 어긋난 모양이다.
    writeMetadata(id, { [CONFLICT_SCAN_METADATA_KEY]: { claimHash: claimHash(ONE), scannedAt: nowKst() } });
    await expect(current()).rejects.toBeInstanceOf(ConflictScanMarkFormatError);
    writeMetadata(id, { [CONFLICT_SCAN_METADATA_KEY]: mark(ONE, id, { pendingPairs: -1 }) });
    await expect(current()).rejects.toBeInstanceOf(ConflictScanMarkFormatError);
    writeMetadata(id, { [CONFLICT_SCAN_METADATA_KEY]: "망가진 값" });
    const broken = (await store.getNode(id))!;
    expect(() => isConflictScanMarkCurrent(broken, JUDGING_ON)).toThrow(ConflictScanMarkFormatError);
    expect(readConflictScanMark({ id: 1, metadata: {} })).toBeNull();
  });

  test("partial 은 늘 다시 대상, ai_blocked 는 AI 기록 판정이 켜졌을 때만 다시 대상(16.10.5)", async () => {
    const id = await add(ONE);
    const node = async () => (await store.getNode(id))!;
    writeMetadata(id, { [CONFLICT_SCAN_METADATA_KEY]: mark(ONE, id, { status: "partial", pendingPairs: 3 }) });
    expect(isConflictScanMarkCurrent(await node(), JUDGING_OFF)).toBe(false);
    writeMetadata(id, { [CONFLICT_SCAN_METADATA_KEY]: mark(ONE, id, { status: "ai_blocked", aiBlockedPairs: 2 }) });
    expect(isConflictScanMarkCurrent(await node(), JUDGING_OFF)).toBe(true);
    expect(isConflictScanMarkCurrent(await node(), JUDGING_ON)).toBe(false);
  });

  test("buildConflictScanMark 는 남은 쌍 수로 status 를 정한다", () => {
    const base = { claimHash: "h", contentHash: null, judgeModel: "ollama:test-judge" };
    expect(buildConflictScanMark({ ...base, pendingPairs: 0, aiBlockedPairs: 0 }).status).toBe("complete");
    expect(buildConflictScanMark({ ...base, pendingPairs: 2, aiBlockedPairs: 1 }).status).toBe("partial");
    expect(buildConflictScanMark({ ...base, pendingPairs: 0, aiBlockedPairs: 1 }).status).toBe("ai_blocked");
  });

  test("지문 = claimHash|simLow|judgeModel", async () => {
    const node = (await store.getNode(await add(ONE)))!;
    expect(conflictScanFingerprint(node, { simLow: 0.55, judgeModel: "ollama:test-judge" }))
      .toBe(`${claimHash(ONE)}|0.55|ollama:test-judge`);
  });
});

describe("listConflictScanTargetIds", () => {
  test("표지 없거나 끝나지 않은 대상만 오래된 순으로 limit 개, 막힌 대상과 대상 아님은 뺀다", async () => {
    const aiMany = await add(many(), { ai: true });
    await add(many()); // 여러 문장 사람 메모 — 대상 아님
    const single = await add(one());
    const marked = await add(ONE, { memoryType: "preference" });
    writeMetadata(marked, { [CONFLICT_SCAN_METADATA_KEY]: mark(ONE, marked) });
    const partialText = one();
    const partial = await add(partialText);
    writeMetadata(partial, { [CONFLICT_SCAN_METADATA_KEY]: mark(partialText, partial, { status: "partial", pendingPairs: 4 }) });
    const blocked = await add("가상 은하 정류장은 자정에도 연다.");
    db.query(
      `INSERT INTO backfill_attempts (kind, target_key, node_id, input_fingerprint, status, attempt_count, next_retry_at, last_error, last_attempt_at)
       VALUES ('conflict_scan', ?, ?, 'f', 'terminal_failure', 3, NULL, 'e', ?)`,
    ).run(String(blocked), blocked, nowKst());

    const now = nowKst();
    const list = (limit: number, aiRecordsDecompose: boolean, aiRecordsJudging = true) =>
      listConflictScanTargetIds(db, { limit, blockedAt: now, aiRecordsDecompose, aiRecordsJudging });
    expect(list(20, false)).toEqual([aiMany, single, partial]);
    expect(list(1, false)).toEqual([aiMany]);
    // 재분해가 켜지면 AI 기록 원본만 빠지고 사람 한 문장 원본은 그대로 대상이다(작업 Cx2 — 옛 기대값 []).
    expect(list(20, true)).toEqual([single, partial]);
  });

  test("ai_blocked 표지 원본은 AI 기록 판정이 켜질 때만 다시 나온다, 상태 수는 머리 문구용으로 센다", async () => {
    const text = many();
    const ai = await add(text, { ai: true });
    writeMetadata(ai, { [CONFLICT_SCAN_METADATA_KEY]: mark(text, ai, { status: "ai_blocked", aiBlockedPairs: 2 }) });
    const now = nowKst();
    expect(listConflictScanTargetIds(db, { limit: 20, blockedAt: now, aiRecordsDecompose: false, aiRecordsJudging: false })).toEqual([]);
    expect(listConflictScanTargetIds(db, { limit: 20, blockedAt: now, aiRecordsDecompose: false, aiRecordsJudging: true })).toEqual([ai]);
    expect(countConflictScanMarkStatuses(db)).toEqual({ partialTargets: 0, aiBlockedTargets: 1 });
  });

  test("주장은 그대로이고 글자만 바뀐 원본은 다시 판정하지 않고 표지의 contentHash 만 고친다", async () => {
    const id = await add(ONE);
    writeMetadata(id, { [CONFLICT_SCAN_METADATA_KEY]: mark(ONE, id, { contentHash: "옛 본문 해시" }) });
    const now = nowKst();
    expect(listConflictScanTargetIds(db, { limit: 20, blockedAt: now, aiRecordsDecompose: false, aiRecordsJudging: true })).toEqual([]);
    const after = readConflictScanMark((await store.getNode(id))!)!;
    expect(after.contentHash).toBe(contentHashOf(id));
    expect(after.status).toBe("complete");
  });

  test("모양이 어긋난 표지는 조용히 빼지 않고 대상으로 읽는다(그 원본의 검사가 이름 붙은 오류로 실패한다)", async () => {
    const id = await add(ONE);
    writeMetadata(id, { [CONFLICT_SCAN_METADATA_KEY]: { claimHash: claimHash(ONE) } });
    expect(listConflictScanTargetIds(db, { limit: 20, blockedAt: nowKst(), aiRecordsDecompose: false, aiRecordsJudging: true })).toEqual([id]);
  });
});

describe("대상 아님 표시(작업 Cx2) — 대상이 아닌 기록을 회차마다 다시 읽지 않는다", () => {
  const list = (aiRecordsDecompose = false) =>
    listConflictScanTargetIds(db, { limit: 20, blockedAt: nowKst(), aiRecordsDecompose, aiRecordsJudging: true });
  /** 대상 목록 SQL 의 대상 아님 거르기가 그 행을 빼는가(표시가 지금도 맞는가). */
  const skipCurrent = (id: number, aiRecordsDecompose = false) =>
    (db.query(`SELECT ${conflictScanSkipCurrentSql("kn")} AS ok FROM knowledge_nodes kn WHERE kn.id = ?`)
      .get(conflictScanCoveringOriginKindsJson(db, aiRecordsDecompose), id) as { ok: number }).ok === 1;
  const skipOf = async (id: number) => (await store.getNode(id))!.metadata[CONFLICT_SCAN_SKIP_METADATA_KEY] as Record<string, unknown> | undefined;

  test("여러 문장 사람 메모·아이디어는 처음 읽을 때 표시가 붙고, 그 뒤로는 SQL 이 뺀다", async () => {
    const multi = await add(many());
    const idea = await add(one(), { metadata: { [INPUT_KIND_METADATA_KEY]: "idea" } });
    const single = await add(one());
    expect(list()).toEqual([single]);
    expect(await skipOf(multi)).toEqual({
      reason: "not_checkable", contentHash: contentHashOf(multi), memoryType: "fact", inputKind: null, origins: [],
    });
    expect((await skipOf(idea))?.reason).toBe("question_or_idea");
    expect(await skipOf(single)).toBeUndefined();
    expect(skipCurrent(multi)).toBe(true);
    expect(skipCurrent(idea)).toBe(true);
    expect(list()).toEqual([single]);
  });

  test("본문·종류가 바뀌면 표시를 무시하고 다시 판정한다", async () => {
    const multi = await add(many());
    const insight = await add(one(), { memoryType: "insight" });
    expect(list()).toEqual([]);
    expect(skipCurrent(multi)).toBe(true);
    expect(skipCurrent(insight)).toBe(true);
    // 한 문장으로 고치면 content_hash 가 바뀌어 표시가 맞지 않는다 — 다시 읽어 single_claim 대상이 된다.
    expect(await store.editNodeContent({ nodeId: multi, content: one() })).not.toBeNull();
    expect(skipCurrent(multi)).toBe(false);
    db.query("UPDATE knowledge_nodes SET memory_type = 'fact' WHERE id = ?").run(insight);
    expect(skipCurrent(insight)).toBe(false);
    expect(list()).toEqual([multi, insight]);
  });

  test("현재 기억이 아닌 기록은 다른 행·설정으로 바뀔 수 있어 표시하지 않는다", async () => {
    const retracted = await add(one());
    writeMetadata(retracted, { sharedMemory: { status: "retracted", revision: 1, assertionKind: "unknown" } });
    const hiddenText = one();
    const hidden = await add(hiddenText);
    expect(list()).toEqual([hidden]);
    expect(await skipOf(retracted)).toBeUndefined();
  });

  test("모양이 어긋난 표시는 맞지 않는 것으로 보아 다시 읽는다", async () => {
    const multi = await add(many());
    writeMetadata(multi, { [CONFLICT_SCAN_SKIP_METADATA_KEY]: { reason: "not_checkable", contentHash: contentHashOf(multi) } });
    expect(skipCurrent(multi)).toBe(false);
    expect(list()).toEqual([]);
    expect(skipCurrent(multi)).toBe(true);
  });
});
