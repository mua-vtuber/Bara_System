/**
 * eval/ops-like/e2e-small.test.ts — 운영형 평가 실행기의 소규모 종단 검사(무거움).
 *
 * 실제 서버 앱(임시 DB) + 실제 MCP 클라이언트 + 실제 bge-m3·리랭커로 작은 자료(test-fixtures/ops-like/
 * e2e-small, 글 5건·문항 5개)를 저장·조회한다. 확인하는 것:
 *   - 저장 단계가 글마다 원본 노드를 받고, 시각 옮기기가 daysAgo 대로 들어갔는지(DB 를 따로 열지 않고
 *     실행 결과의 저장 기록으로 확인).
 *   - 요약 지표(recall@k·MRR·빈 결과 비율·평균 반환 건수)가 문항별 순위 key 로 손으로 다시 센 값과 같은지.
 *   - 서로 먼 주제로 고른 문항이라 정답이 1위로 나오는지(손으로 정한 기대값).
 *   - 결정성: 문항 순서를 뒤집어 돌려도 문항별 결과가 같은지, 그리고 조회 되돌리기(query-isolation.ts)가
 *     검색 점수의 순서 의존을 실제로 없애는지(되돌리기 없이 돌린 대조군은 점수가 달라야 한다).
 * 모델을 내려받아 돌리므로 scripts/test-suite.ts 의 무거운 묶음에서 한 파일씩 돈다.
 */

import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUERY_LIMIT, RECALL_KS } from "./constants.ts";
import { runOpsLikeEval, type OpsLikeEvalResult } from "./run.ts";
import { SEARCH_MODES } from "./query-phase.ts";
import { loadOpsFixture } from "./fixture-loader.ts";
import { allDocs } from "./fixture-types.ts";
import { startEvalServer, type EvalServer } from "./eval-server.ts";
import { runSavePhase } from "./save-phase.ts";
import { captureQueryBaseline, withQueryIsolation } from "./query-isolation.ts";

const SMALL_DIR = join(import.meta.dir, "..", "..", "..", "test-fixtures", "ops-like", "e2e-small");
const TIMEOUT_MS = 600_000;

/** 묶음(AND) 안 OR 기준 recall@k 를 손으로 센다. */
function handRecall(keys: string[], answers: string[][], k: number): number {
  const top = new Set(keys.slice(0, k));
  return answers.filter((group) => group.some((key) => top.has(key))).length / answers.length;
}

/** 첫 정답 위치의 역수(없으면 0). */
function handMrr(keys: string[], answers: string[][]): number {
  const gold = new Set(answers.flat());
  const at = keys.findIndex((k) => gold.has(k));
  return at < 0 ? 0 : 1 / (at + 1);
}

const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

describe("운영형 평가 실행기 — 소규모 종단", () => {
  let result: OpsLikeEvalResult;

  test("실행이 끝까지 돈다", async () => {
    result = await runOpsLikeEval({ fixtureDir: SMALL_DIR, minimums: null });
    expect(result.meta.counts).toEqual({ aiRecords: 3, memos: 2, answered: 4, unanswered: 1 });
  }, TIMEOUT_MS);

  test("글마다 저장 기록이 하나씩 있고 모두 새 원본으로 저장됐다", () => {
    expect(result.saveLog.map((e) => e.key).sort()).toEqual(["s-01", "s-02", "s-03", "sm-01", "sm-02"]);
    for (const e of result.saveLog) {
      expect(e.status).toBe("saved");
      expect(e.originId).not.toBeNull();
      expect(e.newNodes).toBeGreaterThanOrEqual(1);
    }
    // 오래된 글부터 저장했다.
    expect(result.saveLog.map((e) => e.daysAgo)).toEqual([20, 15, 10, 3, 0]);
  });

  test("요약 지표가 문항별 순위로 손으로 다시 센 값과 같다", () => {
    for (const mode of SEARCH_MODES) {
      const rows = result.perQuestion.answered;
      const summary = result.modes[mode];
      for (const k of RECALL_KS) {
        const hand = avg(rows.map((r) => handRecall(r.modes[mode]!.rankedKeys, r.answers, k)));
        expect(summary.answered.overall.recallAt[k]).toBeCloseTo(hand, 10);
      }
      const handM = avg(rows.map((r) => handMrr(r.modes[mode]!.rankedKeys, r.answers)));
      expect(summary.answered.overall.mrr).toBeCloseTo(handM, 10);
      const un = result.perQuestion.unanswered.map((r) => r.modes[mode]!.returnedNodes);
      expect(summary.unanswered.overall.meanReturned).toBeCloseTo(avg(un), 10);
      expect(summary.unanswered.overall.emptyRatio).toBeCloseTo(avg(un.map((n) => (n === 0 ? 1 : 0))), 10);
    }
  });

  test("서로 먼 주제의 문항은 정답이 1위로 나온다(손으로 정한 기대값)", () => {
    for (const mode of SEARCH_MODES) {
      const firstKeys = Object.fromEntries(result.perQuestion.answered.map((r) => [r.id, r.modes[mode]!.rankedKeys[0]]));
      expect(firstKeys).toEqual({ e1: "s-01", e2: "s-02", e3: "s-03", e4: "sm-01" });
      expect(result.modes[mode].answered.overall.mrr).toBe(1);
    }
  });

  test("프로젝트 범위 정밀도가 순위 key 로 손으로 센 비율과 같다(메모 key 는 범위 밖)", () => {
    const e3 = result.perQuestion.answered.find((r) => r.id === "e3")!;
    for (const mode of SEARCH_MODES) {
      const keys = e3.modes[mode]!.rankedKeys;
      const hand = keys.filter((k) => k.startsWith("s-")).length / keys.length;
      expect(e3.modes[mode]!.projectPrecision).toBeCloseTo(hand, 10);
      expect(result.modes[mode].projectPrecision.measured).toBe(1);
    }
  });

  test("점수 분포 재료가 모였다(mcp_full 정답 칸에 raw cosine 이 있다)", () => {
    const row = result.scoreDistributions.find((r) => r.source === "mcp_full" && r.label === "gold" && r.metric === "vectorRawCosine")!;
    expect(row.dist.n).toBeGreaterThanOrEqual(4);
  });

  test("확인 문항(단계 H2)은 따로 세고 기존 문항 지표·문항별 결과에 섞이지 않는다", () => {
    expect(result.holdout?.counts).toEqual({ answered: 1, unanswered: 1 });
    expect(result.perQuestion.answered.map((r) => r.id)).toEqual(["e1", "e2", "e3", "e4"]);
    expect(result.perQuestion.unanswered.map((r) => r.id)).toEqual(["eu1"]);
    expect(result.perQuestion.holdout?.answered.map((r) => r.id)).toEqual(["eh1"]);
    expect(result.perQuestion.holdout?.unanswered.map((r) => r.id)).toEqual(["ehu1"]);
    for (const mode of SEARCH_MODES) {
      // 기존 지표는 기존 문항 4개만으로 센 값이다(위 손 계산 검사와 같은 재료).
      expect(result.modes[mode].answered.overall.questions).toBe(4);
      expect(result.holdout!.modes[mode].answered.overall.questions).toBe(1);
      expect(result.perQuestion.holdout!.answered[0]!.modes[mode]!.rankedKeys[0]).toBe("sm-02");
    }
  });

  test("운영과 같은 조건이면 실험 표시가 비어 있다", () => {
    expect(result.meta.variant).toEqual({ embeddingInput: "stored", recomputed: null, settingsOverride: null });
  });
});

/** 저장 기록에서 실행마다 달라지는 시간 칸(ms)을 뺀 사본. */
const saveLogOf = (r: OpsLikeEvalResult) => r.saveLog.map(({ ms: _ms, ...rest }) => rest);

describe("운영형 평가 실행기 — 단계 H2 실험 선택지(소규모 종단)", () => {
  test("임베딩 입력 실험은 저장 단계 뒤에만 벡터를 바꾼다(저장 기록은 같고 조회 점수는 달라진다)", async () => {
    const stored = await runOpsLikeEval({ fixtureDir: SMALL_DIR, minimums: null });
    const stripped = await runOpsLikeEval({ fixtureDir: SMALL_DIR, minimums: null, embeddingInput: "recomputedStripped" });
    const legacy = await runOpsLikeEval({ fixtureDir: SMALL_DIR, minimums: null, embeddingInput: "recomputedFull" });
    // 저장 단계(중복 관문·충돌 검사 포함)는 운영 벡터로 돌았으므로 저장 결과가 같다.
    expect(saveLogOf(stripped)).toEqual(saveLogOf(stored));
    expect(saveLogOf(legacy)).toEqual(saveLogOf(stored));
    const recomputed = stripped.meta.variant.recomputed!;
    expect(recomputed.mode).toBe("recomputedStripped");
    expect(recomputed.nodes).toBeGreaterThanOrEqual(5);
    // AI 기록 3건의 노드는 분류 사슬이 있어 글이 바뀌고, 메모 2건은 태그가 없어 그대로다.
    expect(recomputed.textChanged).toBeGreaterThanOrEqual(3);
    expect(recomputed.textChanged).toBeLessThan(recomputed.nodes);
    // 지금 규칙으로만 다시 계산하면 옛 입력 기억이 없고, 옛 규칙(H3 이전)으로 되돌리면 사슬 있는 기억이 모두 옛 입력으로 잡힌다.
    expect(recomputed.legacyNodes).toBe(0);
    expect(legacy.meta.variant.recomputed!.textChanged).toBe(0);
    expect(legacy.meta.variant.recomputed!.legacyNodes).toBe(recomputed.textChanged);
    // 조회는 바뀐 벡터를 본다 — 사슬을 다시 넣은 AI 기록의 정답 raw cosine 이 운영(사슬 뺀 벡터)과 달라진다.
    const goldCos = (r: OpsLikeEvalResult, id: string) =>
      r.perQuestion.answered.find((x) => x.id === id)!.modes.full!.hits.find((h) => h.keys.includes("s-01"))!.vectorRawCosine;
    expect(goldCos(legacy, "e1")).not.toBe(goldCos(stored, "e1"));
  }, TIMEOUT_MS);

  test("설정 덮어쓰기는 그 실행의 서버에만 걸린다(벡터 하한을 끝까지 올리면 빈 결과)", async () => {
    const override = { search: { resultFloor: { absolute: 0.99 } } };
    const strict = await runOpsLikeEval({ fixtureDir: SMALL_DIR, minimums: null, settingsOverride: override });
    expect(strict.meta.variant.settingsOverride).toEqual(override);
    for (const mode of SEARCH_MODES) expect(strict.modes[mode].unanswered.overall.emptyRatio).toBe(1);
    // 같은 프로세스에서 이어 돈 덮어쓰기 없는 실행은 운영 기본값으로 돈다.
    const plain = await runOpsLikeEval({ fixtureDir: SMALL_DIR, minimums: null });
    for (const mode of SEARCH_MODES) expect(plain.modes[mode].answered.overall.mrr).toBe(1);
  }, TIMEOUT_MS);
});

/** 점수 비교 검사에서 시계를 묶어 둘 시각(값 자체에는 뜻이 없다 — 변형끼리 같은 시각이면 된다). */
const PINNED_CLOCK = "2026-12-08T03:00:00Z";

/** 실행 시간처럼 실행마다 달라지는 칸(이름이 Ms 로 끝남)을 뺀 사본. */
function withoutTimings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimings);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([k]) => !k.endsWith("Ms")).map(([k, v]) => [k, withoutTimings(v)]));
  }
  return value;
}

/** 문항별 결과에서 순서와 무관한 비교 재료만 뽑는다(id → 경로별 순위 key·반환 건수). */
function resultsById(r: OpsLikeEvalResult): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const row of [...r.perQuestion.answered, ...r.perQuestion.unanswered]) {
    out[row.id] = Object.fromEntries(
      SEARCH_MODES.map((m) => [m, { keys: row.modes[m]!.rankedKeys, returned: row.modes[m]!.returnedNodes }]),
    );
  }
  return out;
}

describe("운영형 평가 실행기 — 결정성(소규모 종단)", () => {
  test("문항 순서를 뒤집어 돌려도 문항별 결과가 같다", async () => {
    const forward = await runOpsLikeEval({ fixtureDir: SMALL_DIR, minimums: null });
    const reversed = await runOpsLikeEval({ fixtureDir: SMALL_DIR, minimums: null, questionOrder: "reversed" });
    expect(reversed.meta.determinism.questionOrder).toBe("reversed");
    expect(resultsById(reversed)).toEqual(resultsById(forward));
    expect(withoutTimings(reversed.modes)).toEqual(withoutTimings(forward.modes));
    expect(reversed.scoreDistributions).toEqual(forward.scoreDistributions);
  }, TIMEOUT_MS);

  test("조회 되돌리기가 검색 점수의 문항 순서 의존을 없앤다(되돌리기 없는 대조군은 달라진다)", async () => {
    // 대시보드 경로 POST /search 는 결과마다 최종 점수(score)와 최근성 점수(components.recency)를 돌려준다.
    // 운영 검색은 돌려준 노드의 접근 시각을 지금으로 고치므로, 되돌리기가 없으면 앞 문항이 건드린 노드의
    // 최근성이 1 로 올라 뒤 문항 점수가 바뀐다. 점수는 "지금 시각"으로도 조금씩 움직이므로(최근성 감쇠),
    // 이 검사만은 시계를 한 시각에 묶어 점수를 끝자리까지 견준다. 서버 검색 캐시가 앞 변형의 결과를
    // 내주지 않게 변형마다 새 서버·새 DB 를 쓴다. 운영 검색이 접근 기록을 고치지 않게 바뀌면 대조군
    // 검사가 실패한다 — 그때는 query-isolation.ts 와 이 대조군을 함께 걷어낸다.
    const fixture = loadOpsFixture(SMALL_DIR);
    const questions = [...fixture.answered, ...fixture.unanswered].map((q) => ({ id: q.id, query: q.query, scope: q.scope }));
    const run = async (isolate: boolean, order: typeof questions): Promise<Record<string, string>> => {
      const dataDir = mkdtempSync(join(tmpdir(), "bara-ops-like-isolation-"));
      let server: EvalServer | undefined;
      try {
        server = await startEvalServer(dataDir);
        await runSavePhase(server, allDocs(fixture));
        const s = isolate ? withQueryIsolation(server, captureQueryBaseline(server.db)) : server;
        const out: Record<string, string> = {};
        for (const q of order) {
          const res = await s.postJson("/search", { query: q.query, limit: QUERY_LIMIT, ...(q.scope ? { scope: { projectId: q.scope } } : {}) }, "ai");
          expect(res.status).toBe(200);
          const hits = (res.body as { results: { id: number; score: number; components: { recency: number } }[] }).results;
          out[q.id] = JSON.stringify(hits.map((h) => [h.id, h.score, h.components.recency]));
        }
        return out;
      } finally {
        await server?.close();
        try {
          rmSync(dataDir, { recursive: true, force: true });
        } catch (e) {
          // Windows 네이티브 bun 의 늦은 파일 잠금(EBUSY) — run.ts removeTempDir 와 같은 현상. 남은 폴더를 알린다.
          console.warn(`임시 폴더 ${dataDir} 를 지우지 못함: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };
    setSystemTime(new Date(PINNED_CLOCK));
    try {
      const isoForward = await run(true, questions);
      const isoReversed = await run(true, [...questions].reverse());
      expect(isoReversed).toEqual(isoForward);
      const rawForward = await run(false, questions);
      // 첫 문항은 아무 조회 흔적 없이 묻는 것이라 같고, 그 뒤 문항은 앞 조회의 접근 기록 때문에 달라진다.
      expect(rawForward[questions[0]!.id]).toBe(isoForward[questions[0]!.id]!);
      expect(rawForward).not.toEqual(isoForward);
    } finally {
      setSystemTime();
    }
  }, TIMEOUT_MS);
});
