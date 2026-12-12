import type { Feedback } from "../shared/contracts.ts";
import { command, errorMessage } from "./bridge.ts";
import { FORCE_FAILURE_KEY, forceSaveFailureText, type ForceFailureRecord, parseForceFailure, requestForceSave } from "./bubble.ts";
import { button, element, type Notice } from "./dom.ts";
import { openedMemoryInitialStatus } from "./feedback-model.ts";
import { openMemory } from "./memory-view.ts";
import { messages } from "./messages.ts";
import { renderRecentAnswers } from "./recent-history.ts";
import { renderRecovery } from "./recovery.ts";

/** With no result, or an answer, the screen is the recent questions and answers (the answer is the newest of them).
 * Any other result (a save, work in progress, a failure, a memo refused as a near duplicate) is shown first, with the
 * recent answers under it. A near duplicate is not a failure: it shows the similar memory and "그래도 저장". */
export function renderResult(host: HTMLElement, feedback: Feedback | null, notice: Notice, openSettings: () => void): () => void {
  host.replaceChildren();
  let live = true;
  if (!feedback || feedback.kind === "answer") {
    host.append(element("h1", "result-title", messages.feedback.resultHeading));
    const recent = element("section", "recent-answers");
    host.append(recent);
    const stopRecent = renderRecentAnswers(recent, notice);
    const actions = element("div", "stack-actions");
    actions.append(button(messages.feedback.openQuickInput, () => command("open_quick", { mode: "input" })),
      button(messages.feedback.openQuickQuestion, () => command("open_quick", { mode: "question" })));
    host.append(actions);
    return () => { live = false; stopRecent(); };
  }
  // A "그래도 저장" that failed in the bubble is told here instead of the original notice (the bubble kept it).
  let forceFailure: ForceFailureRecord | null = null;
  if (feedback.kind === "duplicate") {
    try { forceFailure = parseForceFailure(localStorage.getItem(FORCE_FAILURE_KEY)); }
    catch (error) { notice(errorMessage(error), "error"); }
    if (forceFailure?.feedbackId !== feedback.id) forceFailure = null;
  }
  const title = feedback.kind === "saved" ? messages.feedback.savedHeading
    : feedback.kind === "working" ? messages.feedback.workingHeading
    : forceFailure ? messages.feedback.errorHeading
    : feedback.kind === "duplicate" ? messages.feedback.duplicateHeading : messages.feedback.errorHeading;
  host.append(element("h1", "result-title", title), element("p", "result-summary", forceFailure ? forceFailure.text : feedback.summary));
  if (feedback.detail.trim() && feedback.detail.trim() !== feedback.summary.trim()) host.append(element("p", "answer", feedback.detail));
  if (feedback.kind === "duplicate" && !forceFailure) {
    host.append(element("p", "hint", messages.feedback.duplicateHint));
    const actions = element("div", "stack-actions");
    // One request per screen: the button stays off once pressed; the quick strip's save result arrives in the bubble.
    const forceSave = button(messages.feedback.forceSave, async () => {
      if (forceSave.disabled) return;
      forceSave.disabled = true;
      const failure = forceSaveFailureText(await requestForceSave(feedback.id));
      if (live) notice(failure ?? messages.feedback.forceSaveSending, failure ? "error" : "info");
    }, "button primary");
    actions.append(forceSave);
    host.append(actions);
  }
  let stopRecovery = () => {};
  if (feedback.kind === "error") {
    const actions = element("div", "stack-actions");
    actions.append(button(messages.feedback.settings, openSettings));
    host.append(actions);
    const recovery = element("section", "result-recovery"); host.append(recovery);
    stopRecovery = renderRecovery(recovery, notice);
  }
  if (feedback.kind === "saved" && feedback.memoryId && feedback.audience) {
    // One bubble click opens the original record; the large window is only its host.
    // openMemory re-fetches the memory from the server, which would otherwise silently drop
    // `feedback.detail` (the classification-failure text) — so pass it through as the dialog's initial status.
    queueMicrotask(() => { if (live) void openMemory({ id: feedback.memoryId!, content: feedback.detail, audience: feedback.audience }, notice, openedMemoryInitialStatus(feedback)); });
  } else if (feedback.kind === "saved" && feedback.memoryId) {
    host.append(element("p", "hint", messages.feedback.connectionChanged));
  }
  const recent = element("section", "recent-list"); host.append(recent);
  const stopRecent = renderRecentAnswers(recent, notice);
  return () => { live = false; stopRecovery(); stopRecent(); };
}
