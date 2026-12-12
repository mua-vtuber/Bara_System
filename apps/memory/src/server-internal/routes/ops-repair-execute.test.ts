/**
 * 운영 데이터 수리 도구 — 차례 실행·되풀이 안전·doctor 신호·낡은 fingerprint·동시 실행(단계 I 작업 I1, 지시서 시험 2·3·4·11).
 * 실제 SQLite + sqlite-vec + bge-m3, 실제 buildMemoryApi, 실제 백업 회차.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { cleanupTempDir } from "../../db/wal-test-helpers.ts";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { OPS_REPAIR_ERROR_CODES, type OpsRepairItemName } from "../../memory/ops-repair/items.ts";
import { buildOpsLegacyDb, type OpsLegacyDb } from "../../test-utils/ops-legacy-db.ts";
import {
  dbContentHash, disposeOpsRepairHarnesses, freshOpsRepairApp, getPreview, postItem, previewAndExecute, type OpsRepairHarness,
} from "../../test-utils/ops-repair-harness.ts";
import type { DoctorReport } from "../doctor.ts";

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

/** 지시서 시험 2 의 실행 차례 — 0 → 2 → 4 → 5 → 6 → 8 → 10 → 12. */
const SEQUENCE: readonly OpsRepairItemName[] = [
  "invalid_metadata", "origin_input_kind", "derived_inherit", "llm_extract_stale_keys",
  "person_candidates_refilter", "disputed_cleanup", "vector_integrity", "conflict_judgments_prune",
];

async function runSequence(h: OpsRepairHarness): Promise<Record<string, number>> {
  const changed: Record<string, number> = {};
  for (const item of SEQUENCE) {
    const res = await previewAndExecute(h.app, item);
    expect({ item, status: res.status }).toEqual({ item, status: 200 });
    changed[item] = (res.body.changed as unknown[] | undefined)?.length ?? 0;
    expect({ item, after: (await getPreview(h.app, item)).count }).toEqual({ item, after: 0 });
  }
  return changed;
}

/** 백업 폴더를 빼고 비교한다 — 해시는 DB 내용만 읽으니 그대로 쓴다. */
test("차례 실행 뒤 각 항목 다음 미리보기가 0건이고, 한 번 더 돌리면 바뀌는 것이 없으며 DB 내용 해시가 같다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const first = await runSequence(h);
  expect(Object.values(first).every((n) => n > 0)).toBe(true);
  const afterFirst = dbContentHash(h.legacy.db);
  const second: Record<string, number> = {};
  for (const item of SEQUENCE) {
    const res = await previewAndExecute(h.app, item);
    expect(res.status).toBe(200);
    expect(res.body.executed).toBe(false);
    second[item] = (res.body.changed as unknown[] | undefined)?.length ?? 0;
  }
  expect(Object.values(second).every((n) => n === 0)).toBe(true);
  expect(dbContentHash(h.legacy.db)).toBe(afterFirst);
}, 600_000);

test("doctor 신호: 2·4 실행 뒤 originsWithoutInputKind·derivedProjectMismatch 가 0 이고 REPAIR_NEEDED 가 없다(공유 조각은 세지 않는다)", async () => {
  const h = freshOpsRepairApp(template, embedder);
  const doctor = async () => await (await h.app.request("/doctor")).json() as DoctorReport;
  // 깨진 metadata 가 남은 동안 doctor 의 두 건수는 셀 수 없다(null) — 0번 뒤부터 센다.
  expect(await previewAndExecute(h.app, "invalid_metadata")).toMatchObject({ status: 200 });
  const before = await doctor();
  expect(before.stateCounts.originsWithoutInputKind).toBe(h.legacy.ids.origins.length);
  expect(before.stateCounts.derivedProjectMismatch).toBeGreaterThan(0);
  expect(before.notices.some((n) => n.code === "REPAIR_NEEDED")).toBe(true);
  for (const item of ["origin_input_kind", "derived_inherit"] as const) {
    expect((await previewAndExecute(h.app, item)).status).toBe(200);
  }
  const preview = await getPreview(h.app, "derived_inherit");
  expect((preview.notes as { skippedShared: unknown[] }).skippedShared.length).toBe(h.legacy.ids.sharedFragment.length);
  const after = await doctor();
  // 분류 태그가 둘인 원본 1건은 근거가 없어 종류를 붙이지 않는다 — 사람이 볼 몫으로 doctor 에 남는다.
  expect(after.stateCounts.originsWithoutInputKind).toBe(h.legacy.ids.multiTagOrigins.length);
  expect(after.stateCounts.derivedProjectMismatch).toBe(0);
  const kindSkips = (await getPreview(h.app, "origin_input_kind")).skipped as Array<{ id: number }>;
  expect(kindSkips.map((s) => s.id)).toEqual(h.legacy.ids.multiTagOrigins);
}, 300_000);

test("doctor 신호: 근거 없는 원본의 종류를 사람이 도구로 고르면 REPAIR_NEEDED 가 사라진다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  for (const item of ["invalid_metadata", "origin_input_kind", "derived_inherit"] as const) await previewAndExecute(h.app, item);
  const multi = h.legacy.ids.multiTagOrigins;
  // 미리보기는 고르지 않은 원본을 '근거 없음'으로 건너뛰고, 고를 수 있는 후보 종류를 보여 준다.
  const preview = await getPreview(h.app, "origin_input_kind");
  expect(preview.count).toBe(0);
  const skips = preview.skipped as Array<{ id: number; reason: string; candidates?: string[] }>;
  expect(skips.map((s) => s.id)).toEqual(multi);
  for (const skip of skips) {
    expect(skip.reason).toContain("근거 없음");
    expect(skip.candidates).toEqual(["decision", "question"]);
  }
  const chosen = Object.fromEntries(multi.map((id) => [String(id), "question"]));

  // 후보 밖 종류·후보 없는 번호는 400 과 그 번호, 아무것도 안 바뀐다.
  const before = dbContentHash(h.legacy.db);
  const wrongKind = await postItem(h.app, "origin_input_kind", { execute: true, fingerprint: preview.fingerprint, choices: { [String(multi[0])]: "idea" } });
  expect(wrongKind.status).toBe(400);
  expect(wrongKind.body.code).toBe(OPS_REPAIR_ERROR_CODES.CHOICES_INVALID);
  expect(wrongKind.body.choices).toEqual({ [String(multi[0])]: "idea" });
  const notSkipped = await postItem(h.app, "origin_input_kind", { execute: true, fingerprint: preview.fingerprint, choices: { [String(h.legacy.ids.origins[0])]: "decision" } });
  expect(notSkipped.status).toBe(400);
  expect(notSkipped.body.code).toBe(OPS_REPAIR_ERROR_CODES.CHOICES_INVALID);
  const otherItem = await getPreview(h.app, "llm_extract_stale_keys");
  const notAccepted = await postItem(h.app, "llm_extract_stale_keys", { execute: true, fingerprint: otherItem.fingerprint, choices: chosen });
  expect(notAccepted.status).toBe(400);
  expect(notAccepted.body.code).toBe(OPS_REPAIR_ERROR_CODES.CHOICES_NOT_ACCEPTED);
  expect(dbContentHash(h.legacy.db)).toBe(before);

  const res = await postItem(h.app, "origin_input_kind", { execute: true, fingerprint: preview.fingerprint, choices: chosen });
  expect(res.status).toBe(200);
  expect(res.body.changed).toEqual(multi);
  for (const id of multi) {
    expect((h.legacy.db.query("SELECT metadata_json ->> '$.inputKind' AS k FROM knowledge_nodes WHERE id = ?").get(id) as { k: string }).k).toBe("question");
  }
  const afterKinds = await getPreview(h.app, "origin_input_kind");
  expect({ count: afterKinds.count, skipped: (afterKinds.skipped as unknown[]).length }).toEqual({ count: 0, skipped: 0 });
  expect((await previewAndExecute(h.app, "derived_inherit")).status).toBe(200);
  const report = await (await h.app.request("/doctor")).json() as DoctorReport;
  expect(report.stateCounts.originsWithoutInputKind).toBe(0);
  expect(report.stateCounts.derivedProjectMismatch).toBe(0);
  expect(report.notices.some((n) => n.code === "REPAIR_NEEDED")).toBe(false);
}, 300_000);

test("낡은 fingerprint: 미리보기 뒤 대상 하나가 바뀌면 409 OPS_REPAIR_STALE 이고 아무것도 안 바뀐다", async () => {
  const h = freshOpsRepairApp(template, embedder);
  await previewAndExecute(h.app, "invalid_metadata");
  const preview = await getPreview(h.app, "llm_extract_stale_keys");
  const target = h.legacy.ids.staleKeyNodes[0]!;
  h.legacy.db.query("UPDATE knowledge_nodes SET metadata_json = json_remove(metadata_json, '$.regex_pattern_id') WHERE id = ?").run(target);
  const before = dbContentHash(h.legacy.db);
  const res = await postItem(h.app, "llm_extract_stale_keys", { execute: true, fingerprint: preview.fingerprint });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe(OPS_REPAIR_ERROR_CODES.STALE);
  expect((res.body.preview as { fingerprint: string }).fingerprint).not.toBe(preview.fingerprint);
  expect(dbContentHash(h.legacy.db)).toBe(before);
  const missing = await postItem(h.app, "llm_extract_stale_keys", { execute: true });
  expect(missing.status).toBe(400);
  expect(missing.body.code).toBe(OPS_REPAIR_ERROR_CODES.FINGERPRINT_REQUIRED);
}, 120_000);

test("동시 실행: 한 항목이 도는 동안 두 번째 실행은 409", async () => {
  const h = freshOpsRepairApp(template, embedder);
  await previewAndExecute(h.app, "invalid_metadata");
  const preview = await getPreview(h.app, "vector_integrity");
  const other = await getPreview(h.app, "llm_extract_stale_keys");
  const first = postItem(h.app, "vector_integrity", { execute: true, fingerprint: preview.fingerprint });
  const second = await postItem(h.app, "llm_extract_stale_keys", { execute: true, fingerprint: other.fingerprint });
  expect(second.status).toBe(409);
  expect(second.body.code).toBe(OPS_REPAIR_ERROR_CODES.BUSY);
  expect((await first).status).toBe(200);
  expect((await getPreview(h.app, "llm_extract_stale_keys")).count).toBe(h.legacy.ids.staleKeyNodes.length);
}, 120_000);
