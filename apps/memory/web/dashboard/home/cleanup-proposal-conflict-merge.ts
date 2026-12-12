/**
 * home/cleanup-proposal-conflict-merge.ts — 정리 제안 카드의 충돌 정리(conflict_resolve)·중복 합치기(memory_merge) 부분
 * (2026-12-08 단계 F 설계 4.2·4.7).
 *
 * 두 기억 본문을 나란히 놓고(번호 링크), AI 결정·이유를 보이고, 결정 버튼을 둔다. 충돌 정리는 여섯 결정 — "충돌 아님",
 * "둘 다 유지"(AI 결정과 무관하게 늘 보임), "왼쪽이 새것", "오른쪽이 새것", "왼쪽 철회", "오른쪽 철회". 중복 합치기는
 * "승인"·"살릴 쪽 바꾸기". 버튼은 승인 본문({ decision } / { swapSurvivor })을 그대로 넘긴다. 거절은 카드의 공통 버튼이다.
 * 자료는 서버 응답뿐이다 — 기억을 못 읽으면 그 사실과 원인을 보이고 빈 칸으로 채우지 않는다.
 */
import { el } from "../ui/dom.ts";
import { memoryNumberChip } from "../ui/memory-number.ts";
import { DashboardApiError } from "./dashboard-api.ts";
import { CONFLICT_MERGE_STRINGS as S } from "./conflict-merge-strings.ts";
import type { CleanupProposal, ConflictMergeApproveBody, MemorySummary } from "./types.ts";

export const CONFLICT_RESOLVE_KIND = "conflict_resolve";
export const MEMORY_MERGE_KIND = "memory_merge";

const CONFLICT_DECISIONS = ["not_conflict", "keep_both", "left_newer", "right_newer", "retract_left", "retract_right"] as const;
type ConflictDecision = (typeof CONFLICT_DECISIONS)[number];

export function isConflictMergeKind(kind: string): boolean {
  return kind === CONFLICT_RESOLVE_KIND || kind === MEMORY_MERGE_KIND;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function idOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 카드가 읽어야 할 두 기억 번호 — 충돌 정리는 [왼쪽, 오른쪽], 중복 합치기는 [살릴, 합칠]. */
export function conflictMergeMemoryIds(proposal: CleanupProposal): number[] {
  const p = record(proposal.payload);
  const pair = proposal.kind === CONFLICT_RESOLVE_KIND ? [p.leftId, p.rightId] : [p.survivorId, p.mergedId];
  return pair.map(idOf).filter((id): id is number => id !== undefined);
}

function decisionLabel(value: unknown): string {
  return typeof value === "string" && Object.hasOwn(S.decisions, value) ? S.decisions[value as ConflictDecision] : String(value);
}

export function describeConflictMerge(proposal: CleanupProposal): { title: string; target: string; change: string } {
  const p = record(proposal.payload);
  if (proposal.kind === CONFLICT_RESOLVE_KIND) {
    return { title: S.conflictTitle, target: S.conflictTarget(p.leftId, p.rightId), change: S.conflictChange(decisionLabel(p.decision)) };
  }
  const similarity = typeof p.similarity === "number" ? p.similarity.toFixed(2) : String(p.similarity);
  return { title: S.mergeTitle, target: S.mergeTarget(p.survivorId, p.mergedId), change: S.mergeChange(similarity) };
}

function renderSide(label: string, id: number | undefined, memory: MemorySummary | undefined): HTMLElement {
  const body = memory !== undefined
    ? el("blockquote", { className: "proposal-cm__excerpt" }, memory.content)
    : el("p", { className: "proposal-context-error" }, S.memoryMissing);
  return el("div", { className: "proposal-cm__side", dataset: { memoryId: String(id ?? "") } },
    el("h4", {}, label),
    id === undefined ? null : el("div", { className: "proposal-cm__meta" },
      memoryNumberChip(id),
      el("a", { className: "proposal-cm__link", href: `?memoryId=${id}`, target: "_blank", rel: "noopener" }, S.memoryLink(id)),
    ),
    body,
  );
}

export interface ConflictMergeReview {
  root: HTMLElement;
  /** 결정 버튼을 잠근다(처리 중·확인 칸 미체크·끝난 제안). */
  setDisabled(value: boolean): void;
}

/** 두 기억 나란히 + AI 결정·이유 + 결정 버튼. onDecide 는 누른 버튼의 승인 본문을 받는다. */
export function createConflictMergeReview(
  proposal: CleanupProposal,
  memories: ReadonlyMap<number, MemorySummary>,
  onDecide: (body: ConflictMergeApproveBody) => void,
): ConflictMergeReview {
  const p = record(proposal.payload);
  const conflict = proposal.kind === CONFLICT_RESOLVE_KIND;
  const [firstId, secondId] = conflict ? [idOf(p.leftId), idOf(p.rightId)] : [idOf(p.survivorId), idOf(p.mergedId)];
  const buttons: HTMLButtonElement[] = [];
  const button = (text: string, body: ConflictMergeApproveBody, key: string): HTMLButtonElement => {
    const b = el("button", { type: "button", className: "au-btn au-btn--small proposal-cm__decision", dataset: { decision: key } }, text) as HTMLButtonElement;
    b.addEventListener("click", () => { if (!b.disabled) onDecide(body); });
    buttons.push(b);
    return b;
  };
  const decisionButtons = conflict
    ? CONFLICT_DECISIONS.map((d) => button(S.decisions[d], { decision: d }, d))
    : [button(S.mergeApprove, { swapSurvivor: false }, "merge"), button(S.mergeSwap, { swapSurvivor: true }, "swap")];
  const facts = el("dl", { className: "proposal-facts" },
    conflict ? el("dt", {}, S.aiDecision) : null,
    conflict ? el("dd", { className: "proposal-cm__ai-decision" }, decisionLabel(p.decision)) : null,
    el("dt", {}, S.aiReason), el("dd", { className: "proposal-cm__ai-reason" }, String(p.reason ?? "")),
  );
  const root = el("div", { className: "proposal-cm" },
    el("div", { className: "proposal-cm__pair" },
      renderSide(conflict ? S.leftLabel : S.survivorLabel, firstId, firstId === undefined ? undefined : memories.get(firstId)),
      renderSide(conflict ? S.rightLabel : S.mergedLabel, secondId, secondId === undefined ? undefined : memories.get(secondId)),
    ),
    facts,
    el("p", { className: "proposal-help" }, S.decisionHelp),
    el("p", { className: "proposal-help proposal-cm__confirm-first" }, S.confirmFirst),
    el("div", { className: "proposal-cm__decisions" }, ...decisionButtons),
  );
  return {
    root,
    setDisabled(value: boolean): void { for (const b of buttons) b.disabled = value; },
  };
}

/** 409 응답 본문의 바뀐 번호. 없으면 빈 배열. */
export function changedNodeIdsOf(body: unknown): number[] {
  const ids = record(body).changedNodeIds;
  return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === "number") : [];
}

/** 되돌리기 실패를 화면 문구로 — 409 는 바뀐 번호와 안내, 그 밖에는 원인 그대로. */
export function undoFailureText(error: unknown): string {
  if (error instanceof DashboardApiError && error.status === 409) {
    return `${S.stale(changedNodeIdsOf(error.body))} ${S.undoStaleHelp}`;
  }
  return S.failed(error instanceof Error ? error.message : String(error));
}
