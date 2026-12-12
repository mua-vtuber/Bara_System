/**
 * routes/search-index-mode.ts — 2단계 검색의 1회차 색인 회신(T21 / spec C).
 *
 * `responseMode: "index"` 는 본문 전체 대신 *어떤 기억이 있는지 목록만* 회신한다.
 * 호출 AI 는 이 목록에서 필요한 id 를 고른 뒤 `get_memory` 로 본문을 받아 간다
 * (2회 왕복). 1회차의 지연·토큰을 함께 줄이는 것이 이 모듈의 존재 이유다.
 *
 * ## 절단은 항상 포인터 동반 (spec C)
 *
 * index 회신의 `oneLine` 은 *절단된 조각*이다. AI 가 그것을 본문 전체로 오인하면
 * 저장된 내용을 잘못 인용한다 — 그래서 회신에 `POINTER_SENTENCE` 를 항상 싣는다.
 * 문구는 이 모듈이 단일 출처로 고정하고(테스트가 고정) 호출부가 따로 만들지 않는다.
 *
 * ## 토큰 상한이 계약으로 닫힌다
 *
 * 회신 총량 = `indexModeLimit`(최대 100) × 건당 상한. 건당 상한의 지배항은
 * `oneLine` 의 `ONE_LINE_MAX_CHARS`(120자)와 `matchedVia` 발췌
 * (`MATCHED_VIA_MAX_ITEMS` 2 × `MATCHED_VIA_EXCERPT_MAX_CHARS` 80자)이고 나머지 칸(id·memoryType·
 * inputKind·savedDate·score·entities)은 짧은 고정폭이다. 그래서 최악의 경우도
 *   100건 × (120자 + 160자 + 고정칸 ~120자) ≈ 40,000자
 * 위에서 닫힌다 — 본문 길이에 비례해 무한정 커지던 full 모드와 다르다.
 *
 * ## LLM 0 · 질의는 회신당 배치 (D-D)
 *
 * `oneLine` 은 요약 생성이 아니라 *이미 손에 있는 값의 선택·절단*이다. 청크요약이
 * 있으면 그것을, 없으면 본문 첫 문장을 순수 문자열 연산으로 자른다. LLM 호출 0.
 *
 * D-D 가 금지하는 것은 *결과당* 질의(N+1)이고, 회신당 배치 질의는 허용 형태다.
 * 그래서 엔티티 이름과 자식→부모 치환은 결과 수와 무관한 고정 횟수 배치로 받는다
 * (`buildIndexItems` 주석에 내역). 개념 *펼침*(이웃 1단계까지 도는
 * getNodeConceptExpansion)·인접 청크·관계요약·엔티티 채널 임베딩은 index 모드에서
 * 아예 돌지 않는다 — 그 생략이 index 모드가 빠른 이유다.
 *
 * ## 목록의 id 는 반드시 조회 가능한 기억이어야 한다 — 파생물은 원본 한 줄로 접는다
 *
 * 포인터 문구가 "이 id 로 본문을 받아 가라"고 약속하므로, 파생물(청크·추출 문장·정규식 조각·
 * 이미지 설명) id 를 그대로 실으면 그 약속이 깨진다. 파생물은 원본 한 줄로 접고(단계 E 설계 3.3),
 * 무엇이 맞았는지는 그 줄의 `matchedVia` 로 보인다. 원본 찾기는 `memory/derived-origin.ts` 한 곳이다.
 *
 * ## 최종 목록 조립은 한 함수 (단계 D 설계 7.2·단계 E 판정 R55·R58)
 *
 * `assembleIndexList` 가 ① 최종 순서(호출자가 넘긴 줄 순서 — 채점분 + 구역 안 이미지 + 상한 밖 꼬리) →
 * ② 접기 → ③ limit 까지 자르기 → ④ 접근 갱신 대상(touchIds) 순서로 한 번에 만든다. 접기가 자르기 앞이라
 * index 건수는 "서로 다른 기억 수"다. 접은 뒤 줄 수가 limit 보다 적으면 있는 만큼 돌려준다.
 * 검색기가 통로 합집합을 먼저 자르지 않도록 index 경로는 `INDEX_RETRIEVAL_CANDIDATE_LIMIT` 을 검색 건수로 쓴다.
 */

import type { MemoryNode } from "../../memory/types.ts";
import type { RetrievalResult } from "../../memory/retriever.ts";
import type { SqliteMemoryStore } from "../../db/store.ts";
import type { RowRankFields } from "../types.ts";
import type { RankedRow } from "./search-post-process.ts";
import { listOpenConflicts, listOriginMarks } from "../../memory/open-conflicts.ts";
import type { AncillaryVisibility } from "./search-ancillary-visibility.ts";
import type { DerivedKind } from "../../memory/derived-node.ts";
import { resolveDerivedOrigins } from "../../memory/derived-origin.ts";
import { readInputKind, type InputKind } from "../../memory/input-kind.ts";
import { stripTagsForDisplay } from "../../memory/tag-extractor.ts";
import { readSharedMemoryForNode, type SharedMemoryStatus } from "../../memory/shared-memory-contract.ts";
import {
  DEFAULT_CONCEPT_NODE_LIMIT,
  DEFAULT_FTS_LIMIT,
  DEFAULT_GRAPH_LIMIT,
  DEFAULT_IMAGE_VEC_K,
  DEFAULT_PERSON_NODE_LIMIT,
  DEFAULT_VECTOR_K,
  ENTITY_RELATION_EXPANSION_LIMIT,
} from "../../memory/retrieve-constants.ts";

/**
 * 회신 응답 양식(`responseMode`). `"full"` 이 default 이고 미지정·무효값은 전부
 * `"full"` 로 떨어진다 — 이 칸을 모르는 기존 호출자의 응답이 도입 전과 byte 동일하다.
 */
export type SearchResponseMode = "full" | "index";

/**
 * `oneLine` 한 건의 하드 글자 상한(spec C — "예: 120자 절단"). 이 상수가 index 회신
 * 총 토큰의 지배항이라 계약으로 고정한다(위 헤더 토큰 산법). 늘리면 회신 상한이
 * 그대로 비례해 올라가므로 spec 재확인 없이 바꾸지 말 것.
 *
 * 절단 시 말줄임표(…)는 상한 *안* 에 포함한다 — 상한을 넘기지 않는 것이 계약이다.
 */
export const ONE_LINE_MAX_CHARS = 120;

/** 절단이 실제로 일어났을 때 붙는 표시. 상한 안에 포함된다. */
export const TRUNCATION_SUFFIX = "…";

/** 접힌 줄의 `matchedVia` 에 싣는 구성원 수 상한(단계 E 설계 3.2). 넘는 수는 `matchedViaOmitted`. */
export const MATCHED_VIA_MAX_ITEMS = 2;

/** `matchedVia.excerpt` 글자 상한(단계 E 설계 3.2). 말줄임표는 상한 안에 포함된다. */
export const MATCHED_VIA_EXCERPT_MAX_CHARS = 80;

/**
 * index 경로가 검색기에 넘기는 검색 건수 — 검색기 통로(retriever.ts 5단계 RRF 에 들어가는 여섯 목록)
 * 크기의 합이다(판정 R58). 검색기 끝의 limit 자르기가 통로 합집합을 접기 전에 자르지 않게 한다.
 * 통로 크기는 검색기 기본값 그대로이고(라우트는 통로 크기를 넘기지 않는다) 여기서 키우지 않는다.
 * 개념 통로는 개념 글(DEFAULT_CONCEPT_NODE_LIMIT) 뒤에 엔티티 관계 이웃 글(ENTITY_RELATION_EXPANSION_LIMIT)을
 * 더하므로 둘을 함께 센다. 통로를 더하거나 라우트가 통로 크기를 넘기게 되면 이 합도 같이 바꿔야 한다.
 */
export const INDEX_RETRIEVAL_CANDIDATE_LIMIT =
  DEFAULT_VECTOR_K +
  DEFAULT_FTS_LIMIT +
  DEFAULT_GRAPH_LIMIT +
  DEFAULT_CONCEPT_NODE_LIMIT + ENTITY_RELATION_EXPANSION_LIMIT +
  DEFAULT_IMAGE_VEC_K +
  DEFAULT_PERSON_NODE_LIMIT;

/**
 * index 회신에 항상 실리는 포인터 문구(spec C 계약 문구 — 문안 고정).
 *
 * `oneLine` 이 절단분이라는 사실과, 본문 전체를 어디서 받는지를 한 문장으로 말한다.
 * 호출부가 문구를 조립하지 않고 이 상수를 그대로 쓴다 — 두 곳에서 각자 쓰면 한쪽만
 * 바뀌어 AI 가 받는 안내가 갈린다.
 */
export const POINTER_SENTENCE =
  "oneLine is a truncated preview, not the stored text. " +
  "Retrieve full text via `get_memory` with ids from this list.";

/** 접힌 줄에서 실제로 맞은 파생물 한 건(단계 E 설계 3.2). */
export interface MatchedViaEntry {
  kind: DerivedKind;
  id: number;
  /** 구성원 본문(분류 사슬 뺀)을 MATCHED_VIA_EXCERPT_MAX_CHARS 로 자른 발췌. 청크 요약이 아니다. */
  excerpt: string;
}

/** index 모드 회신 한 건 — 본문(content)은 없다. */
export interface SearchIndexItem {
  /** 원본 id(파생물이 접혔으면 원본). 원본을 못 찾은 파생물이면 그 파생물 id(derivedKind 가 붙는다). */
  id: number;
  memoryType: string;
  /** 이 기억이 들어온 저장 통로(readInputKind). 옛 데이터는 null. */
  inputKind: InputKind | null;
  /** 청크요약 또는 분류 사슬을 뺀 본문 첫 문장을 ONE_LINE_MAX_CHARS 로 자른 미리보기. */
  oneLine: string;
  /**
   * 이 기억에 붙은 개념·엔티티 표시 이름(ko_name 우선). 회신 1건당 배치 질의 1회로
   * 모아 채운다(getNodeConceptNamesByIds). 빈 배열은 "붙은 개념이 0개"라는 진짜
   * 상태다 — 조회를 생략해서 비는 것이 아니다.
   */
  entities: string[];
  /** 저장 시각(createdAt)의 날짜 부분(YYYY-MM-DD). */
  savedDate: string;
  /** 사건 시각(eventAt)의 날짜 부분 — eventAt 이 있을 때만 싣는다. */
  eventDate?: string;
  /**
   * 그 줄의 순서를 정한 값(설계 7.4 — 응답 scoreBasis 가 근거를 말한다). 자리만 지킨 이미지 줄
   * (positionPreserved)과 상한 밖 줄(rerankScored:false)은 칸이 없다.
   */
  score?: number;
  /** 채점 구역 안 이미지가 검색기 자리를 지킨 줄(설계 7.2). */
  positionPreserved?: true;
  /** 채점 구역 뒤(상한 밖) 줄 — 리랭커가 채점하지 않았다(설계 7.2). */
  rerankScored?: false;
  /** 창 일부만 채점한 줄(설계 5.4). score 는 채점한 창의 최댓값. */
  rerankPartial?: true;
  /**
   * WP-B1-10(supervisor 지시) — 아직 해소되지 않은 충돌 상대 id 목록. 옛 고정 6칸 계약을
   * 깨지 않도록 선택 칸이며, 실제로 열린 충돌이 있는 항목에만 실린다(빈 배열 대신 칸 자체를
   * 생략 — "6칸만" 계약을 그대로 지키는 기존 소비자에게 회귀가 없다). recall_context 가
   * 내부적으로 index 모드를 쓰고, instructions 가 AI 에게 index 먼저 보라고 안내하므로 이
   * 표면이 충돌을 놓치면 안 된다.
   */
  conflicts?: number[];
  /**
   * WP-B1-10R(supervisor 지시) — 원문(auto_capture 등)에 그 원문에서 추출된 자식의 열린
   * 충돌·대체된 주장을 함께 싣는다(사용자 결정 2026-09-29 1안). conflicts 와 같은 선택
   * 칸 방식 — 자식이 없거나 두 표시 모두 없으면 칸 자체를 생략한다.
   */
  originMarks?: { openConflicts: number[]; supersededClaims: Array<{ childId: number; replacementId: number }> };
  /** 활성(active)이 아닌 기억의 상태 — includeInactive 로 보일 때만 생긴다. 활성이면 칸이 없다. */
  status?: "disputed" | "superseded" | "retracted";
  /** 이 줄로 접힌 파생물 중 원본이 아닌 구성원(최종 순서, 최대 MATCHED_VIA_MAX_ITEMS 건). 없으면 칸이 없다. */
  matchedVia?: MatchedViaEntry[];
  /** matchedVia 상한 밖으로 뺀 구성원 수. 없으면 칸이 없다. */
  matchedViaOmitted?: number;
  /** 원본을 찾지 못해(또는 원본을 이번 조회에서 보일 수 없어) 파생물 그대로 실린 줄의 종류. */
  derivedKind?: DerivedKind;
}

/**
 * 첫 문장/첫 줄을 뽑는다. 순수 문자열 연산 — LLM 0.
 *
 * 문장 끝 판정은 마침표·물음표·느낌표(한국어 본문에도 그대로 쓰이는 부호) 뒤에
 * 공백이나 문자열 끝이 오는 자리다. 줄바꿈이 먼저 오면 그 줄이 첫 문장이다 —
 * 목록·제목처럼 문장 부호 없이 줄로 끊는 글이 흔하기 때문이다.
 *
 * 문장 끝을 못 찾으면 본문 전체를 후보로 돌려준다(자르기는 호출자 몫). 빈 문자열은
 * 빈 문자열 그대로 — 없는 문장을 지어내지 않는다.
 */
export function firstSentence(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) return "";

  // 줄바꿈이 문장 부호보다 먼저 나오면 그 줄이 첫 문장이다.
  const newlineAt = trimmed.search(/\r?\n/);
  // 마침표류 + (공백 | 끝). 부호 자체는 문장에 포함하므로 매치 끝이 아니라
  // 부호 위치 + 1 을 경계로 쓴다.
  const punctuation = /[.!?。？！](\s|$)/.exec(trimmed);
  const punctuationAt = punctuation ? punctuation.index + 1 : -1;

  const candidates = [newlineAt, punctuationAt].filter((i) => i > 0);
  if (candidates.length === 0) return trimmed;
  return trimmed.slice(0, Math.min(...candidates)).trim();
}

/**
 * 글자 상한으로 자른다. 상한 이하면 그대로(말줄임표 없음), 넘으면 상한 *안* 에서
 * 자르고 말줄임표를 붙인다 — 결과 길이가 상한을 절대 넘지 않는 것이 계약이다.
 */
export function truncateToCap(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return text.slice(0, cap - TRUNCATION_SUFFIX.length) + TRUNCATION_SUFFIX;
}

/**
 * `oneLine` 산출 — 청크요약 우선, 없으면 본문 첫 문장(spec C 우선순위 두 갈래).
 *
 * 요약이 있으면 사람이 읽으라고 만든 한 문장이라 첫 문장 절단보다 낫다. 요약도
 * 상한을 탄다 — 요약 길이는 생성기가 정하므로 상한을 안 걸면 토큰 산법이 열린다.
 *
 * 요약이 없으면 분류 사슬(`#키:값, …`)을 뺀 본문의 첫 문장을 쓴다(단계 E 설계 3.3) — 사슬은
 * 분류 표시라 미리보기 자리를 차지하면 본문이 안 보인다. 사슬만 있는 글이면 뺄 본문이 없으므로
 * 원문 그대로 쓴다(빈 미리보기보다 사슬이라도 보이는 편이 정직하다).
 *
 * 요약·본문이 둘 다 비면 빈 문자열이다. 가짜 문구로 채우지 않는다 — 내용이 없는
 * 기억은 목록에서도 비어 보이는 것이 정직하다.
 */
export function buildOneLine(
  content: string,
  chunkSummaryText: string | null,
): string {
  const source =
    chunkSummaryText !== null && chunkSummaryText.trim().length > 0
      ? chunkSummaryText.trim()
      : firstSentence(bodyWithoutTagChain(content));
  return truncateToCap(source, ONE_LINE_MAX_CHARS);
}

/** 분류 사슬을 뺀 본문. 빼고 나서 남는 글이 없으면(사슬만 있는 글) 원문 그대로. */
function bodyWithoutTagChain(content: string): string {
  const stripped = stripTagsForDisplay(content);
  return stripped.trim().length > 0 ? stripped : content;
}

/** 저장 날짜(createdAt)와, eventAt 이 있을 때만 사건 날짜. 둘 다 앞 10글자(YYYY-MM-DD)다. */
export function resolveIndexDates(node: RetrievalResult["node"]): { savedDate: string; eventDate?: string } {
  return {
    savedDate: node.createdAt.slice(0, 10),
    ...(node.eventAt !== null ? { eventDate: node.eventAt.slice(0, 10) } : {}),
  };
}

/** index 한 줄로 접힌 구성원 하나 — 검색기가 실제로 내놓은 노드와 그 파생 종류(원본이면 null). */
interface IndexMember {
  node: RetrievalResult["node"];
  kind: DerivedKind | null;
}

/**
 * index 한 줄의 재료. node 는 줄에 보일 노드(원본, 또는 원본을 못 찾은 파생물)다. members 는 이 줄로 접힌
 * 구성원 전부(최종 순서 — 원본 자신이 맞았으면 원본도 든다)이고, 접근 갱신과 matchedVia 가 여기서 나온다.
 * rank 는 구성원 중 최종 순서에서 맨 먼저 나온 것의 순서 근거 칸이다(판정 R55).
 */
interface IndexTarget {
  node: RetrievalResult["node"];
  rank: RowRankFields;
  members: IndexMember[];
  /** node 가 접히지 못한 파생물일 때 그 종류. */
  derivedKind?: DerivedKind;
}

/**
 * assembleIndexList 의 결과(단계 E 설계 3.2). touchIds·foldMembers 는 응답에 싣지 않는다.
 *   - touchIds: 돌려준 줄 id ∪ 그 줄의 모든 구성원 id(중복 없음). 접근 갱신 대상이다.
 *   - foldMembers: 줄 id → 그 줄로 접힌 구성원 id(최종 순서, 원본 자신이 맞았으면 원본 id 도 든다). E3 가 쓴다.
 */
export interface IndexAssembly {
  items: SearchIndexItem[];
  touchIds: number[];
  foldMembers: Map<number, number[]>;
}

/**
 * index 목록에 실릴 줄을 확정한다 — 파생물을 원본 한 줄로 접고 같은 기억을 합친다(단계 E 설계 3.3).
 *
 * **왜 필요한가**: 포인터 문구가 "이 목록의 id 로 `get_memory` 를 부르면 본문을 받는다"고 약속한다.
 * 파생물 id 가 목록에 그대로 실리면 그 약속이 깨지고(그 id 로는 원본이 아니라 조각이 온다), 같은 글의
 * 원본·청크·조각이 여러 줄을 차지해 limit 안의 다른 기억이 밀려난다.
 *
 * **원본 찾기**: 파생물 네 종류(derivedKindOf) 모두 resolveDerivedOrigins 한 함수가 묶음 조회 한 번으로
 * 찾는다(결과에 파생물이 없으면 질의 0회). 원본 본문은 getNodesByIds 배치 1회. 결과당 질의는 없다.
 *
 * **규칙**: 원본을 못 찾았거나, 원본이 이번 응답의 조회 규칙에서 허용되지 않으면(WP-B1-03 —
 * ancillary.substitutesParent) 파생물 그대로 한 줄로 두고 derivedKind 를 단다(원본 id 를 지어내지 않는다).
 * 같은 원본이 여러 구성원으로 들면 첫 등장 자리에 합치고, 줄의 순서 근거 칸(score·rerankScored·
 * rerankPartial·positionPreserved)은 첫 등장 구성원의 것을 쓴다(판정 R55 — 글끼리는 점수 내림차순이라
 * 첫 구성원이 최댓값이고, 순서는 안 뒤집힌다).
 */
async function resolveIndexTargets(
  store: SqliteMemoryStore,
  rows: readonly RankedRow[],
  ancillary: AncillaryVisibility,
): Promise<IndexTarget[]> {
  const links = resolveDerivedOrigins(store.getRawDb(), rows.map((row) => row.result.node));

  // 허용된 원본만 접기 대상으로 남긴다.
  const substituteOriginOf = new Map<number, number>();
  for (const link of links.values()) {
    if (link.originId !== null && ancillary.substitutesParent(link.derivedId, link.originId)) {
      substituteOriginOf.set(link.derivedId, link.originId);
    }
  }

  // 원본 본문을 배치 1회로 받는다 — 줄의 oneLine·날짜·memoryType 이 원본 기준이어야 목록과
  // get_memory 회신이 같은 기억을 가리킨다.
  const originNodes = await store.getNodesByIds([...new Set(substituteOriginOf.values())]);
  const originById = new Map(originNodes.map((n) => [n.id, n]));

  const out: IndexTarget[] = [];
  const slotByNodeId = new Map<number, number>();
  for (const { result: r, rank } of rows) {
    const link = links.get(r.node.id);
    const originId = substituteOriginOf.get(r.node.id);
    // 원본 행을 못 읽었으면(그 사이 지워짐) 파생물 그대로 둔다(가짜 원본을 만들지 않는다).
    const origin = originId === undefined ? undefined : originById.get(originId);
    const node = origin ?? r.node;
    const member: IndexMember = { node: r.node, kind: link?.kind ?? null };

    const slot = slotByNodeId.get(node.id);
    if (slot === undefined) {
      slotByNodeId.set(node.id, out.length);
      out.push({
        node,
        rank,
        members: [member],
        ...(origin === undefined && link !== undefined ? { derivedKind: link.kind } : {}),
      });
    } else {
      // 같은 기억 재등장 — 줄을 늘리지 않고 첫 구성원의 칸을 그대로 둔다. 구성원만 더한다.
      out[slot]!.members.push(member);
    }
  }
  return out;
}

/**
 * 줄이 될 기억(원본)의 상태가 요청한 상태 목록에 드는지 본다. index 접기와 full 의 부모 치환이 함께 쓰는 한 곳이다.
 * statuses 가 없으면(상태 한정 없음) 늘 참이다.
 */
export function matchesRequestedStatuses(
  node: MemoryNode,
  statuses: readonly SharedMemoryStatus[] | undefined,
): boolean {
  return statuses === undefined || statuses.includes(readSharedMemoryForNode(node).status);
}

/**
 * index 최종 목록을 한 번에 조립한다(단계 D 설계 7.2 / 단계 E 판정 R55·R58):
 *   ① 최종 순서 — rows 를 받은 순서 그대로 쓴다(호출자가 채점분 + 구역 안 이미지 + 상한 밖 꼬리 순으로 넘긴다).
 *   ② 접기 — 파생물을 원본 한 줄로 접고 같은 기억을 합친다(resolveIndexTargets).
 *   ③ limit 까지 자르기 — 접은 뒤 서로 다른 기억 수로 센다. 적으면 있는 만큼(다시 검색하지 않는다).
 *   ④ 접근 갱신 대상 — 자른 뒤 남은 줄의 id 와 그 줄의 모든 구성원 id(touchIds). 잘린 줄의 구성원은 넣지 않는다.
 * 성형(엔티티·요약·충돌 표시)은 자른 뒤 남은 줄에만 한다.
 */
export async function assembleIndexList(
  store: SqliteMemoryStore,
  rows: readonly RankedRow[],
  ancillary: AncillaryVisibility,
  limit: number,
  statuses?: readonly SharedMemoryStatus[],
): Promise<IndexAssembly> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`index 목록 limit 은 1 이상 정수여야 함 (받은 값 ${String(limit)})`);
  }
  const folded = await resolveIndexTargets(store, rows, ancillary);
  // 상태 한정: 검색은 맞은 노드 자신의 상태로 거르지만(청크는 active 인데 원본만 disputed 일 수 있다),
  // 접은 뒤 줄이 되는 기억은 원본이다. 요청하지 않은 상태의 원본이 끼지 않게 줄 노드의 상태로 다시 거른다.
  const targets = (statuses === undefined
    ? folded
    : folded.filter((t) => matchesRequestedStatuses(t.node, statuses))).slice(0, limit);
  const items = buildIndexItems(store, targets, ancillary);
  const foldMembers = new Map(targets.map((t) => [t.node.id, t.members.map((m) => m.node.id)]));
  const touchIds = [...new Set(targets.flatMap((t) => [t.node.id, ...t.members.map((m) => m.node.id)]))];
  return { items, touchIds, foldMembers };
}

/** 줄 노드가 아닌 구성원(맞은 파생물)을 최종 순서대로 상한까지 matchedVia 로, 나머지는 건수로. */
function matchedViaFields(target: IndexTarget): Pick<SearchIndexItem, "matchedVia" | "matchedViaOmitted"> {
  const via: MatchedViaEntry[] = [];
  let omitted = 0;
  for (const member of target.members) {
    if (member.node.id === target.node.id || member.kind === null) continue;
    if (via.length >= MATCHED_VIA_MAX_ITEMS) {
      omitted += 1;
      continue;
    }
    via.push({
      kind: member.kind,
      id: member.node.id,
      excerpt: truncateToCap(stripTagsForDisplay(member.node.content), MATCHED_VIA_EXCERPT_MAX_CHARS),
    });
  }
  return {
    ...(via.length > 0 ? { matchedVia: via } : {}),
    ...(omitted > 0 ? { matchedViaOmitted: omitted } : {}),
  };
}

/** 활성이 아닌 기억의 상태(includeInactive 로 보일 때). 활성이면 칸이 없다. */
function statusField(node: RetrievalResult["node"]): Pick<SearchIndexItem, "status"> {
  const status = readSharedMemoryForNode(node).status;
  return status === "active" ? {} : { status };
}

/**
 * 접고 자른 index 줄을 응답 항목으로 성형한다.
 *
 * **무거운 후처리는 여전히 건너뛴다**(spec C / D-D): 개념 *펼침*(이웃 1단계까지 도는
 * getNodeConceptExpansion)·인접 청크·revision 플래그·관계요약·컨텍스트 조립이 이
 * 통로에는 없다.
 *
 * **DB 접촉은 회신 1건당 고정 횟수다**(수정 1회차 — D-D 는 *결과당* 질의를 금지하고
 * 회신당 배치는 허용한다):
 *   - 파생물 → 원본 접기: 결과에 파생물이 있을 때만 계보 걷기 1회 + 원본 본문 1회(resolveIndexTargets).
 *   - 엔티티 이름: 배치 1회(getNodeConceptNamesByIds). 목록 항목 자신에 붙은 개념이라
 *     출처 판정 대상이 아니다(WP-B1-03 — 직접 개념은 유지).
 *   - 청크요약: 항목당 1회 — `oneLine` 우선순위가 요구하는 조회이고,
 *     `parent_chunk_id` 인덱스 seek 이다(idx_chunk_summaries_chunk). full 모드의
 *     applySummaries 도 같은 호출을 하므로 index 가 더 쓰는 비용이 아니다.
 *   - 청크요약 출처 판정(WP-B1-03): 요약 있는 항목이 있을 때만 자식 조회 배치 1회. 청크와
 *     그 llm_extract 자식이 모두 허용일 때만 요약을 oneLine 에 쓰고, 아니면 본문 첫 문장.
 *
 * 순서는 입력 순서 그대로다 — 하한선까지 확정된 순위를 성형이 뒤집지 않는다(접기로
 * 항목이 줄 수는 있어도 남은 것의 앞뒤는 안 바뀐다).
 */
function buildIndexItems(
  store: SqliteMemoryStore,
  targets: readonly IndexTarget[],
  ancillary: AncillaryVisibility,
): SearchIndexItem[] {
  // 엔티티 이름 — 표시 대상 id 전체를 한 질의로(접기 *뒤* 라 원본 기준 이름이 실린다).
  const entitiesByNodeId = store.getNodeConceptNamesByIds(
    targets.map((t) => t.node.id),
  );

  // 요약 우선순위가 요구하는 조회 — 없으면 null 이고 본문 첫 문장으로 떨어진다.
  const summaries = targets.map((t) => store.getChunkSummary(t.node.id));
  const admittedSummaries = ancillary.admitChunkSummaries(
    targets.filter((_, i) => summaries[i] !== null).map((t) => t.node.id),
  );

  // WP-B1-10(supervisor 지시) — 표시 대상 전체를 한 번의 일괄 질의로 조회해 N+1을 피한다.
  const targetIds = targets.map((t) => t.node.id);
  const openConflicts = listOpenConflicts(store.getRawDb(), targetIds);
  // WP-B1-10R — 원문 표시 대상에 자식 계보 표시를 함께 싣는다(같은 일괄 질의 원칙).
  const originMarks = listOriginMarks(store.getRawDb(), targetIds);

  return targets.map((t, i): SearchIndexItem => {
    const summary = summaries[i] ?? null;
    const shownSummary = summary !== null && admittedSummaries.has(t.node.id) ? summary.summaryText : null;
    const conflicts = openConflicts.get(t.node.id);
    const marks = originMarks.get(t.node.id);
    return {
      id: t.node.id,
      memoryType: t.node.memoryType,
      inputKind: readInputKind(t.node.metadata),
      oneLine: buildOneLine(t.node.content, shownSummary),
      // 개념이 안 붙은 글은 Map 에 키가 없어 빈 배열 — 진짜로 없는 상태다
      // (조회를 생략해서 비는 것이 아니라, 붙은 개념이 0개라서 빈다).
      entities: entitiesByNodeId.get(t.node.id) ?? [],
      ...resolveIndexDates(t.node),
      // 순서 근거 칸(설계 7.4): score 또는 positionPreserved·rerankScored, 그리고 rerankPartial.
      ...t.rank,
      ...statusField(t.node),
      // 열린 충돌이 있을 때만 칸을 싣는다(없으면 칸 자체 생략).
      ...(conflicts && conflicts.length > 0 ? { conflicts } : {}),
      ...(marks ? { originMarks: marks } : {}),
      ...matchedViaFields(t),
      ...(t.derivedKind !== undefined ? { derivedKind: t.derivedKind } : {}),
    };
  });
}

/**
 * body.responseMode 방어 파싱 — `"index"` 문자열일 때만 index, 그 외 전부 full.
 *
 * project·polarity 칸과 같은 방어 패턴이다(무효값은 조용히 미적용). 미지정·오타·
 * 비문자열이 전부 full 로 떨어져야 이 칸을 모르는 호출자의 응답이 byte 동일하다.
 */
export function parseResponseMode(raw: unknown): SearchResponseMode {
  return raw === "index" ? "index" : "full";
}
