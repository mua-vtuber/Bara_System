/**
 * memory/conflict-scan-queue.ts — 저장 뒤 문장 단위 충돌 검사의 대기열과 주기 검사 한 회차
 * (2026-12-08 단계 C 설계 16.7.5·16.7.6·16.8.3·16.9.3·16.9.5·16.10.5, 작업 C-3b).
 *
 * 서버마다 하나. 저장 직후(saveTextInputActive)와 주기 검사(scheduler.ts startConflictScanScheduler)가 같은 직렬
 * 실행기를 쓴다 — 대기열 항목과 주기 회차가 같은 원본을 동시에 보지 않는다. 판정 예산(ConflictJudgeBudget)도 둘이
 * 함께 쓴다: 창 = 주기 검사 간격, 회차를 시작할 때 채운다. 예산이 다 되면 대기열 항목·회차의 남은 대상은 처리하지 않고
 * 넘긴다(표지가 없거나 partial 이라 다음 회차가 집는다). 창마다 한 줄 로그를 남긴다.
 *
 *   enqueue(id) — 저장 응답을 기다리게 하지 않는다. 결과(queued·skipped·disabled·failed)를 돌려줘 저장 응답이
 *     conflictCheck 와 경고를 정한다. 검사 대상이 아니면 skipped(넣지 않음), 판정기가 없으면 disabled(넣지 않음), AI 기록 판정이 꺼진 설치에서 AI 기록이면 disabled(넣지 않음 —
 *     주기 검사가 ai_blocked 표지를 쓴다), 멈추는 중이면 failed. 저장 요청의 쓰기 잠금 문맥을 물려받지 않게
 *     outsideMemoryMutationContext 로 감싼다. 같은 id 가 아직 기다리는 중이면 한 번만 돈다.
 *   실패 — 모두 classifyConflictScanFailure 를 거친다. counted 면 백필 실패 기록 표에 센 실패 한 줄(recordCounted)과
 *     `[conflict-scan] node <id>: <원인>` 로그, server_wide(판정 LLM 을 쓸 수 없음 포함)면 기록 표에 쓰지 않고 이름 붙은
 *     오류 로그를 남긴 뒤 기다리는 항목을 비운다. 기록 쓰기 자체가 실패하면 두 오류를 함께 남긴다.
 *   runCycle() — 주기 검사 한 회차. 판정기가 없으면 임베딩·DB 쓰기 없이 바로 끝내고 `[conflict-scan] disabled: <사유>`
 *     한 줄을 남긴다(기록 표에 쓰지 않는다). 있으면 BackfillCycleGuard({ kind: "conflict_scan" }) 를 추출 주기와 같은
 *     순서로 쓴다(reconcile → 막힌 대상 뺀 대상 목록 → 성공 recordSuccess / 실패 recordFailure).
 *   stop() — 새 항목을 받지 않고, 기다리는 항목을 비우고, 실행 중인 항목·회차가 끝나기를 기다린다.
 */

import type { SqliteMemoryStore } from "../db/store.ts";
import { extractionTargetKey } from "../db/store-internal/backfill-attempts-sql.ts";
import { rowToNode } from "../db/store-internal/helpers.ts";
import type { KnowledgeNodeRow } from "../db/store-internal/row-types.ts";
import type { Embedder } from "../embedding/types.ts";
import type { ConflictJudgeAiRecordsMode } from "../settings/memory-settings-slots.ts";
import type { MemoryNode } from "./types.ts";
import { errorMessage } from "../llm/errors.ts";
import {
  BackfillCycleGuard,
  formatRetrySummary,
  type BackfillFailureClassifier,
  type BackfillRetrySummary,
} from "./backfill-attempts/cycle-guard.ts";
import type { ConflictScanStatus } from "./backfill-attempts/contract.ts";
import { BackfillAttemptsLedger, type BackfillRetryPolicy } from "./backfill-attempts/ledger.ts";
import { inspectConflictScanAttempt } from "./backfill-attempts/targets.ts";
import { redactSecrets } from "./cleanup-deep-pass/redact-secrets.ts";
import type { ConflictChecker } from "./conflict-checker.ts";
import {
  CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN,
  ConflictJudgeBudget,
  conflictJudgeAiRecordsState,
  conflictJudgeBudgetExhaustedMessage,
  type ConflictJudgeAvailability,
} from "./conflict-judge.ts";
import type { ConflictJudgeState } from "./conflict-judge-off.ts";
import {
  classifyConflictScanFailure,
  ConflictScanServerError,
  type ConflictScanServerReason,
} from "./conflict-scan-failure.ts";
import {
  conflictScanFingerprint,
  conflictScanTargetKind,
  countConflictScanMarkStatuses,
  listConflictScanTargetIds,
} from "./conflict-scan-targets.ts";
import { getMemoryVisibilitySnapshot } from "./shared-memory-read.ts";
import {
  scanOriginSentenceConflicts,
  type SentenceConflictScanDeps,
  type SentenceConflictScanResult,
} from "./conflict-sentence-scan.ts";
import { aiAuthoredNodeIds, createCandidateSentenceVectorSource } from "./conflict-sentence-vectors.ts";
import { outsideMemoryMutationContext } from "./shared-memory-mutation-lock.ts";

/** 주기 검사 간격(분) — 추출 백필 기본 주기와 같다(설계 16.7.5, planner-chosen default). 판정 예산의 창이기도 하다. */
export const CONFLICT_SCAN_INTERVAL_MIN = 30;
/** 주기 검사 오프셋(분) — 추출 0분·캡션 15분과 겹치지 않게. */
export const CONFLICT_SCAN_OFFSET_MIN = 10;
/** 주기 검사 한 회차에 검사하는 최대 원본 수. */
export const CONFLICT_SCAN_BATCH_SIZE = 20;

const DEFAULT_LOG_PREFIX = "[conflict-scan]";

/** 대기열에 넣은 결과 — 저장 응답의 conflictCheck 와 경고 재료(설계 16.9.5·16.10.6). */
export type ConflictScanEnqueueResult =
  | { status: "queued" }
  | { status: "skipped" }
  | { status: "disabled"; warning: string }
  | { status: "failed"; warning: string };

/** 판정기가 없을 때의 저장 응답 경고. */
export function conflictCheckDisabledWarning(reason: string): string {
  return `conflict check disabled: ${reason}`;
}

/** 외부 공급자에서 AI 기록 판정이 꺼졌을 때의 저장 응답 경고(사유 = 설정 값·공급자). */
export function conflictCheckAiRecordsDisabledWarning(reason: string): string {
  return `conflict check disabled for AI records: ${reason}`;
}

/** 대기열에 넣지 못했을 때의 저장 응답 경고. */
export function conflictCheckFailedWarning(reason: string): string {
  return `conflict check failed: ${reason}`;
}

export interface ConflictScanQueueDeps {
  store: SqliteMemoryStore;
  /** 엣지 쓰기(writePairEdges)와 처리 방식. */
  checker: ConflictChecker;
  embedder: Embedder;
  /** 설정 extractor.aiRecords.decompose 의 지금 값. 대기열 항목·회차마다 읽는다. */
  aiRecordsDecompose: () => boolean;
  /** 판정기 — 추출 슬롯 LLM(서버 시작 때 만든다). judge 가 null 이면 검사가 꺼진다. */
  judge: ConflictJudgeAvailability;
  /** 1차 거름 하한(실패 기록 지문에도 쓴다 — 하한이나 판정 모델이 바뀌면 지난 실패를 처음부터 다시 센다). */
  simLow: number;
  /** 설정 llm.extractor.conflictJudgeAiRecords 의 지금 값. */
  conflictJudgeAiRecords: () => ConflictJudgeAiRecordsMode;
  /** 재시도 정책 — settings.llm.extractor.backfill 의 세 칸(설계 16.7.6). 실패를 기록할 때마다 읽는다. */
  retryPolicy: () => BackfillRetryPolicy;
  /** 판정 예산. 기본 새 ConflictJudgeBudget(창마다 CONFLICT_JUDGE_MAX_CALLS_PER_WINDOW). */
  budget?: ConflictJudgeBudget;
  /** 시계(epoch ms). 기본 Date.now. */
  clock?: () => number;
  logPrefix?: string;
}

export interface ConflictScanCycleSummary {
  startedAt: string;
  durationMs: number;
  /** 이번 회차 대상 목록 길이. */
  candidatesFound: number;
  /** 검사 함수를 끝까지 돈 원본 수(대상이 아니게 된 것·낡은 계획 포함). */
  scanned: number;
  /** 표지를 쓴 원본 수. */
  marked: number;
  /** 고르기와 쓰기 사이에 원본이 바뀐 수(다음 회차에 다시 대상). */
  stale: number;
  /** 새로 쓴 contradicts 엣지 수. */
  edgesCreated: number;
  /** LLM 을 불러 판정을 끝낸 쌍 수. */
  judged: number;
  /** 실제 판정 호출 수. */
  calls: number;
  /** 결과 기록에서 찾은 쌍 수. */
  cachedPairs: number;
  /** partial 표지를 쓴 원본 수. */
  partialOrigins: number;
  failures: number;
  /** 판정 예산이 다 돼 남은 대상을 넘겼는가. */
  budgetExhausted: boolean;
  /** 판정기가 없어 회차를 하지 않았으면 그 사유. */
  disabledReason: string | null;
  /** 서버 전체 원인으로 회차를 멈췄으면 그 사유. */
  stoppedReason: ConflictScanServerReason | null;
  /** 그때의 이름 붙은 오류 문장. */
  serverError: string | null;
  retry: BackfillRetrySummary<ConflictScanServerReason> | null;
}

export function emptyConflictScanCycleSummary(): ConflictScanCycleSummary {
  return {
    startedAt: new Date().toISOString(),
    durationMs: 0,
    candidatesFound: 0,
    scanned: 0,
    marked: 0,
    stale: 0,
    edgesCreated: 0,
    judged: 0,
    calls: 0,
    cachedPairs: 0,
    partialOrigins: 0,
    failures: 0,
    budgetExhausted: false,
    disabledReason: null,
    stoppedReason: null,
    serverError: null,
    retry: null,
  };
}

/** 가드에 넘기는 분류 — 서버 전체 원인은 회차 멈춤(기록 없음), 그 밖은 센 실패. */
const guardClassify: BackfillFailureClassifier<ConflictScanServerReason> = (error) => {
  const verdict = classifyConflictScanFailure(error);
  return verdict.klass === "server_wide"
    ? { klass: "stop_cycle", reason: verdict.reason, status: null }
    : { klass: "counted", status: null };
};

export class ConflictScanQueue {
  private readonly clock: () => number;
  private readonly logPrefix: string;
  private readonly budget: ConflictJudgeBudget;
  private readonly pending = new Set<number>();
  private tail: Promise<void> = Promise.resolve();
  private activeTasks = 0;
  private stopped = false;

  constructor(private readonly deps: ConflictScanQueueDeps) {
    this.clock = deps.clock ?? Date.now;
    this.logPrefix = deps.logPrefix ?? DEFAULT_LOG_PREFIX;
    this.budget = deps.budget ?? new ConflictJudgeBudget();
  }

  private get ledger(): BackfillAttemptsLedger {
    return new BackfillAttemptsLedger(this.deps.store.getRawDb());
  }

  /** 판정 모델 이름 또는 꺼진 사유 — 서버 시작 로그용. */
  describeJudge(): string {
    const { model, reason } = this.deps.judge;
    return model !== null ? `judge=${model}` : `judge disabled: ${reason}`;
  }

  /** 판정기가 있는지, 없으면 그 사유 — 후보 조회·정리 회차·doctor 의 판정 AI 꺼짐 알림(conflict-judge-off.ts)이 읽는다. */
  judgeState(): ConflictJudgeState {
    const { judge, reason, cause } = this.deps.judge;
    if (judge !== null) return { enabled: true };
    // createConflictJudge 가 사유 없는 꺼짐을 막지만, 여기서도 사유 없이 꺼짐을 알리지 않는다.
    if (reason === null || reason.trim() === "") throw new Error("conflict scan: 판정기가 없는데 꺼진 사유가 없습니다");
    if (cause === null) throw new Error("conflict scan: 판정기가 없는데 꺼진 이유의 종류(cause)가 없습니다");
    return { enabled: false, cause, reason };
  }

  /** AI 기록 판정의 지금 상태(설정·공급자·재분해를 지금 읽는다). */
  private aiRecordsState(): { on: boolean; reason: string | null } {
    return conflictJudgeAiRecordsState(this.deps.conflictJudgeAiRecords(), this.deps.judge.provider, this.deps.aiRecordsDecompose());
  }

  /** 직렬 실행기 — 앞 작업이 실패해도 다음 작업은 돈다. 작업의 결과·오류는 호출자에게 그대로 간다. */
  private runSerial<T>(work: () => Promise<T>): Promise<T> {
    this.activeTasks += 1;
    const result = this.tail.then(work).finally(() => {
      this.activeTasks -= 1;
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** 저장 직후 원본 하나를 검사 대기열에 넣는다. 기다리지 않는다. 결과로 저장 응답 값을 정한다. */
  enqueue(originNodeId: number): ConflictScanEnqueueResult {
    const db = this.deps.store.getRawDb();
    const row = db.query("SELECT * FROM knowledge_nodes WHERE id = ?").get(originNodeId) as KnowledgeNodeRow | null;
    if (row === null) throw new Error(`saved origin memory ${originNodeId} not found`);
    const aiAuthored = aiAuthoredNodeIds(db, [originNodeId]).has(originNodeId);
    const target = conflictScanTargetKind(rowToNode(row), {
      aiAuthored,
      aiRecordsDecompose: this.deps.aiRecordsDecompose(),
      visible: getMemoryVisibilitySnapshot(db).isAllowed(originNodeId),
    });
    if (target === null) return { status: "skipped" };
    if (this.deps.judge.judge === null) {
      return { status: "disabled", warning: conflictCheckDisabledWarning(this.deps.judge.reason ?? "판정기가 없습니다") };
    }
    if (this.stopped) {
      console.warn(`${this.logPrefix} node ${originNodeId}: 서버가 멈추는 중이라 대기열에 넣지 않았다 — 다음 주기 검사가 집는다`);
      return { status: "failed", warning: conflictCheckFailedWarning("conflict scan queue is stopping") };
    }
    const ai = this.aiRecordsState();
    if (!ai.on && aiAuthored) {
      return { status: "disabled", warning: conflictCheckAiRecordsDisabledWarning(ai.reason ?? "") };
    }
    if (this.pending.has(originNodeId)) return { status: "queued" };
    this.pending.add(originNodeId);
    outsideMemoryMutationContext(() => {
      void this.runSerial(() => this.processQueued(originNodeId));
    });
    return { status: "queued" };
  }

  /** 대기열이 빌 때까지(실행 중인 항목·회차 포함) 기다린다. 테스트·종료용. */
  async drain(): Promise<void> {
    for (;;) {
      const tail = this.tail;
      await tail;
      if (tail === this.tail) return;
    }
  }

  /** 대기열 항목이나 회차가 돌거나 기다리는 중인가(배경 쓰기 표시용). */
  isRunning(): boolean {
    return this.activeTasks > 0;
  }

  /** 새 항목을 받지 않고, 기다리는 항목을 비우고, 실행 중인 작업이 끝나기를 기다린다. */
  async stop(): Promise<void> {
    this.stopAccepting();
    await this.drain();
  }

  /**
   * 기다리지 않는 멈춤 — 새 항목을 받지 않고 기다리는 항목만 비운다. DB 를 곧바로 닫는 동기 종료(createMemoryApi 의
   * shutdown)가 쓴다. 이미 돌고 있는 항목 하나는 끝까지 가며, DB 가 먼저 닫히면 그 실패가 로그에 남는다.
   */
  stopAccepting(): void {
    this.stopped = true;
    const dropped = this.pending.size;
    this.pending.clear();
    if (dropped > 0) {
      console.log(`${this.logPrefix} stopping: 기다리던 ${dropped}건은 다음 실행의 주기 검사가 집는다(표지 없음)`);
    }
  }

  /** 주기 검사 한 회차 — 대기열과 같은 직렬 실행기에서 돈다. */
  runCycle(): Promise<ConflictScanCycleSummary> {
    if (this.stopped) return Promise.resolve(emptyConflictScanCycleSummary());
    return this.runSerial(() => this.cycle());
  }

  /** 설정 화면 패널 머리의 판정 상태(설계 16.10.5). */
  scanStatus(): ConflictScanStatus {
    const { judge, model, reason } = this.deps.judge;
    const counts = countConflictScanMarkStatuses(this.deps.store.getRawDb());
    const ai = this.aiRecordsState();
    return {
      judgeEnabled: judge !== null,
      judgeModel: model,
      reason,
      partialTargets: counts.partialTargets,
      aiBlockedTargets: counts.aiBlockedTargets,
      aiRecordsJudging: ai.on ? "on" : "off",
      aiRecordsReason: ai.reason,
      budgetPerWindow: this.budget.perWindow,
      restartNote: true,
    };
  }

  private scanDeps(aiRecordsDecompose: () => boolean): SentenceConflictScanDeps {
    return {
      store: this.deps.store,
      checker: this.deps.checker,
      embedder: this.deps.embedder,
      aiRecordsDecompose,
      judge: this.deps.judge,
      simLow: this.deps.simLow,
      conflictJudgeAiRecords: this.deps.conflictJudgeAiRecords,
      budget: this.budget,
    };
  }

  private judgeFingerprintBasis(): { simLow: number; judgeModel: string } {
    // 판정기가 있는 길에서만 실패를 기록하므로 model 은 늘 있다(없으면 enqueue·cycle 이 판정 전에 멈춘다).
    const judgeModel = this.deps.judge.model;
    if (judgeModel === null) throw new Error(`conflict scan: 판정기가 없는데 실패 지문을 만들려 했습니다(${this.deps.judge.reason})`);
    return { simLow: this.deps.simLow, judgeModel };
  }

  /** 예산을 다 썼으면 창마다 한 번 로그를 남기고 참. */
  private budgetSpent(): boolean {
    if (this.budget.remaining > 0) return false;
    if (this.budget.exhaustedNotice()) {
      console.log(`${this.logPrefix} ${conflictJudgeBudgetExhaustedMessage(this.budget.perWindow)}`);
    }
    return true;
  }

  /** 원본 하나의 결과 로그 — 새 엣지, 그리고 상한·예산으로 남은 쌍. */
  private logResult(originNodeId: number, result: SentenceConflictScanResult): void {
    if (result.created.length > 0) {
      console.log(`${this.logPrefix} node ${originNodeId}: contradicts ${result.created.length}건`);
    }
    if (result.marked && result.pendingPairs > 0) {
      console.log(
        `${this.logPrefix} node ${originNodeId}: 판정 상한(원본 ${CONFLICT_JUDGE_MAX_PAIRS_PER_ORIGIN}번) 또는 예산으로 남은 쌍 `
          + `${result.pendingPairs} 개는 다음 회차에 이어서 판정한다`,
      );
    }
    if (result.budgetExhausted) this.budgetSpent();
  }

  private async processQueued(originNodeId: number): Promise<void> {
    // stop()·서버 전체 원인으로 비워졌으면 건너뛴다.
    if (!this.pending.delete(originNodeId)) return;
    // 예산을 다 썼으면 처리하지 않고 넘긴다 — 표지가 없으므로 다음 회차가 집는다.
    if (this.budgetSpent()) return;
    try {
      const result = await scanOriginSentenceConflicts(this.scanDeps(this.deps.aiRecordsDecompose), originNodeId);
      if (result.marked) this.clearLedgerRow(originNodeId);
      this.logResult(originNodeId, result);
    } catch (error) {
      await this.recordQueueFailure(originNodeId, error);
    }
  }

  /** 성공한 원본의 지난 실패 줄을 지운다. 못 지우면 크게 남긴다 — 다음 회차 reconcile 이 표지를 보고 지운다. */
  private clearLedgerRow(originNodeId: number): void {
    try {
      this.ledger.clear("conflict_scan", extractionTargetKey(originNodeId));
    } catch (clearError) {
      console.error(
        `${this.logPrefix} node ${originNodeId}: 검사는 성공했지만 지난 실패 기록을 지우지 못했다 — ${redactSecrets(errorMessage(clearError))}`,
      );
    }
  }

  private async recordQueueFailure(originNodeId: number, error: unknown): Promise<void> {
    const verdict = classifyConflictScanFailure(error);
    if (verdict.klass === "server_wide") {
      const serverError = new ConflictScanServerError(verdict.reason, error);
      const dropped = this.pending.size;
      this.pending.clear();
      console.error(
        `${this.logPrefix} ${redactSecrets(serverError.message)} (node ${originNodeId}, 기다리던 ${dropped}건 비움 — 원인이 풀리면 주기 검사가 다시 집는다)`,
      );
      return;
    }
    const message = redactSecrets(errorMessage(error));
    console.error(`${this.logPrefix} node ${originNodeId}: ${message}`);
    try {
      const node = await this.deps.store.getNode(originNodeId);
      if (node === null) {
        console.error(`${this.logPrefix} node ${originNodeId}: 원본이 사라져 실패 기록을 쓰지 않았다`);
        return;
      }
      this.ledger.recordCounted(
        {
          kind: "conflict_scan",
          targetKey: extractionTargetKey(originNodeId),
          nodeId: originNodeId,
          fingerprint: conflictScanFingerprint(node, this.judgeFingerprintBasis()),
          error: message,
          policy: this.deps.retryPolicy(),
        },
        this.clock(),
      );
    } catch (writeError) {
      console.error(
        `${this.logPrefix} node ${originNodeId}: 실패 기록을 표에 쓰지 못했다 — 원래 실패: ${message} / 기록 쓰기 오류: ${redactSecrets(errorMessage(writeError))}`,
      );
    }
  }

  private async cycle(): Promise<ConflictScanCycleSummary> {
    const { store, embedder } = this.deps;
    const startedAtMs = this.clock();
    const summary = emptyConflictScanCycleSummary();
    summary.startedAt = new Date(startedAtMs).toISOString();
    // 판정기가 없으면 임베딩·DB 쓰기 없이 바로 끝낸다(16.9.5). 회차마다 한 줄.
    if (this.deps.judge.judge === null) {
      summary.disabledReason = this.deps.judge.reason;
      console.log(`${this.logPrefix} disabled: ${this.deps.judge.reason}`);
      return summary;
    }
    // 창 = 주기 검사 간격 — 회차를 시작할 때 예산을 채운다(16.10.5).
    this.budget.refill();
    const judgeBasis = this.judgeFingerprintBasis();

    const guard = new BackfillCycleGuard<ConflictScanServerReason>({
      ledger: this.ledger,
      kind: "conflict_scan",
      policy: this.deps.retryPolicy(),
      logPrefix: this.logPrefix,
      clock: this.clock,
      classify: guardClassify,
    });
    // 이 회차의 재분해·AI 기록 판정 설정 — 한 번 읽어 기록 정리·대상 목록·검사가 같은 값을 쓴다.
    const decompose = this.deps.aiRecordsDecompose();
    const decomposeNow = () => decompose;
    const aiRecordsJudging = this.aiRecordsState().on;
    let ids: number[];
    try {
      const { pruned, fingerprintCleared } = await guard.reconcile(
        (row) => inspectConflictScanAttempt(store, row, { aiRecordsDecompose: decompose, aiRecordsJudging, judge: judgeBasis }),
      );
      if (pruned > 0 || fingerprintCleared > 0) {
        console.log(`${this.logPrefix} ledger reconcile: pruned=${pruned} fingerprintCleared=${fingerprintCleared}`);
      }
      ids = listConflictScanTargetIds(store.getRawDb(), {
        limit: CONFLICT_SCAN_BATCH_SIZE,
        blockedAt: guard.now,
        aiRecordsDecompose: decompose,
        aiRecordsJudging,
      });
    } catch (error) {
      // 기록 정리·대상 목록 읽기 실패도 같은 분류를 거친다. 서버 전체 원인이면 이름 붙은 오류로 회차를 멈추고,
      // 그 밖(어느 기록 하나의 실패로 돌릴 수 없는 오류)은 그대로 던져 스케줄러가 크게 남기게 한다.
      if (!this.stopForServerError(summary, error)) throw error;
      return this.finishCycle(summary, guard, startedAtMs, 0);
    }
    summary.candidatesFound = ids.length;
    const scanDeps: SentenceConflictScanDeps = {
      ...this.scanDeps(decomposeNow),
      candidateSentences: createCandidateSentenceVectorSource({ db: store.getRawDb(), embedder, aiRecordsDecompose: decomposeNow }),
    };

    for (const id of ids) {
      if (this.budgetSpent()) {
        summary.budgetExhausted = true;
        break;
      }
      const targetKey = extractionTargetKey(id);
      const label = `node ${id}`;
      let node: MemoryNode | null = null;
      try {
        node = await store.getNode(id);
        if (node === null) continue;
        const result = await scanOriginSentenceConflicts(scanDeps, id);
        summary.scanned += 1;
        summary.judged += result.judged;
        summary.calls += result.calls;
        summary.cachedPairs += result.cachedPairs;
        if (result.budgetExhausted) summary.budgetExhausted = true;
        if (result.stale) summary.stale += 1;
        this.logResult(id, result);
        if (result.marked) {
          summary.marked += 1;
          summary.edgesCreated += result.created.length;
          if (result.pendingPairs > 0) summary.partialOrigins += 1;
          guard.recordSuccess(targetKey, label);
          if (guard.isStopped) break;
        }
      } catch (error) {
        summary.failures += 1;
        if (node === null) {
          // 원본 읽기부터 실패했다 — 지문을 만들 본문이 없어 기록 표에 쓸 수 없다. 서버 전체 원인이면 회차를 멈추고,
          // 아니면 이름과 원인을 남기고 다음 대상으로 간다(표지가 없으므로 다음 회차에 다시 집힌다).
          if (this.stopForServerError(summary, error)) break;
          console.error(`${this.logPrefix} ${label}: 원본을 읽지 못해 실패 기록을 쓰지 않았다 — ${redactSecrets(errorMessage(error))}`);
          continue;
        }
        const outcome = guard.recordFailure(
          { targetKey, nodeId: id, fingerprint: conflictScanFingerprint(node, judgeBasis), label },
          error,
        );
        if (outcome === "stop") {
          this.stopForServerError(summary, error);
          break;
        }
        console.error(`${this.logPrefix} ${label}: ${redactSecrets(errorMessage(error))}`);
      }
    }

    return this.finishCycle(summary, guard, startedAtMs, ids.length);
  }

  /** 서버 전체 원인이면 요약에 사유·이름 붙은 오류를 싣고 로그를 남긴 뒤 참. 아니면 아무것도 하지 않고 거짓. */
  private stopForServerError(summary: ConflictScanCycleSummary, error: unknown): boolean {
    const verdict = classifyConflictScanFailure(error);
    if (verdict.klass !== "server_wide") return false;
    const serverError = new ConflictScanServerError(verdict.reason, error);
    summary.stoppedReason = verdict.reason;
    summary.serverError = redactSecrets(serverError.message);
    console.error(`${this.logPrefix} ${summary.serverError}`);
    return true;
  }

  private finishCycle(
    summary: ConflictScanCycleSummary,
    guard: BackfillCycleGuard<ConflictScanServerReason>,
    startedAtMs: number,
    targetCount: number,
  ): ConflictScanCycleSummary {
    summary.retry = guard.summary();
    summary.durationMs = this.clock() - startedAtMs;
    if (targetCount > 0 || summary.retry.cycleStopped !== null || summary.stoppedReason !== null) {
      const stoppedNote = summary.serverError === null ? "" : `, ${summary.serverError}`;
      console.log(
        `${this.logPrefix} cycle: ${summary.scanned}/${targetCount} scanned, ${summary.marked} marked, ${summary.stale} stale, `
          + `+${summary.edgesCreated} contradicts, judged ${summary.judged} pairs (${summary.calls} calls, ${summary.cachedPairs} cached), `
          + `${summary.partialOrigins} partial, ${summary.failures} fail in ${summary.durationMs}ms, `
          + `${formatRetrySummary(summary.retry)}${stoppedNote}`,
      );
    }
    return summary;
  }
}
