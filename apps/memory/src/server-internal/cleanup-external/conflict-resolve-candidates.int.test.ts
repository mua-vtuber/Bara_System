/**
 * conflict-resolve-candidates.int.test.ts — 충돌 정리 후보·제출 검사·설정 칸(2026-12-08 단계 F 설계 5.2·5.3·5.5, 5.9-1·3·4).
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 저장소·제출 함수. 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../../embedding/factory.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { CleanupProposalsRepository } from "../../db/store-internal/cleanup-proposals-repository.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { AI_AUTHORED_PLATFORM } from "../../memory/ai-authored.ts";
import { claimHash } from "../../memory/claim-text.ts";
import { CONFLICT_DISMISSALS_METADATA_KEY } from "../../memory/conflict-dismissal.ts";
import { updateSharedMemory } from "../../memory/shared-memory-mutations.ts";
import { getStageResult } from "../../memory/cleanup-deep-pass/stage-results-ledger.ts";
import { pairKeyOf, parsePairKey, PAIR_BLOCKING_PROPOSAL_STATUSES } from "../../memory/cleanup-deep-pass/conflict-merge-candidate-query.ts";
import { buildConflictResolveInstruction, CONFLICT_RESOLVE_PROMPT_DECISIONS } from "../../memory/cleanup-deep-pass/conflict-merge-prompt.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { getSettingsAt } from "../../test-utils/settings-files.ts";
import type { MemoryApiDeps } from "../types.ts";
import { listExternalCandidates } from "./candidates.ts";
import { CleanupExternalDisabledError, REASON_MAX_CHARS } from "./external-common.ts";
import { CONFLICT_AI_DECISIONS, CONFLICT_RESOLVE_KIND, pairKeyFor } from "./conflict-merge-payload.ts";
import { reportExternalNoFinding, submitExternalProposal } from "./proposals.ts";
import { flaggedPair, revisionOf, snapshotTables } from "../cleanup-apply/test-utils/conflict-merge-fixtures.ts";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
let repo: CleanupProposalsRepository;
let settings: MemorySettings;
let deps: MemoryApiDeps;

beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
  repo = new CleanupProposalsRepository(db);
  settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  deps = { cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings };
});
afterEach(() => db.close());

const list = (limit = 10) => listExternalCandidates(deps, "conflictResolve", limit);

/** 두 기억 사이 "충돌 아님" 기록을 지금 본문 해시로 남긴다(엣지는 그대로 둔다 — 거르기가 기록만으로 빼는지 본다). */
async function recordDismissal(selfId: number, otherId: number): Promise<void> {
  const self = (await store.getNode(selfId))!;
  const other = (await store.getNode(otherId))!;
  const metadata = { ...self.metadata, [CONFLICT_DISMISSALS_METADATA_KEY]: [{
    otherId, selfClaimHash: claimHash(self.content), otherClaimHash: claimHash(other.content),
    dismissedAt: "2026-12-01T00:00:00.000Z", actor: "fixture-owner",
  }] };
  db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(JSON.stringify(metadata), selfId);
}

async function candidateFor(pair: { older: number; newer: number }) {
  const listed = await list();
  const key = pairKeyOf(pair.older, pair.newer);
  const found = listed.candidates.find((c) => c.targetKey === key);
  if (!found) throw new Error(`후보 ${key} 가 목록에 없음: ${JSON.stringify(listed.candidates.map((c) => c.targetKey))}`);
  return found;
}

function submit(candidate: { targetKey: string; inputFingerprint: string; stageVersion: number }, payload: unknown) {
  return submitExternalProposal(deps, { kind: CONFLICT_RESOLVE_KIND, payload, candidate: { stage: "conflictResolve", ...candidate } });
}

describe("이름과 지시문(설계 5.6·5.8)", () => {
  test("pairKeyOf 는 F1c 의 pairKeyFor 와 같은 규칙이고 parsePairKey 가 되돌린다", () => {
    for (const [a, b] of [[3, 17], [17, 3], [100, 99]] as const) expect(pairKeyOf(a, b)).toBe(pairKeyFor(a, b));
    expect(parsePairKey("3:17")).toEqual([3, 17]);
    for (const bad of ["17:3", "3:3", "a:1", "03:5", "1:2:3"]) expect(parsePairKey(bad)).toBeNull();
  });

  test("지시문의 결정 값은 제출 검사의 결정 값과 같고, 여러 문장 기록 줄이 들어 있다", () => {
    expect([...CONFLICT_RESOLVE_PROMPT_DECISIONS]).toEqual([...CONFLICT_AI_DECISIONS]);
    const single = buildConflictResolveInstruction("single");
    const batch = buildConflictResolveInstruction("batch");
    expect(single).toContain("여러 문장으로 된 기록은 일부 문장만 어긋날 수 있다 — 그러면 keep_both");
    expect(single).toContain("빈 객체 {}");
    expect(batch).toContain('"pairKey"');
    expect(single).not.toContain('"pairKey"');
  });

  test("막는 제안 상태는 pending·applied·rejected 셋이다(판정 R67 M4)", () => {
    expect([...PAIR_BLOCKING_PROPOSAL_STATUSES]).toEqual(["pending", "applied", "rejected"]);
  });
});

describe("충돌 정리 후보(설계 5.3, 5.9-1)", () => {
  test("열린 충돌 3쌍 가운데 AI 프로젝트 기록 쌍과 충돌 아님 쌍을 빼고 1개, limit 1 로도 그 1개가 나온다", async () => {
    const kept = await flaggedPair(store, "호수");
    const aiPair = await flaggedPair(store, "숲길", "가상프로젝트");
    db.query("UPDATE knowledge_nodes SET platform = ? WHERE id = ?").run(AI_AUTHORED_PLATFORM, aiPair.newer);
    const dismissed = await flaggedPair(store, "강변");
    await recordDismissal(dismissed.older, dismissed.newer);

    const all = await list(10);
    expect(all.candidates.map((c) => c.targetKey)).toEqual([pairKeyOf(kept.older, kept.newer)]);
    // 나중에 만든 두 쌍이 목록 앞쪽이다(발견 시각 내림차순) — 자르기 전에 걸러야 limit 1 에서도 남는 쌍이 나온다.
    const one = await list(1);
    expect(one.candidates.map((c) => c.targetKey)).toEqual([pairKeyOf(kept.older, kept.newer)]);
    expect(one.shared).toEqual({ instruction: buildConflictResolveInstruction("single") });
    const content = one.candidates[0]!.content as { left: { id: number; revision: number }; right: { id: number }; similarity: number };
    expect(content.left.id).toBe(Math.min(kept.older, kept.newer));
    expect(content.right.id).toBe(Math.max(kept.older, kept.newer));
    expect(content.left.revision).toBe(revisionOf(db, content.left.id));
    expect(content.similarity).toBe(0.7);
  });

  test("다른 프로젝트 쌍은 후보가 아니다", async () => {
    const older = await store.addNode({ content: "가상 등대는 밤 열 시에 불을 끈다", project_id: "가상알파" });
    const newer = await store.addNode({ content: "가상 등대는 밤새 불을 켠다", project_id: "가상베타" });
    await store.addEdge({ sourceId: newer, targetId: older, relation: "contradicts", provenance: "system", sourceNodeId: newer, weight: 0.7 });
    expect((await list()).count).toBe(0);
  });

  test("같은 쌍의 제안이 pending·applied·rejected 면 빼고(숨은 pending 포함), needs_revision·undone 은 원장 지문에 맡긴다", async () => {
    const pair = await flaggedPair(store, "다리");
    const key = pairKeyOf(pair.older, pair.newer);
    const [leftId, rightId] = parsePairKey(key)!;
    const proposal = (status: string) => {
      const id = repo.insert(CONFLICT_RESOLVE_KIND, { pairKey: key, leftId, rightId, decision: "keep_both", reason: "지어낸 이유", fingerprintGuard: { leftRevision: 0, rightRevision: 0 } });
      if (status !== "pending") repo.updateStatus(id, status as never);
      return id;
    };
    for (const status of PAIR_BLOCKING_PROPOSAL_STATUSES) {
      const id = proposal(status);
      expect(`${status}: ${(await list()).count}`).toBe(`${status}: 0`);
      db.query("DELETE FROM cleanup_proposals WHERE id = ?").run(id);
    }
    // 숨은 pending — 한쪽이 정리 대상에서 빠져 목록에 안 보이는 제안도 막는다(설계 8.7). 다시 정리 대상이 되면 여전히 막힌다.
    proposal("pending");
    db.query("UPDATE knowledge_nodes SET platform = ?, project_id = '가상' WHERE id IN (?, ?)").run(AI_AUTHORED_PLATFORM, pair.older, pair.newer);
    expect((await list()).count).toBe(0);
    db.query("UPDATE knowledge_nodes SET platform = NULL, project_id = NULL WHERE id IN (?, ?)").run(pair.older, pair.newer);
    expect((await list()).count).toBe(0);
    db.query("DELETE FROM cleanup_proposals").run();
    for (const status of ["needs_revision", "undone"]) {
      const id = proposal(status);
      expect(`${status}: ${(await list()).count}`).toBe(`${status}: 1`);
      db.query("DELETE FROM cleanup_proposals WHERE id = ?").run(id);
    }
  });

  test("쌍 열쇠는 작은 id 먼저, 지문은 두 쪽 본문·revision·주장 해시로 바뀐다", async () => {
    const pair = await flaggedPair(store, "시장");
    const before = await candidateFor(pair);
    const updated = await updateSharedMemory(store, {
      nodeId: pair.newer, expectedRevision: revisionOf(db, pair.newer), requestId: "fixture-edit-1", actor: "fixture-owner",
      content: "가상 시장 공원은 화요일에도 오후까지 문을 연다",
    });
    expect(updated.revision).toBeGreaterThan(0);
    const after = await candidateFor(pair);
    expect(after.targetKey).toBe(before.targetKey);
    expect(after.inputFingerprint).not.toBe(before.inputFingerprint);
  });
});

describe("제출 검사(설계 5.5, 5.9-3)", () => {
  test("정상 제출 — 서버가 쌍 열쇠·id·revision 을 채운 제안 1행과 원장 completed 1행이 함께 생긴다", async () => {
    const pair = await flaggedPair(store, "광장");
    const candidate = await candidateFor(pair);
    const res = await submit(candidate, { decision: "right_newer", reason: "오른쪽 본문이 더 나중 일정을 말한다" });
    expect(res.ok).toBe(true);
    const rows = db.query("SELECT kind, status, payload_json FROM cleanup_proposals").all() as Array<{ kind: string; status: string; payload_json: string }>;
    expect(rows.length).toBe(1);
    const [leftId, rightId] = parsePairKey(candidate.targetKey)!;
    expect(JSON.parse(rows[0]!.payload_json)).toEqual({
      decision: "right_newer", reason: "오른쪽 본문이 더 나중 일정을 말한다", pairKey: candidate.targetKey, leftId, rightId,
      fingerprintGuard: { leftRevision: revisionOf(db, leftId), rightRevision: revisionOf(db, rightId) },
    });
    expect(getStageResult(db, "conflict_resolve", candidate.targetKey)).toMatchObject({ status: "completed", inputFingerprint: candidate.inputFingerprint });
    expect((await list()).count).toBe(0);
  });

  test("트랜잭션 — 원장 기록이 실패하면 제안 행도 남지 않는다", async () => {
    const pair = await flaggedPair(store, "골목");
    const candidate = await candidateFor(pair);
    db.run("CREATE TRIGGER fixture_fail_ledger BEFORE INSERT ON cleanup_stage_results BEGIN SELECT RAISE(ABORT, 'fixture ledger failure'); END");
    await expect(submit(candidate, { decision: "keep_both", reason: "둘 다 참" })).rejects.toThrow(/fixture ledger failure/);
    expect((db.query("SELECT COUNT(*) AS n FROM cleanup_proposals").get() as { n: number }).n).toBe(0);
  });

  test("검사 실패 각각 — 쌍과 다른 id·쌍 열쇠는 400, 결정 값·이유 길이는 400, 지금과 다른 revision 은 409", async () => {
    const pair = await flaggedPair(store, "언덕");
    const candidate = await candidateFor(pair);
    const [leftId, rightId] = parsePairKey(candidate.targetKey)!;
    const cases: Array<[string, unknown, number]> = [
      ["다른 leftId", { decision: "keep_both", reason: "이유", leftId: rightId }, 400],
      ["다른 rightId", { decision: "keep_both", reason: "이유", rightId: 999_999 }, 400],
      ["다른 pairKey", { decision: "keep_both", reason: "이유", pairKey: "1:999999" }, 400],
      ["모르는 결정", { decision: "retract_left", reason: "이유" }, 400],
      ["빈 이유", { decision: "keep_both", reason: " " }, 400],
      ["긴 이유", { decision: "keep_both", reason: "가".repeat(REASON_MAX_CHARS + 1) }, 400],
      ["옛 revision", { decision: "keep_both", reason: "이유", fingerprintGuard: { leftRevision: revisionOf(db, leftId) + 1, rightRevision: revisionOf(db, rightId) } }, 409],
    ];
    for (const [label, payload, status] of cases) {
      const res = await submit(candidate, payload);
      expect(`${label}: ${res.ok ? 200 : res.httpStatus}`).toBe(`${label}: ${status}`);
    }
    expect((db.query("SELECT COUNT(*) AS n FROM cleanup_proposals").get() as { n: number }).n).toBe(0);
  });

  test("후보를 받은 뒤 한쪽이 고쳐지면 409(STALE), 프로젝트가 갈라지면 409", async () => {
    const pair = await flaggedPair(store, "부두");
    const candidate = await candidateFor(pair);
    await updateSharedMemory(store, {
      nodeId: pair.older, expectedRevision: revisionOf(db, pair.older), requestId: "fixture-edit-2", actor: "fixture-owner",
      content: "가상 부두 공원은 화요일 오전에만 문을 닫는다",
    });
    const stale = await submit(candidate, { decision: "keep_both", reason: "이유" });
    expect(stale).toMatchObject({ ok: false, httpStatus: 409 });

    const other = await flaggedPair(store, "등산로");
    const otherCandidate = await candidateFor(other);
    db.query("UPDATE knowledge_nodes SET project_id = '가상감마' WHERE id = ?").run(other.newer);
    const split = await submit(otherCandidate, { decision: "keep_both", reason: "이유" });
    expect(split).toMatchObject({ ok: false, httpStatus: 409 });
    expect(split.ok ? "" : split.message).toContain("프로젝트가 달라");
  });
});

describe("무산출과 되돌린 쌍(설계 5.5, 5.9-4)", () => {
  test("no-finding 은 completed_noop 로 남고 그 쌍은 후보에서 빠진다", async () => {
    const pair = await flaggedPair(store, "정원");
    const candidate = await candidateFor(pair);
    const res = await reportExternalNoFinding(deps, { stage: "conflictResolve", ...candidate });
    expect(res).toEqual({ ok: true });
    expect(getStageResult(db, "conflict_resolve", candidate.targetKey)).toMatchObject({ status: "completed_noop" });
    expect((await list()).count).toBe(0);
  });

  test("undone 쌍은 내용이 같으면 후보가 아니고, 한쪽 내용이 바뀌면 다시 후보가 된다", async () => {
    const pair = await flaggedPair(store, "운동장");
    const candidate = await candidateFor(pair);
    const res = await submit(candidate, { decision: "not_conflict", reason: "다른 요일 이야기" });
    if (!res.ok || res.proposalId === null) throw new Error(`제출 실패: ${JSON.stringify(res)}`);
    repo.updateStatus(res.proposalId, "undone");
    expect((await list()).count).toBe(0);
    await updateSharedMemory(store, {
      nodeId: pair.newer, expectedRevision: revisionOf(db, pair.newer), requestId: "fixture-edit-3", actor: "fixture-owner",
      content: "가상 운동장 공원은 화요일 저녁에도 문을 연다",
    });
    expect((await list()).candidates.map((c) => c.targetKey)).toEqual([candidate.targetKey]);
  });
});

describe("설정 칸(설계 5.2)", () => {
  test("기본값은 두 단계 모두 {enabled: true, batchSize: 10}", () => {
    expect(MEMORY_DEFAULTS.cleanupDeepPass.conflictResolve).toEqual({ enabled: true, batchSize: 10 });
    expect(MEMORY_DEFAULTS.cleanupDeepPass.duplicateMerge).toEqual({ enabled: true, batchSize: 10 });
  });

  test("두 칸이 없는 옛 설정 파일도 기본 병합으로 enabled:true 가 된다", () => {
    const dir = mkdtempSync(join(tmpdir(), "bara-conflict-merge-settings-"));
    try {
      const path = join(dir, "settings.json");
      const old = structuredClone(MEMORY_DEFAULTS) as unknown as { cleanupDeepPass: Record<string, unknown> };
      delete old.cleanupDeepPass.conflictResolve;
      delete old.cleanupDeepPass.duplicateMerge;
      writeFileSync(path, JSON.stringify(old));
      const read = getSettingsAt(path);
      expect(read.cleanupDeepPass.conflictResolve).toEqual({ enabled: true, batchSize: 10 });
      expect(read.cleanupDeepPass.duplicateMerge).toEqual({ enabled: true, batchSize: 10 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("켜져 있어도 후보 조회는 기억을 바꾸지 않는다", async () => {
    await flaggedPair(store, "체육관");
    const before = snapshotTables(db);
    expect((await list()).count).toBe(1);
    expect(snapshotTables(db)).toEqual(before);
  });

  test("꺼져 있으면 후보 조회가 설정 키를 말하는 DisabledError", async () => {
    settings.cleanupDeepPass.conflictResolve.enabled = false;
    await expect(list()).rejects.toThrow(CleanupExternalDisabledError);
    await expect(list()).rejects.toThrow(/cleanupDeepPass\.conflictResolve\.enabled=false/);
  });
});
