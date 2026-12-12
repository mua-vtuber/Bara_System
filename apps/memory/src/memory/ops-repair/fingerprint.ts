/**
 * memory/ops-repair/fingerprint.ts — 미리보기 지문(2026-12-08 단계 I, 작업 I1).
 *
 * 지문 = sha256(항목 이름 + 대상 번호 정렬 목록 + 번호마다 지금 값·바꿀 값). 사람이 본 목록과 실제로 바뀌는 목록이 같은지
 * 실행 때 견준다 — 그 사이에 대상 행이 바뀌면 값이 달라져 실행이 409 로 멈춘다.
 */

import { createHash } from "node:crypto";
import type { OpsRepairItemName, OpsRepairSkip, OpsRepairTarget } from "./items.ts";

function compareIds(a: { id: OpsRepairTarget["id"] }, b: { id: OpsRepairTarget["id"] }): number {
  if (typeof a.id === "number" && typeof b.id === "number") return a.id - b.id;
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
}

/**
 * skipped 가운데 후보(candidates)가 있는 번호도 지문에 넣는다 — 사람이 고를 번호·후보도 "본 목록" 이라, 그 사이 바뀌면
 * 실행이 409 로 멈춘다. 후보 있는 건너뜀이 없으면 지문은 대상만으로 정해진다.
 */
export function opsRepairFingerprint(
  item: OpsRepairItemName,
  targets: readonly OpsRepairTarget[],
  skipped: readonly OpsRepairSkip[] = [],
): string {
  const ordered = [...targets].sort(compareIds).map((target) => [target.id, target.current, target.next]);
  const choosable = skipped
    .filter((skip) => skip.candidates !== undefined)
    .sort(compareIds)
    .map((skip) => [skip.id, skip.candidates]);
  const payload = choosable.length === 0 ? [item, ordered] : [item, ordered, choosable];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}
