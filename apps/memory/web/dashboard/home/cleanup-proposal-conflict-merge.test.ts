/**
 * cleanup-proposal-conflict-merge.test.ts — 정리 제안 카드의 충돌 정리·중복 합치기(2026-12-08 단계 F 설계 4.7·4.9-8).
 * 문구는 문자열 모듈 값이고, 결정 버튼은 승인 본문으로 가며, "둘 다 유지"는 AI 결정과 무관하게 늘 보이고, 거절은 공통
 * 거절 경로, 적용 뒤 되돌리기·409(바뀐 번호)·되돌림 상태를 화면으로 본다. 네트워크 입구(fetch)만 시험 안에서 바꿔 끼운다.
 * 글은 모두 지어낸 것이다.
 */
import "../../../test-setup-dom";
import { afterEach, describe, expect, test } from "bun:test";
import { _resetTokenCacheForTest } from "../api-fetch.ts";
import { describeCleanupProposal, renderCleanupProposal } from "./cleanup-proposal.ts";
import { CONFLICT_MERGE_STRINGS as S } from "./conflict-merge-strings.ts";
import type { CleanupProposal } from "./types.ts";

afterEach(() => document.body.replaceChildren());

const conflict: CleanupProposal = {
  id: "cp_cr", kind: "conflict_resolve", status: "pending",
  payload: { pairKey: "11:12", leftId: 12, rightId: 11, decision: "left_newer", reason: "오른쪽이 예전 일정", fingerprintGuard: { leftRevision: 0, rightRevision: 0 } },
};
const merge: CleanupProposal = {
  id: "cp_mm", kind: "memory_merge", status: "pending",
  payload: { pairKey: "21:22", survivorId: 21, mergedId: 22, similarity: 0.934, reason: "같은 내용", fingerprintGuard: { survivorRevision: 0, mergedRevision: 0 } },
};

type Reply = { status: number; body: unknown };
interface Stub { posts: Array<{ url: string; body: unknown }>; restore: () => void }

function stubFetch(proposal: CleanupProposal, replies: Record<string, Reply>): Stub {
  const original = globalThis.fetch;
  const posts: Array<{ url: string; body: unknown }> = [];
  window.sessionStorage.setItem("bara.dashboard.token", "t");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url === "/dashboard/sse-token") return json(200, { token: "t" });
    if (init?.method === "POST") {
      posts.push({ url, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
      const action = url.split("/").pop()!;
      const reply = replies[action];
      return reply ? json(reply.status, reply.body) : json(500, { error: `no reply for ${action}` });
    }
    const memory = /\/memories\/(\d+)$/.exec(url);
    if (memory) return json(200, { memory: { id: Number(memory[1]), content: `가상 기억 ${memory[1]} 본문` } });
    if (url.includes("/cleanup-proposals/")) return json(200, { ...proposal, items: [], journal: [] });
    return json(404, { error: "없음" });
  }) as typeof fetch;
  return { posts, restore: () => { globalThis.fetch = original; } };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
}

async function openCard(proposal: CleanupProposal): Promise<HTMLElement> {
  _resetTokenCacheForTest();
  const card = renderCleanupProposal(proposal, async () => {});
  document.body.append(card);
  card.querySelector<HTMLButtonElement>(".proposal-review-toggle")!.click();
  await until(() => card.querySelector(".proposal-cm") !== null);
  return card;
}

const decisionButton = (card: HTMLElement, key: string) => card.querySelector<HTMLButtonElement>(`.proposal-cm__decision[data-decision='${key}']`)!;

describe("설명·문구", () => {
  test("제목·대상·변경 설명은 문자열 모듈 값이다", () => {
    expect(describeCleanupProposal(conflict)).toMatchObject({
      title: S.conflictTitle, target: S.conflictTarget(12, 11), change: S.conflictChange(S.decisions.left_newer),
    });
    expect(describeCleanupProposal(merge)).toMatchObject({ title: S.mergeTitle, target: S.mergeTarget(21, 22), change: S.mergeChange("0.93") });
  });

  test("두 기억 본문이 나란히, 번호 링크와 AI 결정·이유가 보인다", async () => {
    const stub = stubFetch(conflict, {});
    try {
      const card = await openCard(conflict);
      const sides = [...card.querySelectorAll<HTMLElement>(".proposal-cm__side")];
      expect(sides.map((s) => s.dataset.memoryId)).toEqual(["12", "11"]);
      expect(sides[0]!.textContent).toContain("가상 기억 12 본문");
      expect(sides[1]!.querySelector<HTMLAnchorElement>(".proposal-cm__link")!.getAttribute("href")).toBe("?memoryId=11");
      expect(card.querySelector(".proposal-cm__ai-decision")!.textContent).toBe(S.decisions.left_newer);
      expect(card.querySelector(".proposal-cm__ai-reason")!.textContent).toBe("오른쪽이 예전 일정");
      expect(card.querySelector<HTMLButtonElement>(".proposal-approve")!.hidden).toBe(true);
    } finally { stub.restore(); }
  });
});

describe("결정 버튼", () => {
  test("충돌 정리 여섯 버튼 — '둘 다 유지'는 AI 결정과 무관하게 늘 있고, 확인 칸 전에는 잠겨 있다", async () => {
    const stub = stubFetch(conflict, {});
    try {
      const card = await openCard(conflict);
      const keys = [...card.querySelectorAll<HTMLButtonElement>(".proposal-cm__decision")].map((b) => b.dataset.decision);
      expect(keys).toEqual(["not_conflict", "keep_both", "left_newer", "right_newer", "retract_left", "retract_right"]);
      expect(decisionButton(card, "keep_both").textContent).toBe(S.decisions.keep_both);
      expect(decisionButton(card, "keep_both").disabled).toBe(true);
      card.querySelector<HTMLInputElement>(".proposal-confirm")!.click();
      expect(decisionButton(card, "keep_both").disabled).toBe(false);
    } finally { stub.restore(); }
  });

  test.each(["keep_both", "retract_right"] as const)("%s 버튼은 { decision } 본문으로 승인한다", async (key) => {
    const stub = stubFetch(conflict, { approve: { status: 200, body: { approved: "cp_cr", status: "applied", fn: "x" } } });
    try {
      const card = await openCard(conflict);
      card.querySelector<HTMLInputElement>(".proposal-confirm")!.click();
      decisionButton(card, key).click();
      await until(() => stub.posts.length > 0);
      expect(stub.posts).toEqual([{ url: "/cleanup-proposals/cp_cr/approve", body: { decision: key } }]);
      await until(() => !card.querySelector<HTMLButtonElement>(".proposal-undo")!.hidden);
      expect(card.querySelector(".proposal-state")!.textContent).toBe("적용 완료");
    } finally { stub.restore(); }
  });

  test("중복 합치기 '승인'·'살릴 쪽 바꾸기'는 { swapSurvivor } 본문", async () => {
    for (const [key, swap] of [["merge", false], ["swap", true]] as const) {
      const stub = stubFetch(merge, { approve: { status: 200, body: { approved: "cp_mm", status: "applied" } } });
      try {
        const card = await openCard(merge);
        expect(decisionButton(card, key).textContent).toBe(key === "merge" ? S.mergeApprove : S.mergeSwap);
        card.querySelector<HTMLInputElement>(".proposal-confirm")!.click();
        decisionButton(card, key).click();
        await until(() => stub.posts.length > 0);
        expect(stub.posts).toEqual([{ url: "/cleanup-proposals/cp_mm/approve", body: { swapSurvivor: swap } }]);
      } finally { stub.restore(); document.body.replaceChildren(); }
    }
  });

  test("거절은 공통 거절 경로로 가고 본문이 없다", async () => {
    const stub = stubFetch(conflict, { reject: { status: 200, body: { rejected: "cp_cr" } } });
    try {
      const card = await openCard(conflict);
      card.querySelector<HTMLButtonElement>(".proposal-reject")!.click();
      await until(() => stub.posts.length > 0);
      expect(stub.posts).toEqual([{ url: "/cleanup-proposals/cp_cr/reject", body: undefined }]);
    } finally { stub.restore(); }
  });
});

describe("상태별 화면", () => {
  test("409(그 사이 바뀜)는 바뀐 번호와 '다시 확인'을 보이고 더 누를 수 없다", async () => {
    const stub = stubFetch(conflict, { approve: { status: 409, body: { error: "제안 뒤 바뀐 기억이 있습니다: #11", status: "needs_revision", changedNodeIds: [11] } } });
    try {
      const card = await openCard(conflict);
      card.querySelector<HTMLInputElement>(".proposal-confirm")!.click();
      decisionButton(card, "left_newer").click();
      await until(() => card.querySelector(".proposal-status")!.textContent!.includes("#11"));
      expect(card.querySelector(".proposal-status")!.textContent).toContain(S.stale([11]));
      expect(card.querySelector(".proposal-review-toggle")!.textContent).toBe(S.recheck);
      expect(card.querySelector(".proposal-state")!.textContent).toBe("재검토 필요");
      expect(decisionButton(card, "left_newer").disabled).toBe(true);
    } finally { stub.restore(); }
  });

  test("서버 실패는 원인 그대로 보인다", async () => {
    const stub = stubFetch(conflict, { approve: { status: 500, body: { error: "디스크가 가득 찼습니다" } } });
    try {
      const card = await openCard(conflict);
      card.querySelector<HTMLInputElement>(".proposal-confirm")!.click();
      decisionButton(card, "not_conflict").click();
      await until(() => card.querySelector(".proposal-status")!.textContent!.includes("디스크"));
      expect(card.querySelector(".proposal-status")!.textContent).toContain("디스크가 가득 찼습니다");
    } finally { stub.restore(); }
  });

  test("적용 → 되돌리기 성공이면 '되돌림', 409 면 바뀐 번호와 안내를 보이고 적용 상태를 유지한다", async () => {
    const stub = stubFetch(conflict, {
      approve: { status: 200, body: { approved: "cp_cr", status: "applied" } },
      undo: { status: 409, body: { error: "stale", code: "CLEANUP_UNDO_STALE", changedNodeIds: [12] } },
    });
    try {
      const card = await openCard(conflict);
      card.querySelector<HTMLInputElement>(".proposal-confirm")!.click();
      decisionButton(card, "not_conflict").click();
      const undo = card.querySelector<HTMLButtonElement>(".proposal-undo")!;
      await until(() => !undo.hidden && !undo.disabled);
      expect(undo.textContent).toBe(S.undo);
      undo.click();
      await until(() => card.querySelector(".proposal-status")!.textContent!.includes("#12"));
      expect(card.querySelector(".proposal-status")!.textContent).toBe(`${S.stale([12])} ${S.undoStaleHelp}`);
      expect(card.querySelector(".proposal-state")!.textContent).toBe("적용 완료");
      expect(undo.hidden).toBe(false);
    } finally { stub.restore(); }
  });

  test("되돌리기 성공이면 상태가 '되돌림'이고 되돌리기 버튼이 사라진다", async () => {
    const stub = stubFetch(merge, {
      approve: { status: 200, body: { approved: "cp_mm", status: "applied" } },
      undo: { status: 200, body: { undone: "cp_mm", status: "undone", revertedNodeIds: [22], replayed: false } },
    });
    try {
      const card = await openCard(merge);
      card.querySelector<HTMLInputElement>(".proposal-confirm")!.click();
      decisionButton(card, "merge").click();
      const undo = card.querySelector<HTMLButtonElement>(".proposal-undo")!;
      await until(() => !undo.hidden && !undo.disabled);
      undo.click();
      await until(() => card.querySelector(".proposal-state")!.textContent === "되돌림");
      expect(card.querySelector(".proposal-status")!.textContent).toBe(S.undone);
      expect(undo.hidden).toBe(true);
      expect(stub.posts.map((p) => p.url)).toEqual(["/cleanup-proposals/cp_mm/approve", "/cleanup-proposals/cp_mm/undo"]);
    } finally { stub.restore(); }
  });
});
