/**
 * memory/identifier-query.ts — 질의 속 식별자 낱말 뽑기와 후보 본문 포함 판정(단계 D 설계 6.4, 판정 R42).
 *
 * 커밋 해시·함수 이름·파일 경로처럼 "글자 그대로" 찾는 질의는 의미 유사도(cosine)와 리랭커 점수가
 * 낮게 나올 수 있다. 그래서 질의에서 좁게 정의한 식별자 낱말을 뽑고, 그 낱말이 후보 본문에 **모두**
 * 그대로 들어 있으면 그 후보는 관련도 하한과 리랭커 점수 하한을 면제받는다(판정은
 * server-internal/routes/search-result-floor.ts). 질의 전체에서 식별자가 차지하는 비율은 보지 않는다 —
 * "a3f9d042은 뭐였지" 처럼 한국어 문장으로 묻는 식별자 질문을 살리기 위해서다.
 *
 * 식별자로 보는 것(하나라도 맞으면):
 *   (1) 16진 문자만 7~40자이고 숫자와 a~f 글자가 둘 다 있음(커밋 해시)
 *   (2) 영숫자 사이에 `_` 가 있음(`quiet_hours_window`, `MAX_SNOOZE_COUNT`)
 *   (3) 소문자 2자 이상으로 시작하고 "대문자+소문자" 마디가 있음(`mergeQuietHours`)
 *   (4) 영숫자 사이에 `.`·`::`·`/` 가 있고 영문자가 하나 이상(`alarm-sched.ts`, `lib/quiet/rules`, `Foo::bar`, `v2.4.7`)
 *   (5) 소문자·숫자 마디를 `-` 로 이었고 숫자와 영문자가 둘 다 있음(`nova-v2`). 숫자 마디만 이은 덩어리
 *       (날짜 `2026-12-09`, 전화번호 `010-1234-5678`)는 식별자가 아니다 — 그 날짜·번호가 든 글이
 *       하한을 면제받지 않게 한다.
 * 식별자가 아닌 것: 대문자로 시작하는 대소문자 섞임(`PostgreSQL`), 모두 대문자 약어(`API`), 소문자 낱말
 * 하나(`docker`), 숫자만(`2026`), 숫자 마디만 `-` 로 이은 것(`2026-12-09`), 영문+숫자 제품명(`RTX4080`).
 *
 * 순수 함수 — DB·모델에 닿지 않는다. 길이 기준은 search-tuning.ts 한 곳에 둔다.
 */

import { toNfc } from "./nfc.ts";
import {
  IDENTIFIER_HEX_MAX_LENGTH,
  IDENTIFIER_HEX_MIN_LENGTH,
  IDENTIFIER_TOKEN_MIN_LENGTH,
} from "./search-tuning.ts";

/** 식별자 후보 덩어리: 영숫자와 `_ . : / # -` 가 이어진 부분. 한글·공백·조사는 경계가 된다. */
const CHUNK_PATTERN = /[A-Za-z0-9_.:/#-]+/g;
/** 덩어리 앞뒤에서 떼는 구두점(`_` 는 떼지 않는다). */
const EDGE_PUNCTUATION = /^[.:/#-]+|[.:/#-]+$/g;

const HEX_ONLY = /^[0-9a-f]+$/i;
const HAS_DIGIT = /[0-9]/;
const HAS_HEX_LETTER = /[a-f]/i;
const HAS_LETTER = /[A-Za-z]/;
const UNDERSCORE_BETWEEN = /[A-Za-z0-9]_[A-Za-z0-9]/;
const LOWER_CAMEL_START = /^[a-z]{2,}/;
const UPPER_THEN_LOWER = /[A-Z][a-z]/;
const PATH_SEPARATOR_BETWEEN = /[A-Za-z0-9](?:\.|::|\/)[A-Za-z0-9]/;
const LOWER_DIGIT_HYPHENATED = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

function isHexHash(token: string): boolean {
  return (
    token.length >= IDENTIFIER_HEX_MIN_LENGTH &&
    token.length <= IDENTIFIER_HEX_MAX_LENGTH &&
    HEX_ONLY.test(token) &&
    HAS_DIGIT.test(token) &&
    HAS_HEX_LETTER.test(token)
  );
}

/** 앞뒤 구두점을 뗀 덩어리 하나가 식별자 낱말인지(설계 6.4 표의 다섯 규칙). */
function isIdentifierToken(token: string): boolean {
  if (isHexHash(token)) return true;
  if (UNDERSCORE_BETWEEN.test(token)) return true;
  if (LOWER_CAMEL_START.test(token) && UPPER_THEN_LOWER.test(token)) return true;
  if (PATH_SEPARATOR_BETWEEN.test(token) && HAS_LETTER.test(token)) return true;
  return LOWER_DIGIT_HYPHENATED.test(token) && HAS_DIGIT.test(token) && HAS_LETTER.test(token);
}

/**
 * 질의에서 식별자 낱말을 뽑는다. 중복은 한 번만, 질의에 나온 순서대로 돌려준다.
 * 식별자가 없으면 빈 배열이다.
 */
export function identifierTokensOf(query: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const match of toNfc(query).matchAll(CHUNK_PATTERN)) {
    const token = match[0].replace(EDGE_PUNCTUATION, "");
    if (token.length < IDENTIFIER_TOKEN_MIN_LENGTH) continue;
    if (!isIdentifierToken(token) || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

/**
 * 후보 본문(NFC, 대소문자 무시)에 식별자 낱말이 모두 그대로 들어 있는지.
 * 낱말 목록이 비면 거짓이다 — 식별자가 없는 질의에서는 아무 후보도 면제받지 않는다.
 */
export function containsAllIdentifiers(content: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = toNfc(content).toLowerCase();
  return tokens.every((token) => haystack.includes(toNfc(token).toLowerCase()));
}
