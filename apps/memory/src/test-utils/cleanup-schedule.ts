/**
 * test-utils/cleanup-schedule.ts — MemoryApiDeps 를 직접 만드는 시험이 필수 칸 `cleanupSchedule` 에 넘기는 값
 * (단계 G 설계 10.2, 판정 R46).
 *
 * 정기 정리 스케줄러를 만들지 않는 시험은 "꺼짐"이라고 이름 붙여 넘긴다 — doctor 가 읽으면 알림 CLEANUP_OFF 로 보인다.
 * 켜진 일정이나 실행 기록을 시험하는 쪽은 자기 값을 직접 만들어 넘긴다.
 */
import type { CleanupScheduleView } from "../server-internal/types.ts";

export const TEST_CLEANUP_SCHEDULE = (): CleanupScheduleView => ({
  state: "off",
  reason: "시험 — 정기 정리 일정을 배선하지 않음",
  intervalDays: 7,
});
