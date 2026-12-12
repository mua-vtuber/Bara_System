/**
 * memory/derived-rebuild/plan.test.ts — 다시 만들 단위 고르기(2026-12-08 단계 F 설계 3.2·3.3, 작업 F1a).
 *
 * 실제 SQLite(:memory:) 에 저장소로 노드·계보 엣지를 넣고 planDerivedRebuild·countOldRuleDerivatives·oldRuleDerivedSql 을 본다.
 * 벡터는 시험이 직접 만든 단위 벡터를 넘겨 모델을 부르지 않는다(Bgem3Embedder 는 차원만 읽는다). 시험 글은 지어낸 글이다.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { SCHEDULE_OCCURRENCE_KEY } from "../cleanup-deep-pass/entity-register/constants.ts";
import { recordStageSuccess } from "../cleanup-deep-pass/stage-results-ledger.ts";
import { DERIVED_RULE_METADATA_KEY, DERIVED_RULE_VERSION, oldRuleDerivedSql } from "../derived-node.ts";
import { AUTO_CAPTURE_SOURCE_TYPE, REGEX_ATOM_SOURCE } from "../shared-memory-contract.ts";
import {
  countOldRuleDerivatives,
  DERIVED_REBUILD_EXCLUSION_LABELS,
  DERIVED_REBUILD_STAGE,
  derivedRebuildPreview,
  planDerivedRebuild,
  type DerivedRebuildConfig,
} from "./plan.ts";

const CONFIG: DerivedRebuildConfig = {
  aiRecordsDecompose: false, extractorModelId: "ollama:test-model", chunking: { tokenCap: 2000, minChunkTokens: 64 },
};

/** 문단 사이 빈 줄. */
const PARAGRAPH_BREAK = "\n\n";

let db: Database;
let store: SqliteMemoryStore;
let seq = 0;
beforeEach(() => {
  const embedder = new Bgem3Embedder();
  db = openMemoryDatabase(":memory:", { embeddingDim: embedder.dimension });
  store = new SqliteMemoryStore(db, embedder);
  seq = 0;
});
afterEach(() => {
  db.close();
});

/** 서로 다른 단위 벡터 — 흡수가 일어나지 않게 노드마다 다른 축. */
function vec(): Float32Array {
  const v = new Float32Array(1024);
  v[seq % 1024] = 1;
  seq += 1;
  return v;
}

async function origin(content: string, opts: { aiRecord?: boolean } = {}): Promise<number> {
  return store.addNode({
    content, sourceType: "auto_capture", author: "owner", platform: "discord", embedding: vec(),
    ...(opts.aiRecord === true ? { metadata: { tags: ["AI기록"] } } : {}),
  });
}

async function sentence(parentId: number, content: string, metadata: Record<string, unknown> = {}): Promise<number> {
  return store.addNode({
    content, sourceType: "llm_extract", author: "owner", platform: "discord", embedding: vec(),
    metadata: { source: "llm_extract", ...metadata },
    provenance: { kind: "derived", parentId, relation: "merged_into", edgeProvenance: "llm_extract" },
  });
}

function oldRuleIds(): number[] {
  return (db.query(`SELECT n.id FROM knowledge_nodes n WHERE ${oldRuleDerivedSql("n")} ORDER BY n.id`).all() as Array<{ id: number }>)
    .map((row) => row.id);
}

describe("oldRuleDerivedSql·planDerivedRebuild", () => {
  test("표지 없는 LLM 문장만 옛 규칙이다 — 표지가 있거나 일정 발생 노드면 아니다", async () => {
    const o = await origin("회의 메모: 배포는 금요일이다. 담당은 운영팀이다.");
    const old = await sentence(o, "배포는 금요일이다");
    await sentence(o, "담당은 운영팀이다", { [DERIVED_RULE_METADATA_KEY]: DERIVED_RULE_VERSION });
    await sentence(o, "금요일 배포 일정", { [SCHEDULE_OCCURRENCE_KEY]: 1 });
    expect(oldRuleIds()).toEqual([old]);
    expect(countOldRuleDerivatives(db)).toBe(1);
    expect(planDerivedRebuild(db, "all", CONFIG).units).toEqual([
      expect.objectContaining({ unitId: o, kind: "origin", originId: o, aiAuthored: false, clearOnly: false, oldIds: [old] }),
    ]);
  });

  test("사용자가 거둔 파생물은 고르지 않고, 계보 무효화된 것은 고른다", async () => {
    const o = await origin("회의 메모: 배포는 금요일이다. 담당은 운영팀이다.");
    await sentence(o, "사용자가 철회한 문장", { sharedMemory: { status: "retracted", revision: 1 } });
    const invalidated = await sentence(o, "편집으로 무효화된 문장", { sharedMemory: { status: "retracted", revision: 1, invalidatedBy: o } });
    expect(planDerivedRebuild(db, "all", CONFIG).units.map((unit) => unit.oldIds)).toEqual([[invalidated]]);
  });

  test("ai_clear_only 는 decompose 끔인 AI 기록 단위만, 원장에 같은 지문의 완료가 있으면 건너뛴다", async () => {
    const human = await origin("사람 메모: 배포는 금요일이다. 담당은 운영팀이다.");
    await sentence(human, "배포는 금요일이다");
    const ai = await origin("작업 기록: 배포는 금요일로 정리했다. 담당을 확인했다.", { aiRecord: true });
    await sentence(ai, "배포는 금요일로 정했다");
    const clearOnly = planDerivedRebuild(db, "ai_clear_only", CONFIG);
    expect(clearOnly.units.map((unit) => [unit.unitId, unit.clearOnly])).toEqual([[ai, true]]);
    expect(planDerivedRebuild(db, "all", { ...CONFIG, aiRecordsDecompose: true }).units.every((unit) => !unit.clearOnly)).toBe(true);

    const unit = clearOnly.units[0]!;
    recordStageSuccess(db, {
      stage: DERIVED_REBUILD_STAGE, targetKey: String(unit.unitId), inputFingerprint: unit.fingerprint,
      stageVersion: DERIVED_RULE_VERSION, noop: true,
    });
    expect(planDerivedRebuild(db, "ai_clear_only", CONFIG)).toMatchObject({ units: [], skippedByLedger: 1 });
    // 설정이 바뀌면(추출 모델) 지문이 달라져 다시 대상이 된다.
    expect(planDerivedRebuild(db, "ai_clear_only", { ...CONFIG, extractorModelId: "ollama:other" }).units).toHaveLength(1);
  });

  test("현재 기억이 아닌 원본의 파생물은 단위가 되지 않는다", async () => {
    const o = await store.addNode({
      content: "대체된 메모: 배포는 목요일이다. 담당은 미정이다.", sourceType: "auto_capture", author: "owner", platform: "discord",
      embedding: vec(), metadata: { sharedMemory: { status: "superseded", revision: 1 } },
    });
    await sentence(o, "배포는 목요일이다");
    expect(planDerivedRebuild(db, "all", CONFIG).units).toEqual([]);
    expect(countOldRuleDerivatives(db)).toBe(0);
  });

  test("재청크 단위는 원본에 바로 달린 파생물을 규칙 판과 무관하게 옮긴다 — 사용자가 거둔 것과 다른 기억에도 달린 것은 남긴다", async () => {
    const long = [
      "개정 결정문은 화요일 오전 창구를 쓴다. 금요일 배포는 멈춘다.",
      "롤백 담당은 플랫폼팀이 맡는다. 알림은 메일로 보낸다.",
      "점검 목록은 배포 당일 아침에 본다. 결과는 채널에 남긴다.",
    ].join(PARAGRAPH_BREAK);
    const o = await origin(long);
    const other = await origin("다른 메모: 롤백 담당은 플랫폼팀이다. 알림 채널은 메일이다.");
    const current = { [DERIVED_RULE_METADATA_KEY]: DERIVED_RULE_VERSION };
    const newSentence = await sentence(o, "금요일 배포는 멈춘다", current);
    const newFragment = await store.addNode({
      content: "화요일 오전 창구", sourceType: AUTO_CAPTURE_SOURCE_TYPE, author: "owner", platform: "discord", embedding: vec(),
      metadata: { source: REGEX_ATOM_SOURCE, ...current },
      provenance: { kind: "derived", parentId: o, relation: "parent_of", edgeProvenance: "regex" },
    });
    const fragmentChild = await sentence(newFragment, "창구는 화요일 오전이다", current);
    const withdrawn = await sentence(o, "사용자가 철회한 문장", { ...current, sharedMemory: { status: "retracted", revision: 1 } });
    // 흡수로 다른 기억에도 계보가 이어진 새 규칙 문장 — 옮기면 그 기억의 파생물까지 사라진다.
    const shared = await sentence(other, "롤백 담당은 플랫폼팀이다", current);
    db.query(`INSERT INTO knowledge_edges (source_id, target_id, relation, provenance, weight)
      VALUES (?, ?, 'merged_into', 'llm', 1.0)`).run(shared, o);
    const plan = planDerivedRebuild(db, "all", { ...CONFIG, chunking: { tokenCap: 20, minChunkTokens: 1 } });
    const unit = plan.units.find((candidate) => candidate.unitId === o);
    expect(unit).toMatchObject({ kind: "rechunk", originId: o });
    expect(unit!.oldIds).toEqual([newSentence, newFragment, fragmentChild].sort((a, b) => a - b));
    expect(unit!.oldIds).not.toContain(withdrawn);
    expect(unit!.oldIds).not.toContain(shared);
  });

  test("사용자가 거둔 자손이 옮길 노드 아래에 있으면 LLM 전에 계획에서 빼고 이름 붙은 사유와 건수로 미리보기에 보인다", async () => {
    const blocked = await origin("회의 메모: 배포는 금요일이다. 담당은 운영팀이다.");
    const parent = await sentence(blocked, "배포는 금요일이다");
    const touched = await sentence(parent, "금요일 배포는 운영팀이 맡는다", { sharedMemory: { status: "retracted", revision: 1 } });
    const fine = await origin("회의 메모: 점검은 월요일이다. 기록은 위키에 남긴다.");
    const fineOld = await sentence(fine, "점검은 월요일이다");

    const plan = planDerivedRebuild(db, "all", CONFIG);
    expect(plan.units.map((unit) => [unit.unitId, unit.oldIds])).toEqual([[fine, [fineOld]]]);
    expect(plan.excluded).toEqual([{ unitId: blocked, reason: "user_withdrawn_descendant", nodeIds: [touched] }]);
    const shown = derivedRebuildPreview(plan, { extractorReady: true, extractorMissingKey: null });
    expect(shown).toMatchObject({ units: 1, derivedToTrash: 1 });
    expect(shown.excluded).toEqual([{
      reason: "user_withdrawn_descendant", label: DERIVED_REBUILD_EXCLUSION_LABELS.user_withdrawn_descendant, units: 1, unitIds: [blocked],
    }]);
  });
});
