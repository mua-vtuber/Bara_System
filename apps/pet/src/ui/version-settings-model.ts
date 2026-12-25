import type { SelfUpdateStatus } from "../shared/contracts.ts";
import { messages } from "./messages.ts";

/** What the settings screen shows after a check: one line, its kind, and the version its update button offers (null
 * hides the button). */
export interface VersionCheckView { text: string; kind: "error" | "success" | null; offer: string | null }

/** A failed check is an error naming its cause, never "up to date"; a version found before it stays offered (spec 5.3). */
export function versionCheckView(status: SelfUpdateStatus): VersionCheckView {
  const offer = status.available;
  if (status.failure !== null) return { text: messages.selfUpdate.checkFailed(status.failure.message), kind: "error", offer };
  if (offer !== null) return { text: messages.selfUpdate.notice(offer), kind: null, offer };
  if (status.check === "current") return { text: messages.selfUpdate.upToDate, kind: "success", offer };
  return { text: messages.selfUpdate.noResult, kind: "error", offer };
}
