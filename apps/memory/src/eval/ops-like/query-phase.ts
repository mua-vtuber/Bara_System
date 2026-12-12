/**
 * eval/ops-like/query-phase.ts — 문항을 실제 MCP 조회 경로로 묻고 응답을 글 key 로 되돌린다.
 *
 * 문항마다 세 번 묻는다:
 *   1. MCP search_memory responseMode "index" (AI 가 먼저 훑는 경로 — 리랭커·하한선 포함)
 *   2. MCP search_memory responseMode "full"  (본문 회신 경로 — 같은 리랭커·하한선)
 *   3. REST POST /search(대시보드 경로 — 하한선 없음). 점수 분포 재료 전용이다: 하한선이 버리는
 *      오답 후보의 raw cosine·리랭커 점수까지 보려면 하한선 앞 지점이 필요한데, 운영 코드에 측정용
 *      갈고리를 넣지 않고 닿을 수 있는 가장 안쪽 지점이 이 경로다. 지표(recall 등)에는 쓰지 않는다.
 * 프로젝트 범위 문항은 실제 범위 인자 scope.projectId 를 넘긴다.
 */

import { QUERY_LIMIT } from "./constants.ts";
import type { AnsweredQuestion, UnansweredQuestion } from "./fixture-types.ts";
import type { EvalServer } from "./eval-server.ts";
import {
  projectPrecision,
  rankKeys,
  scoreAnswered,
  type AnsweredScore,
  type NodeAttribution,
  type RankedKeys,
} from "./metrics.ts";
import { OpsEvalResponseShapeError, parseToolResult, readSearchHits, type SearchHit } from "./response-readers.ts";

export const SEARCH_MODES = ["index", "full"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];

/** 점수 분포 재료 한 건 — 어느 경로에서, 정답 후보인지, 두 점수. */
export interface ScoreSample {
  source: "mcp_full" | "rest_no_floor";
  label: "gold" | "nongold";
  questionKind: "answered" | "unanswered";
  vectorRawCosine: number | null;
  rerankerScore: number | null;
}

/**
 * 응답 줄 하나의 점수(단계 H2 기준값 측정 재료). full 응답 줄과 REST(하한 없음) 줄에만 점수 칸이 있고,
 * index 줄은 점수를 싣지 않아 두 칸이 null 이다. keys 는 그 줄이 가리키는 글 key(계보 — lineage.ts).
 */
export interface HitScore {
  keys: string[];
  vectorRawCosine: number | null;
  rerankerScore: number | null;
}

export interface ModeResult {
  ranked: RankedKeys;
  ms: number;
  hits: HitScore[];
}

export interface AnsweredResult {
  question: AnsweredQuestion;
  modes: Record<SearchMode, ModeResult & { score: AnsweredScore; projectPrecision: number | null }>;
  /** REST /search(대시보드 경로, 하한 없음) 줄 점수 — 하한을 올리면 무엇이 빠지는지 보는 재료. */
  restHits: HitScore[];
}

export interface UnansweredResult {
  question: UnansweredQuestion;
  modes: Record<SearchMode, ModeResult>;
  restHits: HitScore[];
}

function hitScoresOf(hits: readonly SearchHit[], attribution: ReadonlyMap<number, NodeAttribution>): HitScore[] {
  return hits.map((h) => ({ keys: attribution.get(h.id)?.keys ?? [], vectorRawCosine: h.vectorRawCosine, rerankerScore: h.rerankerScore }));
}

function searchArgs(query: string, scope: string | null): Record<string, unknown> {
  return { query, limit: QUERY_LIMIT, ...(scope !== null ? { scope: { projectId: scope } } : {}) };
}

async function mcpSearch(server: EvalServer, query: string, scope: string | null, mode: SearchMode): Promise<{ hits: SearchHit[]; ms: number }> {
  const started = performance.now();
  const result = await server.callTool("search_memory", { ...searchArgs(query, scope), responseMode: mode });
  const ms = performance.now() - started;
  const source = `search_memory(${mode})`;
  const parsed = parseToolResult(source, result);
  if (!parsed.ok) {
    throw new OpsEvalResponseShapeError(source, "isError", "조회가 오류로 끝남", parsed.error);
  }
  return { hits: readSearchHits(source, parsed.payload, mode === "full"), ms };
}

async function restSearch(server: EvalServer, query: string, scope: string | null): Promise<SearchHit[]> {
  const res = await server.postJson("/search", searchArgs(query, scope), "ai");
  if (res.status !== 200) {
    throw new OpsEvalResponseShapeError("POST /search", "status", `200 이 아니라 ${res.status}`, res.body);
  }
  return readSearchHits("POST /search", res.body, true);
}

/** 줄마다 파생물이 맞아 접혔는지(index 줄의 matchedVia). full 줄은 늘 거짓이다. */
function foldedViaDerived(hits: readonly SearchHit[]): boolean[] {
  return hits.map((h) => h.matchedViaIds.length > 0);
}

function samplesFrom(
  hits: readonly SearchHit[],
  source: ScoreSample["source"],
  questionKind: ScoreSample["questionKind"],
  gold: ReadonlySet<string>,
  attribution: ReadonlyMap<number, NodeAttribution>,
): ScoreSample[] {
  return hits.map((hit) => {
    const keys = attribution.get(hit.id)?.keys ?? [];
    return {
      source,
      questionKind,
      label: keys.some((k) => gold.has(k)) ? "gold" : "nongold",
      vectorRawCosine: hit.vectorRawCosine,
      rerankerScore: hit.rerankerScore,
    };
  });
}

export interface QueryPhaseInput {
  answered: readonly AnsweredQuestion[];
  unanswered: readonly UnansweredQuestion[];
  attribution: ReadonlyMap<number, NodeAttribution>;
  projectOfKey: ReadonlyMap<string, string | null>;
}

export async function runQueryPhase(server: EvalServer, input: QueryPhaseInput): Promise<{
  answered: AnsweredResult[];
  unanswered: UnansweredResult[];
  samples: ScoreSample[];
}> {
  const samples: ScoreSample[] = [];
  const answered: AnsweredResult[] = [];
  for (const q of input.answered) {
    const gold = new Set(q.answers.flat());
    const modes = {} as AnsweredResult["modes"];
    for (const mode of SEARCH_MODES) {
      const { hits, ms } = await mcpSearch(server, q.query, q.scope, mode);
      const ranked = rankKeys(hits.map((h) => h.id), input.attribution, foldedViaDerived(hits));
      modes[mode] = {
        ranked,
        ms,
        hits: hitScoresOf(hits, input.attribution),
        score: scoreAnswered(ranked, q.answers),
        projectPrecision: q.scope !== null ? projectPrecision(ranked, input.projectOfKey, q.scope) : null,
      };
      if (mode === "full") samples.push(...samplesFrom(hits, "mcp_full", "answered", gold, input.attribution));
    }
    const rest = await restSearch(server, q.query, q.scope);
    samples.push(...samplesFrom(rest, "rest_no_floor", "answered", gold, input.attribution));
    answered.push({ question: q, modes, restHits: hitScoresOf(rest, input.attribution) });
  }
  const unanswered: UnansweredResult[] = [];
  const none = new Set<string>();
  for (const q of input.unanswered) {
    const modes = {} as UnansweredResult["modes"];
    for (const mode of SEARCH_MODES) {
      const { hits, ms } = await mcpSearch(server, q.query, q.scope, mode);
      modes[mode] = {
        ranked: rankKeys(hits.map((h) => h.id), input.attribution, foldedViaDerived(hits)),
        ms,
        hits: hitScoresOf(hits, input.attribution),
      };
      if (mode === "full") samples.push(...samplesFrom(hits, "mcp_full", "unanswered", none, input.attribution));
    }
    const rest = await restSearch(server, q.query, q.scope);
    samples.push(...samplesFrom(rest, "rest_no_floor", "unanswered", none, input.attribution));
    unanswered.push({ question: q, modes, restHits: hitScoresOf(rest, input.attribution) });
  }
  return { answered, unanswered, samples };
}
