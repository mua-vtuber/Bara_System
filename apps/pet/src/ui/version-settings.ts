import { PET_VERSION } from "../shared/version.ts";
import { command, errorMessage, request } from "./bridge.ts";
import { button, element } from "./dom.ts";
import { messages } from "./messages.ts";
import { versionCheckView } from "./version-settings-model.ts";

export interface VersionView { element: HTMLElement; dispose(): void }

/** The settings screen's version section: this pet's version, a button that checks for a newer one now, and, when
 * there is one, a button that opens the update bubble's "install now?" question, the same one the pet's own update
 * button opens. */
export function renderVersion(): VersionView {
  let live = true;
  let offered: string | null = null;
  const root = element("div", "preferences version-settings");
  const line = element("p", "action-status"); line.hidden = true;
  line.setAttribute("role", "status"); line.setAttribute("aria-live", "polite");
  const check = button(messages.selfUpdate.check, () => runCheck());
  const update = button(messages.selfUpdate.buttonLabel, () => openConfirm(), "button primary"); update.hidden = true;
  const actions = element("div", "stack-actions"); actions.append(check, update);
  root.append(element("h2", "", messages.selfUpdate.settingsHeading),
    element("p", "version-current", messages.selfUpdate.currentVersion(PET_VERSION)), actions, line);

  function show(text: string, kind: "error" | "success" | null): void {
    if (!live) return;
    line.textContent = text; line.hidden = false;
    if (kind === null) delete line.dataset.kind; else line.dataset.kind = kind;
  }
  async function runCheck(): Promise<void> {
    check.disabled = true;
    show(messages.selfUpdate.checking, null);
    try {
      const view = versionCheckView(await request("selfUpdate.check", {}));
      offered = view.offer; update.hidden = offered === null;
      show(view.text, view.kind);
    } catch (error) { show(messages.selfUpdate.checkFailed(errorMessage(error)), "error"); }
    finally { check.disabled = false; }
  }
  async function openConfirm(): Promise<void> {
    if (offered === null) return;
    try {
      await command<boolean>("show_update_bubble", { phase: "confirm", version: offered });
      show(messages.selfUpdate.confirmOpened, null);
    } catch (error) { show(messages.selfUpdate.openFailed(errorMessage(error)), "error"); }
  }
  return { element: root, dispose() { live = false; } };
}
