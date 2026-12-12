/**
 * retrieve-candidate-filter — retrieve() step 4.5 후보 축소 필터(RRF 합산 전).
 *
 * retriever.ts 가 800줄 상한을 넘어 이 단계를 동작 그대로 옮겼다(코드·식·순서 변경 0).
 * 일곱 채널의 후보 목록을 모든 통과 집합(AND)에 걸어 줄인 목록 일곱 개를 돌려준다.
 */

import type { SqliteMemoryStore } from "../db/store.ts";
import type { FtsHit, VectorHit } from "../db/store-internal/args-types.ts";
import { SEARCH_DATE_MATCH_BASIS } from "../db/store-internal/search-repo-filters.ts";
import type { RetrieveOptions } from "./retrieve-config.ts";
import { hasClassificationFilter } from "./retrieve-visibility-pushdown.ts";

/** 필터 입력 — 채널별 후보(필터 전). */
export interface ChannelCandidates {
  vectorHits: VectorHit[];
  ftsHits: FtsHit[];
  graphHits: Array<[number, number]>;
  conceptNodeIds: number[];
  imageVecCandidates: number[];
  personNodeIds: number[];
}

export function filterChannelCandidates(
  store: SqliteMemoryStore,
  options: RetrieveOptions,
  visibility: { readonly allowedIds: ReadonlySet<number> | undefined },
  candidates: ChannelCandidates,
): ChannelCandidates {
  let {
    vectorHits,
    ftsHits,
    graphHits,
    conceptNodeIds,
    imageVecCandidates,
    personNodeIds,
  } = candidates;

  // 4.5 후보 축소 필터(RRF 합산 *전*) — pending_review 무조건 제외(6a T9.5 /
  //     결정 #5) + polarity(D7 / spec 5.5 / 1.1c T3) + 학술 분류 filter(spec 5.7 /
  //     1.1c T4). 셋 다 RRF 합산 전에 후보 pool 을 줄이는 필터다(가중치가 아니라
  //     *축소*). 줄인 hits 가 아래 step 5 이후의 모든 RRF 계산에 들어가므로 RRF
  //     동등 합산 코어(rrf.ts)는 시그니처·동작 0 변경 — 입력 후보 pool 만 줄어든다
  //     (plan 회귀 함정 1·4 / [[retriever-fusion-rrf]]).
  //
  //     pending_review 제외는 *무조건* 적용한다 — opt-in 아님. Level 0 정규식이
  //     3~4점 후보를 pending_review atomic 노드로 저장하므로(metadata.pending_review
  //     =true), 검토 전 자산을 검색 결과에서 항상 뺀다. Phase 7 cleanup-AI 가 검토를
  //     마치면 이 칸을 비워 자연 노출된다. 회귀 0 핵심: pending_review 노드가 0건이면
  //     이 통과 Set 이 candidateUnion 전체와 같아 한 노드도 줄지 않고 기존 검색
  //     결과·점수가 완전히 동일하다.
  //
  //     polarity·filter 는 지정 시에만 통과 Set 을 더한다 — 여러 통과 Set 은 채널
  //     hits 가 *모두* 만족해야 살아남으므로 자연히 교집합(AND)이 된다.
  //
  //     polarity NULL 처리: filterNodeIdsByPolarity 가 NULL 노드를 제외한다(라벨된
  //     자산만 — 의도된 필터 의미). filter 매칭 0개·polarity 일치 0개면 모든 채널
  //     hits 가 빈 배열이 되어 step 5 에서 fusedRrf.size === 0 → 빈 결과(에러 아님 /
  //     "그 라벨 자산 없음" = 정직한 빈 상태). 빈 결과를 fallback 으로 안 채운다.
  const hasFilter = hasClassificationFilter(options);
  const candidateUnion = new Set<number>();
  for (const h of vectorHits) candidateUnion.add(h.nodeId);
  for (const h of ftsHits) candidateUnion.add(h.nodeId);
  for (const [id] of graphHits) candidateUnion.add(id);
  for (const id of conceptNodeIds) candidateUnion.add(id);
  for (const id of imageVecCandidates) candidateUnion.add(id);
  for (const id of personNodeIds) candidateUnion.add(id);

  // totalFound 는 통과 Set 을 거친 뒤(아래 step 5)에 센다 — candidateUnion.size 는 채널마다 시점이 달랐다.

  // 통과 Set 들을 모은다 — 채널 hits 는 모든 Set 을 통과해야 살아남는다(AND).
  const passSets: ReadonlySet<number>[] = [];

  // (a) pending_review 무조건 제외(6a T9.5 / 결정 #5) — 항상 추가. pending_review
  //     =true 노드만 빠지고 칸 없음·false·NULL 은 통과(0건이면 candidateUnion 전체).
  passSets.push(store.filterOutPendingReview([...candidateUnion]));
  if (visibility.allowedIds !== undefined) passSets.push(visibility.allowedIds);

  // (b) polarity 축소(1.1c T3) — 지정 시에만.
  if (options.polarity) {
    passSets.push(
      store.filterNodeIdsByPolarity(
        [...candidateUnion],
        options.polarity,
      ),
    );
  }

  // (c) 학술 분류 filter 축소(1.1c T4 / spec 5.7) — 지정 시에만. filter 의
  //     여러 key 는 AND(모든 분류 만족) — 값별 매칭 Set 을 각각 통과 Set 으로
  //     더하면 자연히 교집합이 된다. 값은 concept_nodes.name UNIQUE 로 매칭되며
  //     role 무관(tag·classification 전부)이라 `#만화`/`review:만화` 통합.
  if (hasFilter) {
    for (const value of Object.values(options.filter!)) {
      passSets.push(store.getNodeIdsByConceptName(value));
    }
  }

  // (d) 시간 범위 축소(Phase 7 갈래 1 / Task 5) — 지정 시에만. 검색어의 닫힌
  //     시간 표현("지난주"·"5월")을 eventDateRange 가 푼 [since, until] 구간으로
  //     후보를 거른다 — 검색은 사건 범위가 겹치거나 저장 날짜가 구간 안이면 맞다
  //     ("event_or_saved", 단계 E 설계 6.1). polarity·filter 와 같은
  //     통과 Set 이라 함께 지정되면 자연히 교집합(AND)이 된다. 미지정이면 이
  //     Set 을 안 더해 후보가 한 노드도 안 줄어 검색 결과·점수가 도입 전과
  //     byte 동일하다(시간 표현 없는 검색 회귀 0). RRF 코어는 불변.
  if (options.dateRange) {
    passSets.push(
      store.filterNodeIdsByDateRange(
        [...candidateUnion],
        options.dateRange.since,
        options.dateRange.until,
        SEARCH_DATE_MATCH_BASIS,
      ),
    );
  }

  // (e) memory_type 축소(1.2 T8 / 통일 원칙) — 지정 시에만. polarity·filter·
  //     dateRange 와 같은 통과 Set 이라 함께 지정되면 자연히 교집합(AND)이 된다.
  //     미지정이면 이 Set 을 안 더해 후보가 한 노드도 안 줄어 검색 결과·점수가
  //     도입 전과 byte 동일하다(memory_type 없는 검색 회귀 0). RRF 코어는 불변.
  if (options.memoryType) {
    passSets.push(
      store.filterNodeIdsByMemoryType(
        [...candidateUnion],
        options.memoryType,
      ),
    );
  }

  // (e2) 저장 종류·상태 축소(단계 E 5.2) — 지정 시에만. 둘 다 전역 선별 Set 이라 후보 목록과 무관하게
  //      같은 판정(원본의 inputKind / 노드 자신의 상태)을 쓰고, 벡터 채널 통과 집합(pushdown)과 같은
  //      출처 함수다. 미지정이면 push 자체를 안 해 결과·점수가 byte 동일하다.
  if (options.inputKinds !== undefined) {
    passSets.push(store.selectNodeIdsByOriginInputKind(options.inputKinds));
  }
  if (options.statuses !== undefined) {
    passSets.push(store.selectNodeIdsByStatus(options.statuses));
  }

  // (f) 종류 축소(활용 단계6 T4) — 지정 시에만. T3b 가 addClassificationTag 로 심은
  //     종류 분류 링크를 store.getNodeIdsByConceptName(kind)(name UNIQUE·role 무관)로
  //     읽어 그 종류 글로 후보를 줄인다. polarity·filter·dateRange 와 같은 통과 Set
  //     이라 함께 지정되면 자연히 교집합(AND)이 된다. 미지정(undefined·빈 문자열)이면
  //     이 Set 을 안 더해 후보가 한 노드도 안 줄어 검색 결과·점수가 도입 전과 byte
  //     동일하다(종류 없는 검색 회귀 0 / 점수식 6파일 미접촉). RRF 코어는 불변.
  if (options.kind !== undefined && options.kind.trim().length > 0) {
    passSets.push(store.getNodeIdsByConceptName(options.kind));
  }

  // (g) 종류별 칸 축소(활용 단계6 T4) — 지정 시에만. 각 (키 → 값) 쌍을
  //     store.getNodeIdsByMetadataField(key, value)(T3b 글-칸 정확 일치)로 통과 Set
  //     을 더하면 여러 쌍은 자연히 AND(모든 칸 만족 글). kind 와 함께면 종류·칸이
  //     함께 교집합이 된다. 미지정(undefined·빈 배열)이면 push 자체를 안 해 후보가
  //     한 노드도 안 줄어 검색 결과·점수가 도입 전과 byte 동일하다(칸 없는 검색 회귀
  //     0 / 점수식 6파일 미접촉). RRF 코어는 불변.
  if (options.fieldFilters !== undefined && options.fieldFilters.length > 0) {
    for (const ff of options.fieldFilters) {
      passSets.push(store.getNodeIdsByMetadataField(ff.key, ff.value));
    }
  }

  // 채널 hits 를 모든 통과 Set 을 만족하는 노드로 제한(AND / 교집합).
  //
  // 채널 간 비대칭(T4 / 후속 후보): 벡터 채널만 필터 pushdown 이 적용돼 절단 *전*
  // 에 이미 통과 집합 안에서 뽑혔고, 나머지 채널(FTS·graph·concept·imageVec·
  // person)은 여전히 여기서 절단 *후* 에 걸러진다. 즉 T3 §3-2 가 잰
  // "정답이 전역 상위 k 밖" 결함은 벡터 채널에서만 해소된 상태다. 다른 채널은
  // 각자 다른 질의 형태(FTS5 는 vec0 가 아니라 JOIN 안 MATCH)를 써서 같은 처치를
  // 그대로 옮길 수 없어 별도 실사가 필요하다 — T3 이 실측한 범위가 벡터 채널까지였다.
  // 벡터 채널에 대한 이 재확인은 무해하다(같은 Set 으로 두 번 거르면 결과 동일 / 멱등).
  const passesAll = (id: number) => passSets.every((s) => s.has(id));
  vectorHits = vectorHits.filter((h) => passesAll(h.nodeId));
  ftsHits = ftsHits.filter((h) => passesAll(h.nodeId));
  graphHits = graphHits.filter(([id]) => passesAll(id));
  conceptNodeIds = conceptNodeIds.filter((id) => passesAll(id));
  imageVecCandidates = imageVecCandidates.filter((id) => passesAll(id));
  personNodeIds = personNodeIds.filter((id) => passesAll(id));

  return {
    vectorHits,
    ftsHits,
    graphHits,
    conceptNodeIds,
    imageVecCandidates,
    personNodeIds,
  };
}
