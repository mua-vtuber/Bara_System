/**
 * 한국어 시간 표현 → 보호 만료 ISO 날짜 변환.
 *
 * 본인이 메모에 미래 시간을 적으면 그 시점 전까진 evolver 휴지통 후보에서
 * 자동 제외하기 위한 메타데이터 protectUntil의 자동 추출.
 *
 * 정확도가 아니라 보수성이 우선 — 매칭 실패 시 null 반환 (보호 안 적용,
 * 일반 점수 흐름 그대로). 정규식 못 잡는 자연어 표현은 LLM 옵션 fallback
 * (extractor 안에서 처리, 이 모듈은 정규식만).
 *
 * 보호 기한 판정(isProtectUntilActive)의 유일한 출처도 이 파일이다(2026-12-08 단계 E 설계 6.2).
 */

import { formatInZone, zonedTimestampToDate, zoneDay } from "../db/store-internal/helpers.ts";

/** 날짜만 적힌 보호 기한("YYYY-MM-DD"). */
const DATE_ONLY_PROTECT_UNTIL = /^\d{4}-\d{2}-\d{2}$/;

/** 날짜만 적힌 보호 기한은 그날 이 시각까지 보호한다(설정 시간대 벽시계). */
const PROTECT_UNTIL_END_OF_DAY = "23:59:59";

/**
 * ISO 날짜 (YYYY-MM-DD) 만 반환 — 시간 단위 정밀도 불필요. 설정 시간대의 날짜로 적는다(옛 toISOString 은
 * UTC 날짜라 UTC 서쪽 시간대에서 그날 밤 시각이 다음 날로 넘어갔다).
 */
function toIsoDate(d: Date): string {
  return zoneDay(formatInZone(d));
}

/**
 * 달력 날짜(연, 1~12월, 일)를 "YYYY-MM-DD" 로 적는다. 시간대와 무관한 순수 달력 계산이다(UTC 자정 시점을
 * 달력 칸으로만 쓴다). 넘치는 일·월은 다음 달·해로 넘긴다(옛 new Date(y, m, d) 와 같은 넘김).
 */
function calendarDate(year: number, month: number, day: number): string {
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

/** 그 달 마지막 날("YYYY-MM-DD"). month 는 1~12. */
function lastDayOfMonth(year: number, month: number): string {
  return calendarDate(year, month + 1, 0);
}

/** 보호 기한 날짜가 now 보다 뒤에 끝나는지 — 그날 23:59:59(설정 시간대 벽시계)를 now 와 비교한다. */
function endsAfter(date: string, now: Date): boolean {
  const end = zonedTimestampToDate(`${date} ${PROTECT_UNTIL_END_OF_DAY}`);
  if (end === null) {
    throw new Error(`protect-until: 만든 날짜 "${date}" 를 시각으로 읽지 못함 — calendarDate 계약 위반`);
  }
  return end.getTime() > now.getTime();
}

/** 보호 기한 값이 읽을 수 있는 시각 글자인지(날짜만, 또는 시각까지). 문자열이 아니면 읽을 수 없다. */
export function isReadableProtectUntil(value: unknown): boolean {
  return typeof value === "string" && zonedTimestampToDate(value) !== null;
}

/**
 * 보호 기한이 아직 안 지났으면 true. 날짜만이면 그날 23:59:59(zone 벽시계)까지, 시각이 있으면 그 시각까지다
 * (Z·오프셋이 붙었으면 그 시각, 없으면 zone 벽시계 — zonedTimestampToDate 한 곳이 읽는다). now 가 그 시각
 * 이하면 true. 읽을 수 없는 값은 true — 조용히 "보호 안 함"이 되어 지키려던 기억이 지워지는 것을 막는다
 * (설계 15장 Q4). 읽을 수 없는 값을 드러내는 것은 부르는 쪽(자동 정리 회차 요약 로그, bara_doctor)이다.
 */
export function isProtectUntilActive(protectUntil: string, now: Date, zone: string): boolean {
  const trimmed = protectUntil.trim();
  const text = DATE_ONLY_PROTECT_UNTIL.test(trimmed) ? `${trimmed} ${PROTECT_UNTIL_END_OF_DAY}` : trimmed;
  const until = zonedTimestampToDate(text, zone);
  if (until === null) return true;
  return now.getTime() <= until.getTime();
}

/** 가장 가까운 미래의 해당 (월, 일) — 올해(설정 시간대) 이미 지났으면 내년. */
function nextOccurrenceOfMonthDay(month: number, day: number, now: Date, currentYear: number): string {
  const target = calendarDate(currentYear, month, day);
  return endsAfter(target, now) ? target : calendarDate(currentYear + 1, month, day);
}

/**
 * 한 텍스트에서 모든 시간 표현 매칭 후 가장 먼 미래 날짜 선택. "올해·이번 달"은 설정 시간대의 달력으로
 * 정한다(프로세스 시간대가 아니라 — 둘이 다르면 그날 밤 날짜가 하루 어긋났다).
 */
export function extractProtectUntil(
  text: string,
  now: Date = new Date(),
): string | null {
  const today = toIsoDate(now);
  const currentYear = Number(today.slice(0, 4));
  const currentMonth = Number(today.slice(5, 7));
  const candidates: string[] = [];

  // 1. YYYY년 + 옵션 M월 + 옵션 D일
  const yearRegex = /(\d{4})\s*년(?:\s*(\d{1,2})\s*월(?:\s*(\d{1,2})\s*일)?)?/g;
  for (const m of text.matchAll(yearRegex)) {
    const year = parseInt(m[1]!, 10);
    if (year < currentYear || year > 2100) continue;
    const month = m[2] ? parseInt(m[2], 10) : 12;
    const day = m[3] ? parseInt(m[3], 10) : undefined;
    if (month < 1 || month > 12) continue;
    if (day !== undefined && (day < 1 || day > 31)) continue;
    const d = day ? calendarDate(year, month, day) : lastDayOfMonth(year, month);
    if (endsAfter(d, now)) candidates.push(d);
  }

  // 2. M월 (D일) — 연도 미지정. YYYY년 패턴이 텍스트에 있으면 본 패턴 스킵.
  if (!/\d{4}\s*년/.test(text)) {
    const monthRegex = /(\d{1,2})\s*월(?:\s*(\d{1,2})\s*일)?/g;
    for (const m of text.matchAll(monthRegex)) {
      const month = parseInt(m[1]!, 10);
      if (month < 1 || month > 12) continue;
      const day = m[2] ? parseInt(m[2], 10) : undefined;
      if (day !== undefined && (day < 1 || day > 31)) continue;
      if (day) {
        candidates.push(nextOccurrenceOfMonthDay(month, day, now, currentYear));
      } else {
        const last = lastDayOfMonth(currentYear, month);
        candidates.push(endsAfter(last, now) ? last : lastDayOfMonth(currentYear + 1, month));
      }
    }
  }

  // 3. "내년" → 내년 12-31
  if (/내년|다음\s*해/.test(text)) {
    candidates.push(calendarDate(currentYear + 1, 12, 31));
  }

  // 4. "내달" / "다음 달" → 다음 달 마지막 날(12월이면 다음 해 1월)
  if (/내달|다음\s*달/.test(text)) {
    candidates.push(currentMonth === 12 ? lastDayOfMonth(currentYear + 1, 1) : lastDayOfMonth(currentYear, currentMonth + 1));
  }

  // 5. "다음 주" → 7일 후
  if (/다음\s*주/.test(text)) {
    candidates.push(toIsoDate(new Date(now.getTime() + 7 * 24 * 3600 * 1000)));
  }

  if (candidates.length === 0) return null;

  // 가장 먼 미래 선택 (보수적 보호) — "YYYY-MM-DD" 는 글자 순서가 곧 날짜 순서다.
  candidates.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  return candidates[0]!;
}
