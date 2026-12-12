import { registerHappyDom } from "./test-happy-dom.ts";
registerHappyDom();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetTokenCacheForTest } from "./api-fetch.ts";
import { createIngestSubmission, duplicateDetail, readDuplicateRefusal } from "./ingest-submission.ts";

// Invented memo text; no real person or project.
const MEMO = "가상 등대 마을의 수요 장터는 오후 네 시에 열린다.";
const DUPLICATE_BODY = {
  code: "DUPLICATE",
  message: "이미 거의 같은 기억이 있어 저장하지 않았습니다.",
  details: { existingId: 41, similarity: 0.98712, excerpt: "가상 등대 마을의 수요 장터는 오후 네 시에 …", existingCreatedAt: "2026-12-08 21:10:03" },
};
const SAVED_BODY = { ok: true, type: "text", originNodeId: 77 };

const ORIGINAL_FETCH = globalThis.fetch;
let ingestCalls: Array<Record<string, unknown>>;
let answers: Array<() => Response>;

beforeEach(() => {
  _resetTokenCacheForTest();
  window.sessionStorage.setItem("bara.dashboard.token", "dashboard-test-token");
  ingestCalls = [];
  answers = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input);
    if (path === "/dashboard/sse-token") return new Response(JSON.stringify({ token: "dashboard-test-token" }), { status: 200 });
    if (path !== "/ingest") throw new Error(`unexpected request ${path}`);
    ingestCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const next = answers.shift();
    if (!next) throw new Error("no answer prepared for /ingest");
    return next();
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  window.sessionStorage.clear();
  _resetTokenCacheForTest();
  document.body.replaceChildren();
});

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function mount() {
  const inputEl = document.createElement("textarea");
  const sendBtn = document.createElement("button");
  const resultEl = document.createElement("div");
  document.body.append(inputEl, sendBtn, resultEl);
  let resets = 0;
  const submit = createIngestSubmission({
    apiBase: "",
    inputEl, sendBtn, resultEl,
    getFiles: () => [],
    removeFile: () => {},
    resetInput: () => { resets += 1; inputEl.value = ""; },
    textPayload: text => ({ source: "dashboard", content: { type: "text", data: text } }),
    filePayload: async () => { throw new Error("no file in this test"); },
    resultLines: body => [`저장 #${String(body.originNodeId)}`],
    renderBlock: (label, state, lines) => {
      const block = document.createElement("div");
      block.dataset.state = state;
      block.textContent = `${label} ${lines.join(" ")}`;
      return block;
    },
    showStatus: () => {},
    hideStatus: () => {},
  });
  return { inputEl, resultEl, submit, resets: () => resets };
}

describe("readDuplicateRefusal", () => {
  test("409 DUPLICATE names the existing memory", () => {
    expect(readDuplicateRefusal(409, DUPLICATE_BODY)).toEqual({ kind: "duplicate", info: { existingId: 41, similarity: 0.98712, excerpt: DUPLICATE_BODY.details.excerpt } });
  });
  test("409 with another code is not a duplicate refusal", () => {
    expect(readDuplicateRefusal(409, { code: "CONFLICT", error: "다른 충돌" })).toBeNull();
    expect(readDuplicateRefusal(409, { error: "코드 없음" })).toBeNull();
  });
  test("a DUPLICATE body with another status is not a duplicate refusal", () => {
    expect(readDuplicateRefusal(500, DUPLICATE_BODY)).toBeNull();
  });
  test("a DUPLICATE body whose details cannot be read is malformed", () => {
    expect(readDuplicateRefusal(409, { code: "DUPLICATE" })).toEqual({ kind: "malformed" });
    expect(readDuplicateRefusal(409, { code: "DUPLICATE", details: { existingId: "41", similarity: 0.9, excerpt: "x" } })).toEqual({ kind: "malformed" });
    expect(readDuplicateRefusal(409, { code: "DUPLICATE", details: { existingId: 41, similarity: Number.NaN, excerpt: "x" } })).toEqual({ kind: "malformed" });
  });
  test("duplicateDetail shows the number, two-decimal similarity and the server excerpt as it is", () => {
    expect(duplicateDetail({ existingId: 41, similarity: 0.98712, excerpt: "발췌 그대로 …" })).toBe("비슷한 메모가 있습니다 — #41 (유사도 0.99) 발췌 그대로 …");
  });
});

describe("dashboard new memo duplicate flow", () => {
  test("a duplicate refusal shows the existing memory and a save-anyway button, and keeps the draft", async () => {
    const view = mount();
    view.inputEl.value = MEMO;
    answers.push(json(409, DUPLICATE_BODY, { "X-Ingest-Retryable": "true" }));
    await view.submit();
    const block = view.resultEl.querySelector<HTMLElement>("[data-state]")!;
    expect(block.dataset.state).toBe("duplicate");
    expect(block.textContent).toContain("#41 (유사도 0.99) 가상 등대 마을의 수요 장터는 오후 네 시에 …");
    expect(view.resultEl.querySelector("[data-ingest-force]")?.textContent).toBe("그래도 저장");
    expect(view.resultEl.querySelector("[data-ingest-retry]")).toBeNull();
    expect(view.inputEl.value).toBe(MEMO);
    expect(view.resets()).toBe(0);
    expect(ingestCalls).toHaveLength(1);
    expect(ingestCalls[0]!.force).toBeUndefined();
  });

  test("pressing send again without the button saves nothing", async () => {
    const view = mount();
    view.inputEl.value = MEMO;
    answers.push(json(409, DUPLICATE_BODY, { "X-Ingest-Retryable": "true" }));
    await view.submit();
    await view.submit();
    expect(ingestCalls).toHaveLength(1);
  });

  test("save anyway resends the same body with force under a new request id, once", async () => {
    const view = mount();
    view.inputEl.value = MEMO;
    answers.push(json(409, DUPLICATE_BODY, { "X-Ingest-Retryable": "true" }));
    await view.submit();
    answers.push(json(201, SAVED_BODY));
    const force = view.resultEl.querySelector<HTMLButtonElement>("[data-ingest-force]")!;
    force.click();
    force.click(); // a second press while the first is in flight sends nothing more
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(ingestCalls).toHaveLength(2);
    const [first, second] = ingestCalls;
    expect(second!.force).toBe(true);
    expect(second!.content).toEqual(first!.content);
    expect(second!.source).toBe(first!.source);
    expect(typeof second!.requestId).toBe("string");
    expect(second!.requestId).not.toBe(first!.requestId);
    expect(view.resultEl.querySelector<HTMLElement>("[data-state]")!.dataset.state).toBe("saved");
    expect(view.resets()).toBe(1);
  });

  test("a 409 with another code keeps the ordinary failure handling", async () => {
    const view = mount();
    view.inputEl.value = MEMO;
    answers.push(json(409, { code: "CONFLICT", error: "다른 종류의 충돌" }));
    await view.submit();
    const block = view.resultEl.querySelector<HTMLElement>("[data-state]")!;
    expect(block.dataset.state).toBe("unknown");
    expect(block.textContent).toContain("다른 종류의 충돌");
    expect(view.resultEl.querySelector("[data-ingest-force]")).toBeNull();
  });

  test("a DUPLICATE answer without readable details is shown as a failure that says so", async () => {
    const view = mount();
    view.inputEl.value = MEMO;
    answers.push(json(409, { code: "DUPLICATE", message: "x" }, { "X-Ingest-Retryable": "true" }));
    await view.submit();
    const block = view.resultEl.querySelector<HTMLElement>("[data-state]")!;
    expect(block.dataset.state).toBe("failed");
    expect(block.textContent).toContain("기존 메모 정보를 읽을 수 없습니다");
    expect(view.resultEl.querySelector("[data-ingest-force]")).toBeNull();
  });
});
