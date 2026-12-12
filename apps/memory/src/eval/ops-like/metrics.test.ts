/**
 * eval/ops-like/metrics.test.ts — 운영형 평가 지표·응답 읽기·요약의 순수 계산 검사.
 * 모델·DB·서버를 쓰지 않는다(scripts/test-suite.ts 의 PURE_EVAL_TESTS 에 등록).
 */

import { describe, expect, test } from "bun:test";
import {
  aggregateAnswered,
  aggregateUnanswered,
  distribution,
  projectPrecision,
  rankKeys,
  scoreAnswered,
  type NodeAttribution,
} from "./metrics.ts";
import {
  OpsEvalResponseShapeError,
  parseToolResult,
  readDuplicateExistingId,
  readIngestOrigin,
  readProfileIds,
  readRecallIds,
  readSavedNodeId,
  readSearchHits,
} from "./response-readers.ts";
import { saveOrder } from "./save-phase.ts";
import type { MemoDoc } from "./fixture-types.ts";

const origin = (key: string): NodeAttribution => ({ keys: [key], derived: false, derivation: "origin" });
const chunk = (key: string): NodeAttribution => ({ keys: [key], derived: true, derivation: "chunk" });

const ATTR = new Map<number, NodeAttribution>([
  [1, origin("a")],
  [2, origin("b")],
  [3, chunk("c")],
  [4, origin("c")],
  [5, { keys: ["d", "e"], derived: false, derivation: "origin" }],
]);

describe("rankKeys", () => {
  test("노드 id 순서를 글 key 순서로 되돌리고 같은 key 는 처음 것만 남긴다", () => {
    const r = rankKeys([3, 1, 4, 2], ATTR);
    expect(r.keys).toEqual(["c", "a", "b"]);
    expect(r.rows).toEqual([["c"], ["a"], ["c"], ["b"]]);
    expect(r.firstViaDerived).toEqual({ c: true, a: false, b: false });
    expect(r.returnedNodes).toBe(4);
  });

  test("출처 모를 노드는 자리를 차지한 채 unattributed 로 남는다", () => {
    const r = rankKeys([99, 2], ATTR);
    expect(r.keys).toEqual(["unattributed:99", "b"]);
    expect(r.rows).toEqual([["unattributed:99"], ["b"]]);
    expect(r.unattributedIds).toEqual([99]);
  });

  test("한 노드가 여러 글을 가리키면(같은 글 재사용) 모두 같은 자리에서 나온다", () => {
    expect(rankKeys([5, 1], ATTR).keys).toEqual(["d", "e", "a"]);
  });
});

describe("scoreAnswered", () => {
  test("손으로 센 recall@5·@10·MRR 과 같다", () => {
    // 순위 key: x1..x5, g1, x6..x9, g2 — 묶음 [[g1],[g2]] 중 @5 는 0, @10 은 1/2, MRR 은 첫 정답 6위 → 1/6
    const keys = ["x1", "x2", "x3", "x4", "x5", "g1", "x6", "x7", "x8", "x9", "g2"];
    const ranked = { rows: keys.map((k) => [k]), keys, firstViaDerived: {}, unattributedIds: [], returnedNodes: keys.length };
    const s = scoreAnswered(ranked, [["g1"], ["g2"]]);
    expect(s.recallAt[5]).toBe(0);
    expect(s.recallAt[10]).toBe(0.5);
    expect(s.mrr).toBeCloseTo(1 / 6, 10);
    expect(s.goldFound).toEqual(["g1", "g2"]);
  });

  test("묶음 안은 아무거나 하나면 된다(OR), 파생으로 처음 맞힌 정답을 따로 센다", () => {
    const r = rankKeys([3, 2], ATTR);
    const s = scoreAnswered(r, [["c", "zzz"]]);
    expect(s.recallAt[5]).toBe(1);
    expect(s.mrr).toBe(1);
    expect(s.goldFoundViaDerived).toEqual(["c"]);
  });

  test("recall@k 는 응답 앞 k 줄 기준 — 같은 글의 원본·청크가 1·2줄, 정답 글이 6줄이면 recall@5 = 0", () => {
    // 줄: a 원본, a 청크, b, c 원본, d·e(한 노드), g — 서로 다른 글 key 로 세면 g 는 5번째(옛 정의 recall@5 = 1)
    const attr = new Map<number, NodeAttribution>([
      [1, origin("a")], [2, chunk("a")], [3, origin("b")], [4, origin("c")], [5, origin("d")], [6, origin("g")],
    ]);
    const r = rankKeys([1, 2, 3, 4, 5, 6], attr);
    expect(r.keys).toEqual(["a", "b", "c", "d", "g"]);
    const s = scoreAnswered(r, [["g"]]);
    expect(s.recallAt[5]).toBe(0);
    expect(s.recallAt[10]).toBe(1);
    expect(s.mrr).toBeCloseTo(1 / 6, 10);
  });

  test("한 줄이 여러 글을 가리키면 그 줄의 key 가 모두 그 줄 번호에 든다", () => {
    const r = rankKeys([1, 5], ATTR);
    expect(scoreAnswered(r, [["e"]]).mrr).toBe(0.5);
    expect(scoreAnswered(r, [["a"], ["e"]]).recallAt[5]).toBe(1);
  });

  test("정답이 하나도 없으면 0", () => {
    const s = scoreAnswered(rankKeys([1, 2], ATTR), [["c"]]);
    expect(s.recallAt[5]).toBe(0);
    expect(s.mrr).toBe(0);
  });
});

describe("projectPrecision", () => {
  const projectOf = new Map<string, string | null>([["a", "P"], ["b", "Q"], ["c", "P"], ["m", null]]);
  test("돌려받은 key 중 범위 프로젝트 글 비율, 메모·출처 모름은 범위 밖", () => {
    const ranked = rankKeys([1, 2, 4, 99], ATTR);
    expect(projectPrecision(ranked, projectOf, "P")).toBe(2 / 4);
  });
  test("돌려받은 것이 없으면 0 이 아니라 null", () => {
    expect(projectPrecision(rankKeys([], ATTR), projectOf, "P")).toBeNull();
  });
});

describe("집계", () => {
  test("distribution 은 numpy 기본(선형 보간) 분위수와 같다", () => {
    const d = distribution([4, 1, 3, 2]);
    expect(d.n).toBe(4);
    expect(d.min).toBe(1);
    expect(d.max).toBe(4);
    expect(d.quantiles["0.5"]).toBe(2.5);
    expect(d.quantiles["0.25"]).toBe(1.75);
    expect(d.quantiles["0.9"]).toBeCloseTo(3.7, 10);
  });

  test("값이 없으면 분포 칸이 전부 null", () => {
    const d = distribution([]);
    expect(d.min).toBeNull();
    expect(d.quantiles["0.5"]).toBeNull();
  });

  test("aggregateAnswered 는 문항 평균, aggregateUnanswered 는 빈 결과 비율과 평균 건수", () => {
    const ranked = (keys: string[]) => ({ rows: keys.map((k) => [k]), keys, firstViaDerived: { g: keys[0] === "g" }, unattributedIds: [], returnedNodes: keys.length });
    const a = aggregateAnswered([scoreAnswered(ranked(["g"]), [["g"]]), scoreAnswered(ranked(["x", "g"]), [["g"]])]);
    expect(a.questions).toBe(2);
    expect(a.recallAt[5]).toBe(1);
    expect(a.mrr).toBe(0.75);
    const u = aggregateUnanswered([0, 3, 0, 5]);
    expect(u.emptyRatio).toBe(0.5);
    expect(u.meanReturned).toBe(2);
    expect(aggregateUnanswered([]).emptyRatio).toBeNull();
  });
});

describe("응답 읽기 — 모양이 바뀌면 이름 붙인 오류로 멈춘다", () => {
  const wrap = (obj: unknown, isError = false) => ({ isError, content: [{ type: "text", text: JSON.stringify(obj) }] });

  test("store_memory 도 능동 저장 도구와 같이 id 를 읽는다(MCP 응답에는 originNodeId 가 없다)", () => {
    const p1 = parseToolResult("store_memory", wrap({ id: 12 }));
    expect(p1.ok && readSavedNodeId("store_memory", p1.payload)).toBe(12);
    const p2 = parseToolResult("save_decision", wrap({ id: 7 }));
    expect(p2.ok && readSavedNodeId("save_decision", p2.payload)).toBe(7);
  });

  test("id 칸이 사라지면 0 으로 세지 않고 멈춘다", () => {
    const p = parseToolResult("save_idea", wrap({ nodeId: 7 }));
    expect(p.ok).toBe(true);
    if (p.ok) expect(() => readSavedNodeId("save_idea", p.payload)).toThrow(OpsEvalResponseShapeError);
  });

  test("오류 봉투와 중복 거절의 기존 id", () => {
    const p = parseToolResult("store_memory", wrap({ code: "DUPLICATE", message: "m", details: { existingId: 4, similarity: 0.97 } }, true));
    expect(p.ok).toBe(false);
    if (!p.ok) expect(readDuplicateExistingId("store_memory", p.error)).toBe(4);
    const bad = parseToolResult("store_memory", wrap({ code: "DUPLICATE", details: {} }, true));
    if (!bad.ok) expect(() => readDuplicateExistingId("store_memory", bad.error)).toThrow(OpsEvalResponseShapeError);
  });

  test("content 가 없거나 JSON 이 아니면 멈춘다", () => {
    expect(() => parseToolResult("x", {})).toThrow(OpsEvalResponseShapeError);
    expect(() => parseToolResult("x", { content: [{ type: "text", text: "not json" }] })).toThrow(OpsEvalResponseShapeError);
  });

  test("검색 결과 — full 은 components 가 있어야 하고 점수 칸이 없으면 null", () => {
    const hits = readSearchHits("s", { results: [{ id: 3, components: { vectorRawCosine: 0.61 } }] }, true);
    expect(hits).toEqual([{ id: 3, vectorRawCosine: 0.61, rerankerScore: null, matchedViaIds: [] }]);
    expect(() => readSearchHits("s", { results: [{ id: 3 }] }, true)).toThrow(OpsEvalResponseShapeError);
    expect(() => readSearchHits("s", { items: [] }, false)).toThrow(OpsEvalResponseShapeError);
    expect(() => readSearchHits("s", { results: [{ nodeId: 3 }] }, false)).toThrow(OpsEvalResponseShapeError);
    expect(readSearchHits("s", { results: [] }, false)).toEqual([]);
  });

  test("검색 결과 — index 줄의 matchedVia id 를 읽고, 모양이 다르면 멈춘다(단계 E 설계 3.3)", () => {
    const index = {
      results: [
        { id: 10, matchedVia: [{ kind: "chunk", id: 41, excerpt: "지어낸 발췌" }, { kind: "llm_sentence", id: 42, excerpt: "또 다른 발췌" }] },
        { id: 11 },
      ],
    };
    expect(readSearchHits("s", index, false).map((h) => h.matchedViaIds)).toEqual([[41, 42], []]);
    expect(() => readSearchHits("s", { results: [{ id: 10, matchedVia: { id: 41 } }] }, false)).toThrow(OpsEvalResponseShapeError);
    expect(() => readSearchHits("s", { results: [{ id: 10, matchedVia: [{ kind: "chunk" }] }] }, false)).toThrow(OpsEvalResponseShapeError);
  });

  test("파생물이 맞아 접힌 index 줄은 '파생 노드로 맞힌 문항' 으로 센다", () => {
    // 지어낸 index 응답: 정답 글 a 의 원본 줄(id 1)에 그 글의 청크(id 7)가 matchedVia 로 접혀 있다.
    const index = { results: [{ id: 1, matchedVia: [{ kind: "chunk", id: 7, excerpt: "지어낸 발췌" }] }] };
    const hits = readSearchHits("search_memory(index)", index, false);
    const folded = rankKeys(hits.map((h) => h.id), ATTR, hits.map((h) => h.matchedViaIds.length > 0));
    const score = scoreAnswered(folded, [["a"]]);
    expect(score.goldFoundViaDerived).toEqual(["a"]);
    expect(aggregateAnswered([score]).questionsHitViaDerived).toBe(1);
    // 접힘 표시가 없으면(옛 읽기) 원본 줄이라 0 으로 읽힌다 — 이 작업이 막은 것.
    expect(scoreAnswered(rankKeys([1], ATTR), [["a"]]).goldFoundViaDerived).toEqual([]);
    expect(() => rankKeys([1, 2], ATTR, [true])).toThrow();
  });

  test("/ingest·recall_context·get_profile 읽기", () => {
    expect(readIngestOrigin({ ok: true, originNodeId: 5, cacheHit: false })).toEqual({ originNodeId: 5, cacheHit: false });
    expect(() => readIngestOrigin({ ok: true, nodeIds: [5] })).toThrow(OpsEvalResponseShapeError);
    expect(readRecallIds({ memories: [{ id: 1 }, { id: 2 }] })).toEqual([1, 2]);
    expect(() => readRecallIds({ items: [] })).toThrow(OpsEvalResponseShapeError);
    expect(readProfileIds({ facets: { directives: [{ id: 3 }], anti_preferences: [] } })).toEqual([{ facet: "directives", id: 3 }]);
    expect(() => readProfileIds({ facets: { directives: [{}] } })).toThrow(OpsEvalResponseShapeError);
  });
});

describe("saveOrder", () => {
  const memo = (key: string, daysAgo: number): MemoDoc => ({
    docKind: "memo", key, tool: "ingest", project: null, traits: [], daysAgo, content: key, sourceFile: "memos.yaml",
  });
  test("오래된 글부터, 같은 날은 자료 순서대로", () => {
    const order = saveOrder([memo("a", 0), memo("b", 5), memo("c", 5), memo("d", 9)]).map((d) => d.key);
    expect(order).toEqual(["d", "b", "c", "a"]);
  });
});
