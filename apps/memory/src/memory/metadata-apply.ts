/**
 * metadata-apply.ts — Phase 7 갈래 1: 추출 후 한 atomic 의 *명시* 메타를
 * 실제 그래프·칸에 적용한다("명시 = 자동").
 *
 * Task 3 추출기가 atomic 마다 place / person / eventDateText 를 출력하면,
 * 이 글루가 셋을 받아:
 *  - 장소  → store.setPlace(nodeId, value, "system") — 출처 가드(direct 보호)를 거쳐
 *           concept(장소)→concept(value) 위계만 만든다(활용 단계2 ③·C-1 수정). 추출
 *           장소는 1급 places 행으로 승격하지 않는다(거짓 엔티티 방지) — 직접 입력
 *           direct 가 이미 있으면 거부돼 안 덮는다(spec §5.1).
 *  - 사람  → 기존 사람 신원이 정확히 1명으로 조회될 때만
 *           node_person_edges relation='mentions' 연결
 *           (작성자 authored_by 와 *구분* — 여기는 문장에 언급된 사람)
 *  - 날짜  → event-date.ts extractIngestEventDate(메모 저장 전용)로 ISO 환산 → store.setEventAt.
 *           연도 없는 "1월 5일"·"1/5" 가 가장 구체적이면 비워 두고 정리 AI 가 채운다.
 *
 * 좁은 store 인터페이스(MetadataApplyStore)만 받아 단위 검증을 쉽게 한다.
 *
 * graceful-degradation 정합:
 *  - 메타가 전부 없으면 store 호출 0 (no-op — 정직한 빈 결과).
 *  - 한 항목 적용이 실패해도 노드 저장·다른 메타는 진행한다. 단 실패는
 *    console.warn 으로 *식별자(nodeId·항목)* 를 남기고 진행 — 빈 값으로
 *    위장하거나 조용히 삼키지 않는다(silent swallow 금지).
 *
 * 중복 장소("땡병원" vs "땡 병원")는 기존 0.95 개념 합치기 게이트
 * (mergeConceptAlias)에 맡긴다 — 여기서 별도 중복 처리를 하지 않는다.
 *
 * person 신원 계약: 의미추출 후처리는 사람을 생성하지 않는다. 기존 사람 목록에서
 * 본명/별칭이 정확히 1명으로 닫힐 때만 mentions 엣지를 추가한다. 후보 없음,
 * 후보 여럿, 캐릭터/마스코트/봇처럼 정황 판단이 필요한 경우는 비워 두고
 * 데이터 정리 AI 의 person_link 단계가 기존 personId 중에서만 제안/연결한다.
 */

import { extractIngestEventDate } from "./event-date.ts";
import type { FieldSource } from "./field-provenance.ts";
import type { SetPlaceResult } from "./place-provenance-flow.ts";
import type { Person, PersonRelation } from "./types.ts";
import type { ExtractedItem } from "./extractor.ts";
import {
  normalizePersonNameForPolicy,
  personBlockSetOf,
  type ExtractionFieldLocks,
} from "./extraction-context.ts";

// ── 모듈 상수 (하드코딩 금지 — 한곳에 격리) ──────────────────────────────────

/**
 * 장소 메타를 담는 분류 카테고리 이름. 추출(system)·추론(inferred) 장소가 concept 위계
 * (concept(장소)→concept(value))로 합류할 때 store.addClassificationTag 의 category 인자
 * 단일 출처다. setPlaceFlow 의 system/inferred 갈래가 이 값을 재사용해 같은 카테고리로
 * 합류시킨다(값을 흩어 적지 않는다·C-1 수정 후 복원).
 */
export const PLACE_CLASSIFICATION_CATEGORY = "장소";

/**
 * 문장에 *언급된* 사람을 잇는 엣지 relation. 작성자(authored_by)와 *구분*된다.
 * PersonRelation = "mentions" | "authored_by" 중 mentions.
 */
export const MENTION_PERSON_RELATION: PersonRelation = "mentions";

/**
 * 옛 언급 사람 신원의 external_refs 네임스페이스.
 * 후처리는 더 이상 이 값으로 사람을 생성하지 않는다.
 */
export const MENTION_PERSON_SOURCE = "mention";

// ── 좁은 store 인터페이스 ────────────────────────────────────────────────────

/**
 * 이 글루가 쓰는 store 메서드만 노출. SqliteMemoryStore 가 전부 구현한다.
 * (mock 클래스를 위한 인터페이스가 아니라 의존면을 좁히는 용도 — 테스트는
 *  실 SqliteMemoryStore 를 그대로 넘긴다.)
 */
export interface MetadataApplyStore {
  setPlace(
    nodeId: number,
    value: string,
    source: FieldSource,
  ): Promise<SetPlaceResult>;
  findUniquePersonByNameOrAlias(name: string): Promise<{
    person: Person | null;
    ambiguous: boolean;
  }>;
  addNodePersonEdge(
    nodeId: number,
    personId: string,
    relation: PersonRelation,
    provenance: "llm_extract",
    sourceNodeId: number,
  ): Promise<boolean>;
  setEventAt(
    nodeId: number,
    eventAt: string,
    source: FieldSource,
  ): Promise<boolean>;
}

export interface ApplyMetadataArgs {
  /** 방금 저장된 atomic 노드 id. */
  nodeId: number;
  /** 추출된 atomic — place / person / eventDateText / content 사용. */
  item: ExtractedItem;
  /** 등록 기준점(노드 생성 시각). 날짜 환산은 이 now 기준 — 주입 필수. */
  now: Date;
  /** 해시태그/직접 입력으로 확정돼 LLM 이 덮거나 경쟁하면 안 되는 필드. */
  locks?: ExtractionFieldLocks;
  /** person 으로 저장하면 안 되는 이름 후보(자기지시어, 명시 alias 등). */
  blockedPersonNames?: readonly string[];
  /** 해시태그/직접 입력으로 이미 확정된 사람 이름. 중복 mention 생성을 막는다. */
  explicitPersonNames?: readonly string[];
}

export interface ApplyMetadataResult {
  /** 장소 분류 태그가 적용됐는지. */
  placeApplied: boolean;
  /** 연결된 사람 신원 id 목록(실패·빈 이름은 제외). */
  personIds: string[];
  /** 적용된 event_at ISO(없으면 null). */
  eventAtApplied: string | null;
}

// ── 공개 API ─────────────────────────────────────────────────────────────────

/**
 * 한 atomic 의 명시 메타(장소·언급 사람·이벤트 날짜)를 적용한다.
 *
 * 세 분기는 서로 독립이고 각자 try/catch 로 격리된다 — 한 분기 실패가 다른
 * 분기나 노드 저장을 막지 않는다. 실패는 console.warn 으로 nodeId·항목을
 * 남기고 진행한다(silent swallow 금지).
 */
export async function applyExtractedMetadata(
  store: MetadataApplyStore,
  args: ApplyMetadataArgs,
): Promise<ApplyMetadataResult> {
  const { nodeId, item, now, locks } = args;
  const result: ApplyMetadataResult = {
    placeApplied: false,
    personIds: [],
    eventAtApplied: null,
  };

  // ── 1. 장소 → setPlace(system·출처 가드) ──────────────────────────────────
  // 추출기가 뽑은 명시 place 라 출처는 system(event_at 이 setEventAt(…, "system")
  // 인 정합 — 규칙 추출 성격). setPlace 의 system 갈래는 concept(장소)→concept(value)
  // 위계만 만든다(1급 places 행은 안 만듦·거짓 엔티티 방지·C-1). 직접 입력(direct)이
  // 이미 있으면 source-conflict 로 거부돼 wrote=false — 덮어쓰기 0·정직하게 남긴다
  // (빈 값 위장·silent 아님).
  const place = item.place?.trim();
  if (place && !locks?.place && isExplicitPlaceMention(item.content, place)) {
    try {
      const res = await store.setPlace(nodeId, place, "system");
      result.placeApplied = res.wrote;
      if (!res.wrote) {
        console.warn(
          `[metadata-apply] place 추출값 skip(이미 더 높은 출처) nodeId=${nodeId} place=${JSON.stringify(place)}`,
        );
      }
    } catch (err) {
      console.warn(
        `[metadata-apply] place 적용 실패 nodeId=${nodeId} place=${JSON.stringify(place)}: ${errMessage(err)}`,
      );
    }
  } else if (place && !locks?.place) {
    console.warn(
      `[metadata-apply] place 추출값 skip(본문 내 장소 표지 없음) nodeId=${nodeId} place=${JSON.stringify(place)}`,
    );
  }

  // ── 2. 언급된 사람 → 기존 사람 정확 매칭일 때만 mentions 엣지 ─────────────
  const blockedPersons = personBlockSetOf(args);
  if (!locks?.person) {
    for (const rawName of item.person ?? []) {
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (!name || blockedPersons.has(normalizePersonNameForPolicy(name))) {
        continue;
      }
      try {
        const lookup = await store.findUniquePersonByNameOrAlias(name);
        if (!lookup.person || lookup.ambiguous) {
          if (lookup.ambiguous) {
            console.warn(
              `[metadata-apply] person 연결 skip(후보 모호) nodeId=${nodeId} person=${JSON.stringify(name)}`,
            );
          }
          continue;
        }
        await store.addNodePersonEdge(
          nodeId,
          lookup.person.personId,
          MENTION_PERSON_RELATION,
          "llm_extract",
          nodeId,
        );
        if (!result.personIds.includes(lookup.person.personId)) {
          result.personIds.push(lookup.person.personId);
        }
      } catch (err) {
        console.warn(
          `[metadata-apply] person 적용 실패 nodeId=${nodeId} person=${JSON.stringify(name)}: ${errMessage(err)}`,
        );
      }
    }
  }

  // ── 3. 이벤트 날짜 → 정규식 1단 ISO 환산 → event_at ────────────────────────
  // 모델이 준 날짜 토막(eventDateText)이 있고 그 문자열이 content 에 *실제로 들어 있을 때만*
  // 그 토막을 now 기준으로 환산한다(2026-12-08 단계 B 설계 4.2 5번). 토막이 없거나 본문에 없는
  // 토막(작은 모델이 지어내거나 ISO 로 바꿔 쓴 것)이면 날짜를 채우지 않는다 — 본문 전체를 훑어
  // 아무 날짜나 잡으면 그 문장의 사건과 무관한 날짜가 사건 날짜가 되기 때문이다. 놓친 날짜는
  // 정리 AI(entity_register 단계)가 문맥으로 채운다.
  // 가장 구체적인 표현이 연도 없는 "5월 12일"·"5/12" 이면 저장한 해를 연도로 지어내지
  // 않고 비워 둔다(docs/decisions/2026-10-16-yearless-date-cleanup-spec.md 3.1).
  // null 은 "닫힌 날짜 없음" 정직한 결과라 setEventAt 호출 안 함(빈 값 위조 아님).
  const rawFragment = item.eventDateText?.trim();
  if (rawFragment && item.content.includes(rawFragment) && !locks?.eventDate) {
    try {
      const iso = extractIngestEventDate(rawFragment, now);
      if (iso !== null) {
        await store.setEventAt(nodeId, iso, "system");
        result.eventAtApplied = iso;
      }
    } catch (err) {
      console.warn(
        `[metadata-apply] event_at 적용 실패 nodeId=${nodeId} src=${JSON.stringify(rawFragment.slice(0, 80))}: ${errMessage(err)}`,
      );
    }
  }

  return result;
}

/**
 * 장소 바로 뒤에 오면 장소로 보는 말. "에"·"로"·"으로" 는 여기 없다 — "회의에 늦었다"처럼
 * 장소가 아닌 말에도 붙으므로, 그 뒤에 이동·머묾 말(PLACE_ARRIVAL_VERB_STEMS)이 올 때만 본다.
 */
export const PLACE_MARKERS_AFTER: readonly string[] = ["에서", "근처", "주변", "쪽"];

/** 장소 뒤 "에/로/으로" 다음에 오면 장소로 보는 이동·머묾 말 앞부분. */
export const PLACE_ARRIVAL_VERB_STEMS: readonly string[] = [
  "갔", "가서", "가기", "가려", "왔", "와서", "오기", "도착", "들렀", "들러", "머물", "묵", "살",
];

/**
 * "에/로/으로" 갈래의 조사. 긴 것부터 본다 — "으로" 를 "로" 보다 먼저 봐야 "부산으로" 가
 * "부산" + "으로" 로 읽힌다.
 */
const PLACE_ARRIVAL_PARTICLES: readonly string[] = ["으로", "에", "로"];

/**
 * 본문이 place 를 장소로 분명히 말하는가(2026-12-08 단계 B 설계 4.2·4.3). 본문에서 place 가
 * 나오는 자리마다 다음 셋 중 하나면 참이다.
 *   1. 바로 뒤가 PLACE_MARKERS_AFTER 중 하나("카페에서").
 *   2. 바로 뒤가 "에/로/으로" 이고 그다음 말의 앞부분이 PLACE_ARRIVAL_VERB_STEMS 중 하나("부산에 갔다").
 *      그다음 말 앞부분만 보므로 "부산으로 이사해 살았다"는 거짓이다.
 *   3. 바로 앞이 "장소:"·"위치:" 같은 이름표("장소: 서울").
 * 잘못 채우는 것보다 비우는 쪽을 고른 규칙이라 진짜 장소를 놓치는 경우가 있다.
 */
export function isExplicitPlaceMention(content: string, place: string): boolean {
  const normalizedContent = normalizeInlineText(content);
  const normalizedPlace = normalizeInlineText(place);
  if (!normalizedContent || !normalizedPlace) return false;

  for (const index of findAllIndexes(normalizedContent, normalizedPlace)) {
    const after = normalizedContent.slice(index + normalizedPlace.length);
    const before = normalizedContent.slice(0, index);
    if (hasPlaceMarkerAfter(after) || hasLocationLabelBefore(before)) {
      return true;
    }
  }
  return false;
}

function normalizeInlineText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function findAllIndexes(haystack: string, needle: string): number[] {
  const indexes: number[] = [];
  let from = 0;
  while (from < haystack.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    indexes.push(index);
    from = index + Math.max(needle.length, 1);
  }
  return indexes;
}

function hasPlaceMarkerAfter(afterPlace: string): boolean {
  const text = afterPlace.trimStart();
  if (PLACE_MARKERS_AFTER.some((marker) => text.startsWith(marker))) return true;
  const particle = PLACE_ARRIVAL_PARTICLES.find((candidate) => text.startsWith(candidate));
  if (particle === undefined) return false;
  const nextWord = text.slice(particle.length).trimStart();
  return PLACE_ARRIVAL_VERB_STEMS.some((stem) => nextWord.startsWith(stem));
}

function hasLocationLabelBefore(beforePlace: string): boolean {
  return /(?:장소|위치)\s*[:：은는]?\s*$/.test(beforePlace);
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
