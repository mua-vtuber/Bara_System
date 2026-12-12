/**
 * 운영 데이터 수리 도구 — 미리보기는 쓰지 않는다·깨진 metadata 먼저·읽기 전용 항목·백업 게이트(단계 I 작업 I1, 지시서 시험 1·5·6·13).
 * 실제 SQLite + sqlite-vec + bge-m3, 실제 buildMemoryApi, 실제 백업 회차. 합성 DB 는 지어낸 글만 담는다(ops-legacy-db.ts).
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { listVerifiedRounds } from "../../backup/backup-manifest.ts";
import { cleanupTempDir } from "../../db/wal-test-helpers.ts";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { INVALID_METADATA_RAW_KEY, OPS_REPAIR_ERROR_CODES, OPS_REPAIR_ITEMS } from "../../memory/ops-repair/items.ts";
import { buildOpsLegacyDb, type OpsLegacyDb } from "../../test-utils/ops-legacy-db.ts";
import {
  dbContentHash, disposeOpsRepairHarnesses, freshOpsRepairApp, getPreview, postItem, previewAndExecute,
} from "../../test-utils/ops-repair-harness.ts";
import { OPS_REPAIR_ROUTE_BASE } from "./ops-repair.ts";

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

test("1단계: 깨진 metadata 가 남은 동안 미리보기·POST 미리보기는 아무것도 쓰지 않고, 다른 항목은 막힌 이유를 보인다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const before = dbContentHash(h.legacy.db);
  const overview = await (await h.app.request(`${OPS_REPAIR_ROUTE_BASE}/overview`)).json() as { items: Array<{ item: string; count: number | null; blocked: { code: string } | null }> };
  expect(overview.items.map((i) => i.item)).toEqual([...OPS_REPAIR_ITEMS]);
  for (const item of OPS_REPAIR_ITEMS) {
    const preview = await getPreview(h.app, item);
    const posted = await postItem(h.app, item, {});
    expect(posted.status).toBe(200);
    expect(posted.body.fingerprint).toBe(preview.fingerprint);
    if (item === "invalid_metadata") {
      expect(preview.count).toBe(3);
      expect(preview.blocked).toBeNull();
    } else {
      expect(preview.blocked).toEqual({ code: OPS_REPAIR_ERROR_CODES.INVALID_METADATA_FIRST, message: expect.any(String) });
      expect(preview.count).toBeNull();
    }
  }
  expect(dbContentHash(h.legacy.db)).toBe(before);
  expect(existsSync(h.wiring!.backupDir)).toBe(false);
}, 120_000);

test("2단계: 0번 뒤 모든 항목의 미리보기·POST 미리보기가 쓰지 않고 건수가 합성 DB 와 맞는다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const ids = h.legacy.ids;
  expect((await previewAndExecute(h.app, "invalid_metadata")).status).toBe(200);
  const before = dbContentHash(h.legacy.db);
  const counts: Record<string, number | null> = {};
  for (const item of OPS_REPAIR_ITEMS) {
    const preview = await getPreview(h.app, item);
    expect((await postItem(h.app, item, { execute: false })).status).toBe(200);
    counts[item] = preview.count;
  }
  expect(dbContentHash(h.legacy.db)).toBe(before);
  const liveOrigins = ids.origins.length;
  expect(counts).toEqual({
    invalid_metadata: 0,
    numeric_tag_concepts: ids.numericTagNodes.length,
    origin_input_kind: liveOrigins - ids.multiTagOrigins.length,
    derived_inherit: expect.any(Number),
    llm_extract_stale_keys: ids.staleKeyNodes.length,
    person_candidates_refilter: ids.personNodes.length,
    old_rule_place_date: ids.placeBad.length + ids.dateNodes.length,
    // 같은 계보 8 + 아이디어(종류 insight 라 충돌 검사 대상이 아님) 원본이 낀 쌍 2. 질문 낀 쌍 3 은 2번(종류 붙이기) 뒤에 잡힌다.
    disputed_cleanup: ids.sameLineageSources.length + 2,
    trashed_chunk_restore: ids.trashedChunks.length,
    vector_integrity: ids.missingVector.length + ids.zeroVector.length,
    reembed_all: expect.any(Number),
    conflict_judgments_prune: ids.deadJudgments,
    preference_review: ids.preferenceOrigins.length,
    empty_projects: ids.emptyProjects.length,
    report_fragment_only_origins: 2,
    report_stored_duplicates: ids.duplicatePairs.length,
  });
  // 옛 글자값 프로젝트 29 와 일정 노드 2 가 모두 프로젝트 맞춤 대상이다(종류 상속은 원본 종류가 생긴 뒤에 잡힌다).
  expect(counts.derived_inherit).toBeGreaterThanOrEqual(ids.literalProjectDerived.length - ids.sharedFragment.length + ids.scheduleNodes.length);
  expect(counts.reembed_all).toBeGreaterThan(0);
  expect(ids.literalProjectDerived.length).toBe(29);
  expect(ids.sentences.length).toBe(103);
  expect(ids.fragments.length).toBe(23);
  expect(ids.disputedSources.length).toBe(18);
}, 120_000);

test("깨진 metadata 먼저: 0번 전 다른 항목 실행은 409 이고, 0번 뒤 원래 글자가 invalidMetadataRaw 에 그대로 있다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const [brokenId] = h.legacy.ids.brokenLive;
  const raw = (h.legacy.db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(brokenId!) as { metadata_json: string }).metadata_json;
  const before = dbContentHash(h.legacy.db);
  const refused = await postItem(h.app, "origin_input_kind", { execute: true, fingerprint: "x" });
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe(OPS_REPAIR_ERROR_CODES.INVALID_METADATA_FIRST);
  expect(dbContentHash(h.legacy.db)).toBe(before);
  const done = await previewAndExecute(h.app, "invalid_metadata");
  expect(done.status).toBe(200);
  const fixed = h.legacy.db.query("SELECT metadata_json ->> ? AS raw FROM knowledge_nodes WHERE id = ?").get(`$.${INVALID_METADATA_RAW_KEY}`, brokenId!) as { raw: string };
  expect(fixed.raw).toBe(raw);
  const archived = h.legacy.db.query("SELECT json_valid(metadata_json) AS ok FROM knowledge_nodes_archive WHERE id = ?").get(h.legacy.ids.brokenArchive[0]!) as { ok: number };
  expect(archived.ok).toBe(1);
}, 120_000);

test("읽기 전용 항목 15·16 에 execute: true → 400, 미리보기만 있는 13 도 400", async () => {
  const h = freshOpsRepairApp(template, embedder);
  await previewAndExecute(h.app, "invalid_metadata");
  for (const item of ["report_fragment_only_origins", "report_stored_duplicates", "preference_review"]) {
    const preview = await getPreview(h.app, item);
    const res = await postItem(h.app, item, { execute: true, fingerprint: preview.fingerprint, ...(item === "preference_review" ? { ids: [preview.targets[0]!.id] } : {}) });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(OPS_REPAIR_ERROR_CODES.NOT_EXECUTABLE);
  }
  expect((await h.app.request(`${OPS_REPAIR_ROUTE_BASE}/items/no_such_item`)).status).toBe(404);
}, 120_000);

test("백업 없음 → 503 과 설정 키 이름, 백업 꺼짐 → 503, 아무것도 안 바뀐다", async () => {
  for (const mode of ["none", "disabled"] as const) {
    const h = freshOpsRepairApp(template, embedder, mode);
    const before = dbContentHash(h.legacy.db);
    const res = await previewAndExecute(h.app, "invalid_metadata");
    expect(res.status).toBe(503);
    expect(res.body.code).toBe(mode === "none" ? OPS_REPAIR_ERROR_CODES.BACKUP_UNAVAILABLE : OPS_REPAIR_ERROR_CODES.BACKUP_DISABLED);
    expect(String(res.body.error)).toContain("backup.enabled");
    expect(dbContentHash(h.legacy.db)).toBe(before);
  }
}, 120_000);

test("백업 회차가 실제로 실패하면(백업 폴더 자리에 파일) 500 이고 안 바뀐다, 정상이면 응답 회차가 실제 검증 회차다", async () => {
  const failing = freshOpsRepairApp(template, embedder);
  writeFileSync(failing.wiring!.backupDir, "백업 폴더 자리를 막는 파일");
  const before = dbContentHash(failing.legacy.db);
  const res = await previewAndExecute(failing.app, "invalid_metadata");
  expect(res.status).toBe(500);
  expect(res.body.code).toBe(OPS_REPAIR_ERROR_CODES.BACKUP_FAILED);
  expect(String(res.body.error)).not.toContain(failing.wiring!.backupDir);
  expect(dbContentHash(failing.legacy.db)).toBe(before);
  const h = freshOpsRepairApp(template, embedder);
  const ok = await previewAndExecute(h.app, "invalid_metadata");
  expect(ok.status).toBe(200);
  const rounds = listVerifiedRounds(h.wiring!.backupDir).map((r) => basename(r.dir));
  expect(rounds).toContain(ok.body.backupRound as string);
}, 180_000);
