import type { Feedback } from "../shared/contracts.ts";
import { command, errorMessage, native, onFeedback, onUpdateBubble } from "./bridge.ts";
import { button, element } from "./dom.ts";
import { acceptFeedback, bubbleActionFailureText, bubbleLoadFailureSummary, duplicateText, FORCE_SAVE_CLAIM_TIMEOUT_MS, FORCE_SAVE_REQUEST_KEY, forceSaveTaken, parseForceSaveRequest } from "./feedback-model.ts";
import { messages } from "./messages.ts";
import { mountUpdateCard } from "./update-bubble.ts";
import { INITIAL_BUBBLE_MODE, modeOnActionFailed, modeOnFeedback, modeOnUpdateEvent, type BubbleMode } from "./update-bubble-model.ts";

/** How a "그래도 저장" request ended for the window that sent it: the quick strip took it (its save result follows in the
 * bubble), it did not take it in time (`FORCE_SAVE_CLAIM_TIMEOUT_MS`; the request is withdrawn so it cannot run late),
 * or the request could not be written at all. */
export type ForceSaveOutcome = { kind: "taken" } | { kind: "unanswered" } | { kind: "failed"; reason: string };

/** Asks the quick strip to send the memo behind the `duplicate` feedback `feedbackId` again (ruling R77). The bubble
 * and the result screen cannot save, so they leave the request in `localStorage`; the quick strip, a window that stays
 * loaded while hidden, takes it through its `storage` event (`quick.ts` `takeForceSaveRequest`). */
export function requestForceSave(feedbackId: string): Promise<ForceSaveOutcome> {
  const token = crypto.randomUUID();
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: ForceSaveOutcome) => { clearTimeout(timer); window.removeEventListener("storage", onStorage); resolve(outcome); };
    const onStorage = (event: StorageEvent) => {
      if (event.key === FORCE_SAVE_REQUEST_KEY && forceSaveTaken(event.oldValue, event.newValue, token)) finish({ kind: "taken" });
    };
    window.addEventListener("storage", onStorage);
    try { localStorage.setItem(FORCE_SAVE_REQUEST_KEY, JSON.stringify({ feedbackId, token })); }
    catch (error) { finish({ kind: "failed", reason: errorMessage(error) }); return; }
    timer = setTimeout(() => {
      try {
        if (parseForceSaveRequest(localStorage.getItem(FORCE_SAVE_REQUEST_KEY))?.token === token) localStorage.removeItem(FORCE_SAVE_REQUEST_KEY);
      } catch (error) { finish({ kind: "failed", reason: errorMessage(error) }); return; }
      finish({ kind: "unanswered" });
    }, FORCE_SAVE_CLAIM_TIMEOUT_MS);
  });
}

/** The failed "그래도 저장" of one notice, kept so the result screen (`result.ts`), which the bubble opens, tells the
 * failure instead of the original duplicate notice. */
export const FORCE_FAILURE_KEY = "bara.pet.force-failure.v1";
export interface ForceFailureRecord { feedbackId: string; text: string }
export function parseForceFailure(raw: string | null): ForceFailureRecord | null {
  if (raw === null) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error(messages.feedback.forceFailureUnreadable); }
  const record = value as Partial<ForceFailureRecord> | null;
  if (!record || typeof record.feedbackId !== "string" || typeof record.text !== "string") throw new Error(messages.feedback.forceFailureUnreadable);
  return { feedbackId: record.feedbackId, text: record.text };
}

/** The text a window shows for a "그래도 저장" request that did not reach the quick strip, or null when it did. */
export function forceSaveFailureText(outcome: ForceSaveOutcome): string | null {
  if (outcome.kind === "taken") return null;
  return outcome.kind === "unanswered" ? messages.feedback.forceSaveUnanswered : messages.feedback.forceSaveRequestFailed(outcome.reason);
}

/** The bubble window: a result (`Feedback`) or the update bubble (spec 6.1), whichever `update-bubble-model.ts` says
 * holds it. Results and update events carry one host sequence, so the newer one wins, and a running download keeps
 * the bubble while results wait in "최근 결과". */
export function renderBubble(host: HTMLElement): () => void {
  host.replaceChildren();
  let live = true, current: Feedback | null = null, mode: BubbleMode = INITIAL_BUBBLE_MODE;
  const stops: Array<() => void> = [];
  const card = element("div", "feedback-card"); card.setAttribute("role", "button"); card.tabIndex = 0;
  card.setAttribute("aria-label", messages.feedback.openDetail);
  const summary = element("p", "feedback-summary", messages.feedback.noFeedback);
  // A `duplicate` result adds the similar memory and "그래도 저장" under the summary (ruling R77).
  const duplicateLine = element("p", "feedback-duplicate");
  const forceSave = button(messages.feedback.forceSave, () => sendForceSave(), "feedback-force");
  const duplicateActions = element("div", "feedback-actions");
  duplicateActions.append(forceSave);
  duplicateLine.hidden = true; duplicateActions.hidden = true;
  // The button sits inside the card, whose own click opens the result screen.
  forceSave.addEventListener("click", event => event.stopPropagation());
  forceSave.addEventListener("keydown", event => event.stopPropagation());
  let forceSentFor = "";
  let forceFailure: ForceFailureRecord | null = null;
  const update = mountUpdateCard({ mode: () => mode, apply });
  // get_feedback/dismiss_feedback/open_feedback failures replace the summary text, the one line the
  // 170 px bubble always shows (PW-6); a separate warning paragraph ran past the card out of the window.
  // The next feedback that arrives replaces the failure text again. On the update bubble they show as its failure,
  // except during a download, which they do not stop: there they show next to the progress (`modeOnActionFailed`).
  function showFailure(text: string) {
    if (!live) return;
    if (mode.kind === "update") { apply(modeOnActionFailed(mode, text)); return; }
    // A duplicate notice's card clamps the summary to one line to fit the similar memory and the button; the failure
    // text needs its full length (cause and what to do), so the card turns back into an ordinary one.
    card.classList.remove("duplicate-card"); duplicateLine.hidden = true; duplicateActions.hidden = true;
    host.dataset.kind = "error"; summary.textContent = text;
  }
  const dismiss = button(messages.feedback.dismissGlyph, async () => {
    await command("dismiss_feedback").catch(error => showFailure(bubbleActionFailureText("dismiss", errorMessage(error))));
  }, "feedback-dismiss");
  dismiss.setAttribute("aria-label", messages.feedback.dismiss);
  card.append(summary, duplicateLine, duplicateActions); host.append(card, update.element, dismiss);
  /** One request per notice: the button stays off once pressed, and the quick strip's save result replaces the notice. */
  async function sendForceSave() {
    if (!current || current.kind !== "duplicate" || forceSentFor === current.id) return;
    const feedbackId = current.id;
    forceSentFor = feedbackId; forceSave.disabled = true;
    summary.textContent = messages.feedback.forceSaveSending;
    const failure = forceSaveFailureText(await requestForceSave(feedbackId));
    if (failure && current?.id === feedbackId) reportForceFailure(feedbackId, failure);
  }
  /** The failed request is told in the bubble and kept for the result screen. The bubble cannot tell whether the host has
   * already hidden it (WebView2 keeps a hidden window's `document.visibilityState` at "visible"), so a recorded failure
   * always opens the result screen too: it shows the failure wherever the bubble is. */
  function reportForceFailure(feedbackId: string, failure: string) {
    let text = failure, recorded = true;
    try { localStorage.setItem(FORCE_FAILURE_KEY, JSON.stringify({ feedbackId, text: failure } satisfies ForceFailureRecord)); }
    catch (error) { text = messages.feedback.forceFailureNotRecorded(failure, errorMessage(error)); recorded = false; }
    forceFailure = { feedbackId, text };
    showFailure(text);
    if (recorded) void open();
  }
  async function open() {
    if (!current) return;
    await command("open_feedback", { id: current.id }).catch(error => showFailure(bubbleActionFailureText("open", errorMessage(error))));
  }
  card.addEventListener("click", () => { void open(); });
  card.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void open(); } });
  function apply(next: BubbleMode) {
    if (!live) return;
    mode = next;
    card.hidden = mode.kind === "update";
    update.element.hidden = mode.kind !== "update";
    if (mode.kind === "update") { host.dataset.kind = mode.phase === "failed" ? "error" : "update"; update.render(mode); }
    else if (current) {
      host.dataset.kind = current.kind; summary.textContent = current.summary; showDuplicate(current);
      if (forceFailure?.feedbackId === current.id) showFailure(forceFailure.text);
    }
  }
  function showDuplicate(feedback: Feedback) {
    const duplicate = feedback.kind === "duplicate" ? feedback.duplicate : undefined;
    card.classList.toggle("duplicate-card", !!duplicate);
    duplicateLine.hidden = !duplicate; duplicateActions.hidden = !duplicate;
    duplicateLine.textContent = duplicate ? duplicateText(duplicate) : "";
    forceSave.disabled = forceSentFor === feedback.id;
  }
  function display(incoming: Feedback) {
    if (!live) return;
    const next = modeOnFeedback(mode, incoming.sequence);
    if (next === mode) return;
    current = acceptFeedback(current, incoming);
    apply(next);
  }
  void onFeedback(display).then(async stop => {
    if (!live) { stop(); return; }
    stops.push(stop);
    if (native) {
      try { const latest = await command<Feedback | null>("get_feedback"); if (latest) display(latest); }
      catch (error) { showFailure(bubbleLoadFailureSummary(errorMessage(error))); }
    }
  });
  void onUpdateBubble(event => apply(modeOnUpdateEvent(mode, event)))
    .then(stop => { if (!live) stop(); else stops.push(stop); })
    .catch(error => showFailure(messages.selfUpdate.listenFailed(errorMessage(error))));
  return () => { live = false; for (const stop of stops.splice(0)) stop(); };
}
