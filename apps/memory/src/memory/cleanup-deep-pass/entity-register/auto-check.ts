/**
 * entity-register/auto-check.ts — 바로 반영(autoApply)하기 전 코드 검사(2026-12-08 단계 F 설계 8.2).
 * AI 가 뽑은 이름이 본문에 "들어 있기만" 해서는 바로 반영하지 않는다. 네 검사 중 하나라도 걸리면 판정은
 * 사용자 확인 제안(사유 auto_check_failed)으로 내려간다. autoApply 가 꺼져 있으면 이 검사는 쓰이지 않는다.
 * DB 를 모른다 — 메모의 AI 기록 여부는 입력으로 받는다.
 */
import { ENTITY_REGISTER_GATE_SOURCE, shouldCreateEntityRow } from "../../entity-row-gate.ts";
import { isMidChainNode } from "../../entity-placement-loop-internal/chain-structure.ts";
import { isPlacementType, type PlacementTypeName } from "../../concept-type-vocabulary.ts";
import { ENTITY_REGISTER_LIMITS } from "./constants.ts";

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * 이름이 낱말의 시작에 한 번이라도 나오는가. 모든 등장 위치의 바로 앞 글자가 문자·숫자이면(낱말 안쪽에서만
 * 맞은 경우, 예: "무지개의원" 안의 "개의") false. 본문 맨 앞이나 공백·기호 뒤 등장이 하나라도 있으면 true.
 * content 는 호출부가 normalizeName 한 본문이다(이름도 같은 정규화를 거쳤다).
 */
export function appearsAtWordStart(content: string, name: string): boolean {
  let from = 0;
  for (;;) {
    const at = content.indexOf(name, from);
    if (at < 0) return false;
    if (at === 0) return true;
    // 앞 글자를 코드 포인트 단위로 읽는다(이모지 등 두 칸짜리 글자도 한 글자로).
    const prev = [...content.slice(Math.max(0, at - 2), at)].pop()!;
    if (!LETTER_OR_DIGIT.test(prev)) return true;
    from = at + 1;
  }
}

export interface AutoCheckInput {
  type: string;
  name: string;
  /** judge 가 normalizeName 한 본문. */
  content: string;
  /** 정규화 전 메모 본문 — 사슬 중간 마디 판정이 apply.ts 와 같은 입력을 쓰도록. */
  rawContent: string;
  /** 새 항목을 만드는 경로인가(연결 경로는 폴더 단어 검사를 받지 않는다). */
  creating: boolean;
  memoAiAuthored: boolean;
}

/** 바로 반영하면 안 되는 이유가 하나라도 있으면 true. */
export function autoApplyBlocked(input: AutoCheckInput): boolean {
  if (input.memoAiAuthored) return true;
  if ([...input.name].length < ENTITY_REGISTER_LIMITS.minSimilarNameChars) return true;
  if (!appearsAtWordStart(input.content, input.name)) return true;
  if (input.creating && isPlacementType(input.type)) {
    // 사용자 종류(배치 타입이 아닌 종류)는 shouldCreateEntityRow 가 던지므로 배치 타입일 때만 부른다.
    const gate = shouldCreateEntityRow({
      typeName: input.type as PlacementTypeName, candidateName: input.name, source: ENTITY_REGISTER_GATE_SOURCE,
      hasAttributes: false, subcategory: null, isMidChainNode: isMidChainNode(input.name, input.rawContent),
    });
    if (!gate.create) return true;
  }
  return false;
}
