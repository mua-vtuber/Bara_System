/**
 * conflict-merge-apply.int.test.ts — 충돌 정리·중복 합치기 승인(2026-12-08 단계 F 설계 4.2·4.4·4.6·4.9-1·4·5·6·7, 5.9-6a).
 *
 * 실제 인증 관문(createAuthGate + 실제 토큰 저장소) + 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 라우트 등록 함수.
 * 제안은 정리 회차가 넣는 모양 그대로 저장소에 직접 넣는다. 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { CleanupProposalsRepository } from "../../db/store-internal/cleanup-proposals-repository.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { readConflictDismissals } from "../../memory/conflict-dismissal.ts";
import { supersedeSharedMemory } from "../../memory/shared-memory-mutations.ts";
import { SseTokenStore, type TokenScope } from "../../federation/sse-tokens.ts";
import { TOOL_DESCRIPTIONS } from "../../mcp/descriptions.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import { createAuthGate } from "../auth-gate.ts";
import type { MemoryApiDeps } from "../types.ts";
import { registerCleanupProposalsRoutes } from "../routes/cleanup-proposals.ts";
import { CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND, pairKeyFor } from "../cleanup-external/conflict-merge-payload.ts";
import { approveConflictMergeProposal, ConflictMergeJournalMissingError } from "./conflict-merge-apply.ts";
import {
  flaggedPair, proposeConflict, proposeMerge, revisionOf, settleConflictScan, snapshotTables, statusOf,
} from "./test-utils/conflict-merge-fixtures.ts";

const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
let repo: CleanupProposalsRepository;
let deps: MemoryApiDeps;
let dir: string;
let app: Hono;
let tokens: Record<TokenScope, string>;

beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bara-conflict-merge-"));
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  repo = new CleanupProposalsRepository(db);
  const tokenStore = new SseTokenStore(join(dir, "tokens.json"));
  app = new Hono({ strict: false });
  app.use("*", createAuthGate({
    sseTokens: tokenStore, remoteAddrOf: () => "127.0.0.1", getMcpBodyLimit: () => MEMORY_DEFAULTS.security.maxTextBytes,
  }));
  deps = { cleanupSchedule: TEST_CLEANUP_SCHEDULE, store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings };
  registerCleanupProposalsRoutes(app, deps);
  tokens = {
    "read-only": tokenStore.issueToken("reader-client", undefined, undefined, "read-only"),
    "mcp-standard": tokenStore.issueToken("standard-client", undefined, undefined, "mcp-standard"),
    full: tokenStore.issueToken("owner-client", undefined, undefined, "full"),
  };
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

async function call(method: string, path: string, body?: unknown, scope: TokenScope = "full") {
  const res = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${tokens[scope]}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text.length > 0 ? JSON.parse(text) : null };
}

async function mergeProposalForAtomicity() {
  const survivorId = await store.addNode({ content: "가상 등대 시장은 매주 금요일에 열린다" });
  const mergedId = await store.addNode({ content: "가상 등대 시장은 금요일마다 열린다" });
  settleConflictScan(db, survivorId);
  settleConflictScan(db, mergedId);
  return { survivorId, mergedId, id: proposeMerge(repo, db, survivorId, mergedId) };
}

const contradictsCount = () => (db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts'").get() as { n: number }).n;
const supersedesEdge = (from: number, to: number) =>
  db.query("SELECT 1 FROM knowledge_edges WHERE relation = 'supersedes' AND ((source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?))").get(from, to, to, from) !== null;

describe("결정 6가지(설계 4.9-1)", () => {
  test("not_conflict — 엣지가 풀리고 두 기억에 충돌 아님 기록, 어느 쪽도 대체·철회 안 됨", async () => {
    const pair = await flaggedPair(store, "호수");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict");
    const res = await call("POST", `/cleanup-proposals/${id}/approve`);
    expect(res).toMatchObject({ status: 200, body: { status: "applied", fn: "dismissConflictRecorded" } });
    expect(contradictsCount()).toBe(0);
    for (const nodeId of [pair.newer, pair.older]) expect(statusOf(db, nodeId)).toBe("active");
    const dismissal = readConflictDismissals((await store.getNode(pair.older))!.metadata)[0]!;
    expect(dismissal).toMatchObject({ otherId: pair.newer, actor: "owner-client", reason: "지어낸 판정 이유" });
    const journal = repo.listJournal(id);
    expect(journal.map((j) => [j.itemKey, j.status])).toEqual([["apply", "applied"]]);
    expect(Object.keys(JSON.parse(journal[0]!.detail!) as object)).toEqual(expect.arrayContaining(["fn", "changeSet"]));
  });

  test("keep_both — 충돌 아님과 같은 길, 이유 앞에 keep_both:", async () => {
    const pair = await flaggedPair(store, "언덕");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "keep_both");
    expect((await call("POST", `/cleanup-proposals/${id}/approve`)).status).toBe(200);
    expect(contradictsCount()).toBe(0);
    expect(readConflictDismissals((await store.getNode(pair.newer))!.metadata)[0]!.reason).toBe("keep_both:지어낸 판정 이유");
    for (const nodeId of [pair.newer, pair.older]) expect(statusOf(db, nodeId)).toBe("active");
  });

  test.each([["left_newer", "older"], ["right_newer", "newer"]] as const)("%s — 오래된 쪽이 대체된다", async (decision, loser) => {
    const pair = await flaggedPair(store, `숲${decision}`);
    const id = proposeConflict(repo, db, pair.newer, pair.older, decision);
    const res = await call("POST", `/cleanup-proposals/${id}/approve`);
    expect(res).toMatchObject({ status: 200, body: { status: "applied", fn: "supersedeSharedMemoryRecorded" } });
    const winner = loser === "older" ? pair.newer : pair.older;
    expect(statusOf(db, pair[loser])).toBe("superseded");
    expect(statusOf(db, winner)).toBe("active");
    expect(supersedesEdge(pair.newer, pair.older)).toBe(true);
    expect(db.query("SELECT 1 FROM memory_mutations WHERE request_id = ?").get(`cleanup:${id}`)).not.toBeNull();
  });

  test.each([["retract_left", "newer"], ["retract_right", "older"]] as const)("%s — 사람이 고른 철회는 승인 본문으로만", async (decision, side) => {
    const pair = await flaggedPair(store, `들${decision}`);
    const id = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict");
    const res = await call("POST", `/cleanup-proposals/${id}/approve`, { decision });
    expect(res).toMatchObject({ status: 200, body: { fn: "retractSharedMemoryRecorded" } });
    expect(statusOf(db, pair[side])).toBe("retracted");
    expect(statusOf(db, side === "newer" ? pair.older : pair.newer)).toBe("active");
  });
});

describe("승인 검사·되풀이(설계 4.2·4.6·4.9-4·8)", () => {
  test("거절은 아무것도 바꾸지 않는다", async () => {
    const pair = await flaggedPair(store, "샘");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "left_newer");
    const before = snapshotTables(db);
    expect(await call("POST", `/cleanup-proposals/${id}/reject`)).toMatchObject({ status: 200, body: { rejected: id } });
    expect(snapshotTables(db)).toEqual(before);
    expect(repo.findById(id)!.status).toBe("rejected");
  });

  test("같은 승인 두 번 → 한 번만 적용, 두 번째는 400", async () => {
    const pair = await flaggedPair(store, "바위");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "left_newer");
    expect((await call("POST", `/cleanup-proposals/${id}/approve`)).status).toBe(200);
    expect((await call("POST", `/cleanup-proposals/${id}/approve`)).status).toBe(400);
    expect(db.query("SELECT COUNT(*) AS n FROM memory_mutations WHERE request_id = ?").get(`cleanup:${id}`)).toEqual({ n: 1 });
  });

  test("기록까지 남기고 상태만 못 바꾼 승인은 저널 줄로 재생한다", async () => {
    const pair = await flaggedPair(store, "자갈");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "left_newer");
    await call("POST", `/cleanup-proposals/${id}/approve`);
    db.query("UPDATE cleanup_proposals SET status = 'pending', resolved_at = NULL WHERE id = ?").run(id);
    const before = snapshotTables(db);
    expect(await call("POST", `/cleanup-proposals/${id}/approve`)).toMatchObject({ status: 200, body: { replayed: true, status: "applied" } });
    expect(snapshotTables(db)).toEqual(before);
    expect(repo.findById(id)!.status).toBe("applied");
  });

  test("변경은 됐는데 저널 줄이 없으면 이름 붙은 오류(조용히 성공하지 않음)", async () => {
    const pair = await flaggedPair(store, "모래");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "left_newer");
    await call("POST", `/cleanup-proposals/${id}/approve`);
    db.query("DELETE FROM cleanup_proposal_item_journal WHERE proposal_id = ?").run(id);
    db.query("UPDATE cleanup_proposals SET status = 'pending', resolved_at = NULL WHERE id = ?").run(id);
    await expect(approveConflictMergeProposal(deps, repo, id, undefined, "owner-client")).rejects.toBeInstanceOf(ConflictMergeJournalMissingError);
  });

  // 판정 R111 Jx2-1 — 대체·철회·충돌 아님이 커밋된 뒤 저널·상태 쓰기 전에 멈추면 제안이 영구 500 이 되던 결함.
  // 저널 줄 넣기를 실제 SQLite 트리거로 실패시켜 "기록 쓰기 직전에 멈춤"을 만든다. 변경과 기록이 한 트랜잭션이면
  // 기억은 그대로이고 제안은 pending 으로 남아, 트리거를 걷어 낸 뒤 다시 승인하면 그대로 적용된다.
  test.each([["not_conflict"], ["left_newer"], ["retract_left"]] as const)(
    "%s — 저널 쓰기가 실패하면 기억 변경도 함께 되돌아가고 다시 승인할 수 있다", async (decision) => {
      const pair = await flaggedPair(store, `벼랑${decision}`);
      const id = decision === "retract_left"
        ? proposeConflict(repo, db, pair.newer, pair.older, "not_conflict")
        : proposeConflict(repo, db, pair.newer, pair.older, decision);
      const body = decision === "retract_left" ? { decision } : undefined;
      const before = snapshotTables(db);
      db.run(`CREATE TRIGGER jx2_block_journal BEFORE INSERT ON cleanup_proposal_item_journal
        BEGIN SELECT RAISE(ABORT, 'jx2 journal write blocked'); END`);
      await expect(approveConflictMergeProposal(deps, repo, id, body, "owner-client")).rejects.toThrow("jx2 journal write blocked");
      expect(snapshotTables(db)).toEqual(before);
      expect(db.query("SELECT 1 FROM memory_mutations WHERE request_id = ?").get(`cleanup:${id}`)).toBeNull();
      expect(repo.findById(id)!.status).toBe("pending");
      db.run("DROP TRIGGER jx2_block_journal");
      expect(await approveConflictMergeProposal(deps, repo, id, body, "owner-client")).toMatchObject({ ok: true, body: { status: "applied" } });
      expect(repo.findById(id)!.status).toBe("applied");
      expect(repo.listJournal(id).map((j) => [j.itemKey, j.status])).toEqual([["apply", "applied"]]);
    });

  test("중복 합치기 — 상태 쓰기가 실패하면 대체도 함께 되돌아간다", async () => {
    const { survivorId, mergedId, id } = await mergeProposalForAtomicity();
    const before = snapshotTables(db);
    db.run(`CREATE TRIGGER jx2_block_status BEFORE UPDATE OF status ON cleanup_proposals
      BEGIN SELECT RAISE(ABORT, 'jx2 status write blocked'); END`);
    await expect(approveConflictMergeProposal(deps, repo, id, undefined, "owner-client")).rejects.toThrow("jx2 status write blocked");
    expect(snapshotTables(db)).toEqual(before);
    expect(repo.listJournal(id)).toEqual([]);
    db.run("DROP TRIGGER jx2_block_status");
    expect(await approveConflictMergeProposal(deps, repo, id, undefined, "owner-client")).toMatchObject({ ok: true, body: { status: "applied" } });
    expect(statusOf(db, mergedId)).toBe("superseded");
    expect(statusOf(db, survivorId)).toBe("active");
  });

  test("제안 뒤 revision 이 바뀌면 아무것도 안 바꾸고 needs_revision + 409, 바뀐 번호", async () => {
    const pair = await flaggedPair(store, "개울");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "left_newer");
    db.query("UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory.revision', 5) WHERE id = ?").run(pair.older);
    const before = snapshotTables(db);
    expect(await call("POST", `/cleanup-proposals/${id}/approve`))
      .toMatchObject({ status: 409, body: { status: "needs_revision", changedNodeIds: [pair.older] } });
    expect(snapshotTables(db)).toEqual(before);
    expect(repo.findById(id)!.status).toBe("needs_revision");
  });

  test("충돌 화면에서 먼저 풀린 쌍은 승인 때 needs_revision + 409(판정 R97 4)", async () => {
    const pair = await flaggedPair(store, "연못");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "left_newer");
    db.query("DELETE FROM knowledge_edges WHERE relation = 'contradicts'").run();
    expect(await call("POST", `/cleanup-proposals/${id}/approve`)).toMatchObject({ status: 409, body: { status: "needs_revision" } });
    expect(statusOf(db, pair.older)).toBe("active");
  });

  test("본문·payload 가 어긋나면 400 이고 pending 그대로", async () => {
    const pair = await flaggedPair(store, "벼랑");
    const id = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict");
    expect((await call("POST", `/cleanup-proposals/${id}/approve`, { decision: "delete_both" })).status).toBe(400);
    expect((await call("POST", `/cleanup-proposals/${id}/approve`, { swapSurvivor: true })).status).toBe(400);
    const bad = repo.insert(CONFLICT_RESOLVE_KIND, { pairKey: "1:2", leftId: pair.newer, rightId: pair.older, decision: "retract_left", reason: "x", fingerprintGuard: { leftRevision: 0, rightRevision: 0 } });
    expect((await call("POST", `/cleanup-proposals/${bad}/approve`)).status).toBe(400);
    expect(repo.findById(id)!.status).toBe("pending");
    expect(repo.findById(bad)!.status).toBe("pending");
  });

  test("두 새 종류는 승인 라우트 끝의 approved 줄에 닿지 않는다(설계 4.6)", async () => {
    const pair = await flaggedPair(store, "골짜기");
    const ok = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict");
    await call("POST", `/cleanup-proposals/${ok}/approve`);
    const stale = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict"); // 엣지가 이미 풀림
    await call("POST", `/cleanup-proposals/${stale}/approve`);
    const invalid = repo.insert(MEMORY_MERGE_KIND, { pairKey: "x" });
    await call("POST", `/cleanup-proposals/${invalid}/approve`);
    expect([ok, stale, invalid].map((id) => repo.findById(id)!.status)).toEqual(["applied", "needs_revision", "pending"]);
    expect(db.query("SELECT COUNT(*) AS n FROM cleanup_proposals WHERE status = 'approved'").get()).toEqual({ n: 0 });
  });
});

describe("중복 합치기(설계 4.2·5.9-6a)", () => {
  async function settledPair(label: string, projects: [string | undefined, string | undefined] = [undefined, undefined]) {
    const survivor = await store.addNode({ content: `가상 ${label} 시장은 매주 토요일에 열린다`, ...(projects[0] ? { project_id: projects[0] } : {}) });
    const merged = await store.addNode({ content: `가상 ${label} 시장은 토요일마다 열린다`, ...(projects[1] ? { project_id: projects[1] } : {}) });
    settleConflictScan(db, survivor);
    settleConflictScan(db, merged);
    return { survivor, merged };
  }

  test("승인 → 합칠 쪽이 살릴 쪽으로 대체, 살릴 쪽 바꾸기는 반대", async () => {
    const a = await settledPair("포구");
    const id = proposeMerge(repo, db, a.survivor, a.merged);
    expect(await call("POST", `/cleanup-proposals/${id}/approve`)).toMatchObject({ status: 200, body: { status: "applied" } });
    expect([statusOf(db, a.survivor), statusOf(db, a.merged)]).toEqual(["active", "superseded"]);
    const b = await settledPair("나루");
    const swapped = proposeMerge(repo, db, b.survivor, b.merged);
    expect((await call("POST", `/cleanup-proposals/${swapped}/approve`, { swapSurvivor: true })).status).toBe(200);
    expect([statusOf(db, b.survivor), statusOf(db, b.merged)]).toEqual(["superseded", "active"]);
  });

  test("두 계보 사이에 열린 충돌이 있으면 needs_revision + 409, 아무것도 안 바뀜", async () => {
    const a = await settledPair("부두");
    await store.addEdge({ sourceId: a.merged, targetId: a.survivor, relation: "contradicts", provenance: "system", sourceNodeId: a.merged, weight: 0.7 });
    const id = proposeMerge(repo, db, a.survivor, a.merged);
    const before = snapshotTables(db);
    const res = await call("POST", `/cleanup-proposals/${id}/approve`);
    expect(res).toMatchObject({ status: 409, body: { status: "needs_revision" } });
    expect(res.body.error).toContain("충돌 판정이 있거나 대기 중");
    expect(snapshotTables(db)).toEqual(before);
  });

  test("충돌 판정 대기 중인 기억이 있으면 needs_revision + 409", async () => {
    const survivor = await store.addNode({ content: "가상 항구 시장은 매주 일요일에 열린다" });
    const merged = await store.addNode({ content: "가상 항구 시장은 일요일마다 열린다" });
    settleConflictScan(db, survivor); // merged 는 판정 대기
    const id = proposeMerge(repo, db, survivor, merged);
    const res = await call("POST", `/cleanup-proposals/${id}/approve`);
    expect(res).toMatchObject({ status: 409, body: { status: "needs_revision", changedNodeIds: [merged] } });
    expect(statusOf(db, merged)).toBe("active");
  });
});

describe("같은 프로젝트(설계 4.4, 판정 R60)", () => {
  test("옛 글자값 '알파'와 prj_ 프로젝트 '알파' 쌍은 승인된다", async () => {
    const project = await store.findOrCreateProject({ name: "알파" });
    const survivor = await store.addNode({ content: "가상 알파 회의는 수요일에 한다", project_id: project.projectId });
    const merged = await store.addNode({ content: "가상 알파 회의는 매주 수요일에 한다", project_id: "알파" });
    settleConflictScan(db, survivor);
    settleConflictScan(db, merged);
    const id = proposeMerge(repo, db, survivor, merged);
    expect((await call("POST", `/cleanup-proposals/${id}/approve`)).status).toBe(200);
    expect(statusOf(db, merged)).toBe("superseded");
  });

  test("다른 프로젝트 쌍을 직접 넣은 제안은 승인 409", async () => {
    const alpha = await store.findOrCreateProject({ name: "알파" });
    const beta = await store.findOrCreateProject({ name: "베타" });
    const survivor = await store.addNode({ content: "가상 회의는 목요일에 한다", project_id: alpha.projectId });
    const merged = await store.addNode({ content: "가상 회의는 매주 목요일에 한다", project_id: beta.projectId });
    settleConflictScan(db, survivor);
    settleConflictScan(db, merged);
    const id = proposeMerge(repo, db, survivor, merged);
    expect(await call("POST", `/cleanup-proposals/${id}/approve`)).toMatchObject({ status: 409, body: { status: "needs_revision" } });
    expect(statusOf(db, merged)).toBe("active");
  });

  test("MCP supersede_memory 가 부르는 supersedeSharedMemory 도 옛 글자값–prj_ 같은 프로젝트 쌍을 받는다(허용 범위 넓어짐 고정)", async () => {
    const project = await store.findOrCreateProject({ name: "감마" });
    const old = await store.addNode({ content: "가상 감마 배포는 금요일이다", project_id: "감마" });
    const replacement = await store.addNode({ content: "가상 감마 배포는 월요일로 옮겼다", project_id: project.projectId });
    const result = await supersedeSharedMemory(store, { nodeId: old, replacementId: replacement, expectedRevision: revisionOf(db, old), requestId: "mcp-like", actor: "standard-client" });
    expect(result.replayed).toBe(false);
    expect(statusOf(db, old)).toBe("superseded");
  });
});

describe("자동 적용 길 없음·권한(설계 4.9-6·7)", () => {
  test("외부 제출로는 두 종류가 들어오지 않고(F1b 전 400), 저장소에 넣은 제안도 승인 전에는 기억이 그대로다", async () => {
    const pair = await flaggedPair(store, "섬");
    const before = snapshotTables(db);
    const payload = { pairKey: pairKeyFor(pair.newer, pair.older), leftId: pair.newer, rightId: pair.older, decision: "left_newer", reason: "x", fingerprintGuard: { leftRevision: 0, rightRevision: 0 } };
    const submitted = await call("POST", "/cleanup-proposals", { kind: CONFLICT_RESOLVE_KIND, payload }, "mcp-standard");
    expect(submitted.status).toBe(400);
    proposeConflict(repo, db, pair.newer, pair.older, "left_newer");
    expect(snapshotTables(db)).toEqual(before);
  });

  test("적용 몸통(conflict-merge-apply.ts)을 가져오는 운영 파일은 승인 라우트 모듈 하나뿐이다", async () => {
    const root = join(import.meta.dir, "..", "..");
    const importers: string[] = [];
    for await (const rel of new Bun.Glob("**/*.ts").scan({ cwd: root })) {
      if (rel.includes(".test.") || rel.includes("test-utils")) continue;
      const text = await Bun.file(join(root, rel)).text();
      if (/from\s+["'][^"']*cleanup-apply\/conflict-merge-apply(\.ts)?["']/.test(text)) importers.push(rel.replaceAll("\\", "/"));
    }
    expect(importers).toEqual(["server-internal/routes/cleanup-proposals-conflict-merge.ts"]);
  });

  test("MCP 도구 목록에 승인·되돌리기 도구가 없다", () => {
    const names = Object.keys(TOOL_DESCRIPTIONS);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => /approve|undo|revert|reverse/i.test(n))).toEqual([]);
  });

  test.each(["read-only", "mcp-standard"] as const)("%s 토큰은 승인·되돌리기 경로에서 거부된다", async (scope) => {
    const pair = await flaggedPair(store, `곶${scope}`);
    const id = proposeConflict(repo, db, pair.newer, pair.older, "not_conflict");
    expect((await call("POST", `/cleanup-proposals/${id}/approve`, undefined, scope)).status).toBe(403);
    expect((await call("POST", `/cleanup-proposals/${id}/undo`, undefined, scope)).status).toBe(403);
    expect(repo.findById(id)!.status).toBe("pending");
  });
});
