/**
 * server-internal/save-input-regex.ts — regex Level 0 atomic 저장·연결 헬퍼
 * (P3 G5-a 분해 — 옛 save-input.ts 에서 이동).
 *
 * plain 갈래(saveOriginThenChunks)와 immediate 추출 갈래가 같은 규칙으로
 * regex atomic 을 원본에 merged_into 한다(입력 통로 통합 D1).
 *
 * 2026-12-08 단계 B 설계 2.2·2.4:
 *   - 조각 본문 = 매치가 든 문장 전체(cand.sentence). 그 문장이 태그를 걷어낸 본문 전체와 같으면
 *     조각을 만들지 않는다(원본과 같은 글이 두 번 검색되거나 원본에 흡수된다 — 한 문장 메모엔 조각 없음).
 *   - 조각 memoryType = 양식 갈래 표(REGEX_CATEGORY_MEMORY_TYPE). 부모 글의 memoryType 은 받지 않는다.
 *   - 조각 metadata 에 원본의 저장 종류(inputKind)를 남긴다.
 *   - AI 가 쓴 기록은 설정이 꺼져 있으면 조각도 즉시 추출도 하지 않는다(skipsAiRecordDecompose —
 *     이 판정의 한 곳. saveTextInput 파사드와 잠금 밖 준비 판정도 이 함수를 부른다).
 */

import type { SqliteMemoryStore } from "../db/store.ts";
import type { NodeProvenance } from "../memory/node-sources/source-ref.ts";
import type { RegexCandidate } from "../memory/regex-l0/extractor.ts";
import {
  REGEX_CATEGORY_MEMORY_TYPE,
  scoreToImportance,
} from "../memory/regex-l0/score-decision.ts";
import { parseTags } from "../memory/tag-extractor.ts";
import { isAiAuthoredInput } from "../memory/ai-authored.ts";
import { INPUT_KIND_METADATA_KEY, type InputKind } from "../memory/input-kind.ts";
import type { SaveTextInputArgs } from "./save-input-types.ts";
import type { AddNodeArgs } from "../db/store-internal/args-types.ts";
import type { RegexL0Extractor } from "../memory/regex-l0/extractor.ts";
import { DERIVED_RULE_METADATA_KEY, DERIVED_RULE_VERSION } from "../memory/derived-node.ts";

/** 입력의 태그 전부 — 본문 태그 + 인자 hashtags + metadata.tags(문자열만). */
function inputTags(args: SaveTextInputArgs): string[] {
  const metadataTags = args.extraMetadata?.tags;
  return [
    ...parseTags(args.content).tags,
    ...(args.hashtags ?? []),
    ...(Array.isArray(metadataTags)
      ? metadataTags.filter((tag): tag is string => typeof tag === "string")
      : []),
  ];
}

/**
 * 이 입력은 정규식 조각·즉시 추출로 다시 쪼개지 않는다 — AI 가 쓴 기록(플랫폼 mcp 또는 #AI기록 태그)이고
 * 설정 extractor.aiRecords.decompose 가 켜져 있지 않다(계획서 P1, 설계 2.4). 의도된 건너뜀이라 실패가 아니다.
 */
export function skipsAiRecordDecompose(args: SaveTextInputArgs): boolean {
  if (args.aiRecordsDecompose === true) return false;
  return isAiAuthoredInput({ platform: args.source, tags: inputTags(args) });
}

/** 조각 문장과 본문 전체를 견주는 꼴 — NFC 정규화 + 앞뒤 공백 제거(content_hash 와 같은 정규화). */
function comparableText(text: string): string {
  return text.normalize("NFC").trim();
}

/**
 * Task 6 — regex Level 0 atomic 저장 + raw(원본) 연결. memories.ts linkRegexAtomics
 * 헬퍼를 그대로 이식한다(입력 통로 통합 D1 — /memories·/ingest 글 둘 다 같은 규칙).
 *
 * 동작:
 *   - candidates 중 저장 대상(decision !== 'ignore' = metadata !== null) 만 추린다.
 *     ignore 후보(metadata===null)는 atomic 노드를 형성하지 않으므로 제외.
 *   - 각 후보를 atomic 노드로 store.addNode (importance=scoreToImportance(finalScore),
 *     polarity 칸 직접 기재, metadata=buildRegexMetadata 산출, sourceType=auto_capture).
 *     pending_review 후보도 *저장은 함* — metadata 에 이미 pending_review:true /
 *     auto_stored:false 들어있음(검색 비노출은 store 후처리 책임).
 *   - atomic 은 원문의 파생이다(provenance derived, merged_into / regex). 원본으로 가는 계보
 *     엣지는 저장소 흡수 규칙(node-absorption.ts)이 atomic 저장과 같은 트랜잭션에서 쓴다 —
 *     새 atomic 이든, 같은 본문의 기존 노드에 흡수됐든(그 노드 → 원본 엣지). 흡수한 노드가
 *     원본 자신이거나 원본의 계보 조상이면 엣지를 만들지 않는다(WP-B1-20T 설계 3.6). 원본 노드는
 *     항상 보존.
 *   - 중복 정합(사용자 결정 #3): store.addNode 의 content_hash 정확-중복 흡수(P0-A)가
 *     *정확히 같은* 정규화 내용의 atomic 을 한 노드로 합친다. 미세하게 다른(공백·표현)
 *     atomic 은 여전히 별 노드다 — 정확 중복만 흡수하고 근사(sim≥0.99)는 이번 범위
 *     밖이다(spec §9.3). 벡터 dedup(sim≥0.99 bump)은 extractor 의 atomic 저장 경로에만
 *     있고 addNode 에는 없다 — 별 dedup 단계 추가 안 함(content_hash 흡수로 충분).
 *
 * @returns 저장된 atomic 노드 id 배열 (ignore 제외).
 */
async function linkRegexAtomics(
  store: SqliteMemoryStore,
  originNodeId: number,
  candidates: RegexCandidate[],
  inputKind: InputKind | undefined,
  projectId: string | null,
): Promise<number[]> {
  const provenance = regexFragmentProvenance(originNodeId);
  const storedIds: number[] = [];
  for (const args of regexFragmentNodeArgs(candidates, inputKind, projectId)) {
    storedIds.push(await store.addNode({ ...args, provenance }));
  }
  return storedIds;
}

/** 정규식 조각의 출처 — 원본의 파생(merged_into / regex). */
export function regexFragmentProvenance(originNodeId: number): NodeProvenance {
  return { kind: "derived", parentId: originNodeId, relation: "merged_into", edgeProvenance: "regex" };
}

/**
 * 정규식 조각 노드 인자(출처 칸 제외) — 저장(linkRegexAtomics)과 파생물 다시 만들기(memory/derived-rebuild/)가 같은 모양을
 * 쓴다. 출처는 부르는 쪽이 regexFragmentProvenance 로 붙인다(chunkNodeArgs·chunkProvenance 와 같은 나눔). ignore 후보
 * (metadata null)는 조각을 만들지 않아 뺀다. metadata 에 지금 파생물 규칙 판(DERIVED_RULE_METADATA_KEY, 2026-12-08 단계 F
 * 설계 3.2)을 적는다.
 */
export function regexFragmentNodeArgs(
  candidates: readonly RegexCandidate[],
  inputKind: InputKind | undefined,
  projectId: string | null,
): AddNodeArgs[] {
  const out: AddNodeArgs[] = [];
  for (const cand of candidates) {
    // ignore 후보는 metadata null — atomic 노드 형성 안 함(저장 대상 제외).
    if (cand.metadata === null) continue;
    out.push({
      content: cand.sentence,
      sourceType: "auto_capture",
      importance: scoreToImportance(cand.finalScore),
      polarity: cand.polarity,
      // RegexMetadata 는 named-key interface 라 Record<string, unknown> 인덱스
      // 시그니처가 없다 — 객체 spread 로 plain object 화해 addNode metadata 칸에
      // 정합시킨다. spec 4.2 칸은 그대로 보존된다.
      metadata: {
        ...cand.metadata,
        ...(inputKind !== undefined ? { [INPUT_KIND_METADATA_KEY]: inputKind } : {}),
        [DERIVED_RULE_METADATA_KEY]: DERIVED_RULE_VERSION,
      },
      memoryType: REGEX_CATEGORY_MEMORY_TYPE[cand.category],
      project_id: projectId,
    });
  }
  return out;
}

/**
 * 태그를 걷어낸 본문의 정규식 조각 후보 — 문장이 본문 전체와 같은 후보는 뺀다(설계 2.2, 판정 R6). 실패를 삼키지 않는다:
 * 저장 통로는 extractRegexCandidates 가 감싸 원본 저장을 이어 가고, 파생물 다시 만들기는 그대로 실패로 센다.
 */
export function regexFragmentCandidates(content: string, regexL0: RegexL0Extractor): RegexCandidate[] {
  const cleanContent = parseTags(content).cleanContent;
  if (cleanContent.length === 0) return [];
  const wholeBody = comparableText(cleanContent);
  return regexL0.extract(cleanContent).candidates.filter((cand) => comparableText(cand.sentence) !== wholeBody);
}

/**
 * Task 6 — regex Level 0 단계를 한 번 가동해 후보를 추출한다. regexEnabled +
 * regexL0 가용 동시 만족 시에만. extract 는 순수(LLM/임베딩/네트워크 0, ~0.03ms).
 * 실패 시 구체 warn 후 빈 배열 회신 — regex 단계 실패가 원본 저장을 가로막지 않게
 * 한다(silent fallback 금지 정신 정합: 삼킴 안 함, 구체 로그 후 원본 저장 자연 진행).
 *
 * 양식 정밀화 spec §5.3(R3) — 추출 입력을 cleanContent(해시태그 제거)로 정제한다.
 * args.content 원문을 그대로 넘기면 `#나 한국어 응답을 선호한다` 같은 입력의 `#나` 가
 * 추출 조각에 섞인다. immediate LLM 갈래가 이미 쓰는 parseTags 를 그대로 재사용해 단일
 * 출처를 둔다. cleanContent 가 빈 문자열(`#만화` 만 입력 — 태그만 있는 글)이면 추출
 * 단계를 건너뛰고 빈 배열을 회신한다(태그만 있는 글은 atomic 조각 대상이 아니다).
 * 원본 노드 content 통째 저장은 이 정제와 무관하게 그대로다(불변식 A).
 *
 * AI 가 쓴 기록을 쪼개지 않는 설정(skipsAiRecordDecompose)이면 추출하지 않는다 — 의도된 건너뜀이다.
 * 문장이 태그를 걷어낸 본문 전체와 같은 후보는 뺀다(설계 2.2, 판정 R6).
 */
export function extractRegexCandidates(args: SaveTextInputArgs): RegexCandidate[] {
  if (args.regexEnabled !== true || !args.regexL0) return [];
  if (skipsAiRecordDecompose(args)) return [];
  try {
    return regexFragmentCandidates(args.content, args.regexL0);
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    console.warn(
      `[saveTextInput] regex Level 0 추출 실패 (${errMsg}) — regex atomic 없이 원본 저장 진행`,
    );
    return [];
  }
}

/**
 * Task 6 — regex atomic 저장 + 원본 연결을 실패 격리해 가동한다. 후보 0이면 즉시 [].
 * 저장 실패 시 구체 warn 후 [] 회신 — regex 단계 실패가 원본 보존을 깨지 않게 한다.
 */
export async function linkRegexAtomicsSafe(
  store: SqliteMemoryStore,
  originNodeId: number,
  candidates: RegexCandidate[],
  inputKind: InputKind | undefined,
  projectId: string | null,
): Promise<number[]> {
  if (candidates.length === 0) return [];
  try {
    return await linkRegexAtomics(
      store,
      originNodeId,
      candidates,
      inputKind,
      projectId,
    );
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    console.warn(
      `[saveTextInput] regex atomic 저장 실패 (${errMsg}) — 원본 ${originNodeId} 는 보존, regex atomic 없이 진행`,
    );
    return [];
  }
}
