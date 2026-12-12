/**
 * eval/ops-like/run.ts — 운영형 합성 평가 한 바퀴(자료 검사 → 서버 준비 → 저장 → 조회 → 관찰 → 결과 파일).
 *
 * 임시 폴더에 새 DB 를 만들어 실제 서버 앱을 띄우고(eval-server.ts), 끝나면 서버를 닫고 임시 폴더를
 * 지운다.
 *
 * 결정성(같은 자료·같은 코드면 같은 결과): 조회는 호출마다 저장 직후 DB 상태로 되돌린 뒤 한다(query-isolation.ts).
 * 그래서 문항 결과는 앞 문항 조회·문항 순서에 기대지 않는다. 결과는 --out 폴더에 JSON 과 markdown 으로 남기며, 저장소 안 경로는 거절한다(실행 결과물을
 * 저장소에 남기지 않는다).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { OPS_LIKE_MINIMUMS, OPS_LIKE_OUTPUT_FILES, TEMP_CLEANUP_RETRY } from "./constants.ts";
import { loadOpsFixture } from "./fixture-loader.ts";
import { checkFixtureIntegrity, OpsFixtureIntegrityError, type OpsLikeMinimums } from "./fixture-integrity.ts";
import { allDocs, type OpsFixture } from "./fixture-types.ts";
import { startEvalServer } from "./eval-server.ts";
import { runSavePhase, type SaveLogEntry } from "./save-phase.ts";
import { buildAttribution } from "./lineage.ts";
import { runQueryPhase, type SearchMode } from "./query-phase.ts";
import { observeStore, probeContextSurfaces, type ContextProbe, type StoreObservations } from "./observations.ts";
import { perQuestionRows, summarizeModes, summarizeScores, type DistributionRow, type ModeSummary } from "./summary.ts";
import { renderMarkdown } from "./report-markdown.ts";
import { captureQueryBaseline, restoreQueryBaseline, withQueryIsolation } from "./query-isolation.ts";
import { measureAnswerCoverage, type RecallContextAnswerCoverage } from "./answer-coverage.ts";
import type { EmbeddingInputMode } from "./constants.ts";
import { recomputeNodeVectors, type RecomputeSummary } from "./embedding-input.ts";
import type { SettingsOverride } from "./settings-override.ts";

/** 문항을 묻는 순서. reversed 는 결과가 순서에 기대지 않는지 확인하는 종단 검사용이다. */
export type QuestionOrder = "fixture" | "reversed";

export interface OpsLikeEvalResult {
  meta: {
    generatedAt: string;
    fixtureDir: string;
    settingsNote: string;
    /** 결과를 실행마다 같게 만드는 장치(run.ts 머리 주석). */
    determinism: { queryIsolation: string; questionOrder: QuestionOrder };
    counts: { aiRecords: number; memos: number; answered: number; unanswered: number };
    timings: { bootMs: number; saveMs: number; queryMs: number; contextMs: number; answerCoverageMs: number; totalMs: number };
    /**
     * 임시 데이터 폴더 정리 결과. Windows 네이티브 bun 은 FTS5·vec0 파일 DB 를 닫은 뒤에도 핸들을
     * 늦게 놓아 지우기가 EBUSY 로 실패할 수 있다(src/db/wal-test-helpers.ts 머리 주석과 같은 현상,
     * Linux 에서는 일어나지 않음). 그때도 측정 결과는 버리지 않고, 남은 폴더 경로와 오류를 여기와
     * 실행 로그에 남긴다 — 조용히 넘기지 않는다. 폴더는 저장소 밖 OS 임시 폴더다.
     */
    tempDir: { path: string; removed: boolean; error: string | null };
    /** 이 실행이 운영 기본값과 다르게 둔 것(단계 H2 실험). 둘 다 없으면 운영과 같은 조건이다. */
    variant: {
      embeddingInput: EmbeddingInputMode;
      recomputed: RecomputeSummary | null;
      settingsOverride: SettingsOverride | null;
    };
  };
  modes: Record<SearchMode, ModeSummary>;
  /**
   * 따로 둔 확인 문항(단계 H2)의 지표. 기존 문항 지표(modes)·점수 분포·답 구절 지표에는 섞지 않는다.
   * 자료 폴더에 확인 문항이 하나도 없으면 null.
   */
  holdout: { counts: { answered: number; unanswered: number }; modes: Record<SearchMode, ModeSummary> } | null;
  scoreDistributions: DistributionRow[];
  store: StoreObservations;
  contextProbes: ContextProbe[];
  /** 답 구절 포함 지표(판정 R58, 정의는 단계 E 설계 7.3) — answer-coverage.ts. */
  recallContextAnswerCoverage: RecallContextAnswerCoverage;
  saveLog: SaveLogEntry[];
  perQuestion: ReturnType<typeof perQuestionRows> & { holdout: ReturnType<typeof perQuestionRows> | null };
}

export interface RunOpsLikeEvalOptions {
  fixtureDir: string;
  /** 개수 규칙. 전체 자료면 OPS_LIKE_MINIMUMS, 소규모 종단 검사 자료면 null. */
  minimums: OpsLikeMinimums | null;
  /** 결과 파일 폴더. 주지 않으면 파일을 쓰지 않고 결과만 돌려준다(테스트). */
  outDir?: string;
  /** 문항을 묻는 순서. 기본 fixture(자료 순서). 결과 표는 순서와 무관하게 자료 순서로 낸다. */
  questionOrder?: QuestionOrder;
  /** 진행 상황 한 줄 출력(명령줄용). */
  log?: (line: string) => void;
  /** 평가 서버 설정 사본에만 거는 덮어쓰기(단계 H2 기준값 측정). 운영 기본값은 바뀌지 않는다. */
  settingsOverride?: SettingsOverride;
  /** 기억 벡터를 무엇으로 두고 조회할지(단계 H2 임베딩 입력 실험). 기본 stored(운영과 같음). 저장 단계 뒤에만 건다. */
  embeddingInput?: EmbeddingInputMode;
}

export class OpsEvalOutputPathError extends Error {
  constructor(outDir: string, repoRoot: string) {
    super(`--out 경로 ${outDir} 가 저장소(${repoRoot}) 안에 있음 — 실행 결과물은 저장소 밖에 둔다`);
    this.name = "OpsEvalOutputPathError";
  }
}

/** 저장소 최상위(apps/memory 의 두 단계 위). */
const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..", "..", "..");

export function assertOutsideRepo(outDir: string): string {
  const abs = resolve(outDir);
  const rel = relative(REPO_ROOT, abs);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new OpsEvalOutputPathError(abs, REPO_ROOT);
  return abs;
}

/** 임시 폴더를 지운다. 여러 번 시도해도 안 되면 마지막 오류 문구를 돌려준다(성공이면 null). */
async function removeTempDir(dir: string): Promise<string | null> {
  let lastError: unknown;
  for (let attempt = 0; attempt < TEMP_CLEANUP_RETRY.attempts; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return null;
    } catch (e) {
      lastError = e;
      await Bun.sleep(TEMP_CLEANUP_RETRY.delayMs);
    }
  }
  return lastError instanceof Error ? lastError.message : String(lastError);
}

function loadChecked(fixtureDir: string, minimums: OpsLikeMinimums | null): OpsFixture {
  const fixture = loadOpsFixture(fixtureDir);
  const violations = checkFixtureIntegrity(fixture, minimums);
  if (violations.length > 0) throw new OpsFixtureIntegrityError(violations);
  return fixture;
}

export async function runOpsLikeEval(options: RunOpsLikeEvalOptions): Promise<OpsLikeEvalResult> {
  const log = options.log ?? (() => {});
  const outDir = options.outDir !== undefined ? assertOutsideRepo(options.outDir) : undefined;
  const fixture = loadChecked(options.fixtureDir, options.minimums);
  const docs = allDocs(fixture);
  const questionOrder = options.questionOrder ?? "fixture";
  const embeddingInput = options.embeddingInput ?? "stored";
  const dataDir = mkdtempSync(join(tmpdir(), "bara-ops-like-eval-"));
  const t0 = performance.now();
  let result: OpsLikeEvalResult | undefined;
  let cleanupError: string | null;
  try {
    log(`서버 준비 중 (임시 폴더 ${dataDir})`);
    const server = await startEvalServer(dataDir, options.settingsOverride);
    try {
      const t1 = performance.now();
      log(`저장 시작 — 글 ${docs.length}건`);
      const { originByKey, log: saveLog } = await runSavePhase(server, docs);
      // 임베딩 입력 실험: 저장 단계(중복 관문·충돌 검사)는 운영과 같은 벡터로 끝낸 뒤, 조회 전에만 벡터를 바꾼다.
      const recomputed = embeddingInput === "stored" ? null : await recomputeNodeVectors(server.db, server.embedder, embeddingInput);
      if (recomputed !== null) {
        log(`기억 벡터 다시 계산(${recomputed.mode}) — ${recomputed.nodes}건, 글이 달라진 기억 ${recomputed.textChanged}건, 옛 입력 기억 ${recomputed.legacyNodes}건`);
      }
      const t2 = performance.now();
      const attribution = buildAttribution(server.db, originByKey);
      const projectOfKey = new Map(docs.map((d) => [d.key, d.project]));
      // 저장 직후 상태를 찍어 두고, 조회 호출마다 그 상태로 되돌린다(query-isolation.ts).
      const baseline = captureQueryBaseline(server.db);
      const isolated = withQueryIsolation(server, baseline);
      const order = <T,>(xs: readonly T[]): T[] => (questionOrder === "reversed" ? [...xs].reverse() : [...xs]);
      log(`조회 시작 — 문항 ${fixture.answered.length + fixture.unanswered.length}개 (순서 ${questionOrder})`);
      const queried = await runQueryPhase(isolated, {
        answered: order(fixture.answered), unanswered: order(fixture.unanswered), attribution, projectOfKey,
      });
      // 결과 표는 묻는 순서와 무관하게 자료 순서로 낸다(reversed 면 되돌려 놓는다).
      queried.answered = order(queried.answered);
      queried.unanswered = order(queried.unanswered);
      // 확인 문항은 기존 문항과 따로 묻고 따로 센다(점수 분포 재료 samples 도 버린다 — 기존 분포와 견줄 수 있게).
      const hasHoldout = fixture.holdoutAnswered.length + fixture.holdoutUnanswered.length > 0;
      const holdoutQueried = hasHoldout
        ? await runQueryPhase(isolated, {
          answered: order(fixture.holdoutAnswered), unanswered: order(fixture.holdoutUnanswered), attribution, projectOfKey,
        })
        : null;
      if (holdoutQueried !== null) {
        holdoutQueried.answered = order(holdoutQueried.answered);
        holdoutQueried.unanswered = order(holdoutQueried.unanswered);
      }
      const t3 = performance.now();
      const contextProbes = await probeContextSurfaces(isolated, [...fixture.projects.map((p) => p.name), null], docs, attribution);
      const t4 = performance.now();
      const recallContextAnswerCoverage = await measureAnswerCoverage(isolated, fixture.answered);
      const t5 = performance.now();
      // 관찰값도 조회 흔적이 없는 저장 직후 상태에서 읽는다.
      restoreQueryBaseline(server.db, baseline);
      result = {
        meta: {
          generatedAt: new Date().toISOString(),
          fixtureDir: options.fixtureDir,
          settingsNote: options.settingsOverride === undefined
            ? "운영 기본값(MEMORY_DEFAULTS) 사본 — 데이터 폴더만 임시 폴더, 추출 LLM 끔(llmProvider none)"
            : "운영 기본값(MEMORY_DEFAULTS) 사본 + 덮어쓰기(meta.variant.settingsOverride) — 데이터 폴더만 임시 폴더, 추출 LLM 끔(llmProvider none)",
          determinism: {
            queryIsolation: "조회 호출마다 knowledge_nodes 의 접근 기록 칸을 저장 직후 값으로 되돌림",
            questionOrder,
          },
          counts: { aiRecords: fixture.records.length, memos: fixture.memos.length, answered: fixture.answered.length, unanswered: fixture.unanswered.length },
          timings: { bootMs: t1 - t0, saveMs: t2 - t1, queryMs: t3 - t2, contextMs: t4 - t3, answerCoverageMs: t5 - t4, totalMs: t5 - t0 },
          tempDir: { path: dataDir, removed: false, error: null },
          variant: { embeddingInput, recomputed, settingsOverride: options.settingsOverride ?? null },
        },
        modes: summarizeModes(queried.answered, queried.unanswered),
        holdout: holdoutQueried === null ? null : {
          counts: { answered: fixture.holdoutAnswered.length, unanswered: fixture.holdoutUnanswered.length },
          modes: summarizeModes(holdoutQueried.answered, holdoutQueried.unanswered),
        },
        scoreDistributions: summarizeScores(queried.samples),
        store: observeStore(server.db, docs, attribution, originByKey, saveLog),
        contextProbes,
        recallContextAnswerCoverage,
        saveLog,
        perQuestion: {
          ...perQuestionRows(queried.answered, queried.unanswered),
          holdout: holdoutQueried === null ? null : perQuestionRows(holdoutQueried.answered, holdoutQueried.unanswered),
        },
      };
    } finally {
      await server.close();
    }
  } finally {
    cleanupError = await removeTempDir(dataDir);
  }
  // 측정 중 오류가 났다면 위 try 가 이미 던졌다. 여기 오면 result 는 채워져 있다.
  if (result === undefined) throw new Error("평가 실행이 결과 없이 끝남(내부 흐름 오류)");
  result.meta.tempDir = { path: dataDir, removed: cleanupError === null, error: cleanupError };
  if (cleanupError !== null) {
    log(`경고: 임시 폴더 ${dataDir} 를 지우지 못함(${cleanupError}) — 측정 결과에는 영향 없음, 직접 지워야 함`);
  }
  if (outDir !== undefined) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, OPS_LIKE_OUTPUT_FILES.json), JSON.stringify(result, null, 2));
    writeFileSync(join(outDir, OPS_LIKE_OUTPUT_FILES.markdown), renderMarkdown(result));
    log(`결과 저장: ${outDir}`);
  }
  return result;
}

export { OPS_LIKE_MINIMUMS };
