/**
 * memory/derived-rebuild/conflict-transfer.test.ts — 파생물 다시 만들기의 충돌 상태 옮기기(2026-12-08 단계 F 설계 3.4a·3.9 의
 * 12·13, R71·R74·R80).
 *
 * 실제 파일 SQLite + 실제 bge-m3 + 실제 MemoryExtractor·OllamaClient 가 시험 안 로컬 HTTP 서버를 부른다. 충돌 판정이
 * "모순"일 때만 생기는 contradicts 엣지는 실제 Ollama 없이 시험이 직접 넣는다(R80). "충돌 아님" 기록은 운영 함수
 * recordConflictDismissalSync 로 쓴다. 확정 도중 실패는 보관 표의 기본 키 충돌(실제 제약 위반)이다. 시험 글은 모두 지어낸 글이다.
 */

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { chatServerConflictJudge } from "../../test-utils/conflict-scan-queue.ts";
import { extractionReply } from "../../test-utils/derived-rebuild-chat-server.ts";
import {
  ageDerivatives,
  archived,
  disposeRebuildHarnesses,
  ledgerRow,
  lineageChildren,
  makeRebuildHarness,
  nodeExists,
  nodeRow,
  runBackfill,
  runRebuild,
  saveOrigin,
  TEST_AUTHOR,
  type RebuildHarness,
  type RebuildHarnessOptions,
} from "../../test-utils/derived-rebuild-harness.ts";
import { claimHash } from "../claim-text.ts";
import { recordConflictDismissalSync } from "../conflict-dismiss.ts";
import { readConflictDismissals } from "../conflict-dismissal.ts";
import { readSharedMemory } from "../shared-memory-contract.ts";

const AI_RECORD = "작업 기록: 배포는 금요일 오후에 하기로 했다. 롤백 담당은 운영팀이 맡기로 했다.";
const HUMAN_MEMO = "팀 회의 정리: 배포는 금요일 오후에 하기로 했다. 롤백 담당은 운영팀이 맡기로 했다.";
const S1_TEXT = "배포는 금요일 오후에 한다";
const S2_TEXT = "롤백 담당은 운영팀이다";
const Y_TEXT = "배포는 화요일 오전에 한다";
const X_TEXT = "롤백 담당은 플랫폼팀이다";
const EDGE_WEIGHT = 0.71;

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});
afterEach(async () => {
  await disposeRebuildHarnesses();
});

interface ConflictSeed { origin: number; s1: number; s2: number; x: number; y: number }

/** 원본(AI 기록 또는 사람 메모) + 옛 문장 S1·S2 + 다른 기억 X·Y. S1→Y 열린 contradicts 엣지, S2·X "충돌 아님" 기록. */
async function seedConflicts(h: RebuildHarness, content: string, opts: { aiRecord: boolean }): Promise<ConflictSeed> {
  const origin = await saveOrigin(h, content, { aiRecord: opts.aiRecord });
  h.extract = () => extractionReply([{ content: S1_TEXT }, { content: S2_TEXT }]);
  expect(await runBackfill(h)).toMatchObject({ failures: 0 });
  ageDerivatives(h);
  const byContent = new Map(lineageChildren(h, origin).map((id) => [nodeRow(h, id).content, id]));
  const s1 = byContent.get(S1_TEXT);
  const s2 = byContent.get(S2_TEXT);
  if (s1 === undefined || s2 === undefined) throw new Error("백필이 옛 문장 S1·S2 를 만들지 않았다");
  const y = await h.store.addNode({ content: Y_TEXT, sourceType: "auto_capture", author: TEST_AUTHOR, platform: "discord" });
  const x = await h.store.addNode({ content: X_TEXT, sourceType: "auto_capture", author: TEST_AUTHOR, platform: "discord" });
  h.db.transaction(() => {
    h.db.query(`INSERT INTO knowledge_edges (source_id, target_id, relation, provenance, source_node_id, weight, created_at)
      VALUES (?, ?, 'contradicts', 'system', ?, ?, '2026-12-01 10:00:00')`).run(s1, y, s1, EDGE_WEIGHT);
    recordConflictDismissalSync(h.db, { aId: s2, bId: x, actor: "owner" });
  })();
  return { origin, s1, s2, x, y };
}

interface EdgeRow { source_id: number; target_id: number; weight: number }

function contradictsBetween(h: RebuildHarness, a: number, b: number): EdgeRow[] {
  return h.db.query(`SELECT source_id, target_id, weight FROM knowledge_edges WHERE relation = 'contradicts'
    AND ((source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?))`).all(a, b, b, a) as EdgeRow[];
}

/** self 의 "충돌 아님" 기록 가운데 other 를 가리키고 지금 두 본문의 claimHash 와 맞는 것. */
function validDismissal(h: RebuildHarness, self: number, other: number): boolean {
  const selfRow = nodeRow(h, self);
  const otherRow = nodeRow(h, other);
  return readConflictDismissals(selfRow.metadata).some((record) => record.otherId === other
    && record.selfClaimHash === claimHash(selfRow.content) && record.otherClaimHash === claimHash(otherRow.content));
}

function aiHarness(options: RebuildHarnessOptions = {}): RebuildHarness {
  return makeRebuildHarness(embedder, { regexEnabled: false, ...options });
}

describe("파생물 다시 만들기 — 충돌 상태 옮기기", () => {
  test("12. AI 기록(decompose 끔) 한 번 실행 → 옛 문장은 휴지통, 원본–Y 열린 엣지(방향·무게 유지)와 원본·X 원본 기준 기록, 원본–X 엣지 없음", async () => {
    const h = aiHarness();
    const seed = await seedConflicts(h, AI_RECORD, { aiRecord: true });
    const status = await runRebuild(h);
    expect(status).toMatchObject({ state: "completed", processed: 1, clearedOnly: 1, failures: [] });
    expect(status.transfer).toMatchObject({ dismissalsWritten: 1, edgesMoved: 1, edgesMerged: 0 });
    expect(archived(h, seed.s1)).toBe(true);
    expect(archived(h, seed.s2)).toBe(true);
    expect(contradictsBetween(h, seed.origin, seed.y)).toEqual([{ source_id: seed.origin, target_id: seed.y, weight: EDGE_WEIGHT }]);
    expect(validDismissal(h, seed.origin, seed.x)).toBe(true);
    expect(validDismissal(h, seed.x, seed.origin)).toBe(true);
    expect(contradictsBetween(h, seed.origin, seed.x)).toEqual([]);
    // 지우기만 한 단위(새로 넣은 것 0)는 원장에 completed_noop 로 남는다.
    expect(ledgerRow(h, seed.origin)?.status).toBe("completed_noop");
  }, 180_000);

  test("12. search.conflictMode=hide 에서도 첫 실행에 완료되고 원본은 active", async () => {
    const h = aiHarness({ conflictMode: "hide" });
    const seed = await seedConflicts(h, AI_RECORD, { aiRecord: true });
    expect(await runRebuild(h)).toMatchObject({ state: "completed", clearedOnly: 1, failures: [] });
    expect(readSharedMemory(nodeRow(h, seed.origin).metadata).status).toBe("active");
    expect(contradictsBetween(h, seed.origin, seed.y)).toHaveLength(1);
  }, 180_000);

  test("12. C-3b 가 만들었을 원본–Y 엣지가 이미 있으면 한 줄로 합쳐 edgesMerged 1·edgesMoved 0", async () => {
    const h = aiHarness();
    const seed = await seedConflicts(h, AI_RECORD, { aiRecord: true });
    h.db.query(`INSERT INTO knowledge_edges (source_id, target_id, relation, provenance, source_node_id, weight, created_at)
      VALUES (?, ?, 'contradicts', 'system', ?, ?, '2026-12-02 10:00:00')`).run(seed.origin, seed.y, seed.origin, EDGE_WEIGHT);
    const status = await runRebuild(h);
    expect(status).toMatchObject({ state: "completed", failures: [] });
    expect(status.transfer).toMatchObject({ edgesMerged: 1, edgesMoved: 0 });
    expect(contradictsBetween(h, seed.origin, seed.y)).toHaveLength(1);
  }, 180_000);

  test("12. 실행 뒤 C 의 검사 — 판정이 모두 contradiction 이어도 원본–X 판정 요청 0·엣지 0, 원본–Y 두 줄 아님", async () => {
    const h = aiHarness({
      decompose: false,
      conflictScan: (_store, url) => ({ judge: chatServerConflictJudge(url), conflictJudgeAiRecords: () => "on" }),
    });
    h.judge = () => ({ kind: "ok", content: JSON.stringify({ verdict: "contradiction" }) });
    const seed = await seedConflicts(h, AI_RECORD, { aiRecord: true });
    expect(await runRebuild(h)).toMatchObject({ state: "completed", failures: [] });
    const judgedBefore = h.server.judgeRequests().length;
    h.conflictScan.enqueue(seed.origin);
    await h.conflictScan.drain();
    const judged = h.server.judgeRequests().slice(judgedBefore);
    // 검사가 실제로 돌았다(원본 문장–Y 판정 요청이 있다) — X 는 "충돌 아님" 기록으로 걸러져 판정 요청 자체가 없다.
    expect(judged.some((request) => request.a === Y_TEXT || request.b === Y_TEXT)).toBe(true);
    expect(judged.filter((request) => request.a === X_TEXT || request.b === X_TEXT)).toEqual([]);
    expect(contradictsBetween(h, seed.origin, seed.x)).toEqual([]);
    expect(contradictsBetween(h, seed.origin, seed.y)).toHaveLength(1);
  }, 180_000);

  test("12. 사람 메모 단위는 같은 해시의 새 문장 N 으로 옮겨지고, 대기열 판정이 N–X 를 만들지 않는다", async () => {
    const h = makeRebuildHarness(embedder, {
      regexEnabled: false,
      conflictScan: (_store, url) => ({ judge: chatServerConflictJudge(url) }),
    });
    h.judge = () => ({ kind: "ok", content: JSON.stringify({ verdict: "contradiction" }) });
    const seed = await seedConflicts(h, HUMAN_MEMO, { aiRecord: false });
    h.extract = () => extractionReply([{ content: S1_TEXT }, { content: S2_TEXT }]);
    const status = await runRebuild(h);
    expect(status).toMatchObject({ state: "completed", rebuilt: 1, failures: [] });
    await h.conflictScan.drain();
    const byContent = new Map(lineageChildren(h, seed.origin).map((id) => [nodeRow(h, id).content, id]));
    const n1 = byContent.get(S1_TEXT)!;
    const n2 = byContent.get(S2_TEXT)!;
    expect(n2).not.toBe(seed.s2);
    expect(validDismissal(h, n2, seed.x)).toBe(true);
    expect(contradictsBetween(h, n2, seed.x)).toEqual([]);
    expect(contradictsBetween(h, n1, seed.y)).toHaveLength(1);
    expect(contradictsBetween(h, seed.origin, seed.y)).toEqual([]);
  }, 180_000);

  test("12. 옮기지 않은 것은 이유별로 센다 — 상대가 열린 기억이 아니면 counterpart_not_open, 기록 뒤 상대 본문이 바뀌면 hash_stale", async () => {
    const h = aiHarness();
    const seed = await seedConflicts(h, AI_RECORD, { aiRecord: true });
    h.db.query("UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory', json(?)) WHERE id = ?")
      .run(JSON.stringify({ status: "retracted", revision: 1 }), seed.y);
    h.db.query("UPDATE knowledge_nodes SET content = ? WHERE id = ?").run("롤백 담당은 아직 정하지 않았다", seed.x);
    const status = await runRebuild(h);
    expect(status).toMatchObject({ state: "completed", clearedOnly: 1, failures: [] });
    expect(status.transfer).toEqual({
      dismissalsWritten: 0, edgesMoved: 0, edgesMerged: 0,
      skipped: { counterpart_gone: 0, counterpart_not_open: 1, self_or_lineage: 0, hash_stale: 1 },
    });
    expect(contradictsBetween(h, seed.origin, seed.y)).toEqual([]);
    expect(readConflictDismissals(nodeRow(h, seed.origin).metadata)).toEqual([]);
  }, 180_000);

  test("13. 옮기기 뒤 같은 트랜잭션의 휴지통 옮기기가 실제 제약 위반 → 엣지·기록이 옛 자리에 그대로, 원본엔 없음, 원장 완료 표지 없음 → 다음 실행에서 완료", async () => {
    const h = aiHarness();
    const seed = await seedConflicts(h, AI_RECORD, { aiRecord: true });
    // 보관 표에 S2 와 같은 번호의 행을 미리 넣는다 — 옮기기(a')를 마친 뒤 (b) 에서 SQLITE_CONSTRAINT_PRIMARYKEY.
    h.db.query(`INSERT INTO knowledge_nodes_archive (id, content, memory_type, source_type, importance, confidence, created_at,
      last_accessed_at) VALUES (?, '보관 표를 막는 지어낸 행', 'fact', 'llm_extract', 0.5, 0.7, '2026-01-01 00:00:00', '2026-01-01 00:00:00')`)
      .run(seed.s2);

    const failed = await runRebuild(h);
    expect(failed.failures).toHaveLength(1);
    expect(failed.failures[0]!.reason).toContain("retryable");
    expect(contradictsBetween(h, seed.s1, seed.y)).toEqual([{ source_id: seed.s1, target_id: seed.y, weight: EDGE_WEIGHT }]);
    expect(validDismissal(h, seed.s2, seed.x)).toBe(true);
    expect(validDismissal(h, seed.x, seed.s2)).toBe(true);
    expect(contradictsBetween(h, seed.origin, seed.y)).toEqual([]);
    expect(readConflictDismissals(nodeRow(h, seed.origin).metadata)).toEqual([]);
    expect(readConflictDismissals(nodeRow(h, seed.x).metadata).map((record) => record.otherId)).toEqual([seed.s2]);
    expect(nodeExists(h, seed.s1)).toBe(true);
    expect(ledgerRow(h, seed.origin)?.status).toBe("retryable_failure");

    h.db.query("DELETE FROM knowledge_nodes_archive WHERE id = ?").run(seed.s2);
    expect(await runRebuild(h)).toMatchObject({ state: "completed", clearedOnly: 1, failures: [] });
    expect(contradictsBetween(h, seed.origin, seed.y)).toHaveLength(1);
    expect(validDismissal(h, seed.origin, seed.x)).toBe(true);
    expect(ledgerRow(h, seed.origin)?.status).toBe("completed_noop");
  }, 180_000);
});
