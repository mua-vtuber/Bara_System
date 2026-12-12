/**
 * 설정 › 자동 처리 — 추출·캡션 실패 기록 패널 (2026-10-14 backfill-retry-ledger spec 6장).
 *
 * 대시보드 코드가 보내는 요청은 실제 HTTP 로 로컬 서버에 간다: /api/* 는 진짜 메모리 API 라우트(registerBackfillAttemptsRoutes
 * + 실제 SQLite + 실제 기록 표)다(mock 클래스 0). 대시보드의 상대 경로만 그 로컬 서버 주소로 잇는다.
 */
import { TEST_CLEANUP_SCHEDULE } from "../../src/test-utils/cleanup-schedule.ts";
import "../../test-setup-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { _resetTokenCacheForTest } from "./api-fetch";
import { BACKFILL_ATTEMPTS_LABELS as L } from "./settings-backfill-attempts-labels";
import { describeBackfillAttempts, readBackfillAttemptsStatus, renderBackfillAttemptsPanel } from "./settings-backfill-attempts-panel";
import { readLlmGroup } from "./settings-llm-types";
import { renderSemanticExtractionSection } from "./settings-llm-section";
import { attachConflictScanAttemptsPanel, renderMemoryTab, type InitState } from "./settings";
import { MEMORY_DEFAULTS, MEMORY_SCHEMA } from "../../src/settings/memory-schema";
import { openMemoryDatabase } from "../../src/db/migrations";
import { SqliteMemoryStore } from "../../src/db/store";
import { Bgem3Embedder } from "../../src/embedding/bge-m3";
import { HybridRetriever } from "../../src/memory/retriever";
import { ContextAssembler } from "../../src/memory/context-assembler";
import { BackfillAttemptsLedger, type BackfillRetryPolicy } from "../../src/memory/backfill-attempts/ledger";
import type { BackfillAttemptsStatusResponse } from "../../src/memory/backfill-attempts/contract";
import { registerBackfillAttemptsRoutes } from "../../src/server-internal/routes/backfill-attempts";
import { ConflictChecker } from "../../src/memory/conflict-checker";
import { ConflictJudgeBudget, createConflictJudge } from "../../src/memory/conflict-judge";
import { ConflictScanQueue } from "../../src/memory/conflict-scan-queue";
import { CONFLICT_SCAN_METADATA_KEY } from "../../src/memory/conflict-scan-targets";
import { DEFAULT_EMBEDDER_MODEL, EMBEDDING_CONFLICT_THRESHOLDS } from "../../src/embedding/factory";

const POLICY: BackfillRetryPolicy = { maxAttempts: 2, retryDelayMin: 30, retryMaxDelayMin: 1440 };
/** 기록 시각 판정용 고정 시계(벽시계 무관). */
const NOW_MS = Date.UTC(2026, 9, 14, 0, 0, 0);
const nativeFetch = globalThis.fetch;
let server: ReturnType<typeof Bun.serve>;
let memoryApp: Hono;
let db: Database;
let ledger: BackfillAttemptsLedger;

const JUDGE_DISABLED = "llm.extractor.enabled 가 false";

/** 판정기가 없는 실제 충돌 검사 대기열 — conflict_scan 상태 응답의 scanStatus 를 만든다(임베딩·판정을 부르지 않는다). */
function conflictScanFor(store: SqliteMemoryStore, embedder: Bgem3Embedder): ConflictScanQueue {
  const band = EMBEDDING_CONFLICT_THRESHOLDS[DEFAULT_EMBEDDER_MODEL];
  return new ConflictScanQueue({
    store, embedder, simLow: band.conflictLow,
    checker: new ConflictChecker(store, { simLow: band.conflictLow, aiRecordsDecompose: () => false }),
    judge: createConflictJudge(null, { disabledReason: JUDGE_DISABLED, disabledCause: "setting_off", forceJsonFormat: false, maxOutputTokens: 4096, provider: "none" }),
    conflictJudgeAiRecords: () => "auto", aiRecordsDecompose: () => false, retryPolicy: () => POLICY,
  });
}

function memoryAppFor(target: Database): Hono {
  const embedder = new Bgem3Embedder();
  const store = new SqliteMemoryStore(target, embedder);
  const app = new Hono();
  registerBackfillAttemptsRoutes(app, {
    store, retriever: new HybridRetriever(store, embedder), assembler: new ContextAssembler(),
    cleanupSchedule: TEST_CLEANUP_SCHEDULE,
    conflictScan: conflictScanFor(store, embedder),
  });
  return app;
}

beforeAll(() => {
  const root = new Hono();
  root.get("/dashboard/sse-token", (c) => c.json({ token: "dash-token" }));
  root.all("*", (c) => memoryApp.fetch(c.req.raw));
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: root.fetch });
  const origin = `http://127.0.0.1:${server.port}`;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return nativeFetch(url.startsWith("/") ? `${origin}${url}` : url, init);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = nativeFetch;
  void server.stop(true);
});

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  ledger = new BackfillAttemptsLedger(db);
  memoryApp = memoryAppFor(db);
  window.sessionStorage.setItem("bara.dashboard.token", "dash-token");
  _resetTokenCacheForTest();
  document.body.textContent = "";
});
afterEach(() => {
  db.close();
  window.sessionStorage.removeItem("bara.dashboard.token");
  _resetTokenCacheForTest();
  document.body.textContent = "";
});

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

function insertMemo(content: string): number {
  return Number(
    db.query("INSERT INTO knowledge_nodes (content, source_type, created_at) VALUES (?, 'auto_capture', '2026-10-14 09:00:00')").run(content).lastInsertRowid,
  );
}

function fail(nodeId: number, times: number): void {
  for (let i = 0; i < times; i += 1) {
    ledger.recordCounted({ kind: "extraction", targetKey: String(nodeId), nodeId, fingerprint: "fp", error: "timeout", policy: POLICY }, NOW_MS);
  }
}

const TIMEOUT_TEXT = "Ollama /api/chat timeout (900000ms 초과)";
const SAMPLE: BackfillAttemptsStatusResponse = {
  kind: "extraction",
  waitingRetry: 1,
  stopped: 1,
  truncated: false,
  items: [
    { targetKey: "70", nodeId: 70, preview: "회의에서 예산을 정했다", attemptCount: 5, lastError: TIMEOUT_TEXT, lastAttemptAt: "2026-10-14 09:00:00", status: "terminal_failure", nextRetryAt: null },
    { targetKey: "71", nodeId: 71, preview: "다음 주 일정", attemptCount: 1, lastError: TIMEOUT_TEXT, lastAttemptAt: "2026-10-14 08:30:00", status: "retryable_failure", nextRetryAt: "2026-10-14 09:00:00" },
  ],
};

function mount(nodes: HTMLElement[]): HTMLElement {
  const root = document.createElement("div");
  root.append(...nodes);
  return root;
}

describe("상태 → 화면 줄(순수)", () => {
  test("요약 줄·기억별 줄·기억별 다시 시도, 멈춤이 있으면 모두 다시 시도", () => {
    const root = mount(describeBackfillAttempts(SAMPLE));
    expect(root.querySelector(".backfill-attempts-line")!.textContent).toBe(L.summary(1, 1));
    const items = Array.from(root.querySelectorAll(".backfill-attempts-item"));
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain(L.memoryNumber(70));
    expect(items[0]!.textContent).toContain(L.statusStopped);
    expect(items[0]!.textContent).toContain(L.attempts(5));
    expect(items[0]!.textContent).toContain("회의에서 예산을 정했다");
    expect(items[0]!.textContent).toContain(L.lastError(TIMEOUT_TEXT));
    expect(items[0]!.textContent).toContain(L.lastAttempt("2026-10-14 09:00:00"));
    expect(items[1]!.textContent).toContain(L.nextRetry("2026-10-14 09:00:00"));
    expect(root.querySelectorAll('button[data-action="retry-one"]')).toHaveLength(2);
    expect(root.querySelectorAll('button[data-action="retry-all"]')).toHaveLength(1);
  });

  test("멈춤이 없으면 모두 다시 시도 버튼이 없다", () => {
    const root = mount(describeBackfillAttempts({ ...SAMPLE, stopped: 0, items: [SAMPLE.items[1]!] }));
    expect(root.querySelector('button[data-action="retry-all"]')).toBeNull();
  });

  test("실패 중인 기억이 없으면(서버가 0건을 돌려줌) 빈 안내", () => {
    const root = mount(describeBackfillAttempts({ ...SAMPLE, waitingRetry: 0, stopped: 0, items: [] }));
    expect(root.textContent).toContain(L.empty);
  });

  test("목록이 잘렸으면 알린다", () => {
    const root = mount(describeBackfillAttempts({ ...SAMPLE, truncated: true }));
    expect(root.textContent).toContain(L.truncated(2));
  });
});

describe("응답 모양 확인 — 칸이 빠지면 칸 이름을 든 오류(0·빈 목록으로 읽지 않음)", () => {
  const cases: Array<[string, unknown, string]> = [
    ["객체가 아님", null, L.responseNotObject],
    ["kind 다름", { ...SAMPLE, kind: "caption" }, L.responseKindMismatch("extraction", "caption")],
    ["waitingRetry 없음", { ...SAMPLE, waitingRetry: undefined }, L.responseFieldInvalid("waitingRetry", "숫자")],
    ["truncated 없음", { ...SAMPLE, truncated: undefined }, L.responseFieldInvalid("truncated", "참거짓")],
    ["items 가 배열 아님", { ...SAMPLE, items: null }, L.responseFieldInvalid("items", "배열")],
    ["항목 칸 없음", { ...SAMPLE, items: [{ ...SAMPLE.items[0]!, lastError: undefined }] }, L.responseFieldInvalid("items[0].lastError", "문자열")],
    ["항목 nextRetryAt 형 어긋남", { ...SAMPLE, items: [{ ...SAMPLE.items[0]!, nextRetryAt: 3 }] }, L.responseFieldInvalid("items[0].nextRetryAt", "문자열 또는 null")],
  ];
  test.each(cases)("%s", (_name, raw, message) => {
    expect(() => readBackfillAttemptsStatus(raw, "extraction")).toThrow(message);
  });
});

describe("실제 API 와 함께", () => {
  test("불러오고, 기억별 다시 시도 뒤 다시 불러온다", async () => {
    const a = insertMemo("멈춘 기억");
    const b = insertMemo("기다리는 기억");
    fail(a, 2);
    fail(b, 1);
    const panel = renderBackfillAttemptsPanel("extraction");
    document.body.appendChild(panel.element);
    await panel.refresh();
    expect(panel.element.querySelectorAll(".backfill-attempts-item")).toHaveLength(2);
    (panel.element.querySelector(`button[data-action="retry-one"][data-target-key="${a}"]`) as HTMLButtonElement).click();
    await settle();
    expect(ledger.get("extraction", String(a))).toBeNull();
    expect(panel.element.querySelectorAll(".backfill-attempts-item")).toHaveLength(1);
  });

  test("모두 다시 시도는 그 종류의 줄을 모두 지운다", async () => {
    fail(insertMemo("가"), 2);
    fail(insertMemo("나"), 1);
    const panel = renderBackfillAttemptsPanel("extraction");
    await panel.refresh();
    (panel.element.querySelector('button[data-action="retry-all"]') as HTMLButtonElement).click();
    await settle();
    expect(ledger.rows("extraction")).toEqual([]);
    expect(panel.element.textContent).toContain(L.empty);
  });

  test("불러오기 실패는 빨간 줄(빈 목록으로 바꾸지 않음)", async () => {
    memoryApp = new Hono(); // 라우트 없음 → 404
    const panel = renderBackfillAttemptsPanel("extraction");
    await panel.refresh();
    expect(panel.element.querySelector(".backfill-attempts-line.error")!.textContent).toBe(L.loadFailed("HTTP 404"));
    expect(panel.element.querySelector(".backfill-attempts-item")).toBeNull();
    expect(panel.element.textContent).not.toContain(L.empty);
  });

  test("다시 시도 실패도 빨간 줄", async () => {
    fail(insertMemo("가"), 2);
    const panel = renderBackfillAttemptsPanel("extraction");
    await panel.refresh();
    memoryApp = new Hono(); // 다시 시도 경로가 없어진 서버 → 404
    (panel.element.querySelector('button[data-action="retry-all"]') as HTMLButtonElement).click();
    await settle();
    expect(panel.element.querySelector(".backfill-attempts-line.error")!.textContent).toBe(L.retryFailed("HTTP 404"));
  });
});

describe("설정 화면에 놓는 곳", () => {
  test("추출 블록에는 extraction, 이미지 캡션 블록에는 caption 패널이 붙는다", async () => {
    const group = readLlmGroup({ ...structuredClone(MEMORY_DEFAULTS), $secretsSet: [] } as Record<string, unknown>);
    const section = renderSemanticExtractionSection(group, group);
    expect(section.element.querySelector('[data-section="backfill-attempts-extraction"]')).not.toBeNull();
    expect(section.element.querySelector('[data-section="backfill-attempts-caption"]')).not.toBeNull();
    await settle();
    expect(section.element.querySelector('[data-section="backfill-attempts-extraction"]')!.textContent).toContain(L.empty);
  });
});

describe("저장 뒤 충돌 검사 실패 기록 패널(2026-12-08 단계 C 16.7.6)", () => {
  test("충돌 후보 처리 방식 칸 바로 아래에 conflict_scan 패널이 붙고 그 종류의 줄만 보인다", async () => {
    const scanned = insertMemo("지어낸 충돌 검사 대상 기록");
    const extracted = insertMemo("지어낸 추출 대상 기록");
    ledger.recordCounted({ kind: "conflict_scan", targetKey: String(scanned), nodeId: scanned, fingerprint: "fp", error: "vec 줄 없음", policy: POLICY }, NOW_MS);
    fail(extracted, 1);
    const host = document.createElement("div");
    const field = document.createElement("div");
    field.className = "form-field";
    field.dataset.path = "search.conflictMode";
    const next = document.createElement("div");
    next.className = "form-field";
    next.dataset.path = "search.mentionBoost";
    host.append(field, next);
    document.body.appendChild(host);

    attachConflictScanAttemptsPanel(host);
    await settle();
    const panel = field.nextElementSibling as HTMLElement;
    expect(panel).not.toBe(next);
    expect(panel.textContent).toContain(L.title.conflict_scan);
    expect(panel.textContent).toContain(L.memoryNumber(scanned));
    expect(panel.textContent).not.toContain(L.memoryNumber(extracted));
    expect(panel.nextElementSibling).toBe(next);
  });

  test("실제 설정 화면의 실험값 메뉴: search.conflictMode 칸 바로 다음에 conflict_scan 패널이 붙는다", async () => {
    const scanned = insertMemo("지어낸 실험값 화면 충돌 검사 대상 기록");
    ledger.recordCounted({ kind: "conflict_scan", targetKey: String(scanned), nodeId: scanned, fingerprint: "fp", error: "vec 줄 없음", policy: POLICY }, NOW_MS);
    const state: InitState = {
      schema: MEMORY_SCHEMA as unknown as InitState["schema"],
      value: structuredClone(MEMORY_DEFAULTS) as Record<string, unknown>,
      apps: [],
    };
    const tab = document.createElement("div");
    document.body.appendChild(tab);
    renderMemoryTab(tab, state);
    const button = Array.from(tab.querySelectorAll<HTMLButtonElement>(".memory-settings-nav-button")).find((b) => b.textContent === "실험값");
    expect(button).toBeDefined();
    button!.click();
    const field = tab.querySelector('.form-field[data-path="search.conflictMode"]');
    expect(field).not.toBeNull();
    const panel = field!.nextElementSibling as HTMLElement;
    expect(panel.dataset.section).toBe("backfill-attempts-conflict_scan");
    await settle();
    expect(panel.textContent).toContain(L.title.conflict_scan);
    expect(panel.textContent).toContain(L.memoryNumber(scanned));
  });

  test("충돌 후보 처리 방식 칸이 없으면 칸 이름을 담은 오류로 멈춘다", () => {
    expect(() => attachConflictScanAttemptsPanel(document.createElement("div"))).toThrow("search.conflictMode");
  });
});

describe("저장 뒤 충돌 검사 패널 머리 — 판정 상태(2026-12-08 단계 C 16.10.5)", () => {
  const SCAN: BackfillAttemptsStatusResponse = {
    kind: "conflict_scan", waitingRetry: 0, stopped: 0, truncated: false, items: [],
    scanStatus: {
      judgeEnabled: true, judgeModel: "ollama:qwen3:4b-instruct", reason: null, partialTargets: 2, aiBlockedTargets: 1,
      aiRecordsJudging: "off", aiRecordsReason: "llm.extractor.conflictJudgeAiRecords=auto, provider=anthropic",
      budgetPerWindow: new ConflictJudgeBudget().perWindow, restartNote: true,
    },
  };

  test("판정 AI 이름, 이어서 할 기록 수, AI 기록 판정 꺼짐 수와 사유, 예산, 재시작 안내(순수)", () => {
    const text = mount(describeBackfillAttempts(SCAN)).textContent!;
    expect(text).toContain(L.scanJudge("ollama:qwen3:4b-instruct"));
    expect(text).toContain(L.scanPartial(2));
    expect(text).toContain(L.scanAiBlocked(1));
    expect(text).toContain(L.scanAiRecordsOff("llm.extractor.conflictJudgeAiRecords=auto, provider=anthropic"));
    expect(text).toContain(L.scanBudget(SCAN.scanStatus!.budgetPerWindow));
    expect(text).toContain(L.scanRestartNote);
    expect(text).toContain(L.summary(0, 0));
  });

  test("conflict_scan 응답에 scanStatus 가 없거나 칸이 어긋나면 칸 이름을 든 오류", () => {
    const { scanStatus: _omit, ...withoutScan } = SCAN;
    expect(() => readBackfillAttemptsStatus(withoutScan, "conflict_scan")).toThrow(L.responseFieldInvalid("scanStatus", "객체"));
    expect(() => readBackfillAttemptsStatus({ ...SCAN, scanStatus: { ...SCAN.scanStatus, partialTargets: "2" } }, "conflict_scan"))
      .toThrow(L.responseFieldInvalid("scanStatus.partialTargets", "숫자"));
    expect(() => readBackfillAttemptsStatus({ ...SCAN, scanStatus: { ...SCAN.scanStatus, judgeEnabled: false, reason: null } }, "conflict_scan"))
      .toThrow(L.responseFieldInvalid("scanStatus.reason", "문자열"));
    expect(readBackfillAttemptsStatus(SCAN, "conflict_scan")).toBe(SCAN);
  });

  test("실제 서버 응답: 판정기 없음 사유를 빨간 줄로, partial 표지 원본 수를 보인다", async () => {
    const id = insertMemo("지어낸 이어서 판정할 기록");
    db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(JSON.stringify({
      [CONFLICT_SCAN_METADATA_KEY]: {
        claimHash: "h", contentHash: null, scannedAt: "2026-12-09 10:00:00", judgeModel: "ollama:test-judge",
        status: "partial", pendingPairs: 3, aiBlockedPairs: 0,
      },
    }), id);
    const panel = renderBackfillAttemptsPanel("conflict_scan");
    document.body.appendChild(panel.element);
    await panel.refresh();
    const error = panel.element.querySelector(".backfill-attempts-line.error");
    expect(error!.textContent).toBe(L.scanDisabled(JUDGE_DISABLED));
    expect(panel.element.textContent).toContain(L.scanPartial(1));
    expect(panel.element.textContent).toContain(L.scanAiBlocked(0));
    expect(panel.element.textContent).toContain(L.scanRestartNote);
  });
});


describe("자동 처리 메뉴 — 충돌 판정에 AI 기록 보내기 칸(2026-12-08 단계 C 16.10.6)", () => {
  test("auto·on·off 고르기 칸이 기본값 auto 로 보인다", () => {
    const state: InitState = {
      schema: MEMORY_SCHEMA as unknown as InitState["schema"],
      value: { ...structuredClone(MEMORY_DEFAULTS), $secretsSet: [] } as Record<string, unknown>,
      apps: [],
    };
    const tab = document.createElement("div");
    document.body.appendChild(tab);
    renderMemoryTab(tab, state);
    const button = Array.from(tab.querySelectorAll<HTMLButtonElement>(".memory-settings-nav-button")).find((b) => b.textContent === "자동 처리");
    expect(button).toBeDefined();
    button!.click();
    const field = tab.querySelector('.form-field[data-path="llm.extractor.conflictJudgeAiRecords"]');
    expect(field).not.toBeNull();
    const select = field!.querySelector("select") as HTMLSelectElement;
    // 필수 칸이 아니라 스키마 폼이 맨 앞에 빈 고르기를 둔다(다른 선택 칸과 같은 동작).
    expect(Array.from(select.options).map((o) => o.value).filter((v) => v !== "")).toEqual(["auto", "on", "off"]);
    expect(select.value).toBe("auto");
  });
});
