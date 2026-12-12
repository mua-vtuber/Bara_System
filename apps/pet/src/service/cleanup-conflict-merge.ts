import { serviceError } from "./errors.ts";
import { messages } from "../ui/messages.ts";
import type { Candidate } from "./cleanup.ts";

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const nonEmptyText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** The ids of the two memories of a pair candidate (`content.left.id`, `content.right.id`), or null when unreadable. */
function pairIds(candidate: Candidate): [number, number] | null {
  const content = record(candidate.content);
  const left = record(content?.left)?.id;
  const right = record(content?.right)?.id;
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || content?.pairKey !== candidate.targetKey) return null;
  return [left as number, right as number];
}

/**
 * The model's judgement of one conflicting pair, checked for its shape only. The server fills the pair key,
 * both ids and the revisions from the candidate and judges the decision value and the reason length with the
 * same rules as its own cycle, so the Pet keeps no copy of those lists and forwards the two answer fields.
 */
export function parseConflictResolveDecision(candidate: Candidate, raw: Record<string, unknown>): {
  finding: true; kind: "conflict_resolve"; payload: Record<string, unknown>;
} {
  const keys = Object.keys(raw).sort().join(",");
  if (keys !== "decision,reason" || !nonEmptyText(raw.decision) || !nonEmptyText(raw.reason) || pairIds(candidate) === null) {
    throw serviceError("AI_PROPOSAL", messages.cleanupService.conflictResolveUnconfirmed);
  }
  return { finding: true, kind: "conflict_resolve", payload: { decision: raw.decision, reason: raw.reason } };
}

/** The model's judgement that one pair is the same content twice: `survivorId` must be one of the pair's two ids. */
export function parseDuplicateMergeDecision(candidate: Candidate, raw: Record<string, unknown>): {
  finding: true; kind: "memory_merge"; payload: Record<string, unknown>;
} {
  const ids = pairIds(candidate);
  const keys = Object.keys(raw).sort().join(",");
  if (keys !== "reason,survivorId" || !nonEmptyText(raw.reason) || !Number.isSafeInteger(raw.survivorId) || ids === null || !ids.includes(raw.survivorId as number)) {
    throw serviceError("AI_PROPOSAL", messages.cleanupService.duplicateMergeUnconfirmed);
  }
  return { finding: true, kind: "memory_merge", payload: { survivorId: raw.survivorId, reason: raw.reason } };
}
