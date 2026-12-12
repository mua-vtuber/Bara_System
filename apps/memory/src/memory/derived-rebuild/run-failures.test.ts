/**
 * memory/derived-rebuild/run-failures.test.ts — 파생물 다시 만들기의 재청크와 실패 갈래(2026-12-08 단계 F 설계 3.9 의 4·10·11).
 *
 * 실제 파일 SQLite + 실제 bge-m3 + 실제 MemoryExtractor·OllamaClient 가 시험 안 로컬 HTTP 서버를 부른다
 * (test-utils/derived-rebuild-harness.ts). 실패는 모두 실제로 일어나는 실패다: 시험 서버가 응답 도중 연결을 끊음, 보관
 * 표(knowledge_nodes_archive)의 기본 키 충돌, DB 벡터 차원(384)과 임베더 차원(1024)의 차이, HTTP 401. 시험 글은 모두
 * 지어낸 글이다.
 */

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { DERIVED_RULE_METADATA_KEY, DERIVED_RULE_VERSION } from "../derived-node.ts";
import { extractionReply } from "../../test-utils/derived-rebuild-chat-server.ts";
import {
  ageDerivatives,
  archived,
  DEFAULT_CHUNKING,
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
  type RebuildHarness,
} from "../../test-utils/derived-rebuild-harness.ts";

const LONG_PARAGRAPHS = [
  "개정 결정문은 화요일 오전 창구를 쓴다. 금요일 배포는 멈춘다.",
  "롤백 담당은 플랫폼팀이 맡는다. 알림은 메일로 보낸다.",
  "점검 목록은 배포 당일 아침에 본다. 결과는 채널에 남긴다.",
];
const MEMO = "회의 메모를 정리했다. 앞으로 디스코드 봇 자동 추출 끄기로 확정. 회의록은 앞으로 공용 위키에 올리기로 확정했다.";
const OLD_SENTENCE = "배포 결정문은 창구와 담당을 정한다";
/** 다른 기억 — 첫 청크의 추출 문장과 본문이 같아 흡수 대상으로 골라진다. */
const ABSORB_TARGET_TEXT = "배포 창구는 화요일 오전으로 바뀌었다";
/** 12,000자를 넘기는 지어낸 코드 — 함수 정의를 줄마다 하나씩. */
const CODE_TEXT = Array.from({ length: 400 }, (_, index) =>
  `function stepValue${index}(input) { return input * ${index} + ${index % 7}; }`).join("\n");

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});
afterEach(async () => {
  await disposeRebuildHarnesses();
});

/**
 * 청크 없이 저장된 긴 원본과 그 옛 LLM 문장 — 청크를 만들기 전에 저장된 옛 자료 모양이다. 저장 통로와 백필은 지금 기준으로
 * 청크를 나누므로 원본과 옛 문장(원본의 추출 자식, merged_into / llm)을 저장소에 직접 넣는다. 다시 만들기의 청크 기준은 chunking.
 */
async function seedUnchunkedLong(
  h: RebuildHarness, content: string, chunking: RebuildHarness["chunking"],
): Promise<{ origin: number; old: number[] }> {
  const origin = await h.store.addNode({ content, sourceType: "auto_capture", author: TEST_AUTHOR, platform: "discord" });
  const sentence = await h.store.addNode({
    content: OLD_SENTENCE, sourceType: "llm_extract", author: TEST_AUTHOR, platform: "discord",
    metadata: { source: "llm_extract" },
    provenance: { kind: "derived", parentId: origin, relation: "merged_into", edgeProvenance: "llm_extract" },
  });
  ageDerivatives(h);
  expect(lineageChildren(h, origin)).toEqual([sentence]);
  h.chunking = chunking;
  return { origin, old: [sentence] };
}

/** 보관 표에 같은 번호 행을 미리 넣는다 — 휴지통 옮기기가 그 번호에서 기본 키 충돌(SQLITE_CONSTRAINT_PRIMARYKEY)로 던진다. */
function blockArchiveId(h: RebuildHarness, id: number): void {
  h.db.query(`INSERT INTO knowledge_nodes_archive (id, content, memory_type, source_type, importance, confidence, created_at,
    last_accessed_at) VALUES (?, '보관 표를 막는 지어낸 행', 'fact', 'llm_extract', 0.5, 0.7, '2026-01-01 00:00:00', '2026-01-01 00:00:00')`).run(id);
}

describe("파생물 다시 만들기 — 재청크와 실패", () => {
  test("4가. 준비 단계 — 시험 서버가 둘째 청크 요청에서 연결을 끊으면 옛 것이 그대로이고 원본은 다음 미리보기에도 대상", async () => {
    const h = makeRebuildHarness(embedder, { regexEnabled: false });
    const { origin, old } = await seedUnchunkedLong(h, LONG_PARAGRAPHS.join("\n\n"), SMALL_CHUNKING);
    expect(preview(h)).toMatchObject({ units: 1, rechunkUnits: 1 });
    const nodesBefore = h.db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get();
    const firstIndex = h.server.extractPrompts().length;
    h.extract = (_prompt, index) => (index === firstIndex + 1 ? { kind: "drop" } : extractionReply([{ content: "새 문장" }]));

    const status = await runRebuild(h);
    expect(status).toMatchObject({ state: "completed", processed: 1, rebuilt: 0, rechunked: 0 });
    expect(status.failures).toHaveLength(1);
    expect(h.server.extractPrompts().length - firstIndex).toBe(2);
    // 끊긴 응답은 OllamaClient 가 일시 실패로 던진다 — 원장은 시도 1 의 retryable_failure, 다시 시도할 시각은 지금이다.
    expect(ledgerRow(h, origin)).toMatchObject({ status: "retryable_failure", attempt_count: 1 });
    for (const id of old) expect(nodeExists(h, id)).toBe(true);
    expect(lineageChildren(h, origin)).toEqual(old);
    expect(h.db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get()).toEqual(nodesBefore);
    expect(preview(h)).toMatchObject({ units: 1, rechunkUnits: 1 });
  }, 180_000);

  test("4나. 확정 단계 — 같은 트랜잭션의 실제 제약 위반이면 새로 넣은 것까지 되돌아가고 다음 미리보기에도 대상, 막은 행을 치우면 다음 실행에서 완료", async () => {
    const h = makeRebuildHarness(embedder);
    const origin = await saveOrigin(h, MEMO);
    h.extract = () => extractionReply([{ content: "디스코드 봇 자동 추출을 끈다" }]);
    expect(await runBackfill(h)).toMatchObject({ failures: 0 });
    ageDerivatives(h);
    const old = lineageChildren(h, origin);
    blockArchiveId(h, old[0]!);
    const nodesBefore = h.db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get();
    h.extract = () => extractionReply([{ content: "디스코드 봇의 자동 추출은 꺼 둔다" }]);

    const failed = await runRebuild(h);
    expect(failed.failures).toHaveLength(1);
    expect(failed.failures[0]!.reason).toContain("retryable");
    expect(h.db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get()).toEqual(nodesBefore);
    for (const id of old) expect(nodeExists(h, id)).toBe(true);
    expect(ledgerRow(h, origin)).toMatchObject({ status: "retryable_failure", attempt_count: 1 });
    expect(preview(h)).toMatchObject({ units: 1 });

    h.db.query("DELETE FROM knowledge_nodes_archive WHERE id = ?").run(old[0]!);
    expect(await runRebuild(h)).toMatchObject({ state: "completed", rebuilt: 1, failures: [] });
    for (const id of old) expect(archived(h, id)).toBe(true);
    expect(ledgerRow(h, origin)?.status).toBe("completed");
  }, 180_000);

  test("10. 재청크 — 청크 없는 코드 12,000자 원본에 청크가 생기고 청크마다 추출, 원본 본문은 그대로", async () => {
    expect(CODE_TEXT.length).toBeGreaterThan(12_000);
    const h = makeRebuildHarness(embedder, { regexEnabled: false });
    const { origin, old } = await seedUnchunkedLong(h, CODE_TEXT, DEFAULT_CHUNKING);
    const originBefore = h.db.query("SELECT content FROM knowledge_nodes WHERE id = ?").get(origin);
    expect(preview(h)).toMatchObject({ units: 1, rechunkUnits: 1, derivedToTrash: old.length });
    const firstIndex = h.server.extractPrompts().length;
    h.extract = (_prompt, index) => extractionReply([{ content: `코드 조각 ${index - firstIndex} 은 단계 함수를 정의한다` }]);

    expect(await runRebuild(h)).toMatchObject({ state: "completed", rebuilt: 1, rechunked: 1, failures: [] });
    const chunks = lineageChildren(h, origin).filter((id) => nodeRow(h, id).source_type === "document_chunk");
    expect(chunks.length).toBeGreaterThan(1);
    expect(h.server.extractPrompts().length - firstIndex).toBe(chunks.length);
    for (const chunk of chunks) {
      expect(nodeRow(h, chunk).metadata.extracted).toBe(1);
      expect(lineageChildren(h, chunk).length).toBe(1);
    }
    for (const id of old) expect(archived(h, id)).toBe(true);
    expect(h.db.query("SELECT content FROM knowledge_nodes WHERE id = ?").get(origin)).toEqual(originBefore);
  }, 300_000);

  test("11가. 결정적 저장 실패(DB 벡터 차원 384 ≠ 임베더 1024) → 첫 실패에서 바로 terminal_failure", async () => {
    const h = makeRebuildHarness(embedder, { regexEnabled: false, embeddingDim: 384 });
    // 임베더와 DB 차원이 달라 저장 통로로는 넣지 못한다 — 옛 자료 모양(벡터 없는 AI 기록과 옛 문장)을 SQL 로 넣는다.
    const origin = Number(h.db.query(`INSERT INTO knowledge_nodes (content, source_type, author, platform, metadata_json)
      VALUES (?, 'auto_capture', 'owner', 'discord', ?)`).run(LONG_PARAGRAPHS.join("\n\n"), JSON.stringify({ tags: ["AI기록"] })).lastInsertRowid);
    const sentence = Number(h.db.query(`INSERT INTO knowledge_nodes (content, source_type, author, platform, metadata_json)
      VALUES (?, 'llm_extract', 'owner', 'discord', '{"source":"llm_extract"}')`).run(OLD_SENTENCE).lastInsertRowid);
    h.db.query(`INSERT INTO knowledge_edges (source_id, target_id, relation, provenance, weight)
      VALUES (?, ?, 'merged_into', 'llm', 1.0)`).run(sentence, origin);
    h.chunking = SMALL_CHUNKING;
    expect(preview(h)).toMatchObject({ units: 1, rechunkUnits: 1, aiClearOnlyUnits: 1 });

    const status = await runRebuild(h);
    expect(status.failures).toHaveLength(1);
    expect(status.failures[0]!.reason).toContain("terminal");
    expect(ledgerRow(h, origin)?.status).toBe("terminal_failure");
    expect(nodeExists(h, sentence)).toBe(true);
    expect(preview(h)).toMatchObject({ units: 0, skippedByLedger: 1 });
  }, 120_000);

  test("11나. 모델 인증 오류(401) → 원장에 쓰지 않아 단위 시도 수 0, 옛 것 그대로", async () => {
    const h = makeRebuildHarness(embedder);
    const origin = await saveOrigin(h, MEMO);
    h.extract = () => extractionReply([{ content: "디스코드 봇 자동 추출을 끈다" }]);
    expect(await runBackfill(h)).toMatchObject({ failures: 0 });
    ageDerivatives(h);
    const old = lineageChildren(h, origin);
    h.extract = () => ({ kind: "status", status: 401, body: "unauthorized" });

    const status = await runRebuild(h);
    expect(status.failures).toHaveLength(1);
    expect(status.failures[0]!.reason).toContain("breaker");
    expect(ledgerRow(h, origin)).toBeNull();
    for (const id of old) expect(nodeExists(h, id)).toBe(true);
    expect(preview(h)).toMatchObject({ units: 1 });
  }, 180_000);

  test("재청크 — 원본을 통째로 추출한 새 규칙 문장도 옮기고, 청크 문장이 그 문장에 흡수되지 않는다(판정 R97-1)", async () => {
    const h = makeRebuildHarness(embedder, { regexEnabled: false });
    const origin = await h.store.addNode({
      content: LONG_PARAGRAPHS.join("\n\n"), sourceType: "auto_capture", author: TEST_AUTHOR, platform: "discord",
    });
    // 청크 기준을 낮추기 전에 원본 통째로 뽑힌 새 규칙 문장(표지 있음).
    const whole = await h.store.addNode({
      content: OLD_SENTENCE, sourceType: "llm_extract", author: TEST_AUTHOR, platform: "discord",
      metadata: { source: "llm_extract", [DERIVED_RULE_METADATA_KEY]: DERIVED_RULE_VERSION },
      provenance: { kind: "derived", parentId: origin, relation: "merged_into", edgeProvenance: "llm_extract" },
    });
    h.chunking = SMALL_CHUNKING;
    expect(preview(h)).toMatchObject({ units: 1, rechunkUnits: 1, derivedToTrash: 1 });
    const firstIndex = h.server.extractPrompts().length;
    // 첫 청크가 같은 문장을 다시 뽑는다 — 옛 문장이 흡수 대상에 남아 있으면 새 문장이 생기지 않는다.
    h.extract = (_prompt, index) => extractionReply([{ content: index === firstIndex ? OLD_SENTENCE : `청크 ${index - firstIndex} 의 새 문장` }]);

    expect(await runRebuild(h)).toMatchObject({ state: "completed", rebuilt: 1, rechunked: 1, failures: [] });
    expect(archived(h, whole)).toBe(true);
    const chunks = lineageChildren(h, origin).filter((id) => nodeRow(h, id).source_type === "document_chunk");
    expect(chunks.length).toBeGreaterThan(1);
    expect(lineageChildren(h, origin)).toEqual(chunks);
    const chunkSentences = chunks.flatMap((chunk) => lineageChildren(h, chunk)).map((id) => nodeRow(h, id).content);
    expect(chunkSentences).toContain(OLD_SENTENCE);
  }, 180_000);

  test("준비와 확정 사이에 흡수 대상이 휴지통으로 가면 retryable 로 남기고 다음 실행에서 다시 계획해 완료(판정 R97-3)", async () => {
    const h = makeRebuildHarness(embedder, { regexEnabled: false });
    const target = await saveOrigin(h, ABSORB_TARGET_TEXT);
    const { origin, old } = await seedUnchunkedLong(h, LONG_PARAGRAPHS.join("\n\n"), SMALL_CHUNKING);
    const firstIndex = h.server.extractPrompts().length;
    h.extract = async (_prompt, index) => {
      // 첫 청크의 문장은 target 과 본문이 같아 준비 단계가 target 을 흡수 대상으로 고른다. 둘째 청크 요청이 오면(첫 청크의
      // 준비가 끝난 뒤) target 을 휴지통으로 옮긴다 — 확정 전에 흡수 대상이 사라진다.
      if (index === firstIndex + 1) await h.store.trashNodes([target], "selected_only");
      return extractionReply([{ content: index === firstIndex ? ABSORB_TARGET_TEXT : `청크 ${index - firstIndex} 의 새 문장` }]);
    };

    const failed = await runRebuild(h);
    expect(failed.failures).toHaveLength(1);
    expect(failed.failures[0]!.reason).toContain("retryable");
    expect(failed.failures[0]!.reason).toContain(String(target));
    expect(archived(h, target)).toBe(true);
    expect(ledgerRow(h, origin)).toMatchObject({ status: "retryable_failure", attempt_count: 1 });
    for (const id of old) expect(nodeExists(h, id)).toBe(true);
    expect(preview(h)).toMatchObject({ units: 1, rechunkUnits: 1 });

    h.extract = (_prompt, index) => extractionReply([{ content: `다시 뽑은 문장 ${index}` }]);
    expect(await runRebuild(h)).toMatchObject({ state: "completed", rebuilt: 1, rechunked: 1, failures: [] });
    for (const id of old) expect(archived(h, id)).toBe(true);
    expect(ledgerRow(h, origin)?.status).toBe("completed");
  }, 180_000);
});
