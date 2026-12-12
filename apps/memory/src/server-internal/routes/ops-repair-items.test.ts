/**
 * 운영 데이터 수리 도구 — 고르는 항목·8번 정밀도·1번 숫자 태그·11번 이어 하기(단계 I 작업 I1, 지시서 시험 7·8·9·12).
 * 실제 SQLite + sqlite-vec + bge-m3, 실제 buildMemoryApi, 실제 백업 회차.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { runPreWriteBackup } from "../pre-write-backup.ts";
import { cleanupTempDir } from "../../db/wal-test-helpers.ts";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { OPS_REPAIR_ACTOR, OPS_REPAIR_EMBED_BATCH, OPS_REPAIR_ERROR_CODES, OpsRepairTargetChangedError } from "../../memory/ops-repair/items.ts";
import { executeOpsRepairItem, previewOpsRepairItem } from "../../memory/ops-repair/run.ts";
import { buildOpsLegacyDb, type OpsLegacyDb } from "../../test-utils/ops-legacy-db.ts";
import {
  dbContentHash, disposeOpsRepairHarnesses, freshOpsRepairApp, getPreview, postItem, previewAndExecute,
} from "../../test-utils/ops-repair-harness.ts";
import { oldRulePlaceDateItem } from "../../memory/ops-repair/item-place-date.ts";
import { chunkProvenance } from "../../memory/origin-chunks.ts";
import { opsRepairContextOf } from "./ops-repair.ts";
import type { MemoryApiDeps } from "../types.ts";

const embedder = new Bgem3Embedder();
let template: OpsLegacyDb;

beforeAll(async () => {
  await embedder.load();
  template = await buildOpsLegacyDb(embedder);
}, 600_000);

afterAll(async () => {
  await disposeOpsRepairHarnesses();
  template.db.close();
  cleanupTempDir(template.dir);
});

const OUTSIDE_ID = 999_999;

test("고르는 항목 7·9·14: 미리보기 밖 번호를 섞으면 400 과 그 번호, 고른 번호만 바뀐다. 9 는 옛 세대 청크를 건너뜀에 싣는다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const { ids } = h.legacy;
  await previewAndExecute(h.app, "invalid_metadata");

  // 판정 R111 Jx2-3 — 원본에 살아 있는 청크가 있는 휴지통 청크(다시 만들기로 바뀐 옛 세대)는 대상이 아니라 건너뜀이다.
  const chunks = await getPreview(h.app, "trashed_chunk_restore");
  expect(chunks.targets.map((t) => t.id)).toEqual(ids.trashedChunks);
  const chunkSkips = chunks.skipped as Array<{ id: number; reason: string }>;
  expect(chunkSkips.map((s) => s.id)).toEqual(ids.oldGenerationChunks);
  expect(chunkSkips[0]!.reason).toContain("살아 있는 청크");
  const oldGeneration = await postItem(h.app, "trashed_chunk_restore", {
    execute: true, fingerprint: chunks.fingerprint, ids: [ids.oldGenerationChunks[0]!],
  });
  expect({ status: oldGeneration.status, code: oldGeneration.body.code }).toEqual({ status: 400, code: OPS_REPAIR_ERROR_CODES.IDS_OUT_OF_PREVIEW });

  for (const [item, outside] of [["old_rule_place_date", OUTSIDE_ID], ["trashed_chunk_restore", OUTSIDE_ID], ["empty_projects", "없는프로젝트"]] as const) {
    const preview = await getPreview(h.app, item);
    const res = await postItem(h.app, item, { execute: true, fingerprint: preview.fingerprint, ids: [preview.targets[0]!.id, outside] });
    expect({ item, status: res.status, code: res.body.code, ids: res.body.ids }).toEqual({ item, status: 400, code: OPS_REPAIR_ERROR_CODES.IDS_OUT_OF_PREVIEW, ids: [outside] });
    const missing = await postItem(h.app, item, { execute: true, fingerprint: preview.fingerprint });
    expect(missing.body.code).toBe(OPS_REPAIR_ERROR_CODES.IDS_REQUIRED);
  }

  // 7: 장소 하나만 고른다 — 다른 장소·날짜는 그대로다.
  const [pickedPlace, otherPlace] = ids.placeBad;
  const placeRes = await previewAndExecute(h.app, "old_rule_place_date", [pickedPlace!]);
  expect(placeRes.status).toBe(200);
  expect(placeRes.body.changed).toEqual([pickedPlace]);
  const remaining = (await getPreview(h.app, "old_rule_place_date")).targets.map((t) => t.id).sort((a, b) => Number(a) - Number(b));
  expect(remaining).toEqual([otherPlace!, ...ids.dateNodes].sort((a, b) => a - b));
  expect(ids.placeGood.every((id) => !remaining.includes(id))).toBe(true);

  // 9: 되살릴 청크 하나만 되살린다.
  const pickedChunk = ids.trashedChunks[0]!;
  const chunkRes = await previewAndExecute(h.app, "trashed_chunk_restore", [pickedChunk]);
  expect(chunkRes.status).toBe(200);
  expect(h.legacy.db.query("SELECT COUNT(*) AS n FROM knowledge_nodes WHERE id = ?").get(pickedChunk)).toEqual({ n: 1 });
  // 판정 R112 Jx4-2 — 같은 원본의 남은 휴지통 청크는 '살아 있는 청크가 있다'는 것만으로 옛 세대로 빼지 않는다. 이 합성
  // 자료의 청크 글은 원본 본문의 조각이 아니라 가를 근거가 없으므로, 대상에 남기고 경고를 붙인다(글로 가르는 경우는 아래 시험).
  const afterChunks = await getPreview(h.app, "trashed_chunk_restore");
  expect(afterChunks.targets.map((t) => t.id)).toEqual(ids.trashedChunks.slice(1));
  expect((afterChunks.targets[0] as { warning?: string }).warning).toContain("가를 근거가 없다");
  expect((afterChunks.skipped as Array<{ id: number }>).map((s) => s.id)).toEqual(ids.oldGenerationChunks);
  const lineage = h.legacy.db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE source_id = ? AND relation = 'parent_of'").get(pickedChunk) as { n: number };
  expect(lineage.n).toBe(1);

  // 14: 빈 프로젝트를 고르면 그 프로젝트만 지운다.
  const emptyRes = await previewAndExecute(h.app, "empty_projects", [ids.emptyProjects[0]!]);
  expect(emptyRes.status).toBe(200);
  expect(h.legacy.db.query("SELECT COUNT(*) AS n FROM entities WHERE entity_id = ?").get(ids.emptyProjects[0]!)).toEqual({ n: 0 });
  expect((h.legacy.db.query("SELECT COUNT(*) AS n FROM entities WHERE type_name = 'project'").get() as { n: number }).n).toBe(2);
}, 300_000);

test("9번: 같은 원본의 휴지통 청크를 한 번에 모두 되살리고, 되살린 뒤 계보 잇기가 실패하면 changed 에 넣고 '계보 미연결' 사유를 싣는다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const { ids, db } = h.legacy;
  await previewAndExecute(h.app, "invalid_metadata");
  const [first, blocked] = ids.trashedChunks;
  // 실제 DB 조건으로 둘째 청크의 계보 엣지 쓰기만 막는다(되살리기 자체는 된다).
  db.run(`CREATE TRIGGER ops_repair_test_block_chunk_edge BEFORE INSERT ON knowledge_edges
            WHEN NEW.source_id = ${blocked} BEGIN SELECT RAISE(ABORT, '시험: 청크 계보 엣지 쓰기를 막았다'); END`);
  const res = await previewAndExecute(h.app, "trashed_chunk_restore", [first!, blocked!]);
  expect({ status: res.status, error: res.status === 200 ? null : res.body }).toEqual({ status: 200, error: null });
  // 같은 원본의 청크: 첫 청크를 되살린 뒤에도 둘째가 '살아 있는 청크가 있다'로 건너뛰어지지 않는다.
  expect(res.body.changed).toEqual([first, blocked]);
  expect(res.body.skipped).toEqual([]);
  const unlinked = (res.body.notes as { lineageUnlinked: Array<{ id: number; reason: string }> }).lineageUnlinked;
  expect(unlinked.map((u) => u.id)).toEqual([blocked!]);
  expect(unlinked[0]!.reason).toContain("계보 미연결");
  expect(unlinked[0]!.reason).not.toContain("시험: 청크 계보 엣지 쓰기를 막았다");
  for (const id of [first!, blocked!]) expect(db.query("SELECT COUNT(*) AS n FROM knowledge_nodes WHERE id = ?").get(id)).toEqual({ n: 1 });
  const edgeCount = (id: number) => (db.query("SELECT COUNT(*) AS n FROM knowledge_edges WHERE source_id = ? AND relation = 'parent_of'").get(id) as { n: number }).n;
  expect([edgeCount(first!), edgeCount(blocked!)]).toEqual([1, 0]);
  db.run("DROP TRIGGER ops_repair_test_block_chunk_edge");
  // 원본에 이제 살아 있는 청크가 생겼으므로 옛 세대 청크만 건너뜀으로 남는다.
  expect((await getPreview(h.app, "trashed_chunk_restore")).count).toBe(0);
}, 300_000);

test("9번: 일부만 되살린 뒤 남은 형제도 되살리고, 본문을 이미 덮는 살아 있는 청크가 있으면 그 사유로 건너뛰며, 가를 근거가 없으면 경고를 붙여 대상에 둔다(판정 R112 Jx4-2)", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const { store, db } = h.legacy;
  await previewAndExecute(h.app, "invalid_metadata");
  const addOrigin = (content: string) => store.addNode({
    content, sourceType: "auto_capture", platform: "pet", author: "owner", memoryType: "fact", project_id: null,
  });
  const addChunk = (origin: number, index: number, content: string) => store.addNode({
    content, sourceType: "document_chunk", memoryType: "fact", project_id: null,
    metadata: { parentNodeId: origin, chunkIndex: index }, provenance: chunkProvenance(origin),
  });
  const trash = async (chunkIds: number[]) => {
    const moved = await store.trashNodes(chunkIds, "selected_only");
    expect(moved.movedIds.sort((a, b) => a - b)).toEqual([...chunkIds].sort((a, b) => a - b));
  };
  // 원본 A: 문단 셋을 청크 셋으로 나눈 뒤 셋 다 휴지통에 있다.
  const pa = ["너구리 마을의 첫 장은 개울가 오두막 이야기다.", "둘째 장은 비 오는 날 우산을 고치는 이야기다.", "셋째 장은 장터에서 연을 파는 이야기다."];
  const originA = await addOrigin(pa.join("\n\n"));
  const chunksA = [await addChunk(originA, 0, pa[0]!), await addChunk(originA, 1, pa[1]!), await addChunk(originA, 2, pa[2]!)];
  await trash(chunksA);
  // 원본 B: 옛 세대 청크 둘이 휴지통에 있고, 다시 만든 청크 하나가 본문을 다 덮는다.
  const pb = ["등대지기 고양이는 밤마다 불을 켠다.", "새벽이 오면 불을 끄고 생선을 굽는다."];
  const originB = await addOrigin(pb.join("\n\n"));
  const oldB = [await addChunk(originB, 0, pb[0]!), await addChunk(originB, 1, pb[1]!)];
  await trash(oldB);
  await addChunk(originB, 0, pb.join("\n\n"));
  // 원본 C: 살아 있는 청크의 글이 지금 본문에 없다(청크를 만든 뒤 원본이 고쳐짐) — 가를 근거가 없다.
  const pc = ["언덕 위 풍차는 바람이 불 때만 돈다.", "방앗간 주인은 밀가루로 빵을 굽는다."];
  const originC = await addOrigin(pc.join("\n\n"));
  await addChunk(originC, 0, "고쳐지기 전 원본에만 있던 문단이다.");
  const trashedC = await addChunk(originC, 1, pc[1]!);
  await trash([trashedC]);

  const preview = await getPreview(h.app, "trashed_chunk_restore");
  const targetOf = (id: number) => preview.targets.find((t) => t.id === id) as { warning?: string } | undefined;
  for (const id of chunksA) expect({ id, warning: targetOf(id)?.warning ?? "none" }).toEqual({ id, warning: "none" });
  expect(targetOf(trashedC)?.warning).toContain("가를 근거가 없다");
  const skips = preview.skipped as Array<{ id: number; reason: string }>;
  for (const id of oldB) {
    expect(targetOf(id)).toBeUndefined();
    expect(skips.find((s) => s.id === id)?.reason).toContain("이미 다 덮는다");
  }

  // A 의 첫 청크만 되살린 뒤에도 남은 형제는 대상이고 경고가 없다.
  expect((await previewAndExecute(h.app, "trashed_chunk_restore", [chunksA[0]!])).body.changed).toEqual([chunksA[0]]);
  const after = await getPreview(h.app, "trashed_chunk_restore");
  const rest = after.targets.filter((t) => chunksA.includes(t.id as number)) as Array<{ id: number; warning?: string }>;
  expect(rest.map((t) => ({ id: t.id, warning: t.warning ?? "none" }))).toEqual([{ id: chunksA[1]!, warning: "none" }, { id: chunksA[2]!, warning: "none" }]);
  const restored = await previewAndExecute(h.app, "trashed_chunk_restore", [chunksA[1]!, chunksA[2]!, trashedC]);
  expect({ status: restored.status, changed: restored.body.changed, skipped: restored.body.skipped })
    .toEqual({ status: 200, changed: [chunksA[1], chunksA[2], trashedC], skipped: [] });
  const liveA = db.query("SELECT COUNT(*) AS n FROM knowledge_nodes WHERE CAST(metadata_json ->> '$.parentNodeId' AS INTEGER) = ?").get(originA);
  expect(liveA).toEqual({ n: 3 });
}, 300_000);

test("7번 날짜: 고른 날짜를 지우고, 장소를 지운 뒤 날짜 지우기가 실패하면 부분 실패로 바뀐 번호·남은 번호를 싣는다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const { ids, db } = h.legacy;
  await previewAndExecute(h.app, "invalid_metadata");
  const [place] = ids.placeBad;
  const [firstDate, blockedDate] = ids.dateNodes;
  const eventAtOf = (id: number) => db.query(
    "SELECT event_at AS at, metadata_json ->> '$.fieldSources.event_at' AS source FROM knowledge_nodes WHERE id = ?",
  ).get(id) as { at: string | null; source: string | null };
  const blockedBefore = eventAtOf(blockedDate!);
  // 실제 DB 조건으로 둘째 날짜 노드의 event_at 쓰기를 막는다(그 노드의 날짜 지우기만 실패한다).
  db.run(`CREATE TRIGGER ops_repair_test_block_event_at BEFORE UPDATE OF event_at ON knowledge_nodes
            WHEN OLD.id = ${blockedDate} BEGIN SELECT RAISE(ABORT, '시험: 날짜 칸 쓰기를 막았다'); END`);
  const partial = await previewAndExecute(h.app, "old_rule_place_date", [place!, firstDate!, blockedDate!]);
  expect(partial.status).toBe(500);
  expect(partial.body.code).toBe(OPS_REPAIR_ERROR_CODES.PARTIAL_FAILURE);
  expect(partial.body.changed).toEqual([place, firstDate]);
  expect(partial.body.remaining).toEqual([blockedDate]);
  expect(typeof partial.body.backupRound).toBe("string");
  expect(eventAtOf(firstDate!)).toEqual({ at: null, source: null });
  expect(eventAtOf(blockedDate!)).toEqual(blockedBefore);

  // 막은 조건을 풀고 다시 미리보면 남은 날짜만 대상이고, 실행하면 지워진다.
  db.run("DROP TRIGGER ops_repair_test_block_event_at");
  const after = await getPreview(h.app, "old_rule_place_date");
  expect(after.targets.map((t) => t.id)).toContain(blockedDate!);
  expect(after.targets.map((t) => t.id)).not.toContain(firstDate!);
  const resumed = await previewAndExecute(h.app, "old_rule_place_date", [blockedDate!]);
  expect({ status: resumed.status, error: resumed.status === 200 ? null : resumed.body }).toEqual({ status: 200, error: null });
  expect(resumed.body.changed).toEqual([blockedDate]);
  expect(eventAtOf(blockedDate!)).toEqual({ at: null, source: null });
}, 300_000);

test("4번: 종류를 커밋한 뒤 프로젝트 맞추기가 실패하면 부분 실패로 바뀐 번호·남은 번호를 싣고, 다시 실행하면 남은 것만 맞춘다(판정 R111 Jx2-4)", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const { db } = h.legacy;
  for (const item of ["invalid_metadata", "origin_input_kind"] as const) await previewAndExecute(h.app, item);
  const preview = await getPreview(h.app, "derived_inherit");
  type Side = { inputKind: string | null; projectId: string | null };
  const targets = preview.targets as unknown as Array<{ id: number; current: Side; next: Side }>;
  const kindIds = targets.filter((t) => t.current.inputKind !== t.next.inputKind).map((t) => t.id);
  const projectIds = targets.filter((t) => t.current.projectId !== t.next.projectId).map((t) => t.id);
  expect(kindIds.length).toBeGreaterThan(0);
  expect(projectIds.length).toBeGreaterThan(0);
  // 실제 DB 조건으로 프로젝트 칸 쓰기만 막는다(종류 쓰기는 된다).
  db.run(`CREATE TRIGGER ops_repair_test_block_project BEFORE UPDATE OF project_id ON knowledge_nodes
            BEGIN SELECT RAISE(ABORT, '시험: 프로젝트 칸 쓰기를 막았다'); END`);
  const partial = await postItem(h.app, "derived_inherit", { execute: true, fingerprint: preview.fingerprint });
  expect(partial.status).toBe(500);
  expect(partial.body.code).toBe(OPS_REPAIR_ERROR_CODES.PARTIAL_FAILURE);
  expect(partial.body.changed).toEqual(kindIds);
  expect(partial.body.remaining).toEqual(projectIds);
  expect(JSON.stringify(partial.body)).not.toContain("시험: 프로젝트 칸 쓰기를 막았다");
  expect(typeof partial.body.backupRound).toBe("string");
  db.run("DROP TRIGGER ops_repair_test_block_project");
  const after = await getPreview(h.app, "derived_inherit");
  expect(after.targets.map((t) => t.id)).toEqual(projectIds);
  expect((await previewAndExecute(h.app, "derived_inherit")).status).toBe(200);
  expect((await getPreview(h.app, "derived_inherit")).count).toBe(0);
}, 300_000);

test("7번 장소: 지우기는 추출(system)이 붙인 연결만 지운다 — 미리보기 뒤 출처가 바뀐 연결은 지우지 않고 아무것도 안 바뀐다(판정 R111 Jx2-5)", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const { ids, db } = h.legacy;
  await previewAndExecute(h.app, "invalid_metadata");
  const ctx = opsRepairContextOf({ store: h.legacy.store, backup: h.wiring!.backup } as MemoryApiDeps);
  const preview = await oldRulePlaceDateItem.preview(ctx);
  const [place] = ids.placeBad;
  const target = preview.targets.find((t) => t.id === place)!;
  const conceptId = (target.current as { places: Array<{ conceptId: string }> }).places[0]!.conceptId;
  // 미리보기 뒤 같은 연결의 출처가 사람 입력으로 바뀐 상황.
  db.query("UPDATE node_concept_edges SET provenance = 'user_input' WHERE node_id = ? AND concept_id = ? AND role = 'classification'").run(place!, conceptId);
  const before = dbContentHash(db);
  let caught: unknown;
  try { await oldRulePlaceDateItem.apply!(ctx, [target]); } catch (error) { caught = error; }
  // 판정 R112 Jx4-4 — 0행이면 이름 붙은 수리 오류(바뀐 번호를 싣는다)다.
  expect(caught).toBeInstanceOf(OpsRepairTargetChangedError);
  expect((caught as OpsRepairTargetChangedError).ids).toEqual([place!]);
  expect((caught as Error).message).toContain(`노드 ${place}`);
  expect(dbContentHash(db)).toBe(before);
  expect(db.query("SELECT provenance FROM node_concept_edges WHERE node_id = ? AND concept_id = ? AND role = 'classification'").get(place!, conceptId))
    .toEqual({ provenance: "user_input" });
}, 300_000);

test("7번 장소: 실행 안에서 지울 연결이 0행이면 409 STALE 과 그 번호로 답하고 아무것도 바뀌지 않는다(판정 R112 Jx4-4)", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const { ids, db } = h.legacy;
  await previewAndExecute(h.app, "invalid_metadata");
  const [place] = ids.placeBad;
  // 실제 DB 조건으로 장소 연결 지우기가 0행이 되게 한다(미리보기·지문에는 보이지 않는 경쟁 상황).
  db.run(`CREATE TRIGGER ops_repair_test_ignore_place_delete BEFORE DELETE ON node_concept_edges
            WHEN OLD.node_id = ${place} BEGIN SELECT RAISE(IGNORE); END`);
  const before = dbContentHash(db);
  const res = await previewAndExecute(h.app, "old_rule_place_date", [place!]);
  expect({ status: res.status, code: res.body.code, ids: res.body.ids }).toEqual({ status: 409, code: OPS_REPAIR_ERROR_CODES.STALE, ids: [place] });
  expect(typeof res.body.backupRound).toBe("string");
  db.run("DROP TRIGGER ops_repair_test_ignore_place_delete");
  expect(dbContentHash(db)).toBe(before);
}, 300_000);

test("8번 정밀도: 같은 계보·질문 낀 쌍만 지우고 진짜 후보 쌍과 그 disputed 는 남아 '사람이 풀 것' 에 있다. 되돌린 노드에 revision 줄이 있다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const { ids, db } = h.legacy;
  for (const item of ["invalid_metadata", "origin_input_kind"] as const) await previewAndExecute(h.app, item);
  const edgeSourcesOf = (targets: Array<{ id: number | string }>) =>
    targets.map((t) => (db.query("SELECT source_id FROM knowledge_edges WHERE id = ?").get(t.id) as { source_id: number }).source_id).sort((a, b) => a - b);
  const preview = await getPreview(h.app, "disputed_cleanup");
  expect(edgeSourcesOf(preview.targets)).toEqual([...ids.sameLineageSources, ...ids.questionSources].sort((a, b) => a - b));
  const human = (preview.notes as { humanResolve: { edges: unknown[]; disputed: number[] } }).humanResolve;
  for (const id of [...ids.realSources, ids.disputedSources.at(-1)!]) expect(human.disputed).toContain(id);

  const res = await postItem(h.app, "disputed_cleanup", { execute: true, fingerprint: preview.fingerprint });
  expect(res.status).toBe(200);
  const released = (res.body.notes as { released: number[] }).released;
  expect(released.sort((a, b) => a - b)).toEqual([...ids.sameLineageSources, ...ids.questionSources].sort((a, b) => a - b));
  const statusOf = (id: number) => (db.query("SELECT metadata_json ->> '$.sharedMemory.status' AS s FROM knowledge_nodes WHERE id = ?").get(id) as { s: string }).s;
  for (const id of ids.realSources) expect(statusOf(id)).toBe("disputed");
  for (const id of released) expect(statusOf(id)).toBe("active");
  const realEdges = db.query(`SELECT COUNT(*) AS n FROM knowledge_edges WHERE relation = 'contradicts' AND source_id IN (${ids.realSources.join(",")})`).get() as { n: number };
  expect(realEdges.n).toBe(ids.realSources.length);
  const revision = db.query("SELECT reason, editor FROM memory_revisions WHERE old_node_id = ? ORDER BY id DESC LIMIT 1").get(released[0]!) as { reason: string; editor: string };
  expect(revision.editor).toBe(OPS_REPAIR_ACTOR);
  expect(revision.reason.length).toBeGreaterThan(0);
  const after = await getPreview(h.app, "disputed_cleanup");
  expect(after.count).toBe(0);
  expect((after.notes as { humanResolve: { disputed: number[] } }).humanResolve.disputed.sort((a, b) => a - b))
    .toEqual([...ids.realSources, ids.disputedSources.at(-1)!].sort((a, b) => a - b));
}, 300_000);

test("1번: 숫자 태그 값과 연결이 지워지고 고아 개념만 정리되며, 정상 태그와 다른 역할 연결은 그대로다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const { ids, db } = h.legacy;
  await previewAndExecute(h.app, "invalid_metadata");
  const res = await previewAndExecute(h.app, "numeric_tag_concepts");
  expect(res.status).toBe(200);
  for (const id of ids.numericTagNodes) {
    const tags = JSON.parse((db.query("SELECT metadata_json ->> '$.tags' AS t FROM knowledge_nodes WHERE id = ?").get(id) as { t: string }).t) as string[];
    expect(tags.some((t) => /\d/.test(t))).toBe(false);
    expect(tags).toContain("ai기록");
  }
  const conceptCount = (name: string) => (db.query("SELECT COUNT(*) AS n FROM concept_nodes WHERE name = ?").get(name) as { n: number }).n;
  for (const name of ids.orphanConceptNames) expect(conceptCount(name)).toBe(0);
  for (const name of ids.keptConceptNames) expect(conceptCount(name)).toBe(1);
  const numericTagLinks = db.query(
    `SELECT COUNT(*) AS n FROM node_concept_edges e JOIN concept_nodes c ON c.concept_id = e.concept_id WHERE e.role = 'tag' AND c.name GLOB '*[0-9]*'`,
  ).get() as { n: number };
  expect(numericTagLinks.n).toBe(0);
  const keptMention = db.query(
    `SELECT COUNT(*) AS n FROM node_concept_edges e JOIN concept_nodes c ON c.concept_id = e.concept_id WHERE e.role = 'mention' AND c.name = ?`,
  ).get(ids.keptConceptNames[0]!) as { n: number };
  expect(keptMention.n).toBe(1);
  expect((await getPreview(h.app, "numeric_tag_concepts")).count).toBe(0);
}, 300_000);

test("11번: 중간에 멈춘 뒤 다시 실행하면 남은 것만 계산한다(임베딩 호출 수)", async () => {
  const h = freshOpsRepairApp(template, embedder);
  await previewAndExecute(h.app, "invalid_metadata");
  const deps = { store: h.legacy.store, backup: h.wiring!.backup } as MemoryApiDeps;
  const base = opsRepairContextOf(deps);
  const total = (await previewOpsRepairItem(base, "reembed_all")).count!;
  expect(total).toBeGreaterThan(OPS_REPAIR_EMBED_BATCH);
  // 첫 실행: 실제 임베더로 계산하되, 둘째 묶음 첫 글에서 계산이 끊긴 것처럼 멈춘다(실행 도중 모델이 내려간 상황).
  let calls = 0;
  const interrupted = {
    ...base,
    embed: async (text: string) => {
      if (calls === OPS_REPAIR_EMBED_BATCH) throw new Error("시험: 임베딩 계산이 중간에 끊겼다");
      calls += 1;
      return await base.embed(text);
    },
  };
  const first = await executeOpsRepairItem(interrupted, "reembed_all", { fingerprint: (await previewOpsRepairItem(base, "reembed_all")).fingerprint }, () => runPreWriteBackup(deps.backup));
  expect(first.status).toBe(500);
  expect(first.body.code).toBe(OPS_REPAIR_ERROR_CODES.PARTIAL_FAILURE);
  expect((first.body.changed as unknown[]).length).toBe(OPS_REPAIR_EMBED_BATCH);
  expect((first.body.remaining as unknown[]).length).toBe(total - OPS_REPAIR_EMBED_BATCH);
  // 다시 실행: 남은 것만 계산한다.
  let resumedCalls = 0;
  const counting = { ...base, embed: async (text: string) => { resumedCalls += 1; return await base.embed(text); } };
  const preview = await previewOpsRepairItem(counting, "reembed_all");
  expect(preview.count).toBe(total - OPS_REPAIR_EMBED_BATCH);
  const second = await executeOpsRepairItem(counting, "reembed_all", { fingerprint: preview.fingerprint }, () => runPreWriteBackup(deps.backup));
  expect(second.status).toBe(200);
  expect(resumedCalls).toBe(total - OPS_REPAIR_EMBED_BATCH);
  expect((await previewOpsRepairItem(base, "reembed_all")).count).toBe(0);
}, 300_000);
