/**
 * extraction-visibility.ts — 충돌 검사가 후보의 기본 조회 허용 여부를 묻는 통로(SL-8 의 보기 계약).
 *
 * 예전에는 추출 한 건 동안 스냅샷 하나를 잡아 두고 이번 추출이 만든 노드만 더하는 ExtractionVisibility 가
 * 여기 있었다. 작업 C-3c 로 추출 저장이 충돌 검사를 직접 부르지 않게 되어 쓰는 곳이 없어졌고, 작업 Cx2 에서
 * 지웠다. ConflictChecker.findPairs 의 visibility 칸이 받는 모양만 남는다.
 */

/** 충돌 검사가 후보 한 건의 기본 조회 허용 여부를 묻는 통로. */
export interface MemoryVisibilityCheck {
  isAllowed(id: number): boolean;
}
