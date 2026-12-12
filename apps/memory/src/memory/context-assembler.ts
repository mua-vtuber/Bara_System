/**
 * ContextAssembler — converts retrieved memories into LLM prompt context.
 *
 * Takes a sorted list of `RetrievalResult` from HybridRetriever and emits
 * a memory block string that fits within a caller-supplied token budget.
 *
 * Scope (Phase 1):
 *   - Memory block formatting only. System prompt / user content are the
 *     caller's responsibility (API handler / extractor / bot adapter).
 *   - No entity profile block: entity_profiles table isn't in the v1
 *     schema yet. When that consumer arrives we can extend this assembler
 *     to take an `entity?: EntityProfile` and reintroduce the old
 *     multi-component budget redistribution logic.
 *
 * Format mirrors the old Python assembler so LLM prompt regressions are
 * minimal, plus a context marker (T11 — spec B) so the consuming LLM can
 * cite exactly which memory a claim came from:
 *   [관련 기억]
 *   - [#<id> <유형> <날짜>] {content} [중요]              ← importance >= 0.8
 *   - [#<id> <유형> <날짜>] {content} [미확인]            ← confidence < 0.6
 *   - [#<id> <유형> <날짜>] {content} [중요] [미확인]     ← both
 *   출처: #<id> #<id> ...
 *
 * recall_context 만 쓰는 모양(단계 E 설계 7.3·판정 R94, perMemoryCap·stripTags·matchedParts):
 *   - [#<원본 id> <유형> <날짜>] [맞은 부분 #<파생 id> ... 외 N] {…구성원 글… … …구성원 글…} [잘림 — 전체는 get_memory #<원본 id>]
 *   구성원 고르기·몫 나누기·질의어 주변 남기기는 context-excerpt.ts 가 정한다.
 *
 * The marker is always on — no legacy no-marker format (spec: 두 형식 병존
 * 금지). <유형> is the 한글 이름 of the server-written inputKind when it has one
 * (INPUT_KIND_DISPLAY_LABELS, 단계 E 7.3); otherwise it prefers the capture 분류 태그
 * (결정/아이디어/질문/선호, see CAPTURE_TAG_SET below) over memoryType because the tag
 * is more specific when the node carries one. <날짜> is the date part of eventAt if present,
 * else createdAt (COALESCE semantics, matching the search-side date filter).
 *
 * Port of backend/app/services/memory/context_assembler.py limited to the
 * memory formatting branch.
 *
 * Injection fence (T12 — spec I): the whole assembled block (header +
 * lines + Source List) is wrapped in `<memory-context>`...`</memory-context>`
 * with a notice line telling the consuming LLM this is recalled memory, not
 * new instructions. The fence is applied here, at assembly/reply time only —
 * it is never persisted. Every included memory's content also passes through
 * the shared `sanitizeFenceBreakout` (context-fence.ts) right before
 * formatting, defending pre-existing rows that were stored before this guard
 * existed (a store-path guard alone can't cover that case). The fence
 * overhead (2 tags + notice) is counted in the token budget by re-measuring
 * the fenced prospective block on every candidate, same recompute-the-whole-
 * string approach as the Source List accounting below.
 */

import { estimateTokens } from "./token-counter.ts";
import { sanitizeFenceBreakout, wrapInFence } from "./context-fence.ts";
import type { RetrievalResult, RetrievalSource } from "./retriever.ts";
import { isCurrentMemory, matchesMemoryScope, readSharedMemory, type ResolvedMemoryScope } from "./shared-memory-contract.ts";
import { INPUT_KIND_DISPLAY_LABELS, readInputKind } from "./input-kind.ts";
import { stripTagsForDisplay } from "./tag-extractor.ts";
import { excerptAroundQuery, selectMatchedParts, splitPartsBudget, type MatchedPart } from "./context-excerpt.ts";

export type ContextMemory = Pick<RetrievalResult, "node" | "sources"> & {
  /**
   * WP-B1-10(SL-3 표시) — 아직 해소되지 않은 충돌 상대 기억의 id 목록(memory/open-conflicts.ts
   * listOpenConflicts). 호출자가 채워 넘기지 않으면(recall_context 미배선 경로 등) undefined로
   * 취급해 태그를 붙이지 않는다 — 정직한 생략이지 거짓 "충돌 없음"이 아니다.
   */
  conflicts?: readonly number[];
  /**
   * WP-B1-10R — 이 기억이 원문(auto_capture 등)일 때, 그 원문에서 추출된 자식의 열린 충돌·
   * 대체된 주장 표시(memory/open-conflicts.ts listOriginMarks). 호출자가 채워 넘기지 않으면
   * undefined로 취급해 태그를 붙이지 않는다(정직한 생략).
   */
  originMarks?: { openConflicts: readonly number[]; supersededClaims: readonly { childId: number; replacementId: number }[] };
  /**
   * 단계 E 설계 7.3(판정 R94) — index 검색에서 이 기억(원본) 한 줄로 접힌 구성원(고르기 전, 최종 순서 =
   * 점수 높은 순). 원본 자신이 맞았으면 원본도 든다. 있으면 node.content 대신 고른 구성원 글을 싣고 줄 머리
   * 뒤에 "[맞은 부분 #…]" 을 붙인다(selectMatchedParts). recall_context 만 채운다.
   */
  matchedParts?: readonly MatchedPart[];
};

/** Importance threshold above which a memory gets the [중요] marker. */
export const IMPORTANCE_HIGH = 0.8;

/** Confidence threshold below which a memory gets the [미확인] marker. */
export const CONFIDENCE_LOW = 0.6;

/**
 * WP-B1-10(SL-3 표시) — 아직 해소되지 않은 충돌 상대가 있을 때 붙는 태그. 기존
 * "[근거 미확인]"과 같은 방식의 상수(문구 고정, 단일 출처). 상대 본문은 싣지 않고 id만
 * 적는다. 단계 C 뒤 기본 충돌 방식(표시만, flag)에서는 두 기억이 모두 active 로 남아 결과에
 * 함께 오르고 이 태그로 서로를 가리킨다. 옛 방식(hide)을 고른 경우에만 새 쪽이 disputed 가 돼
 * 기본 결과에서 빠진다.
 */
export function conflictTag(conflicts: readonly number[]): string {
  return conflicts.map((id) => `[충돌 후보 #${id} — 사용자 확인 필요]`).join(" ");
}

/**
 * WP-B1-10R(사용자 결정 2026-09-29, 1안) — 원문에서 추출된 자식이 supersede돼 대체됐을 때
 * 붙는 태그. "#child → #replacement" 형식으로 어느 자식이 어떤 기억으로 대체됐는지 밝힌다.
 * 대체 기억 본문은 싣지 않는다(id만 — conflictTag와 같은 방식).
 */
export function supersededClaimTag(claims: readonly { childId: number; replacementId: number }[]): string {
  return claims.map((c) => `[대체된 주장 #${c.childId} → #${c.replacementId}]`).join(" ");
}

/**
 * WP-B1-10R — 원문의 자식 계보 표시(originMarks)를 태그 문자열들로 만든다. 열린 충돌은
 * conflictTag 와 같은 문구를 재사용하고(상대가 자식이든 원문 자신이든 사용자에게는 같은
 * "충돌 후보" 개념), 대체된 주장은 supersededClaimTag 가 만든다. 둘 다 없으면 빈 배열.
 */
export function originMarkTags(
  marks: { openConflicts: readonly number[]; supersededClaims: readonly { childId: number; replacementId: number }[] } | undefined,
): string[] {
  if (!marks) return [];
  const tags: string[] = [];
  if (marks.openConflicts.length > 0) tags.push(conflictTag(marks.openConflicts));
  if (marks.supersededClaims.length > 0) tags.push(supersededClaimTag(marks.supersededClaims));
  return tags;
}

/** Header that opens the memory block. Stable so LLM prompt-engineers can match against it. */
export const MEMORY_BLOCK_HEADER = "[관련 기억]";

/**
 * Label that opens the Source List trailer line, e.g. "출처: #482 #517".
 * Stable so LLM prompt-engineers can match against it (mirrors
 * MEMORY_BLOCK_HEADER's exported-constant contract).
 */
export const SOURCE_LIST_LABEL = "출처:";

/**
 * The 4 capture 분류 태그 strings written to node.metadata.tags by the
 * save_decision/save_idea/save_question/save_preference MCP tools
 * (CAPTURE_TOOLS in mcp/tools-capture.ts). 단계 E 설계 7.3 — 값은
 * memory/input-kind.ts 의 INPUT_KIND_DISPLAY_LABELS(null 아닌 값)에서 만든다(두 벌 금지).
 * mcp/tools-capture.ts 는 MCP SDK 와 저장 경로를 끌어오므로 memory 층인 이 파일은 그것을
 * 가져오지 않는다(역import 금지). mcp/server.test.ts 가 이 집합과 CAPTURE_TOOLS 태그가 같은지 본다.
 */
export const CAPTURE_TAG_SET: ReadonlySet<string> = new Set(
  Object.values(INPUT_KIND_DISPLAY_LABELS).filter((label): label is string => label !== null),
);

/**
 * Resolve the <유형> marker segment. 단계 E 설계 7.3 — 서버가 적은 저장 종류(inputKind)에
 * 한글 이름이 있으면 그것을 쓴다. 이름이 없거나(general·memo) inputKind 가 없는 옛 글이면
 * 지금 규칙: 노드 태그에 능동 저장 분류 태그가 있으면 그것, 없으면 memoryType.
 */
function resolveMarkerType(node: RetrievalResult["node"]): string {
  const inputKind = readInputKind(node.metadata ?? {});
  const label = inputKind === null ? null : INPUT_KIND_DISPLAY_LABELS[inputKind];
  if (label !== null) return label;
  const tags = node.metadata?.tags;
  if (Array.isArray(tags)) {
    const hit = tags.find((t): t is string => typeof t === "string" && CAPTURE_TAG_SET.has(t));
    if (hit) return hit;
  }
  return node.memoryType;
}

/** Resolve the <날짜> marker segment: date part of eventAt, else createdAt. */
function resolveMarkerDate(node: RetrievalResult["node"]): string {
  const raw = node.eventAt ?? node.createdAt;
  return raw.slice(0, 10);
}

/** Build the "[#<id> <유형> <날짜>]" context marker prefix for a memory line. */
function formatContextMarker(node: RetrievalResult["node"]): string {
  return `[#${node.id} ${resolveMarkerType(node)} ${resolveMarkerDate(node)}]`;
}

export interface AssembleOptions {
  /** Return the actual selected IDs; consumers must not infer them from untrusted text. */
  includeIds?: boolean;
  scope?: ResolvedMemoryScope;
  includeInactive?: boolean;
  /**
   * Maximum tokens the memory block may consume, *including* the header.
   * Callers that orchestrate a larger prompt should subtract their own
   * components (system, user, reserve) from the total context window first.
   */
  memoryBudget: number;
  /**
   * If true, each memory line is prefixed with its retrieval sources, e.g.
   *   - [vec+fts] {content}
   * Off by default — meant for debugging, not production prompts.
   */
  showSources?: boolean;
  /**
   * 단계 E 설계 7.3(판정 R94) — 기억 한 줄의 상한(estimateTokens 어림 토큰, 줄 머리·태그·표시 포함)과
   * 질의어 목록(queryAnchorTerms 결과, 질의가 없으면 빈 배열 — 빠뜨려 조용히 앞자르기가 되지 않게 필수 칸).
   * 넘는 줄은 글마다 질의어 주변을 남기고 contextTruncationMarker 를 붙인다. 주면 응답에 truncatedIds·
   * frontTruncatedIds·budgetOmittedIds 가 실린다. 안 주면(REST contextBudget 경로) 자르지 않고 출력이 지금과 같다.
   */
  perMemoryCap?: PerMemoryCap;
  /** 단계 E 설계 7.3 — 본문에서 해시태그(분류 사슬)를 빼고 싣는다. 안 주면 본문 그대로. */
  stripTags?: boolean;
}

export interface PerMemoryCap {
  maxEstTokens: number;
  queryTerms: readonly string[];
}

export interface AssembledContext {
  includedIds?: number[];
  /** Memory block text. Empty string when there's nothing to include. */
  memoryBlock: string;
  /** Total estimated tokens (header + included lines). */
  tokensUsed: number;
  /** How many memories made it into the output. */
  memoriesIncluded: number;
  /** How many were dropped because of the budget. */
  memoriesTrimmed: number;
  /** perMemoryCap 을 줬을 때만 — 실렸지만 상한으로 잘린 기억 id. */
  truncatedIds?: number[];
  /** perMemoryCap 을 줬을 때만 — 잘린 줄 중 질의어를 못 찾아 앞에서부터 자른 글이 있는 기억 id(평가·진단용). */
  frontTruncatedIds?: number[];
  /** perMemoryCap 을 줬을 때만 — 범위·현재 조건은 맞았지만 남은 예산에 안 맞아 빠진 기억 id. */
  budgetOmittedIds?: number[];
}

/**
 * 기억 한 줄 본문의 상한(단계 E 설계 7.3, 판정 R53·R56 Q2 — 설정 칸이 아니라 이 상수 한 곳).
 *
 * 단위: estimateTokens 의 어림 토큰(한글 1자 2, 영어 낱말 0.75). recall_context 전체 예산(기본
 * 2000)과 같은 단위다. 같은 값이라도 언어마다 실제 길이가 크게 다르다(판정 R45 측정): 400 이면 한글은
 * 약 200자지만 영어는 실제 약 2배, 코드는 약 6.7배 길게 허용된다. 추정기를 보정하는 단계 F 첫 작업
 * 뒤에 이 값을 같은 평가 지표(recallContextAnswerCoverage)로 다시 정한다(판정 R57).
 *
 * 값 고르기(판정 R94): 상한 200·300·400·600·800 × 구성원 수 상한(CONTEXT_MATCHED_PARTS_MAX) 2·3 마다
 * 평가의 답 구절 포함을 재서, 기존 26문항 17 이상이고 p01·p08 을 잃지 않은 조합 중 기존 26문항 수 → tail 수 →
 * 작은 상한 → 작은 구성원 수 순으로 고른다(측정 표는 단계 E E3 보고서 "R94 뒤"). 측정 결과 800·2 가
 * 기존 26문항 22 로 가장 컸다(800 이면 한글 약 400자).
 */
export const CONTEXT_MEMORY_MAX_EST_TOKENS = 800;

/** 상한으로 잘린 기억 줄 끝에 붙는 표시. 전체 본문을 어디서 받는지 함께 적는다. */
export function contextTruncationMarker(id: number): string {
  return `[잘림 — 전체는 get_memory #${id}]`;
}

/** 접힌 줄의 줄 머리 뒤에 붙는, 실린 파생물 id 표시. 고르지 못한 구성원이 있으면 "외 N". */
export function matchedPartsTag(ids: readonly number[], omitted: number): string {
  const parts = ids.map((id) => `#${id}`);
  if (omitted > 0) parts.push(`외 ${omitted}`);
  return `[맞은 부분 ${parts.join(" ")}]`;
}

/** 접힌 줄에서 맞은 구성원 본문 사이에 끼우는 구분 — 사이에 생략된 글이 있다는 뜻이다. */
export const MATCHED_PART_SEPARATOR = " … ";

/**
 * 본문에서 해시태그(분류 사슬)를 뺀 글. 빼고 나서 남는 글이 없으면(사슬만 있는 글) 원문 그대로 —
 * index 줄 미리보기(search-index-mode.ts)와 같은 규칙이다.
 */
export function contextBodyText(content: string): string {
  const stripped = stripTagsForDisplay(content);
  return stripped.trim().length > 0 ? stripped.trim() : content;
}

/** 줄 하나를 만드는 데 쓰는 선택(formatMemoryLine·assemble 공용). */
interface MemoryLineOptions {
  showSources?: boolean;
  stripTags?: boolean;
  perMemoryCap?: PerMemoryCap;
}

function assertPerMemoryCap(cap: PerMemoryCap | undefined): void {
  if (cap === undefined) return;
  if (!Number.isInteger(cap.maxEstTokens) || cap.maxEstTokens < 1) {
    throw new Error(`perMemoryCap.maxEstTokens 는 1 이상 정수여야 함 (받은 값 ${String(cap.maxEstTokens)})`);
  }
  if (!Array.isArray(cap.queryTerms)) {
    throw new Error("perMemoryCap.queryTerms 가 없음 — 질의가 없으면 빈 배열을 넘겨야 함");
  }
}

/** Source order used when rendering sources as a compact tag. */
const SOURCE_ORDER: RetrievalSource[] = ["vector", "fts", "graph"];

/** Compact source tag, e.g. "vec+fts". `vector` shortens to `vec`. */
function formatSources(sources: readonly RetrievalSource[]): string {
  const set = new Set(sources);
  const parts: string[] = [];
  for (const s of SOURCE_ORDER) {
    if (!set.has(s)) continue;
    parts.push(s === "vector" ? "vec" : s);
  }
  return parts.join("+");
}

/**
 * Pure: format a single retrieval result into a memory line (no header,
 * no trailing newline). Exported for tests and for callers that want to
 * embed memories into a different surrounding structure.
 *
 * Marker order: the "[#id 유형 날짜]" context marker always comes first,
 * then (when showSources is on) the "[vec+fts]" source tag, then content,
 * then the [중요]/[미확인] tags. The context marker is the load-bearing
 * identifier an LLM cites back — source tags are debug-only metadata, so
 * they compose after the marker rather than before it.
 */
export function formatMemoryLine(
  result: ContextMemory,
  options: MemoryLineOptions = {},
): string {
  return buildMemoryLine(result, options).line;
}

interface BuiltLine {
  line: string;
  truncated: boolean;
  /** 잘린 글 중 질의어를 못 찾아 앞에서부터 자른 것이 있다. */
  frontCut: boolean;
}

function buildMemoryLine(result: ContextMemory, options: MemoryLineOptions): BuiltLine {
  assertPerMemoryCap(options.perMemoryCap);
  const { node, sources, conflicts, originMarks } = result;
  const tags: string[] = [];
  if (node.importance >= IMPORTANCE_HIGH) tags.push("[중요]");
  if (node.confidence < CONFIDENCE_LOW) tags.push("[미확인]");
  const shared = readSharedMemory(node.metadata);
  if (shared.assertionKind === "ai_inference") tags.push("[AI 추론]");
  if (shared.assertionKind === "unknown" && node.metadata.sharedMemory !== undefined) tags.push("[근거 미확인]");
  if (shared.status !== "active") tags.push(`[${shared.status}]`);
  if (conflicts && conflicts.length > 0) tags.push(conflictTag(conflicts));
  tags.push(...originMarkTags(originMarks));

  const marker = formatContextMarker(node);
  const selection = result.matchedParts && result.matchedParts.length > 0
    ? selectMatchedParts(node.id, result.matchedParts) : null;
  const partsTag = selection && (selection.shownIds.length > 0 || selection.omitted > 0)
    ? ` ${matchedPartsTag(selection.shownIds, selection.omitted)}` : "";
  const sourceTag =
    options.showSources && sources.length > 0 ? ` [${formatSources(sources)}]` : "";
  // 본문 순서(설계 7.3): 사슬 빼기 → 구성원 고르기 → 몫 나누기 → 글마다 질의어 주변 남기기 → 이어 붙이기 → 표시.
  // sanitizeFenceBreakout defends pre-existing rows stored before the T12
  // fence guard existed (store-path sanitize covers new saves; this covers
  // legacy data). Zero-match pass for the overwhelming majority of content
  // that never contained a literal fence tag.
  const toBody = (content: string): string =>
    sanitizeFenceBreakout(options.stripTags ? contextBodyText(content) : content);
  const pieces = selection ? selection.selected.map((part) => toBody(part.content)) : [toBody(node.content)];
  // 줄바꿈 뒤 줄은 들여 쓴다(indentContinuationLines) — 본문 안 줄바꿈이 줄 맨 앞에서 시작하는
  // 가짜 "- [#id …]" 기억 줄이나 "출처:" 줄을 만들지 못하게 한다. 여러 줄 메모는 읽기 그대로 남는다.
  const compose = (body: string, truncated: boolean): string => {
    const head = `- ${marker}${partsTag}${sourceTag} ${indentContinuationLines(body)}`;
    const withMark = truncated ? `${head} ${contextTruncationMarker(node.id)}` : head;
    return tags.length === 0 ? withMark : `${withMark} ${tags.join(" ")}`;
  };

  const whole = compose(pieces.join(MATCHED_PART_SEPARATOR), false);
  const cap = options.perMemoryCap;
  if (cap === undefined || estimateTokens(whole) <= cap.maxEstTokens) {
    return { line: whole, truncated: false, frontCut: false };
  }
  return cutLineToCap(pieces, cap, compose);
}

/**
 * 상한을 넘는 줄을 자른다. 줄 하나의 자리 = 상한 − (머리·태그·잘림 표시·구분 문자열). 자리를 구성원
 * 몫으로 나누고(splitPartsBudget) 글마다 질의어 주변을 남긴다(excerptAroundQuery). estimateTokens 는 더하기가
 * 딱 맞지 않아(반올림) 이어 붙인 줄을 다시 재서 넘으면 자리를 한 칸씩 줄인다. 머리·태그만으로 상한을 넘으면
 * 본문 없이 머리·잘림 표시·태그만 싣는다(본문이 잘렸다는 표시는 남는다).
 */
function cutLineToCap(
  pieces: readonly string[],
  cap: PerMemoryCap,
  compose: (body: string, truncated: boolean) => string,
): BuiltLine {
  const overhead = estimateTokens(compose(pieces.map(() => "").join(MATCHED_PART_SEPARATOR), true));
  const lengths = pieces.map((piece) => estimateTokens(piece));
  for (let room = cap.maxEstTokens - overhead; room > 0; room--) {
    const shares = splitPartsBudget(lengths, room);
    let frontCut = false;
    const kept: string[] = [];
    pieces.forEach((piece, i) => {
      const share = shares[i]!;
      if (share === 0) return;
      const excerpt = excerptAroundQuery(piece, cap.queryTerms, share);
      if (excerpt.cut === "front") frontCut = true;
      if (excerpt.text.length > 0) kept.push(excerpt.text);
    });
    const line = compose(kept.join(MATCHED_PART_SEPARATOR), true);
    if (estimateTokens(line) <= cap.maxEstTokens) return { line, truncated: true, frontCut };
  }
  return { line: compose("", true), truncated: true, frontCut: false };
}

/** 기억 본문의 둘째 줄부터 붙이는 들여쓰기 — 기억 줄("- [#")·출처 줄은 줄 맨 앞에서만 시작한다. */
export const MEMORY_CONTINUATION_INDENT = "  ";

/** 줄바꿈(\r\n·\r·\n·U+2028·U+2029)을 "\n + 들여쓰기"로 바꾼다. 본문은 데이터일 뿐 새 줄 구조를 못 만든다. */
const LINE_BREAK_PATTERN = /\r\n|[\r\n\u2028\u2029]/g;

function indentContinuationLines(content: string): string {
  return content.replace(LINE_BREAK_PATTERN, `\n${MEMORY_CONTINUATION_INDENT}`);
}

/** Format the Source List trailer line, e.g. "출처: #482 #517 #603". */
function formatSourceList(ids: readonly number[]): string {
  return `${SOURCE_LIST_LABEL} ${ids.map((id) => `#${id}`).join(" ")}`;
}

/** 범위·현재 조건을 지나 줄 후보가 되는 기억인가(예산과 무관). */
function isEligible(memory: ContextMemory, options: AssembleOptions): boolean {
  if (!matchesMemoryScope(memory.node.projectId, options.scope)) return false;
  return options.includeInactive === true || isCurrentMemory(memory.node.metadata);
}

export class ContextAssembler {
  /**
   * Assemble the memory block from sorted retrieval results.
   *
   * Iterates in order (caller is expected to pre-sort by score, which is
   * what HybridRetriever already does), skipping oversized items so later
   * useful evidence can still fit. Excluded items count as trimmed.
   *
   * perMemoryCap 을 주면(단계 E 설계 7.3) 줄마다 상한까지 자르고, 결과에 truncatedIds(실렸지만 잘린 것)·
   * frontTruncatedIds(그중 질의어를 못 찾아 앞에서 자른 것)·budgetOmittedIds(범위·현재 조건은 맞았지만 예산에
   * 안 맞은 것)를 싣는다.
   */
  assemble(
    memories: readonly ContextMemory[],
    options: AssembleOptions,
  ): AssembledContext {
    assertPerMemoryCap(options.perMemoryCap);
    const reportCuts = options.perMemoryCap !== undefined;
    const budget = Math.max(0, options.memoryBudget);
    const empty = (budgetOmittedIds: number[]): AssembledContext => ({
      memoryBlock: "",
      tokensUsed: 0,
      memoriesIncluded: 0,
      memoriesTrimmed: memories.length,
      ...(options.includeIds ? { includedIds: [] } : {}),
      ...(reportCuts ? { truncatedIds: [], frontTruncatedIds: [], budgetOmittedIds } : {}),
    });
    const eligibleIds = (): number[] =>
      memories.filter((memory) => isEligible(memory, options)).map((memory) => memory.node.id);

    if (budget === 0 || memories.length === 0) {
      return empty(reportCuts ? eligibleIds() : []);
    }

    // Fence overhead (2 tags + notice, see context-fence.ts) is fixed
    // regardless of how many memories end up inside, so it's measured once
    // up front and re-checked against the header the same way the old
    // header-alone check worked — except now the *fenced* header-only block
    // is what has to fit, not the bare header.
    const headerOnlyFenced = estimateTokens(wrapInFence(MEMORY_BLOCK_HEADER));
    if (headerOnlyFenced > budget) {
      // Budget can't even hold the fenced header — skip the whole block to
      // avoid emitting a header (or fence) with zero items below it.
      return empty(reportCuts ? eligibleIds() : []);
    }

    // Budget accounting includes the Source List trailer line (grows by one
    // "#id" token group per included memory) AND the fence wrapper (fixed
    // overhead, but the emitted block must still never exceed budget once
    // wrapped). The simplest correct approach: re-measure the *whole
    // prospective fenced block* (fence + header + lines so far + candidate
    // line + Source List reflecting the candidate's inclusion) on every
    // candidate, rather than trying to incrementally approximate the
    // Source List's growth or the fence's fixed cost separately.
    // estimateTokens is a pure, cheap string-length-based function and
    // candidate counts here are retrieval-limit sized, so re-measuring is
    // not a hot-path concern — and it can't drift out of sync with
    // formatSourceList's / wrapInFence's actual output.
    const lines: string[] = [MEMORY_BLOCK_HEADER];
    const includedIds: number[] = [];
    const truncatedIds: number[] = [];
    const frontTruncatedIds: number[] = [];
    const budgetOmittedIds: number[] = [];
    let used = headerOnlyFenced;
    let included = 0;

    for (const memory of memories) {
      if (!isEligible(memory, options)) continue;
      const { line, truncated, frontCut } = buildMemoryLine(memory, {
        showSources: options.showSources ?? false,
        stripTags: options.stripTags,
        perMemoryCap: options.perMemoryCap,
      });
      const prospectiveIds = [...includedIds, memory.node.id];
      const prospectiveBlock = [...lines, line, formatSourceList(prospectiveIds)].join("\n");
      const prospectiveTokens = estimateTokens(wrapInFence(prospectiveBlock));

      if (prospectiveTokens > budget) {
        budgetOmittedIds.push(memory.node.id);
        continue;
      }

      lines.push(line);
      includedIds.push(memory.node.id);
      if (truncated) truncatedIds.push(memory.node.id);
      if (frontCut) frontTruncatedIds.push(memory.node.id);
      used = prospectiveTokens;
      included += 1;
    }

    if (included === 0) {
      // Header alone is not useful.
      return empty(budgetOmittedIds);
    }

    lines.push(formatSourceList(includedIds));

    return {
      memoryBlock: wrapInFence(lines.join("\n")),
      tokensUsed: used,
      memoriesIncluded: included,
      memoriesTrimmed: memories.length - included,
      ...(options.includeIds ? { includedIds } : {}),
      ...(reportCuts ? { truncatedIds, frontTruncatedIds, budgetOmittedIds } : {}),
    };
  }
}
