/**
 * metadata-infer-cycle.evidence.test.ts — 맥락 추론이 근거로 쓰는 장소·시각의 출처 검증(F2d).
 *
 * 결점: 이웃 메모에 추출 AI·정리 승인이 붙인 장소·시각까지 근거로 써서, AI 가 추론한 값이
 * 같은 세션의 다른 메모로 번졌다. 고친 뒤에는 글에 적힌 값만 근거가 된다.
 *   - 장소: 연결 출처가 user_input(단독 `#장소:값`) 또는 hashtag(콜론 사슬)인 연결만.
 *   - 시각: fieldSources.event_at = direct(`#날짜:`·입력 폼 날짜)인 값만.
 *
 * 실 `:memory:` SQLite + 실 SqliteMemoryStore + 실 bge-m3 로 돌고, 장소·시각은 실제 저장 경로
 * (해시태그 배선, setPlace, setEventAt, 항목 자동 등록 적용)로 만든다. LLM 자리에는 고정 응답을
 * 내는 함수를 넘긴다(인터페이스 가짜 구현체가 아니다).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { createEmbedder, embeddingDimensionOf } from "../embedding/factory.ts";
import type { Embedder } from "../embedding/types.ts";
import { EventRepository } from "../db/store-internal/event-repository.ts";
import { EventBus } from "../server-internal/event-bus.ts";
import {
  METADATA_FILL_KIND,
  runMetadataInferCycle,
  type InferredProposal,
  type SessionInferFn,
  type SessionInferInput,
} from "./metadata-infer-cycle.ts";
import { wireHashtagConcepts } from "./hashtag-wiring.ts";
import { wireHashtagEntities } from "./hashtag-entity-wiring.ts";
import { wireEntityPlacement } from "./entity-placement-wiring.ts";
import { EntityRegisterRecordsRepository } from "./cleanup-deep-pass/entity-register/records-repository.ts";
import { applyMemoChanges } from "./cleanup-deep-pass/entity-register/apply.ts";
import { METADATA_INFER_MAX_OUTPUT_TOKENS_DEFAULT } from "./metadata-infer-output-limit.ts";
import {
  HASHTAG_PROVENANCE,
  TEXT_STATED_PLACE_PROVENANCES,
  USER_INPUT_PROVENANCE,
} from "./provenance-vocabulary.ts";

const MODEL = "bge-m3";
const G = 180; // 세션 간격(분).
const LIMIT = METADATA_INFER_MAX_OUTPUT_TOKENS_DEFAULT;
const NOW = () => Date.parse("2026-06-02T00:00:00");

let db: Database;
let store: SqliteMemoryStore;
let eventBus: EventBus;
let embedder: Embedder;

beforeAll(async () => {
  embedder = createEmbedder({ model: MODEL });
  await embedder.load();
});

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: embeddingDimensionOf(MODEL) });
  store = new SqliteMemoryStore(db, embedder);
  eventBus = new EventBus(new EventRepository(db));
});

afterEach(() => {
  db.close();
});

function pinCreatedAt(id: number, createdAt: string): void {
  db.prepare("UPDATE knowledge_nodes SET created_at = ? WHERE id = ?").run(createdAt, id);
}

/** 추출 자식처럼 후보 자격이 있는 메모(source_type='llm_extract'). */
async function addExtractMemo(content: string, createdAt: string): Promise<number> {
  const id = await store.addNode({ content, sourceType: "llm_extract", author: "alice" });
  pinCreatedAt(id, createdAt);
  return id;
}

/** 사람이 쓴 글 — saveTextInput 과 같은 순서로 해시태그 배선을 돈다(실패는 그대로 드러난다). */
async function addTypedMemo(content: string, createdAt: string): Promise<number> {
  const id = await store.addNode({ content, sourceType: "user_explicit", author: "alice" });
  await wireHashtagConcepts(store, id, content);
  await wireHashtagEntities(store, id, content, { now: new Date(NOW()) });
  await wireEntityPlacement(store, id, content);
  pinCreatedAt(id, createdAt);
  return id;
}

/** 노드의 장소 분류 연결(이름·role·출처) — 경로1(개념 위계 키 장소)·경로2(장소 항목 identity). */
function placeEdges(nodeId: number): Array<{ name: string; role: string; provenance: string }> {
  return db
    .query(
      `SELECT cn.name AS name, nce.role AS role, nce.provenance AS provenance
         FROM node_concept_edges nce
         JOIN concept_nodes cn ON cn.concept_id = nce.concept_id
        WHERE nce.node_id = ?
          AND (EXISTS(SELECT 1 FROM hierarchy_edges he
                        JOIN concept_nodes ck ON ck.concept_id = he.source_id
                         AND ck.is_classification_key = 1 AND ck.name = '장소'
                       WHERE he.target_id = nce.concept_id AND he.relation = 'parent_of')
               OR EXISTS(SELECT 1 FROM entity_concept_edges pce
                           JOIN entities pe ON pe.entity_id = pce.entity_id AND pe.type_name = 'place'
                          WHERE pce.concept_id = nce.concept_id AND pce.role = 'identity'))
        ORDER BY cn.name`,
    )
    .all(nodeId) as Array<{ name: string; role: string; provenance: string }>;
}

function fillProposals(): Array<{ nodeId: number; field: string; value: string }> {
  const rows = db
    .prepare("SELECT payload_json FROM cleanup_proposals WHERE kind = ? ORDER BY rowid ASC")
    .all(METADATA_FILL_KIND) as Array<{ payload_json: string }>;
  return rows.map((r) => JSON.parse(r.payload_json));
}

function fixtureInfer(
  responder: (input: SessionInferInput) => InferredProposal[],
): { fn: SessionInferFn; calls: SessionInferInput[] } {
  const calls: SessionInferInput[] = [];
  const fn: SessionInferFn = async (input) => {
    calls.push(input);
    return responder(input);
  };
  return { fn, calls };
}

async function runWith(fn: SessionInferFn) {
  return runMetadataInferCycle({
    db,
    infer: fn,
    eventBus,
    gapMinutes: G,
    batchSize: 50,
    maxOutputTokens: LIMIT,
    now: NOW,
  });
}

describe("근거 출처 집합", () => {
  test("글에 적힌 출처 둘(user_input·hashtag)만 담는다", () => {
    expect([...TEXT_STATED_PLACE_PROVENANCES]).toEqual([USER_INPUT_PROVENANCE, HASHTAG_PROVENANCE]);
  });
});

describe("맥락 추론 — 근거 장소는 글에 적힌 장소만", () => {
  test("재현: 추출이 붙인 '이 pc' 는 버려지고, 단독 #장소·콜론 사슬 장소는 통과한다", async () => {
    const a = await addExtractMemo("설정 화면을 열어 봤다", "2026-06-01 10:00:00");
    expect(await store.setPlace(a, "이 pc", "system")).toEqual({ wrote: true });
    const b = await addTypedMemo("장 보러 감 #장소:강남 A마트", "2026-06-01 10:05:00");
    const c = await addTypedMemo("진료 받음 #장소:병원, #병원:피부과", "2026-06-01 10:10:00");
    const d = await addExtractMemo("영수증을 챙겼다", "2026-06-01 10:15:00");

    // 전제 고정 — 실제 저장 경로가 연결에 적는 출처.
    expect(placeEdges(a)).toEqual([{ name: "이 pc", role: "classification", provenance: "llm_extract" }]);
    expect(placeEdges(b)).toEqual([
      { name: "강남 a마트", role: "classification", provenance: USER_INPUT_PROVENANCE },
    ]);
    expect(placeEdges(c)).toEqual([
      { name: "병원", role: "classification", provenance: HASHTAG_PROVENANCE },
      { name: "피부과", role: "classification", provenance: HASHTAG_PROVENANCE },
    ]);

    const { fn, calls } = fixtureInfer(() => [
      { nodeId: d, field: "place", value: "이 pc" },
      { nodeId: d, field: "place", value: "강남 A마트" },
      { nodeId: d, field: "place", value: "피부과" },
      { nodeId: d, field: "place", value: "병원" },
    ]);
    const summary = await runWith(fn);

    expect(calls).toHaveLength(1);
    const input = calls[0]!.nodes;
    // AI 가 붙인 장소는 LLM 맥락에도 실리지 않는다.
    expect(input.find((n) => n.id === a)?.place).toBeNull();
    expect(input.find((n) => n.id === b)?.place).toBe("강남 a마트");
    expect(input.find((n) => n.id === c)?.place).not.toBeNull();

    expect(summary.rejectedHallucinations).toBe(1);
    expect(summary.proposalsInserted).toBe(3);
    expect(fillProposals().map((p) => p.value)).toEqual(["강남 A마트", "피부과", "병원"]);
  });

  test("장소 채우기 승인(setPlace inferred)이 붙인 장소는 근거가 아니다", async () => {
    const a = await addExtractMemo("놀이공원 입장", "2026-06-01 10:00:00");
    expect(await store.setPlace(a, "롯데월드", "inferred")).toEqual({ wrote: true });
    expect(placeEdges(a)).toEqual([{ name: "롯데월드", role: "classification", provenance: "evolver" }]);
    const b = await addExtractMemo("솜사탕 먹었다", "2026-06-01 10:10:00");

    const { fn, calls } = fixtureInfer(() => [{ nodeId: b, field: "place", value: "롯데월드" }]);
    const summary = await runWith(fn);

    expect(calls[0]!.nodes.find((n) => n.id === a)?.place).toBeNull();
    expect(summary.proposalsInserted).toBe(0);
    expect(summary.rejectedHallucinations).toBe(1);
  });

  test("항목 자동 등록이 이은 장소는 mention 연결이라 근거가 아니다(지금 동작 고정)", async () => {
    const records = new EntityRegisterRecordsRepository(db);
    const results: Array<{ memoId: number; neighborId: number; place: string }> = [];
    for (const [decidedBy, place, day] of [
      ["auto", "성수동 B카페", "2026-06-01"],
      ["approved", "성수동 C카페", "2026-05-28"],
    ] as const) {
      const memoId = await addExtractMemo(`오늘 ${place} 갔음`, `${day} 10:00:00`);
      const node = (await store.getNode(memoId))!;
      await applyMemoChanges(
        {
          store,
          records,
          memo: { nodeId: memoId, content: node.content, createdAt: node.createdAt },
          runId: `run_${decidedBy}`,
          proposalId: null,
          decidedBy,
        },
        {
          entities: [
            { memoName: place, type: "place", action: { kind: "create", name: place, aliasFromMemo: null } },
          ],
          schedule: null,
        },
      );
      const edges = placeEdges(memoId);
      expect(edges.length).toBe(1);
      expect(edges[0]!.role).toBe("mention");
      const neighborId = await addExtractMemo("커피가 맛있었다", `${day} 10:10:00`);
      results.push({ memoId, neighborId, place });
    }

    const { fn, calls } = fixtureInfer((input) =>
      results
        .filter((r) => input.nodes.some((n) => n.id === r.neighborId))
        .map((r) => ({ nodeId: r.neighborId, field: "place" as const, value: r.place })),
    );
    const summary = await runWith(fn);

    // 장소 분류 연결이 없어 has_place 도 0 — 섞인 세션이 아니라 LLM 을 부르지 않는다.
    expect(calls).toHaveLength(0);
    expect(summary.mixedSessions).toBe(0);
    expect(fillProposals()).toHaveLength(0);
  });

  test("AI 가 붙인 장소만 있는 메모도 '찬 칸'이다 — 대상이면 버린다", async () => {
    const a = await addExtractMemo("설정 화면을 열어 봤다", "2026-06-01 10:00:00");
    expect(await store.setPlace(a, "이 pc", "system")).toEqual({ wrote: true });
    await addTypedMemo("바다 구경 #장소:속초", "2026-06-01 10:10:00");
    await addExtractMemo("회 먹었다", "2026-06-01 10:20:00");

    const { fn } = fixtureInfer(() => [{ nodeId: a, field: "place", value: "속초" }]);
    const summary = await runWith(fn);

    expect(summary.proposalsInserted).toBe(0);
    expect(summary.rejectedHallucinations).toBe(1);
  });
});

describe("맥락 추론 — 근거 시각은 사람이 직접 넣은 시각만", () => {
  const AT = "2026-05-30T19:00:00";

  test("추출(system)·추론(inferred)이 채운 시각은 근거가 아니고 LLM 맥락에도 안 실린다", async () => {
    for (const [source, day] of [
      ["system", "2026-06-01"],
      ["inferred", "2026-05-28"],
    ] as const) {
      const a = await addExtractMemo(`공연 관람 ${source}`, `${day} 10:00:00`);
      expect(await store.setEventAt(a, AT, source)).toBe(true);
      await addExtractMemo(`굿즈 샀다 ${source}`, `${day} 10:10:00`);
    }

    const { fn, calls } = fixtureInfer((input) => {
      const target = input.nodes.find((n) => n.eventAt === null && !n.content.startsWith("공연"));
      return target ? [{ nodeId: target.id, field: "event_at", value: AT }] : [];
    });
    const summary = await runWith(fn);

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.nodes.every((n) => n.eventAt === null)).toBe(true);
    }
    expect(summary.proposalsInserted).toBe(0);
    expect(summary.rejectedHallucinations).toBe(2);
  });

  test("#날짜: 로 사람이 넣은 시각(direct)은 근거로 통과한다", async () => {
    const a = await addTypedMemo("공연 관람 #날짜:2026-05-30", "2026-06-01 10:00:00");
    const row = db.query("SELECT event_at, metadata_json FROM knowledge_nodes WHERE id = ?").get(a) as {
      event_at: string;
      metadata_json: string;
    };
    expect(JSON.parse(row.metadata_json).fieldSources.event_at).toBe("direct");
    const b = await addExtractMemo("굿즈 샀다", "2026-06-01 10:10:00");

    const { fn, calls } = fixtureInfer(() => [{ nodeId: b, field: "event_at", value: row.event_at }]);
    const summary = await runWith(fn);

    expect(calls[0]!.nodes.find((n) => n.id === a)?.eventAt).toBe(row.event_at);
    expect(summary.proposalsInserted).toBe(1);
    expect(fillProposals()[0]).toMatchObject({ nodeId: b, field: "event_at", value: row.event_at });
  });

  test("출처 기록이 없는 옛 시각은 근거가 아니다", async () => {
    const a = await addExtractMemo("공연 관람", "2026-06-01 10:00:00");
    db.prepare("UPDATE knowledge_nodes SET event_at = ? WHERE id = ?").run(AT, a);
    const b = await addExtractMemo("굿즈 샀다", "2026-06-01 10:10:00");

    const { fn, calls } = fixtureInfer(() => [{ nodeId: b, field: "event_at", value: AT }]);
    const summary = await runWith(fn);

    expect(calls[0]!.nodes.find((n) => n.id === a)?.eventAt).toBeNull();
    expect(summary.proposalsInserted).toBe(0);
    expect(summary.rejectedHallucinations).toBe(1);
  });
});
