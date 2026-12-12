/**
 * migrate-retired-keys.ts — 설정 칸이 사라진 뒤 디스크에 남은 옛 값을 지운다.
 *
 * 아무 데도 읽히지 않던 설정(예: valueDecay.importanceDecay)은 칸을 스키마에서 지웠다. 디스크의 옛 파일에는
 * 그 값이 남아 있어, 그대로 두면 읽을 때 최종 설정으로 흘러들어 이름만 남은 키가 된다. 칸마다 한 번씩 지우고
 * 지웠다는 경고를 남긴다(조용히 없애지 않는다). 같은 키가 없으면 아무 것도 하지 않아 두 번 불러도 결과가 같다.
 *
 * migrate-legacy-keys.ts 가 이미 800줄을 넘어 새 이관은 별 파일에 두고 그쪽은 호출만 한다.
 */

export interface RetiredSettingKey {
  group: string;
  key: string;
  reason: string;
}

/** 칸이 사라진 설정 목록. 키를 더 지울 때는 여기에만 줄을 더한다. */
export const RETIRED_SETTING_KEYS: readonly RetiredSettingKey[] = [
  {
    group: "valueDecay",
    key: "importanceDecay",
    reason: "아무 데도 쓰이지 않던 설정이라 2026-12 schema 에서 제거됨.",
  },
  {
    group: "search",
    key: "importanceDecay",
    reason: "아무 데도 쓰이지 않던 설정이라 2026-12 schema 에서 제거됨.",
  },
];

function describeDroppedValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  return typeof value;
}

export function dropRetiredSettingKeys(
  migrated: Record<string, unknown>,
  warnings: string[],
): void {
  for (const { group, key, reason } of RETIRED_SETTING_KEYS) {
    const groupValue = migrated[group];
    if (groupValue === null || typeof groupValue !== "object" || Array.isArray(groupValue)) continue;
    const groupObject = groupValue as Record<string, unknown>;
    if (!(key in groupObject)) continue;
    const dropped = groupObject[key];
    delete groupObject[key];
    warnings.push(`옛 ${group}.${key}=${describeDroppedValue(dropped)} drop — ${reason}`);
  }
}
