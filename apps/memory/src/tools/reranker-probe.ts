/**
 * tools/reranker-probe.ts — 리랭커 점수·시간 확인 도구(단계 H2 5절, A1 에서 사용자가 돌린다).
 *
 * 하는 일: 운영과 같은 리랭커 모델(설정 기본 모델, q8, 고정 리비전)을 이 프로세스에 따로 올려, 아래 지어낸 쌍
 * 20개를 (1) 운영 검색처럼 쌍마다 따로(Reranker.scorePair 와 같은 호출 — 묶음 크기 1, padding 없음) 채점하고
 * (2) 같은 쌍을 한 묶음(padding 있음)으로 채점해 시간을 견준다. 점수는 이 PC(개발 PC)에서 같은 도구로 잰 값
 * (PC_REFERENCE_SCORES)과 logit 차이로 견준다 — A1 의 q8 계산이 같은 점수를 내는지(리랭커 하한 여유 판단 재료).
 *
 * 하지 않는 일: 운영 DB·설정 파일·토큰을 열지 않는다. 쌍은 모두 지어낸 글이다. 결과는 --out 폴더의 JSON 하나다.
 * 모델을 한 번 더 메모리에 올리므로, 운영 서버가 도는 기계에서는 그만큼 메모리를 더 쓴다(결과의 maxRssMb 가 이 도구
 * 프로세스의 최대 메모리다 — 서버 메모리와 별개로 더해진다).
 *
 *   bun run src/tools/reranker-probe.ts --out <폴더>
 *
 * 모델 파일 위치는 서버와 같은 규칙(BARA_HF_CACHE_DIR 환경 변수, 없으면 apps/memory/assets/hf-cache)을 따른다.
 */

import "../embedding/hf-env.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AutoModelForSequenceClassification, AutoTokenizer } from "@huggingface/transformers";
import { RERANKER_REVISION } from "../embedding/model-revisions.ts";
import { RERANKER_DTYPE } from "../memory/reranker.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";

export interface ProbePair {
  id: string;
  query: string;
  passage: string;
}

/**
 * 지어낸 쌍 23개 — 짧은 메모부터 긴 기록 문단까지, 관련·무관을 섞었다. p21~p23 은 리랭커 결과 하한(factory.ts
 * RERANKER_RESULT_FLOORS) 근처 점수(이 PC 0.0019~0.0030)를 내는 쌍이다(NEAR_FLOOR_PAIR_IDS). 바꾸면 PC_REFERENCE_SCORES 도
 * 다시 재야 한다.
 */
export const PROBE_PAIRS: readonly ProbePair[] = [
  { id: "p01", query: "치과 예약 몇 시였지?", passage: "내일 오전 10시 반 치과 스케일링 예약, 보험증 챙기기" },
  { id: "p02", query: "치과 예약 몇 시였지?", passage: "주말에 시장에서 사과 한 상자와 배추 두 포기를 샀다" },
  { id: "p03", query: "빌려 간 등산 스틱 돌려받았어?", passage: "도하람이 빌려 간 등산 스틱 두 개 아직 못 돌려받음" },
  { id: "p04", query: "재고 원장 저장소를 무엇으로 바꿨지?", passage: "결정 변경: 재고 원장 저장소를 SQLite 에서 PostgreSQL 16 으로 옮긴다. 지점이 셋으로 늘면서 동시에 쓰는 일이 잦아졌기 때문이다." },
  { id: "p05", query: "재고 원장 저장소를 무엇으로 바꿨지?", passage: "결정: 별 낙하 게임의 목표 프레임은 60fps 로 한다. 화면에 별이 한꺼번에 최대 120개까지 떨어진다." },
  { id: "p06", query: "센서 값이 빠진 구간을 어떻게 채우기로 했어?", passage: "결정: 30분 이하의 짧은 결측 구간은 앞뒤 값을 이어 선형 보간으로 채우고, 그보다 긴 구간은 비워 둔 채 결측 표시를 붙인다." },
  { id: "p07", query: "센서 값이 빠진 구간을 어떻게 채우기로 했어?", passage: "사용자 선호: 커밋 메시지는 한국어로 쓰고 첫 줄은 무엇을 왜 바꿨는지 한 문장으로 적는다." },
  { id: "p08", query: "앱 안내 문구 말투", passage: "사용자 선호: 책 기록 앱의 안내 문구는 존댓말로 쓰고, 느낌표는 쓰지 않는다. 오류 문구도 같은 말투로 맞춘다." },
  { id: "p09", query: "빌드 번호가 뒤로 가던 문제", passage: "교훈: CI 가 저장소를 얕게 복제해서 커밋 수로 만든 빌드 번호가 줄어드는 일이 있었다. 체크아웃 설정에 fetch-depth: 0 을 넣어 전체 이력을 받게 했다." },
  { id: "p10", query: "빌드 번호가 뒤로 가던 문제", passage: "아이디어: 하루 한 판 모드를 만들어 날짜를 씨앗값으로 쓰면 모두가 같은 별 낙하 패턴을 받는다." },
  { id: "p11", query: "dead letter table for failed inserts", passage: "Decision: when writing a received sensor value to the database fails, the raw payload is moved to ingest_dead_letters with the error text and retried by a nightly job." },
  { id: "p12", query: "dead letter table for failed inserts", passage: "Preference: migration files use a four-digit sequence prefix such as 0007_add_stock_index.sql so their order is obvious." },
  { id: "p13", query: "바코드 인식률이 낮던 기기", passage: "교훈 — 카메라 바코드 스캔이 일부 기기에서 거의 안 되던 문제. 증상: 입고 화면에서 EAN-13 바코드를 비추면 중저가 안드로이드 기기에서 인식이 한참 걸리거나 실패했다. 원인: 카메라 미리보기 해상도를 가장 높은 값으로 잡아 디코더가 프레임을 따라가지 못했다. 해결: 미리보기 해상도를 1280x720 으로 고정하고 인식 영역을 화면 가운데 띠로 좁혔다. 시험: 기기 다섯 대에서 같은 바코드 50개를 찍어 인식률을 쟀다." },
  { id: "p14", query: "바코드 인식률이 낮던 기기", passage: "작업 기록 — 담당자 월간 보고용 수위 요약 CSV 내보내기 기능. 지점별로 하루 최고·최저 수위와 결측 구간 수를 한 줄씩 적고, 파일 이름에는 기간을 넣는다. 엑셀에서 한글이 깨지지 않게 BOM 을 붙였다." },
  { id: "p15", query: "백업은 몇 시에 돌아?", passage: "결정: 재고 원장 백업은 매일 새벽 3시에 pg_dump 로 전체를 뜨고, 14일치를 보관한다. 복원 시험은 한 달에 한 번 시험 서버에서 한다." },
  { id: "p16", query: "백업은 몇 시에 돌아?", passage: "고양이 사료를 바꾼 뒤로 아침에 밥을 남기지 않는다" },
  { id: "p17", query: "글자 크기를 얼마까지 키울 수 있게 했지?", passage: "결정: 책 기록 앱은 기기 글자 크기 설정을 따르되 최대 배율을 1.6배로 막는다. 시험 사용자 210명 중 기본보다 키운 사람이 41명이었고, 2배에서는 목록 칸이 겹쳤다." },
  { id: "p18", query: "글자 크기를 얼마까지 키울 수 있게 했지?", passage: "열린 질문: 지하 냉동 창고처럼 전파가 안 잡히는 곳에서 찍은 입고 기록을 나중에 어떻게 올릴지 아직 정하지 못했다." },
  { id: "p19", query: "하천 점검 출장 지점 수", passage: "작업 상태 기록 — 가을 현장 점검 출장(하천 측정 지점 7곳). 이번 점검은 여름 장마가 끝난 뒤 센서 함체 안 습기와 전원 상태를 보는 것이 목적이었다. 지점 두 곳에서 함체 패킹이 삭아 새 것으로 바꿨다." },
  { id: "p20", query: "하천 점검 출장 지점 수", passage: "메모: 다음 주 화요일 저녁 7시 반 요가 수업, 매트 챙겨 가기" },
  { id: "p21", query: "빌려 간 등산 스틱 돌려받았어?", passage: "등산 스틱 손잡이 고무가 닳아서 새로 샀다" },
  { id: "p22", query: "빌드 번호가 뒤로 가던 문제", passage: "앱 버전 번호는 날짜를 넣어 짓기로 했다" },
  { id: "p23", query: "치과 예약 몇 시였지?", passage: "다음 주 목요일 오후 2시 미용실 예약" },
];

/**
 * 결과 하한 근처 점수를 내는 쌍(단계 Ix1). 다른 쌍은 점수가 0.00002 근처이거나 0.07 이상이라 하한 0.001 근처의 어긋남을
 * 직접 재지 못한다 — 이 쌍들의 logit 차이가 하한 판단에 쓰는 값이다(결과의 reference.nearFloor).
 */
export const NEAR_FLOOR_PAIR_IDS: readonly string[] = ["p21", "p22", "p23"];

/**
 * 이 PC(개발 PC, Windows + Bun, q8)에서 이 도구로 잰 쌍마다 점수(2026-12-12, 단계 H2). A1 결과를 이 값과 logit 으로
 * 견준다. 쌍이나 모델 리비전을 바꾸면 다시 재서 바꾼다.
 */
export const PC_REFERENCE_SCORES: Readonly<Record<string, number>> = {
  p01: 0.23054780652484094,
  p02: 0.000016468953193206327,
  p03: 0.9402087896602604,
  p04: 0.9764924248672648,
  p05: 0.000016403308649151093,
  p06: 0.1465687672930288,
  p07: 0.00001644087954489982,
  p08: 0.992274918854318,
  p09: 0.1718035451995577,
  p10: 0.000016365308573027465,
  p11: 0.41412107017255734,
  p12: 0.00004160058777927881,
  p13: 0.9326413136686497,
  p14: 0.000016931697139591048,
  p15: 0.8196259083066499,
  p16: 0.000016565163903756274,
  p17: 0.07765921318614716,
  p18: 0.000016250254917888788,
  p19: 0.9951413953296954,
  p20: 0.000016381704045260118,
  p21: 0.001870234464178497,
  p22: 0.0023846068392964523,
  p23: 0.0030270895003046685,
};

/** 0~1 점수의 logit. 0 이나 1 이면 무한대가 되므로 그 쌍 id 를 적은 오류로 멈춘다. */
export function logitOf(score: number, id: string): number {
  if (!(score > 0 && score < 1)) throw new Error(`쌍 ${id} 의 점수 ${score} 는 0 과 1 사이가 아니라 logit 을 구할 수 없음`);
  return Math.log(score / (1 - score));
}

export interface ReferenceComparison {
  perPair: { id: string; observed: number; reference: number; logitDiff: number }[];
  maxAbsLogitDiff: number;
}

/** 잰 점수를 기준 점수와 쌍마다 logit 차이로 견준다. 기준에 없거나 관측에 없는 쌍이 있으면 그 id 를 적은 오류. */
export function compareToReference(
  observed: Readonly<Record<string, number>>,
  reference: Readonly<Record<string, number>>,
): ReferenceComparison {
  const ids = Object.keys(reference);
  if (ids.length === 0) throw new Error("기준 점수(PC_REFERENCE_SCORES)가 비어 있어 견줄 수 없음");
  const missing = ids.filter((id) => observed[id] === undefined);
  if (missing.length > 0) throw new Error(`관측 점수에 없는 쌍: ${missing.join(", ")}`);
  const extra = Object.keys(observed).filter((id) => reference[id] === undefined);
  if (extra.length > 0) throw new Error(`기준 점수에 없는 쌍: ${extra.join(", ")}`);
  const perPair = ids.map((id) => {
    const o = observed[id]!;
    const r = reference[id]!;
    return { id, observed: o, reference: r, logitDiff: logitOf(o, id) - logitOf(r, id) };
  });
  return { perPair, maxAbsLogitDiff: Math.max(...perPair.map((p) => Math.abs(p.logitDiff))) };
}

/** 하한 근처 쌍만 골라 견준다 — 하한 여유(logit)와 바로 견줄 값. 관측·기준에 그 쌍이 없으면 그 id 를 적은 오류. */
export function compareNearFloor(
  observed: Readonly<Record<string, number>>,
  reference: Readonly<Record<string, number>>,
  ids: readonly string[] = NEAR_FLOOR_PAIR_IDS,
): ReferenceComparison {
  const pick = (scores: Readonly<Record<string, number>>, label: string) => Object.fromEntries(ids.map((id) => {
    const score = scores[id];
    if (score === undefined) throw new Error(`${label}에 하한 근처 쌍 ${id} 가 없음`);
    return [id, score];
  }));
  return compareToReference(pick(observed, "관측 점수"), pick(reference, "기준 점수"));
}

export interface TimingSummary {
  pairs: number;
  totalMs: number;
  meanMsPerPair: number;
  maxMs: number;
}

export function summarizeTimings(ms: readonly number[]): TimingSummary {
  if (ms.length === 0) throw new Error("시간 기록이 없음");
  const total = ms.reduce((s, x) => s + x, 0);
  return { pairs: ms.length, totalMs: total, meanMsPerPair: total / ms.length, maxMs: Math.max(...ms) };
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

function argOut(argv: readonly string[]): string {
  const at = argv.indexOf("--out");
  const value = at >= 0 ? argv[at + 1] : undefined;
  if (value === undefined || value.startsWith("--")) throw new Error("사용법: bun run src/tools/reranker-probe.ts --out <결과 폴더>");
  return resolve(value);
}

async function main(): Promise<void> {
  const outDir = argOut(Bun.argv.slice(2));
  const model = MEMORY_DEFAULTS.reranker.model;
  let maxRss = process.memoryUsage().rss;
  const sampleRss = () => { maxRss = Math.max(maxRss, process.memoryUsage().rss); };
  const loadStart = performance.now();
  const tokenizer = await AutoTokenizer.from_pretrained(model, { revision: RERANKER_REVISION });
  const encoder = await AutoModelForSequenceClassification.from_pretrained(model, { dtype: RERANKER_DTYPE, revision: RERANKER_REVISION });
  const loadMs = performance.now() - loadStart;
  sampleRss();

  // 한 번 데워 둔다(첫 호출의 준비 시간을 쌍 시간에 섞지 않는다).
  await encoder(tokenizer(PROBE_PAIRS[0]!.query, { text_pair: PROBE_PAIRS[0]!.passage, padding: false, truncation: false }));

  const single: { id: string; seqLen: number; score: number; ms: number }[] = [];
  for (const pair of PROBE_PAIRS) {
    const start = performance.now();
    const inputs = tokenizer(pair.query, { text_pair: pair.passage, padding: false, truncation: false });
    const output = (await encoder(inputs)) as { logits: { tolist(): number[][] } };
    const ms = performance.now() - start;
    const seqLen = (inputs.input_ids as { dims: number[] }).dims[1]!;
    single.push({ id: pair.id, seqLen, score: sigmoid(output.logits.tolist()[0]![0]!), ms });
    sampleRss();
  }

  const batchStart = performance.now();
  const batchInputs = tokenizer(PROBE_PAIRS.map((p) => p.query), {
    text_pair: PROBE_PAIRS.map((p) => p.passage), padding: true, truncation: false,
  });
  const batchOutput = (await encoder(batchInputs)) as { logits: { tolist(): number[][] } };
  const batchMs = performance.now() - batchStart;
  const batchScores = batchOutput.logits.tolist().map((row) => sigmoid(row[0]!));
  sampleRss();

  const observed = Object.fromEntries(single.map((s) => [s.id, s.score]));
  const singleSummary = summarizeTimings(single.map((s) => s.ms));
  const result = {
    generatedAt: new Date().toISOString(),
    platform: `${process.platform}-${process.arch}`,
    bunVersion: Bun.version,
    model,
    revision: RERANKER_REVISION,
    dtype: RERANKER_DTYPE,
    loadMs,
    single: { ...singleSummary, perPair: single },
    batch: { pairs: PROBE_PAIRS.length, totalMs: batchMs, ratioBatchToSingle: batchMs / singleSummary.totalMs },
    batchScoreMaxAbsDiffFromSingle: Math.max(...batchScores.map((b, i) => Math.abs(b - single[i]!.score))),
    maxRssMb: maxRss / (1024 * 1024),
    reference: Object.keys(PC_REFERENCE_SCORES).length > 0
      ? { ...compareToReference(observed, PC_REFERENCE_SCORES), nearFloor: compareNearFloor(observed, PC_REFERENCE_SCORES) }
      : null,
  };
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, "reranker-probe.json");
  writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(`[reranker-probe] 쌍마다 평균 ${singleSummary.meanMsPerPair.toFixed(1)}ms, 묶음/쌍마다 시간 비 ${result.batch.ratioBatchToSingle.toFixed(2)}, 최대 메모리 ${result.maxRssMb.toFixed(0)}MB`);
  if (result.reference !== null) {
    console.log(`[reranker-probe] 이 PC 점수와 logit 차이 최대 ${result.reference.maxAbsLogitDiff.toFixed(3)}`);
    console.log(`[reranker-probe] 하한 근처 쌍(${NEAR_FLOOR_PAIR_IDS.join(", ")}) logit 차이 최대 ${result.reference.nearFloor.maxAbsLogitDiff.toFixed(3)}`);
  }
  console.log(`[reranker-probe] 결과: ${outFile}`);
}

if (import.meta.main) await main();
