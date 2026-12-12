/**
 * home/cleanup-proposals-applied.ts — 정리 제안 화면 아래 '적용된 제안' 구역(판정 R98 F1cx).
 *
 * 적용된 충돌 정리·중복 합치기 제안을 서버의 GET /cleanup-proposals?status=applied 에서 읽어(최근 것부터, 서버 상한까지)
 * 기존 정리 제안 카드로 그린다. 카드는 적용 상태라 되돌리기 버튼이 바로 보인다 — 페이지를 다시 열어도 되돌리기에 닿는다.
 * 읽기 실패는 빈 목록으로 바꾸지 않고 원인 문구와 '다시 불러오기' 버튼으로 보인다. 진짜로 0건이면 빈 상태 문구를 보인다.
 */
import { el } from "../ui/dom.ts";
import { renderCleanupProposal } from "./cleanup-proposal.ts";
import { CONFLICT_MERGE_STRINGS as S } from "./conflict-merge-strings.ts";
import { listAppliedCleanupProposals } from "./dashboard-api.ts";

export interface AppliedProposalsSection {
  root: HTMLElement;
  /** 목록을 처음부터 다시 읽는다. 끝나면 돌아온다(실패는 구역 안 문구로 보이고 던지지 않는다). */
  reload(): Promise<void>;
}

/**
 * onChanged 는 이 구역의 카드가 되돌리기를 마쳤을 때 부른다(기억 목록 갱신 등 바깥 일). 그 뒤 이 구역의 개수도 다시 읽는다.
 * onChanged 가 던지면 카드가 그 원인을 보이고 '목록 갱신 다시 시도' 버튼을 띄운다(카드의 기존 규칙).
 */
export function createAppliedProposalsSection(onChanged: () => Promise<void>): AppliedProposalsSection {
  const heading = el("h3", { className: "proposal-applied__title" }, S.appliedSectionTitle);
  const help = el("p", { className: "proposal-help" }, S.appliedSectionHelp);
  const count = el("p", { className: "proposal-applied__count" });
  const cards = el("div", { className: "proposal-applied__list" });
  const status = el("p", { className: "proposal-applied__status", role: "status", "aria-live": "polite" });
  const retry = el("button", { type: "button", className: "au-btn au-btn--ghost au-btn--small proposal-applied__retry" }, S.appliedRetry);
  retry.hidden = true;
  const root = el("section", { className: "proposal-applied", "aria-label": S.appliedSectionTitle },
    heading, help, count, cards, status, retry);
  let loading = false;

  async function refreshCount(): Promise<void> {
    const body = await listAppliedCleanupProposals();
    count.textContent = S.appliedCount(body.proposals.length, body.total);
  }

  async function onCardChanged(): Promise<void> {
    await onChanged();
    await refreshCount();
  }

  async function reload(): Promise<void> {
    if (loading) return;
    loading = true;
    retry.hidden = true;
    status.textContent = S.appliedLoading;
    status.classList.remove("dash-error");
    try {
      const body = await listAppliedCleanupProposals();
      count.textContent = S.appliedCount(body.proposals.length, body.total);
      cards.replaceChildren(...body.proposals.map((proposal) => renderCleanupProposal(proposal, onCardChanged)));
      status.textContent = body.proposals.length === 0 ? S.appliedEmpty : "";
    } catch (error) {
      count.textContent = "";
      cards.replaceChildren();
      status.textContent = S.appliedLoadFailed(error instanceof Error ? error.message : String(error));
      status.classList.add("dash-error");
      retry.hidden = false;
    } finally {
      loading = false;
    }
  }

  retry.addEventListener("click", () => { void reload(); });
  return { root, reload };
}

/**
 * 대기 목록 카드가 승인·거절을 마쳤을 때의 갱신(base)에 이어 '적용된 제안' 구역을 다시 읽게 묶는다.
 * 승인 직후 바로 되돌리기에 닿으려면 이 구역에 방금 적용된 제안이 나타나야 한다. base 가 던지면 구역은 읽지 않고 그대로
 * 던진다(카드가 원인을 보이고 같은 갱신을 다시 시도하게 하는 기존 규칙).
 */
export function withAppliedReload<Args extends unknown[]>(
  applied: Pick<AppliedProposalsSection, "reload">,
  base: (...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
  return async (...args: Args): Promise<void> => {
    await base(...args);
    await applied.reload();
  };
}
