/**
 * graph-search-score — POST /graph/search 가 글 히트와 이름 일치 항목을 한 줄로 정렬할 때 쓰는 점수 눈금.
 *
 * 그래프 검색은 검색기가 돌려준 글 히트(검색기 점수)와 이름이 직접 맞는 항목(고정 점수: 완전 일치
 * 1.0, 부분 일치 0.72 — graph.ts)을 같은 점수로 섞어 정렬한다. D2 부터 검색기 점수는 관련도를 질의
 * 최댓값으로 나눈 1 에 최근성·중요도·재언급·장소 가산이 더해져 1 을 넘을 수 있다. 그대로 섞으면 이름이
 * 정확히 맞는 사람·항목이 글 아래로 밀린다. 그래서 글 점수를 검색기 점수의 이론상 최댓값
 * (RETRIEVAL_SCORE_MAX, 검색기 쪽 가중치 상수에서 계산)으로 나눠 0~1 로 맞춘 뒤 섞는다(판정 R90).
 * 이름 일치 고정 점수는 그대로 둔다 — 부분 일치가 글 사이에 섞이는 원래 뜻을 지키려고.
 */

import { RETRIEVAL_SCORE_MAX } from "../../memory/retrieve-assemble.ts";

/** 검색기 점수(0 ~ RETRIEVAL_SCORE_MAX)를 그래프 검색 정렬용 0~1 점수로 바꾼다. */
export function toGraphTextHitScore(retrieverScore: number): number {
  return retrieverScore / RETRIEVAL_SCORE_MAX;
}
