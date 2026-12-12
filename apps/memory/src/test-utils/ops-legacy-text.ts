/**
 * test-utils/ops-legacy-text.ts — 합성 DB 의 지어낸 글(시험 전용). 번호마다 서로 다른 한 줄을 결정적으로 만든다.
 * 낱말 묶음은 지어낸 프로젝트("창고지기"·"별똥줍기")의 일처럼 읽히게 골랐고 실제 메모와 관계없다.
 */

const WHEN = ["오늘", "어제", "이번 주에", "지난달에", "아침 회의에서", "저녁에"] as const;
const SUBJECT = [
  "재고 화면", "입고 알림", "바구니 조작", "별 낙하 속도", "출고 목록", "점수판", "창고 지도", "효과음 설정",
  "주간 회의록", "백업 일정", "디자인 시안", "로그인 화면", "검색 필터", "결제 버튼", "설정 메뉴", "튜토리얼 문구",
] as const;
const ACTION = [
  "정렬 순서를 바꾸기로 했다", "글자 크기를 키우기로 했다", "색을 더 어둡게 하기로 했다", "작업을 다음 주로 미뤘다",
  "시험을 두 번 더 돌리기로 했다", "사용자 의견부터 모으기로 했다", "버튼 위치를 아래로 옮겼다", "문구를 짧게 줄였다",
] as const;

/** n 번째 글. n 이 같으면 같은 글, 다르면 다른 글이다. */
export function opsLegacyText(n: number): string {
  // 이웃한 번호끼리 주제와 할 일이 함께 바뀌게 고른다(이웃 글이 거의 같은 글이 되지 않게).
  const round = Math.floor(n / SUBJECT.length);
  const subject = SUBJECT[n % SUBJECT.length]!;
  const action = ACTION[(n + round) % ACTION.length]!;
  const when = WHEN[round % WHEN.length]!;
  return `${when} ${subject}의 ${action}. 기록 ${n}`;
}
