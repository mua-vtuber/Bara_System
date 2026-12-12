/**
 * home/conflict-list.ts
 *
 * "충돌 확인" 화면 본체(2026-12-08 단계 C 설계 8장). 서버가 열린 충돌로 센 쌍을 두 글 나란히 보여 주고
 * "충돌 아님 / 이쪽이 맞음 / 철회" 로 푼다. 자료는 서버 응답뿐이다. 목록을 못 읽으면 오류와 원인을 보이고
 * 빈 목록 문구로 바꾸지 않는다. 버튼은 모두 확인창을 거치고, 응답이 오기 전에는 같은 쌍을 다시 누를 수 없다.
 */

import { el } from "../ui/dom.ts";
import { memoryNumberChip } from "../ui/memory-number.ts";
import { showToast } from "../form/toast.ts";
import {
  DashboardApiError, dismissConflict, listOpenConflicts, retractMemory, supersedeMemory,
} from "./dashboard-api.ts";
import { CONFLICT_STRINGS } from "./conflict-strings.ts";
import type { OpenConflictPageItem, OpenConflictSide } from "./types.ts";

/** 한 번에 읽는 쌍 수. 서버 상한(100) 안의 화면 크기 값이다. */
const CONFLICT_PAGE_SIZE = 20;
const HTTP_CONFLICT = 409;

export interface ConflictListDeps {
  confirmFn?: (message: string) => boolean;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pairKey(item: OpenConflictPageItem): string {
  return `${item.left.id}:${item.right.id}`;
}

function loadingNode(text: string): HTMLElement {
  return el(
    "div",
    { className: "dash-loading", role: "status" },
    el("span", { className: "dash-square-loader dash-square-loader--sm", "aria-hidden": "true" }),
    el("span", {}, text),
  );
}

interface PairActions {
  /** 확인창 → 요청 → 성공 문구 → 목록 새로 읽기. 409 면 staleRevision 문구와 새로 읽기. */
  run(operation: () => Promise<unknown>, confirmMessage: string, doneMessage: string): Promise<void>;
}

function renderSide(side: OpenConflictSide, other: OpenConflictSide, actions: PairActions, buttons: HTMLButtonElement[]): HTMLElement {
  const keep = el("button", { type: "button", className: "au-btn au-btn--small", dataset: { action: "keep" } }, CONFLICT_STRINGS.keepThis) as HTMLButtonElement;
  const retract = el("button", { type: "button", className: "au-btn au-btn--ghost au-btn--small", dataset: { action: "retract" } }, CONFLICT_STRINGS.retract) as HTMLButtonElement;
  buttons.push(keep, retract);
  keep.addEventListener("click", () => void actions.run(
    () => supersedeMemory(other.id, side.id, other.revision), CONFLICT_STRINGS.keepConfirm, CONFLICT_STRINGS.keepDone,
  ));
  retract.addEventListener("click", () => void actions.run(
    () => retractMemory(side.id, side.revision), CONFLICT_STRINGS.retractConfirm, CONFLICT_STRINGS.retractDone,
  ));
  const statusText = side.status === "disputed" ? CONFLICT_STRINGS.statusDisputed : CONFLICT_STRINGS.statusActive;
  return el(
    "div",
    { className: "conflict-pair__side", dataset: { memoryId: String(side.id) } },
    el("p", { className: "conflict-pair__excerpt" }, side.excerpt),
    el(
      "div",
      { className: "conflict-pair__meta" },
      memoryNumberChip(side.id),
      el("span", { className: "badge conflict-pair__badge", dataset: { status: side.status } }, statusText),
      el("span", {}, CONFLICT_STRINGS.savedAt(side.createdAt)),
      el("span", {}, CONFLICT_STRINGS.author(side.author)),
    ),
    el("div", { className: "conflict-pair__actions" }, keep, retract),
  );
}

function renderPair(
  item: OpenConflictPageItem,
  confirmFn: (message: string) => boolean,
  reload: () => Promise<void>,
  onChanged: () => Promise<void>,
): HTMLElement {
  const buttons: HTMLButtonElement[] = [];
  const feedback = el("p", { className: "conflict-pair__feedback", role: "status", "aria-live": "polite" });
  const root = el("article", { className: "conflict-pair", "aria-busy": "false", dataset: { leftId: String(item.left.id), rightId: String(item.right.id) } });
  let busy = false;

  const actions: PairActions = {
    async run(operation, confirmMessage, doneMessage) {
      if (busy) return;
      if (!confirmFn(confirmMessage)) return;
      busy = true;
      root.setAttribute("aria-busy", "true");
      for (const button of buttons) button.disabled = true;
      feedback.textContent = CONFLICT_STRINGS.pending;
      feedback.dataset.state = "pending";
      try {
        await operation();
      } catch (error) {
        busy = false;
        root.setAttribute("aria-busy", "false");
        if (error instanceof DashboardApiError && error.status === HTTP_CONFLICT) {
          showToast(CONFLICT_STRINGS.staleRevision, "error");
          await reload();
          return;
        }
        feedback.textContent = CONFLICT_STRINGS.failed(errorDetail(error));
        feedback.dataset.state = "error";
        for (const button of buttons) button.disabled = false;
        showToast(CONFLICT_STRINGS.failed(errorDetail(error)), "error");
        return;
      }
      showToast(doneMessage, "success");
      await reload();
      try {
        await onChanged();
      } catch (error) {
        // 처리는 서버에서 이미 끝났다 — "처리 실패"가 아니라 새로 고침만 실패했다고 원인과 함께 알린다.
        showToast(CONFLICT_STRINGS.refreshFailed(errorDetail(error)), "error");
      }
    },
  };

  const dismiss = el("button", { type: "button", className: "au-btn au-btn--ghost au-btn--small", dataset: { action: "dismiss" } }, CONFLICT_STRINGS.dismiss) as HTMLButtonElement;
  buttons.push(dismiss);
  dismiss.addEventListener("click", () => void actions.run(
    () => dismissConflict(item.left.id, item.right.id), CONFLICT_STRINGS.dismissConfirm, CONFLICT_STRINGS.dismissDone,
  ));

  root.append(
    renderSide(item.left, item.right, actions, buttons),
    el("div", { className: "conflict-pair__middle" }, el("span", {}, CONFLICT_STRINGS.similarity(item.similarity)), dismiss),
    renderSide(item.right, item.left, actions, buttons),
    feedback,
  );
  return root;
}

/** 열린 충돌 목록. 처리에 성공하면 목록을 처음부터 다시 읽고 onChanged 를 부른다. */
export function renderConflictList(onChanged: () => Promise<void>, deps: ConflictListDeps = {}): HTMLElement {
  const confirmFn = deps.confirmFn ?? globalThis.confirm.bind(globalThis);
  const count = el("p", { className: "conflict-list__count" });
  const cards = el("div", { className: "conflict-list__cards" });
  const status = el("p", { className: "conflict-list__status", role: "status", "aria-live": "polite" });
  const more = el("button", { type: "button", className: "au-btn au-btn--ghost", dataset: { conflictMore: "true" } }, CONFLICT_STRINGS.more) as HTMLButtonElement;
  more.hidden = true;
  const root = el("div", { className: "conflict-list" }, count, cards, status, more);
  const seen = new Set<string>();
  let cursor: string | null = null;
  let generation = 0;
  let loading = false;
  let initialFailed = false;

  function showFailure(error: unknown): void {
    status.textContent = CONFLICT_STRINGS.listFailed(errorDetail(error));
    status.dataset.state = "error";
  }

  /** reset 이면 처음부터 다시 읽어 카드를 바꾸고, 아니면 cursor 뒤를 이어 붙인다. */
  async function load(reset: boolean): Promise<void> {
    const myGeneration = reset ? ++generation : generation;
    if (!reset && loading) return;
    loading = true;
    more.disabled = true;
    status.textContent = "";
    delete status.dataset.state;
    if (reset) {
      count.textContent = "";
      cards.replaceChildren(loadingNode(CONFLICT_STRINGS.loading));
      more.hidden = true;
    }
    try {
      const page = await listOpenConflicts(CONFLICT_PAGE_SIZE, reset ? undefined : cursor ?? undefined);
      if (myGeneration !== generation) return;
      if (reset) {
        seen.clear();
        cards.replaceChildren();
      }
      for (const item of page.items) {
        const key = pairKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        cards.append(renderPair(item, confirmFn, () => load(true), onChanged));
      }
      cursor = page.nextCursor;
      initialFailed = false;
      count.textContent = CONFLICT_STRINGS.count(page.total);
      if (seen.size === 0) cards.replaceChildren(el("div", { className: "dash-empty" }, CONFLICT_STRINGS.empty));
      more.hidden = cursor === null;
      more.textContent = CONFLICT_STRINGS.more;
    } catch (error) {
      if (myGeneration !== generation) return;
      if (reset) {
        cards.replaceChildren();
        initialFailed = true;
      }
      showFailure(error);
      more.hidden = false;
      more.textContent = CONFLICT_STRINGS.retryList;
    } finally {
      if (myGeneration === generation) {
        loading = false;
        more.disabled = false;
      }
    }
  }

  more.addEventListener("click", () => void load(initialFailed));
  void load(true);
  return root;
}
