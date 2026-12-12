/**
 * memory/derived-rebuild/run.test.ts — 파생물 다시 만들기 단위 실행(2026-12-08 단계 F 설계 3.9 의 1~7·9~11, 작업 F1a).
 *
 * 실제 파일 SQLite + 실제 bge-m3 + 실제 RegexL0Extractor + 실제 MemoryExtractor·OllamaClient 가 시험 안 로컬 HTTP 서버를
 * 부른다(test-utils/derived-rebuild-harness.ts). 옛 규칙 파생물은 실제 저장 통로와 백필 주기로 만든 뒤 규칙 판 표지만
 * 걷어 낸다. "추출 요청"은 판정 요청과 따로 센 요청 수다(R80). 시험 글은 모두 지어낸 글이다.
 */

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { DERIVED_RULE_METADATA_KEY, DERIVED_RULE_VERSION } from "../derived-node.ts";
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
  preview,
  runBackfill,
  runRebuild,
  saveOrigin,
  SMALL_CHUNKING,
  TEST_AUTHOR,
  TEST_RELIABILITY,
  type RebuildHarness,
} from "../../test-utils/derived-rebuild-harness.ts";
import { withMemoryMutationLock } from "../shared-memory-mutation-lock.ts";
import { readSharedMemory } from "../shared-memory-contract.ts";
import { retractSharedMemory } from "../shared-memory-mutations.ts";
import { countOldRuleDerivatives, DERIVED_REBUILD_EXCLUSION_LABELS } from "./plan.ts";

const MEMO = "회의 메모를 정리했다. 앞으로 디스코드 봇 자동 추출 끄기로 확정. 회의록은 앞으로 공용 위키에 올리기로 확정했다.";
const OLD_SENTENCES = ["디스코드 봇 자동 추출을 끈다", "회의록은 공용 위키에 올린다"];
const NEW_SENTENCES = ["디스코드 봇의 자동 추출은 꺼 두기로 확정했다", "회의록은 앞으로 공용 위키에 올린다"];
/** 문단마다 두 문장 — 짧은 단일 의미 건너뛰기에 걸리지 않아 청크마다 추출 요청이 간다(backfill-rechunk.test.ts 와 같은 방식). */
const LONG_PARAGRAPHS = [
  "개정 결정문은 화요일 오전 창구를 쓴다. 금요일 배포는 멈춘다.",
  "롤백 담당은 플랫폼팀이 맡는다. 알림은 메일로 보낸다.",
  "점검 목록은 배포 당일 아침에 본다. 결과는 채널에 남긴다.",
];
const OLD_CHUNK_SENTENCES = ["배포 창구는 화요일 오전이다", "롤백 담당은 플랫폼팀이다", "점검 목록은 당일 아침에 본다"];
const PREFERENCE_MEMO = "편집기는 다크 모드로 쓰는 편이 눈이 편하다. 밝은 화면은 오래 보기 힘들다.";
const PREFERENCE_AI_RECORD = "작업 기록: 답변은 표보다 짧은 문단으로 정리했다. 사용자는 요약을 먼저 보길 원했다.";
const OLD_HUMAN_PREF = "다크 모드 편집기를 좋아한다";
const OLD_AI_PREF = "답변은 짧은 문단을 좋아한다";
const NEW_HUMAN_PREF = "편집기는 다크 모드를 선호한다";

/** 추출 문구에 든 문단에 맞는 옛 문장. */
function oldSentenceFor(prompt: string): string {
  const index = LONG_PARAGRAPHS.findIndex((paragraph) => prompt.includes(paragraph.slice(0, 12)));
  if (index < 0) throw new Error(`추출 문구에서 문단을 찾지 못했다: ${prompt.slice(0, 120)}`);
  return OLD_CHUNK_SENTENCES[index]!;
}

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});
afterEach(async () => {
  await disposeRebuildHarnesses();
});

function replyAlways(sentences: readonly string[]) {
  return () => extractionReply(sentences.map((content) => ({ content })));
}

/** 사람 메모 하나에 옛 정규식 조각·옛 LLM 문장·옛 손자(문장에서 다시 뽑힌 문장)를 단다. */
async function seedHumanMemo(h: RebuildHarness): Promise<{ origin: number; old: number[]; grandchild: number }> {
  const origin = await saveOrigin(h, MEMO);
  h.extract = replyAlways(OLD_SENTENCES);
  // 옛 백필은 정규식 조각(auto_capture)도 후보로 집어 조각 아래에도 문장을 달았다.
  expect(await runBackfill(h)).toMatchObject({ failures: 0 });
  const sentence = lineageChildren(h, origin).find((id) => nodeRow(h, id).source_type === "llm_extract");
  if (sentence === undefined) throw new Error("백필이 LLM 문장을 만들지 않았다");
  const grandchild = await h.store.addNode({
    content: "자동 추출 끄기는 디스코드 봇에만 적용된다", sourceType: "llm_extract", author: TEST_AUTHOR, platform: "discord",
    provenance: { kind: "derived", parentId: sentence, relation: "merged_into", edgeProvenance: "llm_extract" },
  });
  // 지금 저장 통로·백필은 파생물마다 규칙 판 표지를 단다(조각·LLM 문장) — 걷어 내 옛 자료로 만든다.
  expect(ageDerivatives(h)).toBeGreaterThanOrEqual(2);
  const old = [...lineageChildren(h, origin), grandchild].sort((a, b) => a - b);
  return { origin, old, grandchild };
}

describe("파생물 다시 만들기 — 단위 실행", () => {
  test("1·2. 옛 조각·문장·손자가 달린 사람 메모 → 옛 것은 휴지통, 새 것은 derivedRule, 원문 행 불변 → 두 번째는 대상 0·요청 0", async () => {
    const h = makeRebuildHarness(embedder);
    const { origin, old, grandchild } = await seedHumanMemo(h);
    const originBefore = h.db.query("SELECT content, metadata_json, updated_at FROM knowledge_nodes WHERE id = ?").get(origin);
    expect(countOldRuleDerivatives(h.db)).toBe(old.length);
    expect(preview(h)).toMatchObject({ units: 1, derivedToTrash: old.length, unitsToRebuild: 1 });

    h.extract = replyAlways(NEW_SENTENCES);
    const extractsBefore = h.server.extractPrompts().length;
    const status = await runRebuild(h);
    expect(status).toMatchObject({ state: "completed", processed: 1, rebuilt: 1, discarded: 0, failures: [] });
    expect(h.server.extractPrompts().length - extractsBefore).toBe(1);

    for (const id of old) {
      expect(nodeExists(h, id)).toBe(false);
      expect(archived(h, id)).toBe(true);
    }
    expect(archived(h, grandchild)).toBe(true);
    const fresh = lineageChildren(h, origin);
    expect(fresh.length).toBeGreaterThan(0);
    for (const id of fresh) expect(nodeRow(h, id).metadata[DERIVED_RULE_METADATA_KEY]).toBe(DERIVED_RULE_VERSION);
    const freshContents = fresh.map((id) => nodeRow(h, id).content);
    for (const sentence of NEW_SENTENCES) expect(freshContents).toContain(sentence);
    expect(h.db.query("SELECT content, metadata_json, updated_at FROM knowledge_nodes WHERE id = ?").get(origin)).toEqual(originBefore);
    expect(countOldRuleDerivatives(h.db)).toBe(0);
    expect(ledgerRow(h, origin)?.status).toBe("completed");

    const extractsAfterFirst = h.server.extractPrompts().length;
    expect(preview(h)).toMatchObject({ units: 0 });
    const second = await runRebuild(h);
    expect(second).toMatchObject({ state: "completed", processed: 0 });
    expect(h.server.extractPrompts().length).toBe(extractsAfterFirst);
  }, 180_000);

  test("3. 추출 요청에 500 → 옛 것 그대로, retryable_failure, 상한 뒤 terminal_failure, 그 뒤 요청 0", async () => {
    const h = makeRebuildHarness(embedder);
    const { origin, old } = await seedHumanMemo(h);
    h.extract = () => ({ kind: "status", status: 500, body: "test server error" });
    for (let attempt = 1; attempt <= TEST_RELIABILITY.maxAttemptsPerTarget; attempt += 1) {
      const status = await runRebuild(h);
      expect(status).toMatchObject({ state: "completed", processed: 1, rebuilt: 0 });
      expect(status.failures).toHaveLength(1);
      const row = ledgerRow(h, origin)!;
      if (attempt < TEST_RELIABILITY.maxAttemptsPerTarget) {
        expect(row).toMatchObject({ status: "retryable_failure", attempt_count: attempt });
        expect(preview(h)).toMatchObject({ units: 1 });
      } else {
        expect(row.status).toBe("terminal_failure");
      }
      for (const id of old) expect(nodeExists(h, id)).toBe(true);
    }
    expect(preview(h)).toMatchObject({ units: 0, skippedByLedger: 1 });
    const extractsBefore = h.server.extractPrompts().length;
    expect(await runRebuild(h)).toMatchObject({ processed: 0 });
    expect(h.server.extractPrompts().length).toBe(extractsBefore);
  }, 180_000);

  test("5. AI 기록 — decompose 끔이면 지우기만(추출 요청 0), 켬이면 다시 만든다", async () => {
    const off = makeRebuildHarness(embedder);
    const offOrigin = await saveOrigin(off, MEMO, { aiRecord: true });
    off.extract = replyAlways(OLD_SENTENCES);
    expect(await runBackfill(off)).toMatchObject({ failures: 0 });
    ageDerivatives(off);
    const offOld = lineageChildren(off, offOrigin);
    expect(offOld.length).toBeGreaterThan(0);
    expect(preview(off, "ai_clear_only")).toMatchObject({ units: 1, aiClearOnlyUnits: 1, unitsToRebuild: 0 });
    const extractsBefore = off.server.extractPrompts().length;
    expect(await runRebuild(off, "ai_clear_only")).toMatchObject({ state: "completed", clearedOnly: 1, rebuilt: 0, failures: [] });
    expect(off.server.extractPrompts().length).toBe(extractsBefore);
    for (const id of offOld) expect(archived(off, id)).toBe(true);
    expect(lineageChildren(off, offOrigin)).toEqual([]);

    const on = makeRebuildHarness(embedder, { decompose: true });
    const onOrigin = await saveOrigin(on, MEMO, { aiRecord: true });
    on.extract = replyAlways(OLD_SENTENCES);
    expect(await runBackfill(on)).toMatchObject({ failures: 0 });
    ageDerivatives(on);
    const onOld = lineageChildren(on, onOrigin);
    expect(preview(on, "ai_clear_only")).toMatchObject({ units: 0 });
    on.extract = replyAlways(NEW_SENTENCES);
    expect(await runRebuild(on)).toMatchObject({ state: "completed", rebuilt: 1, clearedOnly: 0, failures: [] });
    for (const id of onOld) expect(archived(on, id)).toBe(true);
    const contents = lineageChildren(on, onOrigin).map((id) => nodeRow(on, id).content);
    for (const sentence of NEW_SENTENCES) expect(contents).toContain(sentence);
  }, 180_000);

  test("6. 청크 있는 긴 원본 — 청크의 옛 문장만 바뀌고 청크·원본은 그대로", async () => {
    const h = makeRebuildHarness(embedder, { regexEnabled: false, chunking: SMALL_CHUNKING });
    const origin = await saveOrigin(h, LONG_PARAGRAPHS.join("\n\n"));
    const chunks = lineageChildren(h, origin).filter((id) => nodeRow(h, id).source_type === "document_chunk");
    expect(chunks).toHaveLength(LONG_PARAGRAPHS.length);
    h.extract = (prompt) => extractionReply([{ content: oldSentenceFor(prompt) }]);
    expect(await runBackfill(h)).toMatchObject({ failures: 0 });
    ageDerivatives(h);
    const oldByChunk = new Map(chunks.map((chunk) => [chunk, lineageChildren(h, chunk)]));
    for (const ids of oldByChunk.values()) expect(ids.length).toBeGreaterThan(0);
    const originBefore = h.db.query("SELECT content, metadata_json FROM knowledge_nodes WHERE id = ?").get(origin);
    expect(preview(h)).toMatchObject({ units: chunks.length, rechunkUnits: 0 });

    h.extract = (prompt) => extractionReply([{ content: `${oldSentenceFor(prompt)} (새 규칙)` }]);
    expect(await runRebuild(h)).toMatchObject({ state: "completed", rebuilt: chunks.length, rechunked: 0, failures: [] });
    for (const [chunk, oldIds] of oldByChunk) {
      expect(nodeExists(h, chunk)).toBe(true);
      for (const id of oldIds) expect(archived(h, id)).toBe(true);
      const fresh = lineageChildren(h, chunk);
      expect(fresh.length).toBeGreaterThan(0);
      for (const id of fresh) {
        expect(nodeRow(h, id).metadata[DERIVED_RULE_METADATA_KEY]).toBe(DERIVED_RULE_VERSION);
        expect(nodeRow(h, id).content.endsWith("(새 규칙)")).toBe(true);
      }
    }
    expect(h.db.query("SELECT content, metadata_json FROM knowledge_nodes WHERE id = ?").get(origin)).toEqual(originBefore);
  }, 180_000);

  test("7. 준비 뒤 본문을 고치면 결과를 버리고 지운 것 0, 원장 기록 없음", async () => {
    const h = makeRebuildHarness(embedder);
    const { origin, old } = await seedHumanMemo(h);
    h.extract = async () => {
      await withMemoryMutationLock(h.store, () => h.store.editNodeContent({ nodeId: origin, content: `${MEMO} 다음 회의는 목요일이다.` }));
      return extractionReply(NEW_SENTENCES.map((content) => ({ content })));
    };
    const status = await runRebuild(h);
    expect(status).toMatchObject({ state: "completed", processed: 1, discarded: 1, rebuilt: 0, failures: [] });
    for (const id of old) expect(archived(h, id)).toBe(false);
    expect(h.db.query("SELECT COUNT(*) AS n FROM knowledge_nodes_archive").get()).toEqual({ n: 0 });
    expect(ledgerRow(h, origin)).toBeNull();
  }, 180_000);

  test("9. 파생 선호 문장 — 사람 메모 것은 다시 만들어지고 AI 기록 것은 사라진다", async () => {
    const h = makeRebuildHarness(embedder, { regexEnabled: false });
    const human = await saveOrigin(h, PREFERENCE_MEMO);
    const ai = await saveOrigin(h, PREFERENCE_AI_RECORD, { aiRecord: true });
    h.extract = (prompt) => extractionReply([{ content: prompt.includes("다크 모드") ? OLD_HUMAN_PREF : OLD_AI_PREF, memoryType: "preference" }]);
    expect(await runBackfill(h)).toMatchObject({ failures: 0 });
    ageDerivatives(h);
    const humanOld = lineageChildren(h, human);
    const aiOld = lineageChildren(h, ai);
    expect(humanOld.length).toBe(1);
    expect(aiOld.length).toBe(1);

    h.extract = () => extractionReply([{ content: NEW_HUMAN_PREF, memoryType: "preference" }]);
    const extractsBefore = h.server.extractPrompts().length;
    expect(await runRebuild(h)).toMatchObject({ state: "completed", rebuilt: 1, clearedOnly: 1, failures: [] });
    expect(h.server.extractPrompts().length - extractsBefore).toBe(1);
    for (const id of [...humanOld, ...aiOld]) expect(archived(h, id)).toBe(true);
    const fresh = lineageChildren(h, human);
    expect(fresh.map((id) => nodeRow(h, id).content)).toEqual([NEW_HUMAN_PREF]);
    expect(lineageChildren(h, ai)).toEqual([]);
  }, 180_000);

  test("사용자가 철회한 손자가 옛 문장 아래에 있으면 LLM 요청 0·원장 기록 없이 이름 붙은 사유로 빠지고 terminal 이 되지 않는다(판정 R97-2)", async () => {
    const h = makeRebuildHarness(embedder);
    const { origin, old, grandchild } = await seedHumanMemo(h);
    h.db.query(`UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory', json(?)) WHERE id = ?`)
      .run(JSON.stringify({ status: "retracted", revision: 1 }), grandchild);
    const kept = old.filter((id) => id !== grandchild);
    expect(preview(h)).toMatchObject({
      units: 0,
      excluded: [{ reason: "user_withdrawn_descendant", label: DERIVED_REBUILD_EXCLUSION_LABELS.user_withdrawn_descendant, units: 1, unitIds: [origin] }],
    });

    h.extract = replyAlways(NEW_SENTENCES);
    const extractsBefore = h.server.extractPrompts().length;
    const status = await runRebuild(h);
    expect(status).toMatchObject({
      state: "completed", processed: 0, failures: [],
      excluded: [{ reason: "user_withdrawn_descendant", units: 1, unitIds: [origin] }],
    });
    expect(h.server.extractPrompts().length).toBe(extractsBefore);
    expect(ledgerRow(h, origin)).toBeNull();
    for (const id of [...kept, grandchild]) expect(nodeExists(h, id)).toBe(true);
  }, 180_000);

  test("준비 뒤 사용자가 옮길 손자를 철회하면 확정이 잠금 안에서 다시 보고 단위를 이름 붙은 사유로 건너뛴다 — 휴지통 0·원장 기록 없음·다음 미리보기 제외(판정 R98 F1ay)", async () => {
    const h = makeRebuildHarness(embedder);
    const { origin, old, grandchild } = await seedHumanMemo(h);
    // 계획 때는 손자가 철회되지 않아 옮길 목록에 든다.
    expect(preview(h)).toMatchObject({ units: 1, derivedToTrash: old.length });
    // 준비(LLM 요청) 도중 사용자가 실제 철회 경로로 손자를 거둔다 — 그 경로는 같은 쓰기 잠금을 잡는다.
    h.extract = async () => {
      const revision = readSharedMemory(nodeRow(h, grandchild).metadata).revision;
      await retractSharedMemory(h.store, {
        nodeId: grandchild, expectedRevision: revision, requestId: "f1ay-retract-grandchild", actor: TEST_AUTHOR,
      });
      return extractionReply(NEW_SENTENCES.map((content) => ({ content })));
    };
    const extractsBefore = h.server.extractPrompts().length;
    const status = await runRebuild(h);
    expect(h.server.extractPrompts().length - extractsBefore).toBe(1);
    expect(status).toMatchObject({
      state: "completed", processed: 1, rebuilt: 0, discarded: 0, failures: [],
      excluded: [{ reason: "user_withdrawn_descendant", units: 1, unitIds: [origin] }],
    });
    // 철회한 손자와 옛 노드는 그대로, 새 노드는 들어가지 않고, 원장에도 쓰지 않는다.
    for (const id of old) expect(nodeExists(h, id)).toBe(true);
    expect(nodeRow(h, grandchild).metadata.sharedMemory).toMatchObject({ status: "retracted" });
    expect(h.db.query("SELECT COUNT(*) AS n FROM knowledge_nodes_archive").get()).toEqual({ n: 0 });
    expect(lineageChildren(h, origin).sort((a, b) => a - b)).toEqual(old.filter((id) => id !== grandchild));
    expect(ledgerRow(h, origin)).toBeNull();
    // 다음 미리보기는 같은 사유로 이 단위를 뺀다.
    expect(preview(h)).toMatchObject({
      units: 0,
      excluded: [{ reason: "user_withdrawn_descendant", units: 1, unitIds: [origin] }],
    });
  }, 180_000);
});
