/**
 * eval/ops-like/fixture-integrity.ts — 운영형 합성 자료의 내용 규칙 검사(순수, 모델·DB 없음).
 *
 * 검사 항목:
 *   - key·문항 id 중복 없음, 문항 정답 key 가 모두 있는 글을 가리킴
 *   - 분류 사슬이 서버 파서로 읽힘: 프로젝트 선언(parseHashtagEntities) → 사슬 끝 이름
 *     (decideProjectDeclaration)이 파일의 프로젝트와 같고 행을 만드는 사슬이며, `AI기록` 태그가 잡힘
 *   - 길이 분포(본문 글자 수 구간)와 긴 기록이 실제로 청크로 나뉘는 길이인지(exceedsChunkTokenCap)
 *   - 세부 문항의 구절이 정답 글의 두 번째 청크 이후에만 있음(서버 청크 함수 chunkDocument 로 나눠 봄)
 *   - tail 문항(단계 D 설계 2.1): 정답 글이 청크로 나뉘지 않고 길이 구간 long_unchunked 이며, 구절이 본문
 *     글자 위치 TAIL_MIN_PHRASE_CHAR_OFFSET 이후에 있고 다른 글(경쟁 글 포함)에는 없음
 *   - long_mixed 문항의 정답 글이 청크로 나뉘지 않음(실제 토큰·창 수는 fixture-tail-tokens.int.test.ts)
 *   - identifier 문항: 질의에 식별자(16진 해시·함수 이름)가 있고, 답 있는 문항은 정답 글에, 답 없는 문항은
 *     어느 글에도 그 식별자가 없음
 *   - answerPhrase(판정 R58): tail·long_mixed·identifier 문항에는 반드시 있고, 정답 글 가운데 하나의 본문에
 *     공백 정규화 뒤 그대로 있음(정규화는 answer-coverage.ts 의 지표 계산과 같은 함수)
 *   - 묶음 규칙(같은 주제 크기, 바뀐 사실의 앞뒤 날짜, 거의 같은 글·글자까지 같은 글, 프로젝트만 다른 글)
 *   - 범주별 최소 개수(minimums 를 준 경우만 — 소규모 종단 검사 자료는 개수 규칙 없이 검사한다)
 *   - 따로 둔 확인 문항(단계 H2): 기존 문항과 같은 내용 규칙(정답 key 존재·세부 청크 위치·식별자 등)을 걸고,
 *     문항 id 는 기존 문항과도 겹치지 않으며, 개수 규칙은 OPS_LIKE_MINIMUMS.holdout 이다
 *
 * 위반은 던지지 않고 문구 목록으로 돌려준다 — 테스트는 빈 목록을 단언하고, 실행기는 비어 있지
 * 않으면 목록 전체를 담은 오류로 멈춘다(runOpsLikeEval).
 */

import { parseHashtagEntities } from "../../memory/parsers/hashtag-entity-parser.ts";
import { decideProjectDeclaration } from "../../memory/project-attachment-plan.ts";
import { parseTags } from "../../memory/tag-extractor.ts";
import { loadReservedKeys, requireSingleReservedKey } from "../../memory/parsers/hashtag-reserved-keys.ts";
import { chunkDocument } from "../../memory/chunker.ts";
import { exceedsChunkTokenCap } from "../../memory/origin-chunks.ts";
import { MEMORY_DEFAULTS } from "../../settings/memory-defaults.ts";
import {
  AI_RECORD_MARKER_TAG,
  ANSWER_PHRASE_REQUIRED_CATEGORIES,
  IDENTIFIER_HEX_LENGTH,
  MEMO_LENGTH,
  OPS_LIKE_MINIMUMS,
  RECORD_LENGTH_BANDS,
  SAVE_TOOLS,
  TAIL_MIN_PHRASE_CHAR_OFFSET,
} from "./constants.ts";
import type { AiRecordDoc, AnsweredQuestion, OpsDoc, OpsFixture, UnansweredQuestion } from "./fixture-types.ts";
import { containsAnswerPhrase } from "./answer-coverage.ts";

export type OpsLikeMinimums = typeof OPS_LIKE_MINIMUMS;

/** 운영 기본 청크 설정 — 저장 경로(saveTextInput)가 쓰는 것과 같은 값. */
const CHUNKING = {
  tokenCap: MEMORY_DEFAULTS.chunking.tokenCap,
  minChunkTokens: MEMORY_DEFAULTS.chunking.minChunkTokens,
};

/** 서버의 프로젝트 예약 키(기본 묶음 단일 출처) — 사슬 머리 모양 검사에 쓴다. */
const PROJECT_KEY = requireSingleReservedKey(loadReservedKeys(), "entity_project");

/** `AI기록` 표지는 태그 파서가 소문자로 읽는다(영문 소문자화 규칙). */
const AI_RECORD_TAG = AI_RECORD_MARKER_TAG.slice(1, -1).toLowerCase();

export type LengthBand = "short" | "mid" | "long" | "long_unchunked" | "outside";
/** 길이 구간 + 글자 수 구간을 두지 않는 영어·코드 긴 기록(long_mixed 문항의 정답 글). */
export type RecordBand = LengthBand | "long_mixed";

/** AI 기록 본문(분류 사슬 뒤) — 표지가 없으면 null. */
export function recordBody(content: string): string | null {
  const at = content.indexOf(AI_RECORD_MARKER_TAG);
  if (at < 0) return null;
  return content.slice(at + AI_RECORD_MARKER_TAG.length).trim();
}

export function lengthBand(bodyLength: number): LengthBand {
  for (const band of ["short", "mid", "long", "long_unchunked"] as const) {
    const { min, max } = RECORD_LENGTH_BANDS[band];
    if (bodyLength >= min && bodyLength <= max) return band;
  }
  return "outside";
}

/** 서버 청크 함수로 나눈 청크 글 목록(긴 글이 아니면 빈 목록 — 저장 경로도 청크를 안 만든다). */
export function serverChunks(content: string): string[] {
  if (!exceedsChunkTokenCap(content, CHUNKING)) return [];
  return chunkDocument(content, { strategy: "paragraph", ...CHUNKING }).map((c) => c.text);
}

function checkUnique(ids: string[], what: string, out: string[]): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) out.push(`${what} '${id}' 가 두 번 이상 나옴`);
    seen.add(id);
  }
}

function checkRecordChain(rec: AiRecordDoc, category: string, out: string[]): void {
  const parsed = parseHashtagEntities(rec.content);
  const decision = decideProjectDeclaration(rec.content, parsed.projectDeclarations);
  if (decision === null) {
    out.push(`${rec.key}: 프로젝트 사슬이 서버 파서에서 읽히지 않음`);
    return;
  }
  if (decision.declared !== category) out.push(`${rec.key}: 사슬 대분류 '${decision.declared}' 가 파일 값 '${category}' 와 다름`);
  if (decision.projectName !== rec.project) out.push(`${rec.key}: 사슬 끝 이름 '${decision.projectName}' 가 프로젝트 '${rec.project}' 와 다름`);
  if (!decision.create) out.push(`${rec.key}: 사슬이 프로젝트 행을 만들지 않는 모양(분류 폴더에서 끝남)`);
  if (!parseTags(rec.content).tags.includes(AI_RECORD_TAG)) out.push(`${rec.key}: '${AI_RECORD_MARKER_TAG}' 태그가 태그 파서에서 안 잡힘`);
  const prefix = `#${PROJECT_KEY}:${category}, #${category}:${rec.project}, ${AI_RECORD_MARKER_TAG} `;
  if (!rec.content.startsWith(prefix)) out.push(`${rec.key}: 본문이 '${prefix.trim()}' 사슬로 시작하지 않음`);
}

function checkRecordLength(rec: AiRecordDoc, longMixedKeys: ReadonlySet<string>, out: string[]): RecordBand {
  if (longMixedKeys.has(rec.key)) {
    if (exceedsChunkTokenCap(rec.content, CHUNKING)) out.push(`${rec.key}: 영어·코드 긴 기록(long_mixed 정답)인데 청크로 나뉨`);
    return "long_mixed";
  }
  const body = recordBody(rec.content);
  if (body === null) {
    out.push(`${rec.key}: 본문 표지 '${AI_RECORD_MARKER_TAG}' 없음`);
    return "outside";
  }
  const band = lengthBand(body.length);
  if (band === "outside") out.push(`${rec.key}: 본문 ${body.length}자 — 정한 길이 구간 밖`);
  const chunked = serverChunks(rec.content).length > 1;
  if (band === "long" && !chunked) out.push(`${rec.key}: 긴 기록인데 서버 청크 함수가 여러 청크로 나누지 않음`);
  if (band !== "long" && chunked) out.push(`${rec.key}: 짧은·중간 기록인데 청크로 나뉨`);
  return band;
}

function checkGroups(records: AiRecordDoc[], minimums: OpsLikeMinimums | null, out: string[]): void {
  const byGroup = new Map<string, AiRecordDoc[]>();
  for (const rec of records) {
    for (const g of rec.groups) {
      const id = `${g.kind}:${g.id}`;
      byGroup.set(id, [...(byGroup.get(id) ?? []), rec]);
    }
  }
  const counts: Record<string, number> = {};
  for (const [id, members] of byGroup) {
    const kind = id.slice(0, id.indexOf(":"));
    counts[kind] = (counts[kind] ?? 0) + 1;
    const projects = new Set(members.map((m) => m.project));
    if (kind === "same_topic") {
      const { min, max } = OPS_LIKE_MINIMUMS.sameTopicSize;
      if (members.length < min || members.length > max) out.push(`${id}: 같은 주제 묶음 크기 ${members.length} (정한 ${min}~${max})`);
      if (projects.size !== 1) out.push(`${id}: 같은 주제 묶음이 여러 프로젝트에 걸침`);
    } else if (members.length !== 2) {
      out.push(`${id}: 쌍 묶음인데 글이 ${members.length}건`);
      continue;
    }
    const [a, b] = members as [AiRecordDoc, AiRecordDoc];
    if (kind === "changed_fact") {
      if (a.daysAgo === b.daysAgo) out.push(`${id}: 바뀐 사실 쌍의 앞뒤를 가를 수 없음(같은 daysAgo)`);
      if (projects.size !== 1) out.push(`${id}: 바뀐 사실 쌍이 서로 다른 프로젝트`);
    }
    if (kind === "exact_dup" && a.content !== b.content) out.push(`${id}: 글자까지 같은 재저장 쌍인데 본문이 다름`);
    if (kind === "near_dup" && a.content === b.content) out.push(`${id}: 거의 같은 글 쌍인데 본문이 글자까지 같음`);
    if (kind === "cross_project" && projects.size !== 2) out.push(`${id}: 프로젝트만 다른 쌍인데 프로젝트가 같음`);
  }
  if (minimums) {
    for (const [kind, min] of Object.entries(minimums.groups)) {
      if ((counts[kind] ?? 0) < min) out.push(`묶음 '${kind}' ${counts[kind] ?? 0}개 — 최소 ${min}개`);
    }
  }
}

function checkMemos(fixture: OpsFixture, minimums: OpsLikeMinimums | null, out: string[]): void {
  const traitCounts: Record<string, number> = {};
  for (const memo of fixture.memos) {
    const len = memo.content.length;
    if (len < MEMO_LENGTH.min || len > MEMO_LENGTH.max) out.push(`${memo.key}: 메모 ${len}자 — ${MEMO_LENGTH.min}~${MEMO_LENGTH.max}자 밖`);
    if (memo.content.includes(AI_RECORD_MARKER_TAG)) out.push(`${memo.key}: 사람 메모에 AI 기록 표지가 있음`);
    if (memo.traits.includes("standing_preference") && memo.traits.includes("pseudo_preference")) {
      out.push(`${memo.key}: 지속 선호와 가짜 선호 표시를 함께 가짐`);
    }
    for (const t of memo.traits) traitCounts[t] = (traitCounts[t] ?? 0) + 1;
  }
  if (!minimums) return;
  if (fixture.memos.length < minimums.memos) out.push(`사람 메모 ${fixture.memos.length}건 — 최소 ${minimums.memos}건`);
  for (const [trait, min] of Object.entries(minimums.memoTraits)) {
    if ((traitCounts[trait] ?? 0) < min) out.push(`메모 성질 '${trait}' ${traitCounts[trait] ?? 0}건 — 최소 ${min}건`);
  }
}

/** long_mixed 문항이 가리키는 정답 글 key. */
export function longMixedDocKeys(fixture: OpsFixture): Set<string> {
  return new Set(fixture.answered.filter((q) => q.categories.includes("long_mixed")).flatMap((q) => q.answers.flat()));
}

function checkRecords(fixture: OpsFixture, minimums: OpsLikeMinimums | null, out: string[]): void {
  const categoryOf = new Map(fixture.projects.map((p) => [p.name, p.category]));
  const bands: Record<RecordBand, number> = { short: 0, mid: 0, long: 0, long_unchunked: 0, long_mixed: 0, outside: 0 };
  const tools: Record<string, number> = {};
  const longMixedKeys = longMixedDocKeys(fixture);
  for (const rec of fixture.records) {
    checkRecordChain(rec, categoryOf.get(rec.project)!, out);
    bands[checkRecordLength(rec, longMixedKeys, out)] += 1;
    tools[rec.tool] = (tools[rec.tool] ?? 0) + 1;
  }
  checkGroups(fixture.records, minimums, out);
  if (!minimums) return;
  if (fixture.projects.length < minimums.projects) out.push(`프로젝트 ${fixture.projects.length}개 — 최소 ${minimums.projects}개`);
  if (fixture.records.length < minimums.aiRecords) out.push(`AI 기록 ${fixture.records.length}건 — 최소 ${minimums.aiRecords}건`);
  for (const [band, min] of Object.entries(minimums.recordsByBand)) {
    if (bands[band as LengthBand] < min) out.push(`길이 구간 '${band}' ${bands[band as LengthBand]}건 — 최소 ${min}건`);
  }
  for (const tool of SAVE_TOOLS) {
    if ((tools[tool] ?? 0) < minimums.recordsPerTool) out.push(`저장 도구 ${tool} ${tools[tool] ?? 0}건 — 최소 ${minimums.recordsPerTool}건`);
  }
}

function checkDetail(q: { id: string; detail: { key: string; phrase: string } | null }, docs: Map<string, OpsDoc>, out: string[]): void {
  if (!q.detail) {
    out.push(`${q.id}: 세부 범주인데 detail 칸 없음`);
    return;
  }
  const doc = docs.get(q.detail.key);
  if (!doc) return; // 없는 key 는 정답 검사가 따로 알린다
  const chunks = serverChunks(doc.content);
  if (chunks.length < 2) {
    out.push(`${q.id}: 세부 정답 ${q.detail.key} 가 여러 청크로 나뉘는 긴 글이 아님`);
    return;
  }
  if (!doc.content.includes(q.detail.phrase)) out.push(`${q.id}: 구절 '${q.detail.phrase}' 가 ${q.detail.key} 본문에 없음`);
  if (chunks[0]!.includes(q.detail.phrase)) out.push(`${q.id}: 구절 '${q.detail.phrase}' 가 첫 청크에 있음(두 번째 청크 이후여야 함)`);
  if (!chunks.slice(1).some((c) => c.includes(q.detail!.phrase))) out.push(`${q.id}: 구절이 두 번째 이후 청크 안에 통째로 들어 있지 않음`);
}

function checkTail(q: AnsweredQuestion, docs: Map<string, OpsDoc>, out: string[]): void {
  if (!q.tail) {
    out.push(`${q.id}: tail 범주인데 tail 칸 없음`);
    return;
  }
  const { key, phrase } = q.tail;
  if (!q.answers.flat().includes(key)) out.push(`${q.id}: tail 글 ${key} 가 정답 묶음에 없음`);
  const doc = docs.get(key);
  if (!doc) return; // 없는 key 는 정답 검사가 따로 알린다
  if (doc.docKind !== "ai_record") out.push(`${q.id}: tail 글 ${key} 가 AI 기록이 아님`);
  if (exceedsChunkTokenCap(doc.content, CHUNKING)) out.push(`${q.id}: tail 글 ${key} 가 청크로 나뉨(청크 없는 긴 글이어야 함)`);
  const body = recordBody(doc.content) ?? doc.content;
  const { min, max } = RECORD_LENGTH_BANDS.long_unchunked;
  if (body.length < min || body.length > max) out.push(`${q.id}: tail 글 ${key} 본문 ${body.length}자 — long_unchunked ${min}~${max}자 밖`);
  const at = body.indexOf(phrase);
  if (at < 0) out.push(`${q.id}: tail 구절 '${phrase}' 가 ${key} 본문에 없음`);
  else if (at < TAIL_MIN_PHRASE_CHAR_OFFSET) out.push(`${q.id}: tail 구절이 본문 ${at}번째 글자에서 시작 — ${TAIL_MIN_PHRASE_CHAR_OFFSET} 이후여야 함`);
  for (const other of docs.values()) {
    if (other.key !== key && other.content.includes(phrase)) out.push(`${q.id}: tail 구절 '${phrase}' 가 다른 글 ${other.key} 에도 있음`);
  }
}

/** 질의에서 식별자 모양 낱말(16진 해시, 소문자로 시작하는 camelCase, 밑줄로 이은 이름)을 뽑는다. */
export function identifierLikeTokens(query: string): string[] {
  const hex = new RegExp(`^[0-9a-f]{${IDENTIFIER_HEX_LENGTH.min},${IDENTIFIER_HEX_LENGTH.max}}$`);
  return [...new Set(query.match(/[A-Za-z0-9_]+/g) ?? [])].filter((t) =>
    (hex.test(t) && /[0-9]/.test(t) && /[a-f]/.test(t))
    || /^[a-z]{2,}[a-z0-9]*[A-Z][a-z]/.test(t)
    || /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+$/.test(t));
}

function checkIdentifierAnswered(q: AnsweredQuestion, docs: Map<string, OpsDoc>, out: string[]): void {
  const tokens = identifierLikeTokens(q.query);
  if (tokens.length === 0) out.push(`${q.id}: 식별자 범주인데 질의에 식별자 모양 낱말이 없음`);
  const golds = q.answers.flat().map((k) => docs.get(k)).filter((d): d is OpsDoc => d !== undefined);
  for (const t of tokens) {
    if (!golds.some((d) => d.content.includes(t))) out.push(`${q.id}: 식별자 '${t}' 가 정답 글에 없음`);
  }
}

function checkIdentifierUnanswered(q: { id: string; query: string }, docs: Map<string, OpsDoc>, out: string[]): void {
  const tokens = identifierLikeTokens(q.query);
  if (tokens.length === 0) out.push(`${q.id}: 식별자 범주인데 질의에 식별자 모양 낱말이 없음`);
  for (const t of tokens) {
    for (const d of docs.values()) if (d.content.includes(t)) out.push(`${q.id}: 답 없는 식별자 '${t}' 가 글 ${d.key} 에 있음`);
  }
}

function checkAnswerPhrase(q: AnsweredQuestion, docs: Map<string, OpsDoc>, out: string[]): void {
  if (q.answerPhrase === null) {
    if (q.categories.some((c) => ANSWER_PHRASE_REQUIRED_CATEGORIES.includes(c))) out.push(`${q.id}: ${q.categories.join("/")} 문항인데 answerPhrase 칸 없음`);
    return;
  }
  const phrase = q.answerPhrase;
  const golds = q.answers.flat().map((k) => docs.get(k)).filter((d): d is OpsDoc => d !== undefined);
  // 분류 사슬(해시태그 머리)을 뺀 본문에서 찾는다 — 사슬 낱말이 구절과 겹쳐 맞았다고 세지 않게. 사슬이 없는 사람 메모는 글 전체가 본문이다.
  if (!golds.some((d) => containsAnswerPhrase(recordBody(d.content) ?? d.content, phrase))) {
    out.push(`${q.id}: answerPhrase '${phrase}' 가 정답 글 본문에 (공백 정규화 뒤) 그대로 없음`);
  }
}

/** tail 글 수·글마다 문항 수(그중 다른 말로 묻는 문항 하나 이상)·long_mixed 글 수. */
function checkStageDCounts(fixture: OpsFixture, minimums: OpsLikeMinimums, out: string[]): void {
  const tailByDoc = new Map<string, AnsweredQuestion[]>();
  for (const q of fixture.answered) {
    if (q.categories.includes("tail") && q.tail) tailByDoc.set(q.tail.key, [...(tailByDoc.get(q.tail.key) ?? []), q]);
  }
  if (tailByDoc.size < minimums.tailDocs) out.push(`tail 글 ${tailByDoc.size}건 — 최소 ${minimums.tailDocs}건`);
  for (const [key, qs] of tailByDoc) {
    if (qs.length < minimums.tailQuestionsPerDoc) out.push(`tail 글 ${key} 문항 ${qs.length}개 — 최소 ${minimums.tailQuestionsPerDoc}개`);
    if (!qs.some((q) => q.paraphrased)) out.push(`tail 글 ${key} 에 다른 말로 묻는 문항이 없음`);
  }
  const lm = longMixedDocKeys(fixture).size;
  if (lm < minimums.longMixedDocs) out.push(`long_mixed 글 ${lm}건 — 최소 ${minimums.longMixedDocs}건`);
}

/** 답 있는 문항 한 묶음(기존·확인)에 같은 내용 규칙을 걸고 범주별 개수와 다른 말로 묻는 문항 수를 센다. */
function checkAnsweredSet(
  questions: readonly AnsweredQuestion[],
  docs: Map<string, OpsDoc>,
  projects: ReadonlySet<string>,
  out: string[],
): { catCounts: Record<string, number>; paraphrased: number } {
  const catCounts: Record<string, number> = {};
  let paraphrased = 0;
  for (const q of questions) {
    if (q.answers.length === 0) out.push(`${q.id}: 답 있는 문항인데 정답이 비어 있음`);
    for (const key of q.answers.flat()) if (!docs.has(key)) out.push(`${q.id}: 정답 key '${key}' 가 자료에 없음`);
    if (q.scope !== null && !projects.has(q.scope)) out.push(`${q.id}: 범위 '${q.scope}' 가 자료의 프로젝트가 아님`);
    if (q.categories.includes("project_scope") && q.scope === null) out.push(`${q.id}: 프로젝트 범위 문항인데 scope 없음`);
    if (q.categories.includes("detail")) checkDetail(q, docs, out);
    if (q.categories.includes("tail")) checkTail(q, docs, out);
    if (q.categories.includes("identifier")) checkIdentifierAnswered(q, docs, out);
    checkAnswerPhrase(q, docs, out);
    for (const ref of [q.detail, q.tail]) {
      if (q.paraphrased && ref && q.query.includes(ref.phrase)) out.push(`${q.id}: 다른 말로 묻는다면서 구절을 그대로 씀`);
    }
    if (q.paraphrased) paraphrased += 1;
    for (const c of q.categories) catCounts[c] = (catCounts[c] ?? 0) + 1;
  }
  return { catCounts, paraphrased };
}

/** 답 없는 문항 한 묶음(기존·확인)에 같은 내용 규칙을 걸고 범주별 개수를 센다. */
function checkUnansweredSet(
  questions: readonly UnansweredQuestion[],
  docs: Map<string, OpsDoc>,
  projects: ReadonlySet<string>,
  out: string[],
): Record<string, number> {
  const unCounts: Record<string, number> = {};
  for (const q of questions) {
    if (q.scope !== null && !projects.has(q.scope)) out.push(`${q.id}: 범위 '${q.scope}' 가 자료의 프로젝트가 아님`);
    if (q.category === "identifier") checkIdentifierUnanswered(q, docs, out);
    unCounts[q.category] = (unCounts[q.category] ?? 0) + 1;
  }
  return unCounts;
}

/** 따로 둔 확인 문항의 개수 규칙(단계 H2 지시서 0절). */
function checkHoldoutCounts(
  fixture: OpsFixture,
  minimums: OpsLikeMinimums,
  catCounts: Record<string, number>,
  unCounts: Record<string, number>,
  out: string[],
): void {
  const rule = minimums.holdout;
  if (fixture.holdoutAnswered.length < rule.answered) out.push(`확인 문항(답 있음) ${fixture.holdoutAnswered.length}개 — 최소 ${rule.answered}개`);
  for (const [cat, min] of Object.entries(rule.answeredCategories)) {
    if ((catCounts[cat] ?? 0) < min) out.push(`확인 문항 범주 '${cat}' ${catCounts[cat] ?? 0}개 — 최소 ${min}개`);
  }
  if (fixture.holdoutUnanswered.length < rule.unanswered) out.push(`확인 문항(답 없음) ${fixture.holdoutUnanswered.length}개 — 최소 ${rule.unanswered}개`);
  for (const [cat, min] of Object.entries(rule.unansweredCategories)) {
    if ((unCounts[cat] ?? 0) < min) out.push(`확인 문항(답 없음) 범주 '${cat}' ${unCounts[cat] ?? 0}개 — 최소 ${min}개`);
  }
}

function checkQuestions(fixture: OpsFixture, minimums: OpsLikeMinimums | null, out: string[]): void {
  const docs = new Map<string, OpsDoc>([...fixture.records, ...fixture.memos].map((d) => [d.key, d]));
  const projects = new Set(fixture.projects.map((p) => p.name));
  const { catCounts, paraphrased } = checkAnsweredSet(fixture.answered, docs, projects, out);
  const unCounts = checkUnansweredSet(fixture.unanswered, docs, projects, out);
  const holdoutAnswered = checkAnsweredSet(fixture.holdoutAnswered, docs, projects, out);
  const holdoutUnCounts = checkUnansweredSet(fixture.holdoutUnanswered, docs, projects, out);
  if (!minimums) return;
  checkHoldoutCounts(fixture, minimums, holdoutAnswered.catCounts, holdoutUnCounts, out);
  checkStageDCounts(fixture, minimums, out);
  if (fixture.answered.length < minimums.answered) out.push(`답 있는 문항 ${fixture.answered.length}개 — 최소 ${minimums.answered}개`);
  for (const [cat, min] of Object.entries(minimums.answeredCategories)) {
    if ((catCounts[cat] ?? 0) < min) out.push(`문항 범주 '${cat}' ${catCounts[cat] ?? 0}개 — 최소 ${min}개`);
  }
  if (paraphrased < fixture.answered.length * minimums.paraphrasedRatio) {
    out.push(`다른 말로 묻는 문항 ${paraphrased}개 — 답 있는 문항의 ${minimums.paraphrasedRatio * 100}% 이상이어야 함`);
  }
  if (fixture.unanswered.length < minimums.unanswered) out.push(`답 없는 문항 ${fixture.unanswered.length}개 — 최소 ${minimums.unanswered}개`);
  for (const [cat, min] of Object.entries(minimums.unansweredCategories)) {
    if ((unCounts[cat] ?? 0) < min) out.push(`답 없는 범주 '${cat}' ${unCounts[cat] ?? 0}개 — 최소 ${min}개`);
  }
}

/**
 * 자료 전체의 내용 규칙 위반 목록. minimums 가 null 이면 개수 규칙을 빼고 나머지(모양·사슬·
 * 길이·정답 존재·세부 청크 위치·묶음 규칙)만 본다.
 */
export function checkFixtureIntegrity(fixture: OpsFixture, minimums: OpsLikeMinimums | null): string[] {
  const out: string[] = [];
  checkUnique([...fixture.records, ...fixture.memos].map((d) => d.key), "글 key", out);
  checkUnique(
    [...fixture.answered, ...fixture.unanswered, ...fixture.holdoutAnswered, ...fixture.holdoutUnanswered].map((q) => q.id),
    "문항 id",
    out,
  );
  checkUnique(fixture.projects.map((p) => p.name), "프로젝트 이름", out);
  checkRecords(fixture, minimums, out);
  checkMemos(fixture, minimums, out);
  checkQuestions(fixture, minimums, out);
  return out;
}

/** 위반이 있으면 목록 전체를 담아 멈춘다(실행기용). */
export class OpsFixtureIntegrityError extends Error {
  constructor(readonly violations: string[]) {
    super(`운영형 평가 자료 규칙 위반 ${violations.length}건:\n- ${violations.join("\n- ")}`);
    this.name = "OpsFixtureIntegrityError";
  }
}
