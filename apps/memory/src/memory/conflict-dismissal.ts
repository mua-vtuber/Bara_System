/**
 * memory/conflict-dismissal.ts — "충돌 아님" 기록을 읽는 쪽(2026-12-08 단계 C 설계 3.2·3.3).
 *
 * 사용자가 두 기억을 "충돌 아님"으로 처리하면 두 노드 각자의 metadata.conflictDismissals 에 상대 id 와
 * 그때 두 쪽의 주장 해시(claimHash)가 남는다. 기록을 쓰는 쪽은 C-5 다. 이 파일은 읽기만 한다.
 *
 * 한 쌍이 "충돌 아님"인 조건: 어느 한쪽의 기록이 상대 id 를 가리키고, 그 기록의 두 해시가 두 노드의 지금
 * 본문 해시와 같다. 본문의 주장이 바뀌면(해시가 달라지면) 기록은 효력을 잃고 그 쌍은 다시 후보가 된다.
 * 태그·줄바꿈만 바뀐 편집은 해시가 같아 기록이 그대로 유효하다(claimHash 가 claimComparisonKey 를 쓴다).
 */

import { claimHash } from "./claim-text.ts";

export const CONFLICT_DISMISSALS_METADATA_KEY = "conflictDismissals";

export interface ConflictDismissal {
  otherId: number;
  selfClaimHash: string;
  otherClaimHash: string;
  dismissedAt: string;
  actor: string;
  reason?: string;
}

/** 서버만 쓰는 칸의 모양이 어긋났다 — 조용히 무시하지 않고 칸 이름과 받은 값으로 멈춘다. */
export class ConflictDismissalFormatError extends Error {
  constructor(detail: string) {
    super(`metadata.${CONFLICT_DISMISSALS_METADATA_KEY} 의 모양이 잘못됐습니다: ${detail}`);
    this.name = "ConflictDismissalFormatError";
  }
}

function isDismissal(value: unknown): value is ConflictDismissal {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return Number.isInteger(v.otherId) &&
    typeof v.selfClaimHash === "string" &&
    typeof v.otherClaimHash === "string" &&
    typeof v.dismissedAt === "string" &&
    typeof v.actor === "string" &&
    (v.reason === undefined || typeof v.reason === "string");
}

/** metadata 의 "충돌 아님" 기록. 칸이 없으면 빈 목록, 모양이 어긋나면 ConflictDismissalFormatError. */
export function readConflictDismissals(metadata: Record<string, unknown> | undefined): ConflictDismissal[] {
  const raw = metadata?.[CONFLICT_DISMISSALS_METADATA_KEY];
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ConflictDismissalFormatError(`배열이 아님(${JSON.stringify(raw)})`);
  }
  return raw.map((entry, index) => {
    if (!isDismissal(entry)) {
      throw new ConflictDismissalFormatError(`${index}번 항목 ${JSON.stringify(entry)}`);
    }
    return entry;
  });
}

interface DismissalSide {
  id: number;
  content: string;
  metadata: Record<string, unknown> | undefined;
}

/** self 의 기록 가운데 other 를 가리키고 두 해시가 지금 본문과 같은 것이 있는가. */
function dismissedFrom(self: DismissalSide, other: DismissalSide): boolean {
  const records = readConflictDismissals(self.metadata).filter((record) => record.otherId === other.id);
  if (records.length === 0) return false;
  const selfHash = claimHash(self.content);
  const otherHash = claimHash(other.content);
  return records.some((record) => record.selfClaimHash === selfHash && record.otherClaimHash === otherHash);
}

/** 두 기억이 지금 본문 기준으로 "충돌 아님"으로 기록돼 있는가. 한쪽 기록만 있어도 참(대칭). */
export function isDismissedPair(a: DismissalSide, b: DismissalSide): boolean {
  return dismissedFrom(a, b) || dismissedFrom(b, a);
}
