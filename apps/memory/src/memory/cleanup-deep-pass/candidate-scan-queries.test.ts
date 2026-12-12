/**
 * candidate-scan-queries.test.ts — 정리 후보 쿼리가 "걸러낸 뒤에" 자르는지 검증(설계 8.1, C-a).
 *
 * 실 SQLite(:memory:) + 실 추출기·실 결과 원장. 시험 자료는 전부 지어낸 글이다.
 * 재현: 앞쪽 N 개가 결과 원장에 이미 처리됨으로 올라 있으면, 옛 코드는 `LIMIT` 으로 앞 N 개만 읽은 뒤
 * 걸러 후보가 0 개였다. 이제는 뒤쪽 행이 후보가 된다. 쪽 크기(200)를 넘는 경우도 함께 본다.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../../db/migrations.ts";
import { SqliteMemoryStore } from "../../db/store.ts";
import { createEmbedder } from "../../embedding/factory.ts";
import { RegexL0Extractor } from "../regex-l0/extractor.ts";
import { collectPersonLinkCandidates } from "../person-link-candidate-query.ts";
import { findRegexMissedCandidates } from "./candidate-query.ts";
import { findChunkSummaryCandidates } from "./summary-candidate-query.ts";
import { CANDIDATE_SCAN_PAGE_SIZE } from "./candidate-scan.ts";
import { CLEANUP_STAGE_LLM_LIMITS } from "./stage-constants.ts";
import { regexFingerprint, summaryFingerprint } from "./stage-fingerprint.ts";
import { recordStageSuccess } from "./stage-results-ledger.ts";

const REGEX_VERSION = CLEANUP_STAGE_LLM_LIMITS.regex_strengthen.stageVersion;
const SUMMARY_VERSION = CLEANUP_STAGE_LLM_LIMITS.summary.stageVersion;
const PERSON_VERSION = CLEANUP_STAGE_LLM_LIMITS.person_link.stageVersion;
/** 쪽 하나를 넘겨 두 번째·세 번째 쪽까지 읽게 만드는 행 수. */
const MULTI_PAGE_ROWS = CANDIDATE_SCAN_PAGE_SIZE * 2 + 50;

let db: Database;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
});
afterEach(() => db.close());

/** 분 단위로 늘어나는 정렬용 시각(KST 문자열). */
function stamp(i: number): string {
  const total = 10 * 60 + i;
  const h = String(Math.floor(total / 60) % 24).padStart(2, "0");
  const m = String(total % 60).padStart(2, "0");
  const day = String(1 + Math.floor(total / 1440)).padStart(2, "0");
  return `2026-07-${day} ${h}:${m}:00`;
}

function insertNode(
  content: string,
  sourceType: string,
  createdAt: string,
  metadata: Record<string, unknown> = {},
  access?: { lastAccessedAt: string; accessCount: number },
): number {
  const info = db
    .prepare(
      `INSERT INTO knowledge_nodes (content, source_type, created_at, last_accessed_at, access_count, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      content,
      sourceType,
      createdAt,
      access?.lastAccessedAt ?? createdAt,
      access?.accessCount ?? 0,
      JSON.stringify(metadata),
    );
  return Number(info.lastInsertRowid);
}

function mergeChild(rawId: number, content: string, sourceType = "llm_extract"): void {
  const childId = insertNode(content, sourceType, "2026-07-01 00:00:01");
  db.prepare(
    "INSERT INTO knowledge_edges (source_id, target_id, relation, provenance, source_node_id) VALUES (?, ?, 'merged_into', 'user_input', NULL)",
  ).run(childId, rawId);
}

function ledgerDone(
  stage: "regex_strengthen" | "summary" | "person_link",
  targetKey: string,
  inputFingerprint: string,
  stageVersion: number,
): void {
  recordStageSuccess(db, { stage, targetKey, inputFingerprint, stageVersion, noop: false });
}

// ── 정규식 강화 ───────────────────────────────────────────────────────────────

function makeExtractor(): RegexL0Extractor {
  return new RegexL0Extractor({ patternPaths: [], boosterPaths: [], langs: ["ko"] });
}

/** 정규식 0매치 raw 를 count 개 만든다(모두 llm_extract 자식 하나씩). 접근 기록 기본값. */
function makeMissedRaws(count: number): number[] {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    const id = insertNode(`그냥 그랬던 하루 ${i}`, "auto_capture", stamp(i));
    mergeChild(id, `하루 ${i}`);
    ids.push(id);
  }
  return ids;
}

function markRegexDone(ids: readonly number[]): void {
  for (const id of ids) {
    const row = db.prepare("SELECT content FROM knowledge_nodes WHERE id = ?").get(id) as {
      content: string;
    };
    ledgerDone("regex_strengthen", String(id), regexFingerprint({ content: row.content }), REGEX_VERSION);
  }
}

describe("findRegexMissedCandidates — 걸러낸 뒤에 자른다", () => {
  test("재현: 앞 50개가 원장에서 처리됨이면 60개 중 뒤 10개가 후보가 된다", () => {
    const ext = makeExtractor();
    expect(ext.extract("그냥 그랬던 하루 0").candidates.length).toBe(0);
    const ids = makeMissedRaws(60);
    markRegexDone(ids.slice(0, 50));

    const got = findRegexMissedCandidates(db, ext, 50, REGEX_VERSION);

    expect(got.map((c) => c.id)).toEqual(ids.slice(50));
    expect(got[0]?.targetKey).toBe(String(ids[50]));
    expect(got[0]?.stageVersion).toBe(REGEX_VERSION);
    expect(got[0]?.inputFingerprint).toBe(regexFingerprint({ content: "그냥 그랬던 하루 50" }));
  });

  test("쪽 크기를 넘는 앞쪽 행이 전부 걸러져도 뒤 행이 후보가 되고, limit 에서 멈춘다", () => {
    const ext = makeExtractor();
    const ids = makeMissedRaws(MULTI_PAGE_ROWS);
    markRegexDone(ids.slice(0, CANDIDATE_SCAN_PAGE_SIZE + 20));

    const got = findRegexMissedCandidates(db, ext, 15, REGEX_VERSION);

    expect(got.map((c) => c.id)).toEqual(
      ids.slice(CANDIDATE_SCAN_PAGE_SIZE + 20, CANDIDATE_SCAN_PAGE_SIZE + 35),
    );
  });

  test("정렬 값(접근순 계산식)이 id 순서와 달라도 쪽 경계를 넘어 정렬 순서대로 읽는다", () => {
    const ext = makeExtractor();
    // 만든 순서(id)와 반대로, 나중에 만든 raw 가 더 오래전에 마지막으로 열렸다.
    const ids: number[] = [];
    for (let i = 0; i < MULTI_PAGE_ROWS; i++) {
      const id = insertNode(`그냥 그랬던 하루 ${i}`, "auto_capture", stamp(0), {}, {
        lastAccessedAt: stamp(MULTI_PAGE_ROWS - i),
        accessCount: 0,
      });
      mergeChild(id, `하루 ${i}`);
      ids.push(id);
    }
    const accessOrder = [...ids].reverse(); // 접근 시각이 오래된 것 = 나중에 만든 것부터
    markRegexDone(accessOrder.slice(0, CANDIDATE_SCAN_PAGE_SIZE + 10));

    const got = findRegexMissedCandidates(db, ext, 5, REGEX_VERSION);

    expect(got.map((c) => c.id)).toEqual(
      accessOrder.slice(CANDIDATE_SCAN_PAGE_SIZE + 10, CANDIDATE_SCAN_PAGE_SIZE + 15),
    );
  });

  test("전부 걸러지면 빈 목록(끝까지 읽고 멈춘다)", () => {
    const ext = makeExtractor();
    const ids = makeMissedRaws(MULTI_PAGE_ROWS);
    markRegexDone(ids);
    expect(findRegexMissedCandidates(db, ext, 10, REGEX_VERSION)).toEqual([]);
  });
});

// ── 청크 요약 ─────────────────────────────────────────────────────────────────

const ATOMIC_THRESHOLD = 2;

function makeChunks(count: number): number[] {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    const id = insertNode(`조각 본문 ${i}`, "document_chunk", stamp(i), {
      parentId: `doc_${Math.floor(i / 10)}`,
      chunkIndex: i % 10,
    });
    mergeChild(id, `요점 ${i} 가`);
    mergeChild(id, `요점 ${i} 나`);
    ids.push(id);
  }
  return ids;
}

function markSummaryDone(ids: readonly number[]): void {
  for (const id of ids) {
    const content = (
      db.prepare("SELECT content FROM knowledge_nodes WHERE id = ?").get(id) as { content: string }
    ).content;
    const atomics = (
      db
        .prepare(
          `SELECT child.content AS content FROM knowledge_edges e
             JOIN knowledge_nodes child ON child.id = e.source_id
            WHERE e.target_id = ? AND e.relation = 'merged_into' AND child.source_type = 'llm_extract'
            ORDER BY child.id ASC`,
        )
        .all(id) as Array<{ content: string }>
    ).map((r) => r.content);
    ledgerDone("summary", String(id), summaryFingerprint({ chunkContent: content, atomics }), SUMMARY_VERSION);
  }
}

describe("findChunkSummaryCandidates — 걸러낸 뒤에 자른다", () => {
  test("재현: 원장 없이 부르면 앞 N개가, 원장을 주면 처리된 앞쪽을 건너뛴 뒤쪽이 나온다", () => {
    const ids = makeChunks(60);
    markSummaryDone(ids.slice(0, 50));

    const raw = findChunkSummaryCandidates(db, ATOMIC_THRESHOLD, 50);
    expect(raw.map((c) => c.chunkId)).toEqual(ids.slice(0, 50));

    const kept = findChunkSummaryCandidates(db, ATOMIC_THRESHOLD, 50, { stageVersion: SUMMARY_VERSION });
    expect(kept.map((c) => c.chunkId)).toEqual(ids.slice(50));
    expect(kept[0]?.atomics).toEqual(["요점 50 가", "요점 50 나"]);
  });

  test("쪽 크기를 넘는 앞쪽이 전부 처리됐어도 뒤쪽이 후보가 된다", () => {
    const ids = makeChunks(MULTI_PAGE_ROWS);
    markSummaryDone(ids.slice(0, CANDIDATE_SCAN_PAGE_SIZE + 30));

    const kept = findChunkSummaryCandidates(db, ATOMIC_THRESHOLD, 10, { stageVersion: SUMMARY_VERSION });

    expect(kept.map((c) => c.chunkId)).toEqual(
      ids.slice(CANDIDATE_SCAN_PAGE_SIZE + 30, CANDIDATE_SCAN_PAGE_SIZE + 40),
    );
  });
});

// ── 사람 연결 ─────────────────────────────────────────────────────────────────

describe("collectPersonLinkCandidates — 걸러낸 뒤에 자른다", () => {
  let store: SqliteMemoryStore;
  beforeEach(() => {
    // 후보 조회 경로는 사람 목록·SQLite 만 읽는다 — 임베딩 모델은 올리지 않는다.
    store = new SqliteMemoryStore(db, createEmbedder({ model: "bge-m3" }));
    db.prepare("INSERT INTO persons (person_id, display_name) VALUES ('psn_scanfixture', '서하준')").run();
  });

  function makeMemos(count: number): number[] {
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(
        insertNode(`서하준과 나눈 이야기 ${i}`, "llm_extract", stamp(i), { personCandidates: ["서하준"] }),
      );
    }
    return ids;
  }

  const collect = (batchSize: number, nodeIds?: readonly number[]) =>
    collectPersonLinkCandidates({
      db,
      store,
      batchSize,
      stageVersion: PERSON_VERSION,
      ...(nodeIds ? { nodeIds } : {}),
    });

  async function markPersonDone(count: number, ids: readonly number[]): Promise<void> {
    const all = await collect(ids.length);
    for (const row of all.rows.slice(0, count)) {
      ledgerDone("person_link", row.targetKey, row.inputFingerprint, row.stageVersion);
    }
  }

  test("재현: 앞 50개가 원장에서 처리됨이면 60개 중 뒤 10개가 후보가 된다", async () => {
    const ids = makeMemos(60);
    await markPersonDone(50, ids);

    const { rows } = await collect(50);

    expect(rows.map((r) => r.id)).toEqual(ids.slice(50));
  });

  test("쪽 크기를 넘는 앞쪽이 전부 처리됐어도 뒤쪽이 후보가 되고 limit 에서 멈춘다", async () => {
    const ids = makeMemos(MULTI_PAGE_ROWS);
    await markPersonDone(CANDIDATE_SCAN_PAGE_SIZE + 25, ids);

    const { rows } = await collect(7);

    expect(rows.map((r) => r.id)).toEqual(
      ids.slice(CANDIDATE_SCAN_PAGE_SIZE + 25, CANDIDATE_SCAN_PAGE_SIZE + 32),
    );
  });

  test("이름 언급이 없어 걸러지는 앞쪽 글이 많아도 뒤쪽 후보를 놓치지 않는다", async () => {
    for (let i = 0; i < CANDIDATE_SCAN_PAGE_SIZE + 10; i++) {
      insertNode(`아무 사람도 안 나오는 글 ${i}`, "llm_extract", stamp(i));
    }
    const target = insertNode("서하준을 길에서 만났다", "llm_extract", stamp(CANDIDATE_SCAN_PAGE_SIZE + 10));

    const { rows } = await collect(3);

    expect(rows.map((r) => r.id)).toEqual([target]);
  });

  test("nodeIds 로 범위를 정하면 그 글만, 원장에서 처리된 것을 뺀 결과를 돌려준다", async () => {
    const ids = makeMemos(8);
    await markPersonDone(2, ids);

    const { rows } = await collect(3, [ids[0]!, ids[1]!, ids[5]!]);

    expect(rows.map((r) => r.id)).toEqual([ids[5]!]);
  });
});
