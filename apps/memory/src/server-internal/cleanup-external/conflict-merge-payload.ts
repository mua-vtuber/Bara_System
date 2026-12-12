/**
 * cleanup-external/conflict-merge-payload.ts — 충돌 정리·중복 합치기 제안 종류의 단일 출처(2026-12-08 단계 F 설계 4.1).
 *
 * 종류 이름 상수, payload 형, 구조 검사(DB 를 읽지 않는 검사)를 여기 둔다. 등록(submitExternalProposal 5단)과 승인
 * (cleanup-apply/conflict-merge-apply.ts) 이 같은 검사를 쓴다(validateProposalPayload 분기).
 * 충돌 정리는 열린 contradicts 엣지 쌍만 다룬다(판정 R71) — payload 에 source 칸이 없다.
 */
import { REASON_MAX_CHARS } from "./external-common.ts";

export const CONFLICT_RESOLVE_KIND = "conflict_resolve";
export const MEMORY_MERGE_KIND = "memory_merge";
export const CONFLICT_MERGE_KINDS: ReadonlySet<string> = new Set([CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND]);

/** 정리 AI 가 낼 수 있는 충돌 정리 결정. 철회는 사람만 고른다(설계 13장 Q8). */
export const CONFLICT_AI_DECISIONS = ["not_conflict", "left_newer", "right_newer", "keep_both"] as const;
/** 승인 본문 decision 으로 사람이 고를 수 있는 결정 — AI 결정 넷과 철회 둘. */
export const CONFLICT_HUMAN_DECISIONS = [...CONFLICT_AI_DECISIONS, "retract_left", "retract_right"] as const;
export type ConflictAiDecision = (typeof CONFLICT_AI_DECISIONS)[number];
export type ConflictDecision = (typeof CONFLICT_HUMAN_DECISIONS)[number];

export interface ConflictResolvePayload {
  pairKey: string;
  leftId: number;
  rightId: number;
  decision: ConflictAiDecision;
  reason: string;
  fingerprintGuard: { leftRevision: number; rightRevision: number };
}

export interface MemoryMergePayload {
  pairKey: string;
  survivorId: number;
  mergedId: number;
  similarity: number;
  reason: string;
  fingerprintGuard: { survivorRevision: number; mergedRevision: number };
}

export type ConflictMergePayloadCheck = { ok: true } | { ok: false; message: string };

/** 쌍 열쇠 — 작은 id ":" 큰 id. */
export function pairKeyFor(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isReason(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= REASON_MAX_CHARS;
}
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function validateConflictResolvePayload(payload: unknown): ConflictMergePayloadCheck {
  const p = record(payload) ?? {};
  const guard = record(p.fingerprintGuard);
  if (!isId(p.leftId) || !isId(p.rightId) || p.leftId === p.rightId) {
    return { ok: false, message: "conflict_resolve payload 어긋남 — leftId·rightId 는 서로 다른 양의 정수여야 함" };
  }
  if (p.pairKey !== pairKeyFor(p.leftId, p.rightId)) {
    return { ok: false, message: `conflict_resolve payload 어긋남 — pairKey 는 '${pairKeyFor(p.leftId, p.rightId)}' 여야 함` };
  }
  if (!(CONFLICT_AI_DECISIONS as readonly unknown[]).includes(p.decision)) {
    return { ok: false, message: `conflict_resolve payload 어긋남 — decision 은 ${CONFLICT_AI_DECISIONS.join("/")} 중 하나` };
  }
  if (!isReason(p.reason)) {
    return { ok: false, message: `conflict_resolve payload 어긋남 — reason 은 1~${REASON_MAX_CHARS}자 글` };
  }
  if (guard === null || !isRevision(guard.leftRevision) || !isRevision(guard.rightRevision)) {
    return { ok: false, message: "conflict_resolve payload 어긋남 — fingerprintGuard { leftRevision, rightRevision } (0 이상 정수) 필요" };
  }
  return { ok: true };
}

export function validateMemoryMergePayload(payload: unknown): ConflictMergePayloadCheck {
  const p = record(payload) ?? {};
  const guard = record(p.fingerprintGuard);
  if (!isId(p.survivorId) || !isId(p.mergedId) || p.survivorId === p.mergedId) {
    return { ok: false, message: "memory_merge payload 어긋남 — survivorId·mergedId 는 서로 다른 양의 정수여야 함" };
  }
  if (p.pairKey !== pairKeyFor(p.survivorId, p.mergedId)) {
    return { ok: false, message: `memory_merge payload 어긋남 — pairKey 는 '${pairKeyFor(p.survivorId, p.mergedId)}' 여야 함` };
  }
  if (typeof p.similarity !== "number" || !Number.isFinite(p.similarity)) {
    return { ok: false, message: "memory_merge payload 어긋남 — similarity(유한한 수) 필요" };
  }
  if (!isReason(p.reason)) {
    return { ok: false, message: `memory_merge payload 어긋남 — reason 은 1~${REASON_MAX_CHARS}자 글` };
  }
  if (guard === null || !isRevision(guard.survivorRevision) || !isRevision(guard.mergedRevision)) {
    return { ok: false, message: "memory_merge payload 어긋남 — fingerprintGuard { survivorRevision, mergedRevision } (0 이상 정수) 필요" };
  }
  return { ok: true };
}

/** 승인 본문 { decision?, swapSurvivor? } — 종류에 맞지 않는 칸·값은 오류 문구. */
export type ConflictMergeApproveBody =
  | { ok: true; decision?: ConflictDecision; swapSurvivor?: boolean }
  | { ok: false; message: string };

export function parseConflictMergeApproveBody(kind: string, raw: unknown): ConflictMergeApproveBody {
  if (raw === null || raw === undefined) return { ok: true };
  const body = record(raw);
  if (body === null) return { ok: false, message: "승인 본문은 { decision?, swapSurvivor? } JSON 객체여야 함" };
  const extra = Object.keys(body).filter((k) => k !== "decision" && k !== "swapSurvivor");
  if (extra.length > 0) return { ok: false, message: `승인 본문에 모르는 칸: ${extra.join(", ")}` };
  if (kind === CONFLICT_RESOLVE_KIND) {
    if (body.swapSurvivor !== undefined) return { ok: false, message: "conflict_resolve 승인에는 swapSurvivor 를 쓰지 않음" };
    if (body.decision === undefined) return { ok: true };
    if (!(CONFLICT_HUMAN_DECISIONS as readonly unknown[]).includes(body.decision)) {
      return { ok: false, message: `decision 은 ${CONFLICT_HUMAN_DECISIONS.join("/")} 중 하나` };
    }
    return { ok: true, decision: body.decision as ConflictDecision };
  }
  if (body.decision !== undefined) return { ok: false, message: "memory_merge 승인에는 decision 을 쓰지 않음(살릴 쪽 바꾸기는 swapSurvivor)" };
  if (body.swapSurvivor !== undefined && typeof body.swapSurvivor !== "boolean") {
    return { ok: false, message: "swapSurvivor 는 true/false" };
  }
  return { ok: true, ...(body.swapSurvivor === undefined ? {} : { swapSurvivor: body.swapSurvivor }) };
}
