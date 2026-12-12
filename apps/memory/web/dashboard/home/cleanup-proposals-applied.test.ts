/**
 * cleanup-proposals-applied.test.ts — 정리 제안 화면의 '적용된 제안' 구역(판정 R98 F1cx).
 *
 * 다시 연 화면에서 적용된 충돌 정리·중복 합치기 제안이 GET ?status=applied 로 읽혀 카드로 보이고, 되돌리기 버튼이 바로
 * 눌리며, 읽기 실패는 빈 목록이 아니라 원인과 '다시 불러오기'로 보이는지 본다. 승인 직후 안내 문구(applying·applied)도 본다.
 * 네트워크 입구(fetch)만 시험 안에서 바꿔 끼운다. 글은 모두 지어낸 것이다.
 */
import "../../../test-setup-dom";
import { afterEach, describe, expect, test } from "bun:test";
import { _resetTokenCacheForTest } from "../api-fetch.ts";
import { createAppliedProposalsSection, withAppliedReload } from "./cleanup-proposals-applied.ts";
import { renderCleanupProposal } from "./cleanup-proposal.ts";
import { CONFLICT_MERGE_STRINGS as S } from "./conflict-merge-strings.ts";
import type { CleanupProposal } from "./types.ts";

afterEach(() => document.body.replaceChildren());

const appliedConflict: CleanupProposal = {
  id: "cp_done1", kind: "conflict_resolve", status: "applied", createdAt: "2026-12-01 09:00:00",
  payload: { pairKey: "11:12", leftId: 12, rightId: 11, decision: "left_newer", reason: "가상의 예전 일정", fingerprintGuard: { leftRevision: 0, rightRevision: 0 } },
};
const appliedMerge: CleanupProposal = {
  id: "cp_done2", kind: "memory_merge", status: "applied", createdAt: "2026-11-30 09:00:00",
  payload: { pairKey: "21:22", survivorId: 21, mergedId: 22, similarity: 0.95, reason: "가상의 같은 메모", fingerprintGuard: { survivorRevision: 0, mergedRevision: 0 } },
};

type Reply = { status: number; body: unknown };
interface Stub { gets: string[]; posts: string[]; restore: () => void }

/** GET ?status=applied 는 lists 를 차례로(마지막 것은 반복) 돌려준다. POST 는 posts 표의 끝 경로 조각으로 고른다. */
function stubFetch(lists: Reply[], posts: Record<string, Reply> = {}): Stub {
  const original = globalThis.fetch;
  const record: Stub = { gets: [], posts: [], restore: () => { globalThis.fetch = original; } };
  window.sessionStorage.setItem("bara.dashboard.token", "t");
  let listCall = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url === "/dashboard/sse-token") return json(200, { token: "t" });
    if (init?.method === "POST") {
      record.posts.push(url);
      const reply = posts[url.split("/").pop()!];
      return reply ? json(reply.status, reply.body) : json(500, { error: `no reply for ${url}` });
    }
    record.gets.push(url);
    if (url === "/cleanup-proposals?status=applied") {
      const reply = lists[Math.min(listCall, lists.length - 1)]!;
      listCall += 1;
      return json(reply.status, reply.body);
    }
    return json(404, { error: "없음" });
  }) as typeof fetch;
  return record;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
}

function mount(onChanged: () => Promise<void> = async () => {}) {
  _resetTokenCacheForTest();
  const section = createAppliedProposalsSection(onChanged);
  document.body.append(section.root);
  return section;
}

const text = (root: ParentNode, selector: string) => root.querySelector(selector)!.textContent;

describe("적용된 제안 구역", () => {
  test("다시 연 화면에서 적용된 두 종류가 카드로 보이고 되돌리기 버튼이 바로 눌린다", async () => {
    const stub = stubFetch([{ status: 200, body: { proposals: [appliedConflict, appliedMerge], total: 2, limit: 50 } }]);
    try {
      const section = mount();
      await section.reload();
      expect(stub.gets).toEqual(["/cleanup-proposals?status=applied"]);
      expect(text(section.root, ".proposal-applied__title")).toBe(S.appliedSectionTitle);
      expect(text(section.root, ".proposal-applied__count")).toBe(S.appliedCount(2, 2));
      const cards = [...section.root.querySelectorAll<HTMLElement>(".proposal-card")];
      expect(cards.map((c) => c.dataset.proposalId)).toEqual(["cp_done1", "cp_done2"]);
      for (const card of cards) {
        const undo = card.querySelector<HTMLButtonElement>(".proposal-undo")!;
        expect(undo.hidden).toBe(false);
        expect(undo.disabled).toBe(false);
        expect(text(card, ".proposal-state")).toBe("적용 완료");
        expect(card.querySelector<HTMLButtonElement>(".proposal-reject")!.disabled).toBe(true);
      }
      expect(text(section.root, ".proposal-applied__status")).toBe("");
      expect(section.root.querySelector<HTMLButtonElement>(".proposal-applied__retry")!.hidden).toBe(true);
    } finally { stub.restore(); }
  });

  test("되돌리기를 누르면 그 제안의 /undo 를 부르고, 카드는 '되돌림', 바깥 갱신과 개수 다시 읽기가 이어진다", async () => {
    const stub = stubFetch(
      [
        { status: 200, body: { proposals: [appliedConflict], total: 1, limit: 50 } },
        { status: 200, body: { proposals: [], total: 0, limit: 50 } },
      ],
      { undo: { status: 200, body: { undone: "cp_done1", status: "undone", revertedNodeIds: [11, 12], replayed: false } } },
    );
    let outerRefreshes = 0;
    try {
      const section = mount(async () => { outerRefreshes += 1; });
      await section.reload();
      const card = section.root.querySelector<HTMLElement>(".proposal-card")!;
      card.querySelector<HTMLButtonElement>(".proposal-undo")!.click();
      await until(() => text(section.root, ".proposal-applied__count") === S.appliedCount(0, 0));
      expect(stub.posts).toEqual(["/cleanup-proposals/cp_done1/undo"]);
      expect(text(card, ".proposal-state")).toBe("되돌림");
      expect(text(card, ".proposal-status")).toBe(S.undone);
      expect(card.querySelector<HTMLButtonElement>(".proposal-undo")!.hidden).toBe(true);
      expect(outerRefreshes).toBe(1);
    } finally { stub.restore(); }
  });

  test("되돌리기 409 는 바뀐 번호와 안내를 보이고 적용 상태를 유지한다", async () => {
    const stub = stubFetch(
      [{ status: 200, body: { proposals: [appliedMerge], total: 1, limit: 50 } }],
      { undo: { status: 409, body: { error: "stale", code: "CLEANUP_UNDO_STALE", changedNodeIds: [22] } } },
    );
    try {
      const section = mount();
      await section.reload();
      const card = section.root.querySelector<HTMLElement>(".proposal-card")!;
      card.querySelector<HTMLButtonElement>(".proposal-undo")!.click();
      await until(() => text(card, ".proposal-status")!.includes("#22"));
      expect(text(card, ".proposal-status")).toBe(`${S.stale([22])} ${S.undoStaleHelp}`);
      expect(text(card, ".proposal-state")).toBe("적용 완료");
      expect(card.querySelector<HTMLButtonElement>(".proposal-undo")!.hidden).toBe(false);
    } finally { stub.restore(); }
  });

  test("서버 상한보다 많으면 '전체 N건 중 최근 n건'으로 보인다", async () => {
    const stub = stubFetch([{ status: 200, body: { proposals: [appliedConflict], total: 7, limit: 1 } }]);
    try {
      const section = mount();
      await section.reload();
      expect(text(section.root, ".proposal-applied__count")).toBe(S.appliedCount(1, 7));
      expect(S.appliedCount(1, 7)).toContain("7");
    } finally { stub.restore(); }
  });

  test("적용된 것이 없으면 빈 상태 문구(성공한 조회의 진짜 0건)", async () => {
    const stub = stubFetch([{ status: 200, body: { proposals: [], total: 0, limit: 50 } }]);
    try {
      const section = mount();
      await section.reload();
      expect(section.root.querySelectorAll(".proposal-card")).toHaveLength(0);
      expect(text(section.root, ".proposal-applied__status")).toBe(S.appliedEmpty);
      expect(section.root.querySelector(".proposal-applied__status")!.classList.contains("dash-error")).toBe(false);
    } finally { stub.restore(); }
  });

  test("읽기 실패는 빈 목록이 아니라 원인과 '다시 불러오기'로 보이고, 다시 누르면 읽는다", async () => {
    const stub = stubFetch([
      { status: 500, body: { error: "가상의 디스크 읽기 오류" } },
      { status: 200, body: { proposals: [appliedConflict], total: 1, limit: 50 } },
    ]);
    try {
      const section = mount();
      await section.reload();
      const status = section.root.querySelector(".proposal-applied__status")!;
      expect(status.textContent).toContain("가상의 디스크 읽기 오류");
      expect(status.textContent).not.toBe(S.appliedEmpty);
      expect(status.classList.contains("dash-error")).toBe(true);
      expect(section.root.querySelectorAll(".proposal-card")).toHaveLength(0);
      const retry = section.root.querySelector<HTMLButtonElement>(".proposal-applied__retry")!;
      expect(retry.hidden).toBe(false);
      expect(retry.textContent).toBe(S.appliedRetry);
      retry.click();
      await until(() => section.root.querySelectorAll(".proposal-card").length === 1);
      expect(retry.hidden).toBe(true);
      expect(status.classList.contains("dash-error")).toBe(false);
    } finally { stub.restore(); }
  });

  test("응답에 proposals 칸이 없으면 오류로 보인다(빈 목록으로 바꾸지 않는다)", async () => {
    const stub = stubFetch([{ status: 200, body: { total: 0 } }]);
    try {
      const section = mount();
      await section.reload();
      expect(text(section.root, ".proposal-applied__status")).toContain("proposals");
      expect(section.root.querySelector<HTMLButtonElement>(".proposal-applied__retry")!.hidden).toBe(false);
    } finally { stub.restore(); }
  });
});

describe("승인 직후 안내 문구", () => {
  test("결정 버튼을 누르면 '적용하는 중', 성공하면 상태 뒤에 되돌릴 수 있다는 안내가 붙는다", async () => {
    const pending: CleanupProposal = { ...appliedConflict, id: "cp_new", status: "pending" };
    const original = globalThis.fetch;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    window.sessionStorage.setItem("bara.dashboard.token", "t");
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      if (url === "/dashboard/sse-token") return json(200, { token: "t" });
      if (init?.method === "POST") { await gate; return json(200, { approved: "cp_new", status: "applied", fn: "supersedeSharedMemoryRecorded" }); }
      const memory = /\/memories\/(\d+)$/.exec(url);
      if (memory) return json(200, { memory: { id: Number(memory[1]), content: `가상 기억 ${memory[1]}` } });
      return json(200, { ...pending, items: [], journal: [] });
    }) as typeof fetch;
    try {
      _resetTokenCacheForTest();
      const card = renderCleanupProposal(pending, async () => {});
      document.body.append(card);
      card.querySelector<HTMLButtonElement>(".proposal-review-toggle")!.click();
      await until(() => card.querySelector(".proposal-cm") !== null);
      card.querySelector<HTMLInputElement>(".proposal-confirm")!.click();
      card.querySelector<HTMLButtonElement>(".proposal-cm__decision[data-decision='left_newer']")!.click();
      expect(text(card, ".proposal-status")).toBe(S.applying);
      release();
      await until(() => !card.querySelector<HTMLButtonElement>(".proposal-undo")!.hidden);
      expect(text(card, ".proposal-status")).toBe(`적용 완료 · ${S.applied}`);
      expect(text(card, ".proposal-status")).not.toContain("supersedeSharedMemoryRecorded");
    } finally { globalThis.fetch = original; }
  });
});

describe("승인 직후 적용된 제안 구역 다시 읽기(판정 R100 F1by)", () => {
  test("대기 카드에서 승인하면 기본 갱신 뒤 적용된 제안 구역을 다시 읽어 개수와 카드가 바뀐다", async () => {
    const pending: CleanupProposal = { ...appliedConflict, id: "cp_new", status: "pending" };
    const stub = stubFetch(
      [
        { status: 200, body: { proposals: [], total: 0, limit: 50 } },
        { status: 200, body: { proposals: [{ ...pending, status: "applied" }], total: 1, limit: 50 } },
      ],
      { approve: { status: 200, body: { approved: "cp_new", status: "applied" } } },
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const memory = /\/memories\/(\d+)$/.exec(url);
      if (memory) return new Response(JSON.stringify({ memory: { id: Number(memory[1]), content: `가상 기억 ${memory[1]}` } }), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url === "/cleanup-proposals/cp_new") return new Response(JSON.stringify({ ...pending, items: [], journal: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      return originalFetch(input, init);
    }) as typeof fetch;
    const order: string[] = [];
    try {
      const section = mount();
      await section.reload();
      expect(text(section.root, ".proposal-applied__count")).toBe(S.appliedCount(0, 0));
      const card = renderCleanupProposal(pending, withAppliedReload(section, async () => { order.push("base"); }));
      document.body.append(card);
      card.querySelector<HTMLButtonElement>(".proposal-review-toggle")!.click();
      await until(() => card.querySelector(".proposal-cm") !== null);
      card.querySelector<HTMLInputElement>(".proposal-confirm")!.click();
      card.querySelector<HTMLButtonElement>(".proposal-cm__decision[data-decision='left_newer']")!.click();
      await until(() => text(section.root, ".proposal-applied__count") === S.appliedCount(1, 1));
      expect(order).toEqual(["base"]);
      expect(stub.gets.filter((u) => u === "/cleanup-proposals?status=applied")).toHaveLength(2);
      expect(section.root.querySelectorAll(".proposal-card")).toHaveLength(1);
    } finally { globalThis.fetch = originalFetch; stub.restore(); }
  });

  test("기본 갱신이 던지면 구역은 읽지 않고 그대로 던진다", async () => {
    const stub = stubFetch([{ status: 200, body: { proposals: [], total: 0, limit: 50 } }]);
    try {
      const section = mount();
      await section.reload();
      const wrapped = withAppliedReload(section, async () => { throw new Error("가상의 갱신 실패"); });
      await expect(wrapped()).rejects.toThrow("가상의 갱신 실패");
      expect(stub.gets.filter((u) => u === "/cleanup-proposals?status=applied")).toHaveLength(1);
    } finally { stub.restore(); }
  });
});
