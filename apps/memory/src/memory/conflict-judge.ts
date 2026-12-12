/**
 * memory/conflict-judge.ts — 문장 충돌 LLM 판정(2026-12-08 단계 C 설계 16.9.3·16.10.2·16.10.4·16.10.5·16.10.6,
 * 판정 R79·R80, 작업 C-3b).
 *
 * 임베딩 유사도는 1차 거름일 뿐이고, 이 판정이 "contradiction" 이라 한 쌍만 contradicts 엣지가 된다(설계 16.9.2).
 *
 *   판정기 — 추출 슬롯(settings.llm.extractor)의 LLM 을 같이 쓴다(server.ts 가 만드는 그 클라이언트). 호출은 추출과
 *     같다: chatDetailed, think:false, temperature 0, maxOutputTokens = settings.llm.extractor.maxOutputTokens, 형식 강제는
 *     forceJsonFormat 갈래, callLabel conflict-judge. stopReason 이 max_tokens 면 해석하지 않고
 *     ConflictJudgeOutputTruncatedError. 응답이 깨지면 온도 0.3 으로 한 번 다시 묻고, 또 깨지면 ConflictVerdictParseError.
 *     판정 실패를 "compatible" 로 바꾸지 않는다 — 그 원본의 센 실패다.
 *   두 순서 규칙 — {A: 새 쪽, B: 상대} 가 compatible 이면 양립으로 끝. contradiction 이면 {A: 상대, B: 새 쪽} 으로 한 번
 *     더 묻고 둘 다 contradiction 일 때만 모순(16.10.2).
 *   예산 — 실제 LLM 호출 한 번을 하나로 센다(다시 묻기 포함). 호출 전마다 allowCall() 을 물어 거짓이면 그 쌍은 판정하지
 *     않은 쌍(unjudged)으로 돌려준다 — 원본 상한(CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN)과 대기열·주기 공용 창 예산
 *     (ConflictJudgeBudget)이 함께 이 함수를 이룬다(conflict-sentence-scan.ts).
 *   결과 기록 — conflict_judgments 표(v53). 판정 전에 찾고, 판정이 끝날 때마다 바로 쓴다. 실패는 쓰지 않는다.
 *   LLM 이 없으면 — judge 가 null 이고 reason 에 사유(키 값은 넣지 않는다). 판정을 부르면 ConflictJudgeUnavailableError.
 */

import type { Database } from "bun:sqlite";
import { nowKst } from "../db/store-internal/helpers.ts";
import { LLM_CALL_LABELS } from "../llm/call-labels.ts";
import { LLM_PROVIDER_SPECS, type LlmProvider } from "../llm/provider-registry.ts";
import type { ChatMessage, ObservableLlmClient } from "../llm/types.ts";
import type { ConflictJudgeAiRecordsMode } from "../settings/memory-settings-slots.ts";
import { claimComparisonKey, claimHash } from "./claim-text.ts";
import type { ConflictPairCandidate } from "./conflict-checker.ts";
import {
  CONFLICT_JUDGE_PROMPT_VERSION,
  CONFLICT_JUDGE_RESPONSE_SCHEMA,
  CONFLICT_JUDGE_SYSTEM_PROMPT,
  CONFLICT_VERDICTS,
  conflictJudgeUserMessage,
} from "./conflict-judge-prompt.ts";
import { contentHash } from "./content-hash.ts";
import type { ConflictJudgeOffCause } from "./conflict-judge-off.ts";

export type ConflictVerdict = (typeof CONFLICT_VERDICTS)[number];

/** 원본 한 번 처리에 쓰는 실제 판정 호출 상한(결과 기록에서 찾은 것은 세지 않는다, 16.10.5). */
export const CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN = 40;
/** 대기열과 주기 검사가 함께 쓰는 판정 예산 — 창(주기 검사 간격) 하나에 실제 호출 이만큼(16.10.5). */
export const CONFLICT_JUDGE_MAX_CALLS_PER_WINDOW = 200;
/** 첫 응답이 깨졌을 때 한 번 더 물을 때의 온도(추출의 1회 재요청 관례와 같은 값). */
const CONFLICT_JUDGE_RETRY_TEMPERATURE = 0.3;
const CONFLICT_JUDGE_TEMPERATURE = 0;

/** 판정할 한 쌍 — 새 쪽 문장(또는 한 문장 글 전체)과 상대 쪽 문장. */
export interface ConflictJudgePair {
  newText: string;
  otherText: string;
}

/** 한 쌍의 판정 결과. unjudged = 다음 호출 전에 예산이 다 돼 끝내지 못함(그 쌍은 다음 회차에 이어서). */
export type ConflictPairJudgement =
  | { kind: "judged"; verdict: ConflictVerdict; calls: number }
  | { kind: "unjudged"; calls: number };

/** allowCall 은 실제 LLM 호출 직전마다 불린다 — 참이면 그 호출을 예산에서 뺀 것, 거짓이면 호출하지 않는다. */
export type ConflictPairJudge = (pair: ConflictJudgePair, allowCall: () => boolean) => Promise<ConflictPairJudgement>;

export interface ConflictJudgeAvailability {
  /** null 이면 판정기가 없다 — reason 이 찬다. */
  judge: ConflictPairJudge | null;
  /** 판정 클라이언트 이름(llm.name). 결과 기록 키·표지에 쓴다. */
  model: string | null;
  reason: string | null;
  /** 꺼진 이유의 종류(conflict-judge-off.ts) — 판정기가 있으면 null. */
  cause: ConflictJudgeOffCause | null;
  /** 판정 공급자 — AI 기록 판정 auto 판단(sendsOffHost)과 경고 문장에 쓴다. */
  provider: LlmProvider | "none";
}

/** 판정을 거친 모순 쌍 — C-3c 가 writePairEdges 의 인자 형으로 잇는다(16.9.4). */
export interface JudgedConflictPair extends ConflictPairCandidate {
  verdict: "contradiction";
  judgeModel: string;
  newText: string;
}

/** 1차 거름을 지난 쌍 — 후보 쪽 글(matchedText)과 새 쪽 글(newText). */
export interface ConflictScanPair extends ConflictPairCandidate {
  newText: string;
}

/** 응답 모양이 어긋났다(다시 물어도) — 그 쌍의 실패, 원본의 센 실패. */
export class ConflictVerdictParseError extends Error {
  readonly raw: string;
  constructor(raw: string) {
    super(`충돌 판정 응답의 모양이 어긋났습니다(verdict 한 칸짜리 JSON 이 아님): ${raw.slice(0, 200)}`);
    this.name = "ConflictVerdictParseError";
    this.raw = raw;
  }
}

/** 판정 응답이 출력 한도에서 잘렸다 — 해석하지 않는다. 그 쌍의 실패. */
export class ConflictJudgeOutputTruncatedError extends Error {
  constructor(llmName: string, maxOutputTokens: number) {
    super(`충돌 판정 응답이 출력 한도(${maxOutputTokens} 토큰)에서 잘렸습니다(${llmName}) — llm.extractor.maxOutputTokens 를 늘리거나 생각 모드가 없는 모델을 쓰세요`);
    this.name = "ConflictJudgeOutputTruncatedError";
  }
}

/** 판정기가 없는데 판정을 불렀다 — 이름 붙은 사유로 멈춘다. */
export class ConflictJudgeUnavailableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`conflict judge unavailable: ${reason}`);
    this.name = "ConflictJudgeUnavailableError";
    this.reason = reason;
  }
}

export function buildConflictJudgeMessages(pair: ConflictJudgePair): ChatMessage[] {
  return [
    { role: "system", content: CONFLICT_JUDGE_SYSTEM_PROMPT },
    { role: "user", content: conflictJudgeUserMessage(pair.newText, pair.otherText) },
  ];
}

/** 앞뒤 공백을 지운 응답 전체가 verdict 한 칸짜리 JSON 객체이고 값이 둘 중 하나일 때만 받는다. */
export function parseConflictVerdict(raw: string): ConflictVerdict {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    throw new ConflictVerdictParseError(raw);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ConflictVerdictParseError(raw);
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "verdict") throw new ConflictVerdictParseError(raw);
  const verdict = (parsed as { verdict: unknown }).verdict;
  if (verdict !== "contradiction" && verdict !== "compatible") throw new ConflictVerdictParseError(raw);
  return verdict;
}

export interface CreateConflictJudgeOptions {
  /** llm 이 null 일 때의 사유(설정 꺼짐 또는 클라이언트 구성 실패). llm 이 있으면 무시. */
  disabledReason: string | null;
  /**
   * llm 이 null 일 때 꺼진 이유의 종류(판정 R111 Jx2-6) — 꺼짐 알림이 '설정을 켜라'를 설정 꺼짐일 때만 내게 한다.
   * llm 이 null 이면 반드시 준다(없으면 이름 붙은 오류). llm 이 있으면 무시.
   */
  disabledCause?: ConflictJudgeOffCause;
  forceJsonFormat: boolean;
  /** settings.llm.extractor.maxOutputTokens — 추출과 같은 한도(16.10.2). */
  maxOutputTokens: number;
  provider: LlmProvider | "none";
}

/** 판정기를 만든다. llm 이 null 이면 disabledReason·disabledCause 가 있어야 한다(사유 없는 꺼짐을 만들지 않는다). */
export function createConflictJudge(
  llm: ObservableLlmClient | null,
  opts: CreateConflictJudgeOptions,
): ConflictJudgeAvailability {
  if (llm === null) {
    if (opts.disabledReason === null || opts.disabledReason.trim() === "") {
      throw new Error("createConflictJudge: LLM 이 없는데 꺼진 사유(disabledReason)가 없습니다");
    }
    if (opts.disabledCause === undefined) {
      throw new Error("createConflictJudge: LLM 이 없는데 꺼진 이유의 종류(disabledCause)가 없습니다");
    }
    return { judge: null, model: null, reason: opts.disabledReason, cause: opts.disabledCause, provider: opts.provider };
  }
  const formatOptions = opts.forceJsonFormat ? { jsonMode: true, jsonSchema: CONFLICT_JUDGE_RESPONSE_SCHEMA } : {};

  /** 한 순서의 질문 — 깨지면 한 번 다시 묻는다. 호출마다 allowCall 을 묻고, 거짓이면 null(끝내지 못함). */
  const askOrdered = async (
    a: string,
    b: string,
    allowCall: () => boolean,
    counter: { calls: number },
  ): Promise<ConflictVerdict | null> => {
    const messages = buildConflictJudgeMessages({ newText: a, otherText: b });
    let lastRaw = "";
    for (const temperature of [CONFLICT_JUDGE_TEMPERATURE, CONFLICT_JUDGE_RETRY_TEMPERATURE]) {
      if (!allowCall()) return null;
      counter.calls += 1;
      const result = await llm.chatDetailed(messages, {
        temperature,
        maxOutputTokens: opts.maxOutputTokens,
        ...formatOptions,
        think: false,
        callLabel: LLM_CALL_LABELS.conflictJudge,
      });
      if (result.stopReason === "max_tokens") throw new ConflictJudgeOutputTruncatedError(llm.name, opts.maxOutputTokens);
      try {
        return parseConflictVerdict(result.text);
      } catch (error) {
        if (!(error instanceof ConflictVerdictParseError)) throw error;
        lastRaw = result.text;
      }
    }
    throw new ConflictVerdictParseError(lastRaw);
  };

  const judge: ConflictPairJudge = async (pair, allowCall) => {
    const counter = { calls: 0 };
    const first = await askOrdered(pair.newText, pair.otherText, allowCall, counter);
    if (first === null) return { kind: "unjudged", calls: counter.calls };
    if (first === "compatible") return { kind: "judged", verdict: "compatible", calls: counter.calls };
    const second = await askOrdered(pair.otherText, pair.newText, allowCall, counter);
    if (second === null) return { kind: "unjudged", calls: counter.calls };
    return { kind: "judged", verdict: second === "contradiction" ? "contradiction" : "compatible", calls: counter.calls };
  };
  return { judge, model: llm.name, reason: null, cause: null, provider: opts.provider };
}

/**
 * 대기열과 주기 검사가 함께 쓰는 판정 예산(16.10.5). 창 = 주기 검사 간격 — 회차를 시작할 때 refill 로 채운다.
 * 직렬 실행기 안에서만 쓰므로 잠금이 없다. 창마다 다 쓴 첫 순간을 한 번만 알린다(exhaustedNotice).
 */
export class ConflictJudgeBudget {
  private left: number;
  private noticed = false;

  constructor(readonly perWindow: number = CONFLICT_JUDGE_MAX_CALLS_PER_WINDOW) {
    this.left = perWindow;
  }

  get remaining(): number {
    return this.left;
  }

  refill(): void {
    this.left = this.perWindow;
    this.noticed = false;
  }

  /** 호출 하나를 뺀다. 남은 것이 없으면 거짓. */
  tryTake(): boolean {
    if (this.left <= 0) return false;
    this.left -= 1;
    return true;
  }

  /** 예산을 다 썼고 이 창에서 아직 알리지 않았으면 참(한 번만). */
  exhaustedNotice(): boolean {
    if (this.left > 0 || this.noticed) return false;
    this.noticed = true;
    return true;
  }
}

/** 예산이 다 됐을 때 창마다 한 번 남기는 로그 문장. */
export function conflictJudgeBudgetExhaustedMessage(perWindow: number): string {
  return `판정 예산 ${perWindow} 을 다 써 남은 대상은 다음 회차로 넘긴다`;
}

/** 결과 기록 키 — 두 글의 contentHash(claimComparisonKey(글)) 를 정렬해 '|' 로 잇는다(순서와 무관). */
export function conflictJudgmentPairKey(a: string, b: string): string {
  return [contentHash(claimComparisonKey(a)), contentHash(claimComparisonKey(b))].sort().join("|");
}

/** 기록된 판정. 없으면 null. */
export function readConflictJudgment(db: Database, pairKey: string, judgeModel: string): ConflictVerdict | null {
  const row = db.query(
    "SELECT verdict FROM conflict_judgments WHERE pair_key = ? AND judge_model = ? AND prompt_version = ?",
  ).get(pairKey, judgeModel, CONFLICT_JUDGE_PROMPT_VERSION) as { verdict: ConflictVerdict } | null;
  return row === null ? null : row.verdict;
}

/** 판정 하나를 바로 쓴다(작은 트랜잭션 — 엣지 쓰기 잠금과 따로). */
export function writeConflictJudgment(db: Database, pairKey: string, judgeModel: string, verdict: ConflictVerdict): void {
  db.query(
    `INSERT OR REPLACE INTO conflict_judgments (pair_key, judge_model, prompt_version, verdict, judged_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(pairKey, judgeModel, CONFLICT_JUDGE_PROMPT_VERSION, verdict, nowKst());
}

/** AI 기록을 판정에 보낼지 — 켜짐 여부와, 꺼졌으면 저장 응답 경고에 쓰는 사유(16.10.6). */
export function conflictJudgeAiRecordsState(
  setting: ConflictJudgeAiRecordsMode,
  provider: LlmProvider | "none",
  aiRecordsDecompose: boolean,
): { on: boolean; reason: string | null } {
  const sendsOffHost = provider !== "none" && LLM_PROVIDER_SPECS[provider].sendsOffHost;
  const on = setting === "on" || (setting === "auto" && (!sendsOffHost || aiRecordsDecompose));
  return on ? { on, reason: null } : { on, reason: `llm.extractor.conflictJudgeAiRecords=${setting}, provider=${provider}` };
}

/** 두 쪽의 주장이 같은 쌍(같은 claimHash)은 판정에 보내지 않는다(16.9.2). */
export function dropSameClaimPairs<P extends ConflictScanPair>(pairs: readonly P[]): P[] {
  return pairs.filter((pair) => claimHash(pair.newText) !== claimHash(pair.matchedText));
}

/**
 * 판정 순서 — 돌림 순서(16.10.5). 상대마다 쌍을 유사도 높은 순으로 줄 세우고, 모든 상대의 1등 쌍(유사도 높은 순),
 * 그다음 모든 상대의 2등 쌍, … 으로 잇는다. 버리는 쌍이 없다.
 */
export function orderConflictJudgePairs<P extends ConflictScanPair>(pairs: readonly P[]): P[] {
  const byCounterpart = new Map<number, P[]>();
  for (const pair of pairs) {
    const list = byCounterpart.get(pair.node.id);
    if (list === undefined) byCounterpart.set(pair.node.id, [pair]);
    else list.push(pair);
  }
  const lists = [...byCounterpart.values()].map((list) => [...list].sort((x, y) => y.similarity - x.similarity));
  const ordered: P[] = [];
  for (let rank = 0; ; rank += 1) {
    const round = lists.flatMap((list) => (rank < list.length ? [list[rank]!] : []));
    if (round.length === 0) return ordered;
    round.sort((x, y) => y.similarity - x.similarity);
    ordered.push(...round);
  }
}
