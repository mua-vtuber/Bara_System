/**
 * scripts/ops-like-eval.ts — 운영형 합성 평가 명령줄 진입(단계 A 측정 토대).
 *
 *   bun run eval:ops-like -- --out <저장소 밖 폴더>
 *
 * test-fixtures/ops-like 자료 전체를 임시 DB 에 실제 저장 진입점으로 넣고, 실제 MCP 조회 경로로 물어
 * 지표를 <폴더>/ops-like-eval.json 과 ops-like-eval.md 로 남긴다. 운영 서버·운영 DB 에는 닿지 않는다.
 * 선택:
 *   --fixture-dir <폴더>          다른 자료 폴더를 쓴다(개수 규칙은 전체 자료일 때만 건다).
 *   --settings-override <JSON>    평가 서버 설정 사본에만 거는 덮어쓰기(단계 H2 기준값 측정). 운영 기본값은 그대로다.
 *                                 예: '{"search":{"resultFloor":{"rerankerAbsolute":0.001}}}'
 *   --embedding-input <갈래>      stored(기본) | recomputedFull | recomputedStripped | recomputedMixed — 저장 뒤 기억 벡터를
 *                                 다시 계산해 묻는다(단계 H2 P5, H3 섞인 DB). 갈래 뜻은 src/eval/ops-like/constants.ts.
 */

import { resolve } from "node:path";
import { EMBEDDING_INPUT_MODES, OPS_LIKE_MINIMUMS, type EmbeddingInputMode } from "../src/eval/ops-like/constants.ts";
import { runOpsLikeEval } from "../src/eval/ops-like/run.ts";
import type { SettingsOverride } from "../src/eval/ops-like/settings-override.ts";

const DEFAULT_FIXTURE_DIR = resolve(import.meta.dir, "..", "test-fixtures", "ops-like");

function argValue(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} 뒤에 값이 없음`);
  }
  return value;
}

function parseOverride(raw: string | undefined): SettingsOverride | undefined {
  if (raw === undefined) return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--settings-override 값은 JSON 객체여야 함");
  }
  return parsed as SettingsOverride;
}

function parseEmbeddingInput(raw: string | undefined): EmbeddingInputMode | undefined {
  if (raw === undefined) return undefined;
  if (!(EMBEDDING_INPUT_MODES as readonly string[]).includes(raw)) {
    throw new Error(`--embedding-input 은 ${EMBEDDING_INPUT_MODES.join(" | ")} 중 하나여야 함(받은 값: ${raw})`);
  }
  return raw as EmbeddingInputMode;
}

const args = Bun.argv.slice(2);
const out = argValue(args, "--out");
if (out === undefined) {
  console.error(
    "사용법: bun run eval:ops-like -- --out <저장소 밖 폴더> [--fixture-dir <자료 폴더>] [--settings-override <JSON>] [--embedding-input <갈래>]",
  );
  process.exit(2);
}
const fixtureDir = resolve(argValue(args, "--fixture-dir") ?? DEFAULT_FIXTURE_DIR);
const isFullFixture = fixtureDir === DEFAULT_FIXTURE_DIR;
const settingsOverride = parseOverride(argValue(args, "--settings-override"));
const embeddingInput = parseEmbeddingInput(argValue(args, "--embedding-input"));

const result = await runOpsLikeEval({
  fixtureDir,
  minimums: isFullFixture ? OPS_LIKE_MINIMUMS : null,
  outDir: out,
  log: (line) => console.log(`[ops-like-eval] ${line}`),
  ...(settingsOverride !== undefined ? { settingsOverride } : {}),
  ...(embeddingInput !== undefined ? { embeddingInput } : {}),
});
const t = result.meta.timings;
console.log(
  `[ops-like-eval] 끝 — 저장 ${(t.saveMs / 1000).toFixed(1)}초, 조회 ${(t.queryMs / 1000).toFixed(1)}초, 전체 ${(t.totalMs / 1000).toFixed(1)}초`,
);
