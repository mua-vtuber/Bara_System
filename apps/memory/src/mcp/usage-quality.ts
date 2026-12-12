/**
 * mcp/usage-quality.ts — MCP 사용 기록에 더하는 "질" 값의 단일 출처 (2026-12-08 결점 6-2, 작업 H1).
 *
 * 결과 건수(몇 건을 돌려줬나)·빈 결과 여부·걸린 시간·오류 코드를 센다. 질문 글·인자·기억 내용·오류 message 는
 * 어느 곳에도 담지 않는다(D2).
 *
 * 결과 건수는 도구 처리기가 응답을 만들 때 이미 아는 값이다. 감싸개가 응답 글을 JSON.parse 로 다시 읽지 않도록,
 * 처리기가 응답 객체에 건수를 붙이고(attachResultCount) 감싸개가 꺼내 읽는다(readResultCount).
 * 건수는 모듈 안 WeakMap 에만 있어 클라이언트에 나가는 응답 모양은 바뀌지 않는다.
 *
 * 도구별로 "무엇을 결과 건수로 세는가":
 *   search_memory  돌려준 results 줄 수 (index·full 모두. 결과 하한선에 걸려 0건이면 0)
 *   list_recent    돌려준 memories 줄 수
 *   recall_context 응답에 실은 memories 수(프로필 선호 포함)
 *   get_memory     찾은 기억 수 (id 단건이면 1, ids 이면 찾은 수. 전부 못 찾으면 0)
 *   get_profile    돌려준 facets 항목(선호·지침) 수의 합
 */
import { BARA_TOOL_ERROR_CODES } from "./errors.ts";

/** 결과 건수를 세는 도구 이름 — 성공 응답마다 건수를 붙여야 하는 도구의 단일 출처. */
export const RESULT_COUNTED_TOOLS: readonly string[] = [
  "search_memory", "list_recent", "recall_context", "get_memory", "get_profile",
];

/** 오류 표 code 칸의 특수 값: 도구 콜백이 예외를 던졌다. */
export const ERROR_CODE_THROWN = "THROWN";
/** 오류 표 code 칸의 특수 값: isError 응답인데 { code } 봉투를 읽지 못했다. */
export const ERROR_CODE_UNREADABLE = "UNREADABLE";

/** 오류 표 code 칸에 들어갈 수 있는 값 전부. 이 밖의 값은 쓰지 않는다. */
export const USAGE_ERROR_CODES: readonly string[] = [...BARA_TOOL_ERROR_CODES, ERROR_CODE_THROWN, ERROR_CODE_UNREADABLE];

const counts = new WeakMap<object, number>();

/** 응답 객체에 결과 건수를 붙이고 같은 객체를 돌려준다. 건수는 0 이상의 정수여야 한다. */
export function attachResultCount<T extends object>(result: T, count: number): T {
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`결과 건수는 0 이상의 정수여야 함 (받은 값: ${String(count)})`);
  }
  counts.set(result, count);
  return result;
}

/** 붙은 결과 건수. 안 붙었으면 undefined — 0 으로 채우지 않는다. */
export function readResultCount(result: unknown): number | undefined {
  return typeof result === "object" && result !== null ? counts.get(result) : undefined;
}

/**
 * isError 응답에서 code 만 읽는다(message·details 는 읽어도 남기지 않는다). 실패 응답은 작아 해석 비용이 문제 되지 않는다.
 * 봉투가 아니거나 알려진 코드가 아니면 UNREADABLE.
 */
export function readToolErrorCode(result: unknown): string {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  const first = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined) : undefined;
  if (typeof first?.text !== "string") return ERROR_CODE_UNREADABLE;
  try {
    const code = (JSON.parse(first.text) as { code?: unknown } | null)?.code;
    return typeof code === "string" && (BARA_TOOL_ERROR_CODES as readonly string[]).includes(code) ? code : ERROR_CODE_UNREADABLE;
  } catch {
    return ERROR_CODE_UNREADABLE;
  }
}
