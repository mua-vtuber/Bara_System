/**
 * cleanup-external/external-common.ts — 정리 외부 표면 모듈들이 같이 쓰는 오류 클래스·상수.
 *
 * 이 파일은 아무 모듈도 가져오지 않는다. candidates.ts·conflict-merge-candidates.ts·conflict-merge-payload.ts·
 * proposal-items.ts·stage-map.ts 가 서로를 가져오던 고리(2026-12-08 단계 F)를 끊으려고, 여럿이 쓰는 것을
 * 고리 밖인 이곳으로 옮겼다. 후보 형은 external-candidate.ts 에 있다.
 */

/**
 * 글자 수 상한 — 원장 기록 실패 사유를 회신·로그로 옮길 때(proposal-items.ts)와, 충돌 정리·중복 합치기
 * 제안의 reason 칸 검사(conflict-merge-payload.ts)가 같이 쓴다(과도 회신·로그 폭주 차단).
 */
export const REASON_MAX_CHARS = 200;

/**
 * 의존 부재(정직한 비활성) — 라우트가 503 + 이 메시지(누락 식별자 포함)로 매핑한다.
 * silent fallback(빈 목록으로 위장) 금지 — 어느 설정이 꺼져 후보를 낼 수 없는지 드러낸다.
 */
export class CleanupExternalDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CleanupExternalDisabledError";
  }
}

/**
 * 호출자 입력 오류(정직한 거부) — 라우트가 400, MCP 가 INVALID_INPUT 으로 옮긴다. 메모 단위가 아닌 단계에
 * nodeIds 를 준 경우처럼, 무시하면 호출자가 "그 메모만 받았다"고 오해하는 입력을 막는다.
 */
export class CleanupExternalInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CleanupExternalInputError";
  }
}
