/**
 * settings-wiring.ts — 저장·정리 경로가 지금 설정을 읽어야 할 때 설정 조회 배선(getSettings)이 있는지 한 곳에서
 * 판정한다(2026-12-08 단계 B 정리 작업 Bx1, 판정 R46 과 같은 까닭).
 *
 * 배선이 없을 때 설정 값을 "꺼짐" 같은 기본값으로 바꿔 진행하면 배선을 빠뜨린 조립이 조용히 다른 동작을 한다.
 * 그래서 배선이 없으면 필요한 설정의 경로를 밝힌 오류를 던지고, 대신 쓸 값을 만들지 않는다. 호출자는 쓰기를
 * 시작하기 전에 부르고, REST 는 503, MCP 는 DISABLED 로 알린다.
 */
import type { MemorySettings } from "../settings/memory-settings.ts";

/** decompose 설정의 경로 이름 — 오류 문구와 시험이 이 값 하나를 쓴다. */
export const AI_RECORDS_DECOMPOSE_SETTING = "extractor.aiRecords.decompose";

/** 설정 배선(getSettings)이 없어 그 설정을 읽을 수 없다. settingKey 는 필요한 설정의 경로. */
export class SettingsWiringMissingError extends Error {
  readonly settingKey: string;

  constructor(settingKey: string) {
    super(`설정 조회 배선 없음(getSettings) — ${settingKey} 를 알 수 없어 처리하지 않음`);
    this.name = "SettingsWiringMissingError";
    this.settingKey = settingKey;
  }
}

/** 배선이 있으면 지금 설정을, 없으면 SettingsWiringMissingError 를 던진다. 대신 쓸 값을 만들지 않는다. */
export function requireLiveSettings(
  getSettings: (() => MemorySettings) | undefined,
  settingKey: string,
): MemorySettings {
  if (getSettings === undefined) throw new SettingsWiringMissingError(settingKey);
  return getSettings();
}
