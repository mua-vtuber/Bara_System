/**
 * duplicate-merge-candidates.int.test.ts — 중복 합치기 후보·훑기 이어가기·겹침 막기·제출 검사(2026-12-08 단계 F 설계 5.4·5.5,
 * 5.9-2·3·5·6·6a·8).
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 저장소·제출·승인 함수. 유사도를 정확히 맞춰야 하는 행은 임베딩을 데이터로
 * 넣는다(모델 계산 없음 — node-repo-active-chunks.test.ts 와 같은 방식). 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../test-utils/cleanup-schedule.ts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { EMBEDDING_CONFLICT_THRESHOLDS, EMBEDDING_DIMENSIONS } from "../../embedding/factory.ts";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { CleanupProposalsRepository } from "../../db/store-internal/cleanup-proposals-repository.ts";
import { HybridRetriever } from "../../memory/retriever.ts";
import { ContextAssembler } from "../../memory/context-assembler.ts";
import { resolveConflictBand } from "../../memory/conflict-band.ts";
import { projectGroupForWriteSync } from "../../memory/project-scope-resolver.ts";
import { updateSharedMemory } from "../../memory/shared-memory-mutations.ts";
import { getStageResult } from "../../memory/cleanup-deep-pass/stage-results-ledger.ts";
import { CLEANUP_STAGE_LLM_LIMITS } from "../../memory/cleanup-deep-pass/stage-constants.ts";
import {
  DUPLICATE_MERGE_NEIGHBORS, findDuplicateMergeCandidates, pairKeyOf, parsePairKey,
} from "../../memory/cleanup-deep-pass/conflict-merge-candidate-query.ts";
import { buildDuplicateMergeInstruction } from "../../memory/cleanup-deep-pass/conflict-merge-prompt.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import type { MemorySettings } from "../../settings/memory-settings.ts";
import type { SourceType } from "../../memory/types.ts";
import type { MemoryApiDeps } from "../types.ts";
import { checkDuplicateBeforeStore } from "../write-guard/duplicate-check.ts";
import { approveConflictMergeProposal } from "../cleanup-apply/conflict-merge-apply.ts";
import { listExternalCandidates } from "./candidates.ts";
import { CleanupExternalDisabledError } from "./external-common.ts";
import { MEMORY_MERGE_KIND } from "./conflict-merge-payload.ts";
import { reportExternalNoFinding, submitExternalProposal } from "./proposals.ts";
import { revisionOf, settleConflictScan, snapshotTables } from "../cleanup-apply/test-utils/conflict-merge-fixtures.ts";

const DIM = EMBEDDING_DIMENSIONS["bge-m3"];
const MODEL_THRESHOLDS = EMBEDDING_CONFLICT_THRESHOLDS["bge-m3"];

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
let repo: CleanupProposalsRepository;
let settings: MemorySettings;
let deps: MemoryApiDeps;
let axis = 0;
let serial = 0;

beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: DIM });
  store = new SqliteMemoryStore(db, embedder);
  repo = new CleanupProposalsRepository(db);
  settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
  deps = {
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(), getSettings: () => settings,
    conflictBand: resolveConflictBand(settings.search, MODEL_THRESHOLDS),
  };
  axis = 0;
});
afterEach(() => db.close());

const mergeSim = () => deps.conflictBand!.mergeSim;
const stageVersion = CLEANUP_STAGE_LLM_LIMITS.memory_merge.stageVersion;

function scan(limit = 10) {
  return findDuplicateMergeCandidates({
    store, stageVersion, limit, mergeSim: mergeSim(), proposalKind: MEMORY_MERGE_KIND,
    aiRecordsDecompose: settings.extractor.aiRecords.decompose,
  });
}
const list = (limit = 10) => listExternalCandidates(deps, "duplicateMerge", limit);

/** 쌍마다 겹치지 않는 축 두 개를 쓴다 — 다른 쌍과 유사도 0. first 는 축 i, second 는 cos 만큼 기운 벡터. */
function pairVectors(cos: number): [Float32Array, Float32Array] {
  const i = axis++;
  const j = axis++;
  const a = new Float32Array(DIM);
  const b = new Float32Array(DIM);
  a[i] = 1;
  b[i] = cos;
  b[j] = Math.sqrt(1 - cos * cos);
  return [a, b];
}
function loneVector(): Float32Array {
  const v = new Float32Array(DIM);
  v[axis++] = 1;
  return v;
}

/** 판정 끝난 원본(충돌 검사 표시까지). */
async function origin(embedding: Float32Array, extra: { project_id?: string; sourceType?: SourceType } = {}): Promise<number> {
  serial += 1;
  const id = await store.addNode({ content: `가상 기록 ${serial}번: 지어낸 동네 빵집은 아침 일곱 시에 연다`, embedding, ...extra });
  settleConflictScan(db, id);
  return id;
}
async function vectorPair(cos: number, extra: { project_id?: string } = {}): Promise<[number, number]> {
  const [va, vb] = pairVectors(cos);
  return [await origin(va, extra), await origin(vb, extra)];
}

describe("중복 합치기 후보(설계 5.4, 5.9-2)", () => {
  test("bge-m3 로 저장한 거의 같은 원본 두 개 → 1쌍, 다른 프로젝트 → 아님, 파생물끼리 → 아님", async () => {
    const texts = ["가상 도시 바람시의 시립 도서관은 매주 월요일에 쉰다.", "가상 도시 바람시 시립 도서관은 매주 월요일마다 쉰다."];
    const a = await store.addNode({ content: texts[0]! });
    const b = await store.addNode({ content: texts[1]! });
    const c = await store.addNode({ content: texts[0]!, project_id: "가상알파" });
    const d = await store.addNode({ content: texts[1]!, project_id: "가상베타" });
    const e = await store.addNode({ content: `${texts[0]} 가상 추출 문장`, sourceType: "llm_extract" });
    const f = await store.addNode({ content: `${texts[1]} 가상 추출 문장`, sourceType: "llm_extract" });
    for (const id of [a, b, c, d, e, f]) settleConflictScan(db, id);
    const { candidates } = await scan();
    expect(candidates.map((x) => x.pairKey)).toEqual([pairKeyOf(a, b)]);
    expect(candidates[0]!.similarity).toBeGreaterThanOrEqual(mergeSim());
  });

  test("옛 글자값과 prj_ 번호로 적힌 같은 프로젝트 원본 → 1쌍", async () => {
    const project = await store.findOrCreateProject({ name: "가상감마" });
    const [va, vb] = pairVectors(0.95);
    const legacy = await origin(va, { project_id: "가상감마" });
    const modern = await origin(vb, { project_id: project.projectId });
    expect(projectGroupForWriteSync(store, { kind: "value", value: project.projectId }).projectIds).toContain("가상감마");
    const { candidates } = await scan();
    expect(candidates.map((x) => x.pairKey)).toEqual([pairKeyOf(legacy, modern)]);
  });

  test("이웃 수는 DUPLICATE_MERGE_NEIGHBORS(5) — 정렬은 원본 id 순, 한 회차에 같은 쌍은 한 번", async () => {
    expect(DUPLICATE_MERGE_NEIGHBORS).toBe(5);
    const [a1, b1] = await vectorPair(0.95);
    const [a2, b2] = await vectorPair(0.95);
    const { candidates } = await scan();
    expect(candidates.map((x) => x.pairKey)).toEqual([pairKeyOf(a1, b1), pairKeyOf(a2, b2)]);
    expect((await scan(1)).candidates.length).toBe(1);
  });

  test("외부 후보 모양 — content 와 shared.instruction", async () => {
    const [a, b] = await vectorPair(0.95);
    const listed = await list();
    expect(listed.shared).toEqual({ instruction: buildDuplicateMergeInstruction("single") });
    expect(buildDuplicateMergeInstruction("single")).toContain("같은 대상의 값이 서로 다르면(옛 값과 새 값) 같은 내용이 아니다");
    const content = listed.candidates[0]!.content as { pairKey: string; left: { id: number }; right: { id: number }; similarity: number };
    expect(content.pairKey).toBe(pairKeyOf(a, b));
    expect([content.left.id, content.right.id]).toEqual([Math.min(a, b), Math.max(a, b)]);
    expect(content.similarity).toBeCloseTo(0.95, 5);
  });
});

describe("유사도 하한은 conflictBand.mergeSim(설계 5.4, 5.9-6)", () => {
  test("conflictSameMax=0.9 이면 0.87 쌍은 후보 아님, 0.92 쌍은 후보", async () => {
    settings.search.conflictSameMax = 0.9;
    deps.conflictBand = resolveConflictBand(settings.search, MODEL_THRESHOLDS);
    expect(mergeSim()).toBe(0.9);
    await vectorPair(0.87);
    const [a, b] = await vectorPair(0.92);
    expect((await scan()).candidates.map((x) => x.pairKey)).toEqual([pairKeyOf(a, b)]);
  });

  test("conflictBand 배선이 없으면 후보 조회가 그 이름을 말하는 DisabledError", async () => {
    delete deps.conflictBand;
    await expect(list()).rejects.toThrow(/conflictBand 미주입/);
  });

  test("꺼져 있으면 DisabledError, 켜져 있어도 후보 조회는 기억을 바꾸지 않는다(원장 훑기 표시만 쓴다)", async () => {
    await vectorPair(0.95);
    await origin(loneVector());
    const before = snapshotTables(db);
    expect((await list()).count).toBe(1);
    expect(snapshotTables(db)).toEqual(before);
    settings.cleanupDeepPass.duplicateMerge.enabled = false;
    await expect(list()).rejects.toThrow(CleanupExternalDisabledError);
    await expect(list()).rejects.toThrow(/cleanupDeepPass\.duplicateMerge\.enabled=false/);
  });
});

describe("청크 있는 원본은 뺀다(설계 5.4 R-M3, 5.9-8)", () => {
  async function chunkOf(originId: number): Promise<void> {
    serial += 1;
    const chunk = await store.addNode({ content: `가상 청크 ${serial}`, sourceType: "document_chunk", embedding: loneVector() });
    await store.addEdge({ sourceId: chunk, targetId: originId, relation: "parent_of", provenance: "system", sourceNodeId: chunk, weight: 1 });
  }

  test("청크 있는 긴 원본 쌍 → 후보 0(청크 원본 수를 센다), 청크 없는 거의 같은 쌍 → 1", async () => {
    const [longA, longB] = await vectorPair(0.97);
    await chunkOf(longA);
    await chunkOf(longB);
    const [plainA, plainB] = await vectorPair(0.97);
    const result = await scan();
    expect(result.candidates.map((x) => x.pairKey)).toEqual([pairKeyOf(plainA, plainB)]);
    expect(result.stats.chunkedOrigins).toBe(2);
  });

  test("한쪽에만 청크가 있어도 그 쌍은 후보가 아니다", async () => {
    const [a, b] = await vectorPair(0.97);
    await chunkOf(b);
    expect((await scan()).candidates.length).toBe(0);
    expect(a).toBeGreaterThan(0);
  });
});

describe("겹침 막기(설계 5.4 R80, 5.9-6a)", () => {
  test("추출 문장 사이에 열린 contradicts 가 있으면 후보 아님", async () => {
    const [a, b] = await vectorPair(0.95);
    const childA = await store.addNode({ content: "가상 추출 문장 갑", sourceType: "llm_extract", embedding: loneVector() });
    const childB = await store.addNode({ content: "가상 추출 문장 을", sourceType: "llm_extract", embedding: loneVector() });
    for (const [child, parent] of [[childA, a], [childB, b]] as const) {
      await store.addEdge({ sourceId: child, targetId: parent, relation: "merged_into", provenance: "system", sourceNodeId: child, weight: 1 });
      settleConflictScan(db, child);
    }
    await store.addEdge({ sourceId: childB, targetId: childA, relation: "contradicts", provenance: "system", sourceNodeId: childB, weight: 0.7 });
    const result = await scan();
    expect(result.candidates.length).toBe(0);
    expect(result.stats.blockedPairs).toBe(1);
    // 막힌 쌍의 원본은 처리 전이라 훑기 표시를 쓰지 않는다 — 다음 회차에 다시 본다.
    expect(getStageResult(db, "memory_merge_scan", String(a))).toBeNull();
  });

  test("판정 대기(충돌 검사 표시 없음) → 이번 회차 아님, 표시를 쓰지 않고 검사가 끝난 뒤 회차에서 후보", async () => {
    const [va, vb] = pairVectors(0.95);
    const a = await origin(va);
    const b = await store.addNode({ content: "가상 기록: 지어낸 동네 빵집은 아침 일곱 시에 문을 연다", embedding: vb });
    const first = await scan();
    expect(first.candidates.length).toBe(0);
    expect(first.stats.blockedPairs).toBe(1);
    expect(getStageResult(db, "memory_merge_scan", String(a))).toBeNull();
    expect(getStageResult(db, "memory_merge_scan", String(b))).toBeNull();
    settleConflictScan(db, b);
    expect((await scan()).candidates.map((x) => x.pairKey)).toEqual([pairKeyOf(a, b)]);
  });

  test("합치기 제안을 만든 뒤 충돌 엣지가 생기면 승인이 409·needs_revision", async () => {
    const [a, b] = await vectorPair(0.95);
    const candidate = (await list()).candidates[0]!;
    const res = await submitExternalProposal(deps, {
      kind: MEMORY_MERGE_KIND, payload: { survivorId: a, reason: "같은 내용" }, candidate: { stage: "duplicateMerge", ...candidate },
    });
    if (!res.ok || res.proposalId === null) throw new Error(`제출 실패: ${JSON.stringify(res)}`);
    await store.addEdge({ sourceId: b, targetId: a, relation: "contradicts", provenance: "system", sourceNodeId: b, weight: 0.7 });
    const approved = await approveConflictMergeProposal(deps, repo, res.proposalId, {}, "fixture-owner");
    expect(approved).toMatchObject({ ok: false, status: 409, body: { status: "needs_revision" } });
    expect(repo.findById(res.proposalId)!.status).toBe("needs_revision");
  });
});

describe("훑기 이어가기(설계 5.4 M6, 5.9-5)", () => {
  test("두 번째 회차 검색 수 = 바뀐 원본 수, 쌍이 처리 안 된 원본은 다시 검색한다", async () => {
    const lone = [await origin(loneVector()), await origin(loneVector()), await origin(loneVector())];
    const [a, b] = await vectorPair(0.95);

    const first = await scan();
    expect(first.stats).toMatchObject({ searchedOrigins: 5, markedOrigins: 3 });
    expect(first.candidates.map((x) => x.pairKey)).toEqual([pairKeyOf(a, b)]);

    // 쌍이 아직 처리 전이라 그 두 원본만 다시 검색한다(이웃 없는 원본 셋은 표시돼 검색하지 않는다).
    const second = await scan();
    expect(second.stats).toMatchObject({ searchedOrigins: 2, markedOrigins: 0 });

    const candidate = (await list()).candidates[0]!;
    expect(await reportExternalNoFinding(deps, { stage: "duplicateMerge", ...candidate })).toEqual({ ok: true });
    const third = await scan();
    expect(third.stats).toMatchObject({ searchedOrigins: 2, markedOrigins: 2 });
    expect(third.candidates.length).toBe(0);
    expect((await scan()).stats.searchedOrigins).toBe(0);

    await updateSharedMemory(store, {
      nodeId: lone[1]!, expectedRevision: revisionOf(db, lone[1]!), requestId: "fixture-scan-edit", actor: "fixture-owner",
      content: "가상 기록: 지어낸 동네 꽃집은 저녁 여덟 시에 닫는다",
    });
    settleConflictScan(db, lone[1]!);
    expect((await scan()).stats.searchedOrigins).toBe(1);
  });

  test("훑기 시간 비율 — 원본 N 개 훑기 ÷ 저장 1건 중복 검사(같은 실행에서 잰다)", async () => {
    const N = 30;
    const subjects = ["빵집", "서점", "꽃집", "약국", "세탁소", "철물점"];
    for (let i = 0; i < N; i++) {
      const id = await store.addNode({ content: `가상 동네 ${subjects[i % subjects.length]} ${i}호점은 ${i % 12 + 1}시에 문을 연다` });
      settleConflictScan(db, id);
    }
    const t0 = performance.now();
    await checkDuplicateBeforeStore(store, "가상 동네 빵집 99호점은 아홉 시에 문을 연다", mergeSim(), null);
    const dupMs = performance.now() - t0;
    const t1 = performance.now();
    const firstRound = await scan(N);
    const firstMs = performance.now() - t1;
    const t2 = performance.now();
    const secondRound = await scan(N);
    const secondMs = performance.now() - t2;
    console.log(`[F1b 훑기 비율] N=${N} 중복검사1건=${dupMs.toFixed(1)}ms 첫회차=${firstMs.toFixed(1)}ms(검색 ${firstRound.stats.searchedOrigins}) 둘째회차=${secondMs.toFixed(1)}ms(검색 ${secondRound.stats.searchedOrigins}) 비율1=${(firstMs / dupMs).toFixed(2)} 비율2=${(secondMs / dupMs).toFixed(2)}`);
    expect(firstRound.stats.searchedOrigins).toBe(N);
    expect(secondRound.stats.searchedOrigins).toBeLessThan(N);
  }, 120_000);
});

describe("제출 검사(설계 5.5, 5.9-3)", () => {
  test("정상 제출 — survivorId 만 주면 서버가 mergedId·revision·similarity 를 채운 제안 1행 + 원장 completed", async () => {
    const [a, b] = await vectorPair(0.95);
    const candidate = (await list()).candidates[0]!;
    const res = await submitExternalProposal(deps, {
      kind: MEMORY_MERGE_KIND, payload: { survivorId: b, reason: "정보가 더 많은 쪽", similarity: 0.1 },
      candidate: { stage: "duplicateMerge", ...candidate },
    });
    expect(res.ok).toBe(true);
    const row = db.query("SELECT payload_json FROM cleanup_proposals").get() as { payload_json: string };
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    expect(payload).toMatchObject({
      pairKey: pairKeyOf(a, b), survivorId: b, mergedId: a, reason: "정보가 더 많은 쪽",
      fingerprintGuard: { survivorRevision: revisionOf(db, b), mergedRevision: revisionOf(db, a) },
    });
    expect(payload.similarity as number).toBeCloseTo(0.95, 5);
    expect(getStageResult(db, "memory_merge", candidate.targetKey)).toMatchObject({ status: "completed" });
    expect((await list()).count).toBe(0);
  });

  test("검사 실패 각각 — 쌍 밖 survivorId·다른 mergedId 는 400, 지금과 다른 revision 은 409", async () => {
    const [a, b] = await vectorPair(0.95);
    const candidate = (await list()).candidates[0]!;
    const [leftId] = parsePairKey(candidate.targetKey)!;
    const cases: Array<[string, unknown, number]> = [
      ["쌍 밖 survivorId", { survivorId: 999_999, reason: "이유" }, 400],
      ["survivorId 없음", { reason: "이유" }, 400],
      ["다른 mergedId", { survivorId: a, mergedId: a, reason: "이유" }, 400],
      ["빈 이유", { survivorId: a, reason: "" }, 400],
      ["옛 revision", { survivorId: a, reason: "이유", fingerprintGuard: { survivorRevision: 7, mergedRevision: 7 } }, 409],
    ];
    for (const [label, payload, status] of cases) {
      const res = await submitExternalProposal(deps, { kind: MEMORY_MERGE_KIND, payload, candidate: { stage: "duplicateMerge", ...candidate } });
      expect(`${label}: ${res.ok ? 200 : res.httpStatus}`).toBe(`${label}: ${status}`);
    }
    expect(leftId).toBe(Math.min(a, b));
    expect((db.query("SELECT COUNT(*) AS n FROM cleanup_proposals").get() as { n: number }).n).toBe(0);
  });

  test("후보를 받은 뒤 충돌 엣지가 생기면 제출이 409 이고 제안이 생기지 않는다", async () => {
    const [a, b] = await vectorPair(0.95);
    const candidate = (await list()).candidates[0]!;
    await store.addEdge({ sourceId: b, targetId: a, relation: "contradicts", provenance: "system", sourceNodeId: b, weight: 0.7 });
    const res = await submitExternalProposal(deps, {
      kind: MEMORY_MERGE_KIND, payload: { survivorId: a, reason: "같은 내용" }, candidate: { stage: "duplicateMerge", ...candidate },
    });
    expect(res).toMatchObject({ ok: false, httpStatus: 409 });
    expect((db.query("SELECT COUNT(*) AS n FROM cleanup_proposals").get() as { n: number }).n).toBe(0);
  });
});
