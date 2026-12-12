/**
 * search-repo-filters.kind-status.test.ts — 종류(inputKind)·상태(status) 통과 Set(2026-12-08 단계 E 설계 5.2~5.4, 작업 E2a).
 *
 * 실제 SQLite(:memory:) + 실제 bge-m3 + 실제 저장 경로(saveTextInput). 글은 모두 지어낸 것이다.
 *   - 결정으로 저장한 긴 글: 원본 + 청크 + 정규식 조각. 파생물의 종류는 원본 값으로 판정된다.
 *   - 일반(general)으로 저장한 짧은 글, 종류 칸이 없는 옛 글, 상태를 직접 바꾼 글.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../migrations.ts";
import { SqliteMemoryStore } from "../store.ts";
import { saveTextInput } from "../../server-internal/save-input.ts";
import { RegexL0Extractor } from "../../memory/regex-l0/extractor.ts";
import { createTestConflictScan } from "../../test-utils/conflict-scan-queue.ts";
import type { ConflictScanQueue } from "../../memory/conflict-scan-queue.ts";
import { INPUT_KIND_METADATA_KEY, INPUT_KINDS, type InputKind } from "../../memory/input-kind.ts";

const OWNER = "owner";
const PARAGRAPH_CHUNKING = { tokenCap: 80, minChunkTokens: 1 };
const REGEX_SENTENCE = "주간 점검표는 앞으로 금요일 아침에 올리기로 확정했다.";
const PARAGRAPHS = [
  "첫 문단은 창고 정리 순서를 적는다. 선반은 위에서 아래로 비운다.",
  `둘째 문단은 결론을 적는다. ${REGEX_SENTENCE}`,
  "셋째 문단은 남은 일을 적는다. 라벨 프린터 잉크를 다음 주에 주문한다.",
];

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
let queue: ConflictScanQueue;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
  queue = createTestConflictScan(store, embedder);
});
afterEach(async () => {
  await queue.stop();
  db.close();
});

async function saveLong(inputKind: InputKind) {
  return saveTextInput(store, {
    content: PARAGRAPHS.join("\n\n"), source: "dashboard:manual", author: OWNER, force: true, aiRecordsDecompose: false,
    chunking: PARAGRAPH_CHUNKING, regexL0: new RegexL0Extractor({ patternPaths: [], boosterPaths: [], userRepo: undefined, langs: ["ko"] }),
    regexEnabled: true, conflictScan: queue, inputKind,
  });
}

async function saveShort(content: string, inputKind: InputKind) {
  const saved = await saveTextInput(store, {
    content, source: "dashboard:manual", author: OWNER, force: true, aiRecordsDecompose: false,
    duplicateCheck: { enabled: false }, conflictScan: queue, inputKind,
  });
  return saved.originNodeId!;
}

describe("selectNodeIdsByOriginInputKind", () => {
  test("결정으로 저장한 긴 글의 청크·조각이 [decision] 에 들고, 일반 글은 안 든다", async () => {
    const decision = await saveLong("decision");
    expect(decision.chunkNodeIds.length).toBeGreaterThan(1);
    expect(decision.extracted.length).toBeGreaterThan(0);
    const general = await saveShort("회의실 예약은 총무팀 달력에서 한다.", "general");

    // 청크가 종류를 물려받지 않는 경우에도 원본 값으로 판정돼야 한다 — 칸을 지워 그 상황을 만든다.
    for (const chunkId of decision.chunkNodeIds) {
      db.run(`UPDATE knowledge_nodes SET metadata_json = json_remove(metadata_json, '$.${INPUT_KIND_METADATA_KEY}') WHERE id = ?`, [chunkId]);
    }
    for (const chunkId of decision.chunkNodeIds) {
      const row = db.query(`SELECT metadata_json ->> '$.${INPUT_KIND_METADATA_KEY}' AS kind FROM knowledge_nodes WHERE id = ?`).get(chunkId) as { kind: string | null };
      expect(row.kind).toBeNull();
    }

    const picked = store.selectNodeIdsByOriginInputKind(["decision"]);
    expect(picked.has(decision.originNodeId!)).toBe(true);
    for (const id of [...decision.chunkNodeIds, ...decision.extracted]) expect(picked.has(id)).toBe(true);
    expect(picked.has(general)).toBe(false);

    const generalOnly = store.selectNodeIdsByOriginInputKind(["general"]);
    expect([...generalOnly]).toEqual([general]);
  });

  test("종류 칸이 없는 옛 글은 어느 종류에도 들지 않는다", async () => {
    const old = await store.addNode({ content: "종류 칸이 생기기 전에 저장한 옛 메모", sourceType: "auto_capture" });
    const all = store.selectNodeIdsByOriginInputKind(INPUT_KINDS);
    expect(all.has(old)).toBe(false);
  });

  test("여러 종류를 주면 합집합이다", async () => {
    const decision = await saveShort("배포는 금요일에 하지 않기로 했다.", "decision");
    const idea = await saveShort("알림 소리를 고를 수 있게 하면 어떨까.", "idea");
    const question = await saveShort("백업은 어디까지 되어 있을까.", "question");
    const picked = store.selectNodeIdsByOriginInputKind(["decision", "idea"]);
    expect(picked.has(decision)).toBe(true);
    expect(picked.has(idea)).toBe(true);
    expect(picked.has(question)).toBe(false);
  });

  test("원본을 못 찾는 파생물(부모 엣지 없음)은 어느 종류에도 들지 않는다", async () => {
    const orphan = await store.addNode({
      content: "부모 없는 청크", sourceType: "document_chunk",
      metadata: { [INPUT_KIND_METADATA_KEY]: "decision" },
    });
    const picked = store.selectNodeIdsByOriginInputKind(["decision"]);
    expect(picked.has(orphan)).toBe(false);
  });
});

describe("selectNodeIdsByStatus", () => {
  test("상태 칸이 없는 행은 active 로 본다", async () => {
    const plain = await saveShort("상태 칸이 없는 글", "general");
    db.run(`UPDATE knowledge_nodes SET metadata_json = json_remove(metadata_json, '$.sharedMemory') WHERE id = ?`, [plain]);
    expect(store.selectNodeIdsByStatus(["active"]).has(plain)).toBe(true);
    expect(store.selectNodeIdsByStatus(["disputed", "retracted"]).has(plain)).toBe(false);
  });

  test("노드 자신의 상태로 가르고, 목록은 합집합이다", async () => {
    const a = await saveShort("상태 시험 글 하나", "general");
    const b = await saveShort("상태 시험 글 둘", "general");
    db.run(
      `UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory.status', 'disputed') WHERE id = ?`,
      [b],
    );
    expect(store.selectNodeIdsByStatus(["active"]).has(a)).toBe(true);
    expect(store.selectNodeIdsByStatus(["active"]).has(b)).toBe(false);
    expect([...store.selectNodeIdsByStatus(["disputed"])]).toEqual([b]);
    const both = store.selectNodeIdsByStatus(["active", "disputed"]);
    expect(both.has(a) && both.has(b)).toBe(true);
  });
});
