/**
 * test-utils/ops-legacy-db.ts — 운영과 같은 모양의 합성 DB(시험 전용, 2026-12-08 단계 I 작업 I1).
 *
 * 지금 스키마의 임시 파일 DB 에 지어낸 글로 운영 실측(facts I 표)과 같은 건수·모양을 만든다. 기본 노드는 실제 저장소 함수
 * (store.addNode — 벡터·FTS 포함)로 넣고, 지금 코드가 더는 만들지 않는 옛 상태(옛 글자값 프로젝트, inputKind 없음, 깨진 metadata,
 * 숫자 태그 연결, 옛 규칙 표지 없는 파생물, 휴지통 청크, 길이 0 벡터, 옛 임베딩 입력 표시)는 그 뒤 SQL 로 바꿔 만든다.
 * 운영 코드에서 부르지 않는다. 글·프로젝트 이름은 모두 지어낸 것이다(평가 자료 test-fixtures/ops-like 의 지어낸 이름을 다시 씀).
 *
 * copies 를 주면 같은 모양을 그만큼 되풀이한다(처리량 측정용 — embed 에 무작위 정규화 벡터 함수를 넘길 수 있다).
 */

import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { makeWalTempDir } from "../db/wal-test-helpers.ts";
import type { Embedder } from "../embedding/types.ts";
import { conflictJudgmentPairKey } from "../memory/conflict-judge.ts";
import { chunkProvenance } from "../memory/origin-chunks.ts";
import { regexFragmentProvenance } from "../server-internal/save-input-regex.ts";
import { opsLegacyText } from "./ops-legacy-text.ts";

export const OPS_LEGACY_PROJECTS = { warehouse: "창고지기", stargame: "별똥줍기", empty: "물길" } as const;

/** 만든 행의 번호들 — 시험이 건수·대상을 견준다(copies 가 1 보다 크면 모든 되풀이의 번호가 이어 붙는다). */
export interface OpsLegacyIds {
  origins: number[];
  fragments: number[];
  sentences: number[];
  brokenLive: number[];
  brokenArchive: number[];
  sharedFragment: number[];
  literalProjectDerived: number[];
  scheduleNodes: number[];
  disputedSources: number[];
  sameLineageSources: number[];
  questionSources: number[];
  realSources: number[];
  numericTagNodes: number[];
  orphanConceptNames: string[];
  keptConceptNames: string[];
  /** 되살릴 대상 청크 — 원본에 살아 있는 청크가 없다. */
  trashedChunks: number[];
  /** 살아 있는 형제 청크가 그 글을 품는 휴지통 청크(다시 만들기로 바뀐 옛 세대) — 되살리기에서 건너뛴다(판정 R111 Jx2-3·R112 Jx4-2). */
  oldGenerationChunks: number[];
  missingVector: number[];
  zeroVector: number[];
  emptyProjects: string[];
  placeBad: number[];
  placeGood: number[];
  dateNodes: number[];
  personNodes: number[];
  staleKeyNodes: number[];
  preferenceOrigins: number[];
  deadJudgments: number;
  duplicatePairs: Array<[number, number]>;
  multiTagOrigins: number[];
}

function emptyIds(): OpsLegacyIds {
  return {
    origins: [], fragments: [], sentences: [], brokenLive: [], brokenArchive: [], sharedFragment: [], literalProjectDerived: [],
    scheduleNodes: [], disputedSources: [], sameLineageSources: [], questionSources: [], realSources: [], numericTagNodes: [],
    orphanConceptNames: [], keptConceptNames: [], trashedChunks: [], oldGenerationChunks: [], missingVector: [], zeroVector: [],
    emptyProjects: [], placeBad: [], placeGood: [], dateNodes: [], personNodes: [], staleKeyNodes: [], preferenceOrigins: [],
    deadJudgments: 0, duplicatePairs: [], multiTagOrigins: [],
  };
}

export interface OpsLegacyDb {
  dir: string;
  file: string;
  db: Database;
  store: SqliteMemoryStore;
  ids: OpsLegacyIds;
}

const HUMAN_PLATFORM = "pet";
const AI_PLATFORM = "mcp";
const ORIGIN_SOURCE = "auto_capture";
const SENTENCE_SOURCE = "llm_extract";
const HUMAN_COUNT = 35;
/** AI 기록 28: 결정 5, 아이디어 5, 질문 5, 분류 태그 없음 12, 분류 태그 둘(근거 없음) 1. 선호 태그(직접 선호 저장)는 0. */
const AI_TAG_PLAN: ReadonlyArray<readonly string[]> = [
  ...Array(5).fill(["결정"]), ...Array(5).fill(["아이디어"]), ...Array(5).fill(["질문"]), ...Array(12).fill([]), ["결정", "질문"],
];
const AI_TYPE_OF_TAG: Readonly<Record<string, string>> = { 결정: "fact", 아이디어: "insight", 질문: "fact" };
const CONTRADICTS_WEIGHT = 0.85;

export async function createOpsLegacyStore(embedder: Embedder): Promise<{ dir: string; file: string; db: Database; store: SqliteMemoryStore }> {
  const { dir, file } = makeWalTempDir("bara-ops-legacy-");
  const db = openMemoryDatabase(file, { embeddingDim: embedder.dimension });
  return { dir, file, db, store: new SqliteMemoryStore(db, embedder) };
}

/** 템플릿 DB 를 새 임시 폴더로 그대로 복사해 연다(시험마다 같은 출발점). */
export function copyOpsLegacyDb(template: OpsLegacyDb, embedder: Embedder): OpsLegacyDb {
  const { dir, file } = makeWalTempDir("bara-ops-legacy-copy-");
  template.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  template.db.query("VACUUM INTO ?").run(file);
  const db = openMemoryDatabase(file, { embeddingDim: embedder.dimension });
  return { dir, file, db, store: new SqliteMemoryStore(db, embedder), ids: template.ids };
}

export async function buildOpsLegacyDb(
  embedder: Embedder,
  options: { copies?: number; embed?: (text: string) => Float32Array } = {},
): Promise<OpsLegacyDb> {
  const base = await createOpsLegacyStore(embedder);
  const ids = emptyIds();
  const projects = {
    warehouse: (await base.store.entitiesRepo.findOrCreateEntity("project", OPS_LEGACY_PROJECTS.warehouse)).id,
    stargame: (await base.store.entitiesRepo.findOrCreateEntity("project", OPS_LEGACY_PROJECTS.stargame)).id,
  };
  ids.emptyProjects.push((await base.store.entitiesRepo.findOrCreateEntity("project", OPS_LEGACY_PROJECTS.empty)).id);
  for (let copy = 0; copy < (options.copies ?? 1); copy += 1) {
    await buildOneCopy(base.store, base.db, ids, projects, copy, options.embed);
  }
  return { ...base, ids };
}

type Projects = { warehouse: string; stargame: string };

async function buildOneCopy(
  store: SqliteMemoryStore,
  db: Database,
  ids: OpsLegacyIds,
  projects: Projects,
  copy: number,
  embed: ((text: string) => Float32Array) | undefined,
): Promise<void> {
  let textSeq = copy * 1000;
  const text = () => opsLegacyText(textSeq++);
  const vector = (content: string) => (embed === undefined ? {} : { embedding: embed(content) });
  const projectOf = (i: number) => (i % 3 === 0 ? null : i % 3 === 1 ? projects.warehouse : projects.stargame);
  const literalOf = (projectId: string | null) =>
    projectId === projects.warehouse ? OPS_LEGACY_PROJECTS.warehouse : OPS_LEGACY_PROJECTS.stargame;

  // ── 원본 63: 사람 메모 35 + AI 기록 28 ──
  const human: number[] = [];
  for (let i = 0; i < HUMAN_COUNT; i += 1) {
    const content = i === 9 ? `별똥줍기 바구니 흔들림 효과는 끄기로 했다 ${copy > 0 ? `(되풀이 ${copy})` : ""}`.trim()
      : i === 10 ? `별똥줍기 바구니 흔들림 효과를 끄기로 했다 ${copy > 0 ? `(되풀이 ${copy})` : ""}`.trim()
      : i === 6 ? `${text()}\n\n${text()}\n\n${text()}\n\n${text()}` : text();
    const projectId = i === 9 || i === 10 ? projects.stargame : projectOf(i);
    const id = await store.addNode({
      content, sourceType: ORIGIN_SOURCE, platform: HUMAN_PLATFORM, author: "owner",
      memoryType: i < 4 ? "preference" : "fact", project_id: projectId, ...vector(content),
    });
    human.push(id);
    if (i < 4) ids.preferenceOrigins.push(id);
  }
  ids.duplicatePairs.push([human[9]!, human[10]!]);
  const ai: number[] = [];
  for (const [i, tags] of AI_TAG_PLAN.entries()) {
    const projectId = i % 2 === 0 ? projects.warehouse : projects.stargame;
    const chain = `#프로젝트:코딩, #코딩:${literalOf(projectId)}, #AI기록, ${tags.map((t) => `#${t}, `).join("")}`;
    const content = `${chain}${text()}`;
    const id = await store.addNode({
      content, sourceType: ORIGIN_SOURCE, platform: AI_PLATFORM, author: "claude-code",
      memoryType: (tags.length === 1 ? AI_TYPE_OF_TAG[tags[0]!] : "fact") as "fact",
      project_id: projectId, metadata: { tags: ["ai기록", ...tags] }, ...vector(content),
    });
    ai.push(id);
    if (tags.length > 1) ids.multiTagOrigins.push(id);
  }
  ids.origins.push(...human, ...ai);

  // ── 파생물 helper ──
  const addSentence = async (parent: number, opts: { projectId?: string | null; memoryType?: string; metadata?: Record<string, unknown> } = {}) => {
    const content = text();
    const parentProject = (db.query("SELECT project_id FROM knowledge_nodes WHERE id = ?").get(parent) as { project_id: string | null }).project_id;
    const id = await store.addNode({
      content, sourceType: SENTENCE_SOURCE, platform: "", author: "",
      memoryType: (opts.memoryType ?? "fact") as "fact", project_id: opts.projectId === undefined ? parentProject : opts.projectId,
      metadata: { source: "llm", ...(opts.metadata ?? {}) },
      provenance: { kind: "derived", parentId: parent, relation: "merged_into", edgeProvenance: "llm_extract", extractionOriginId: parent },
      ...vector(content),
    });
    ids.sentences.push(id);
    return id;
  };
  const addFragment = async (parent: number, projectId: string | null) => {
    const content = text();
    const id = await store.addNode({
      content, sourceType: ORIGIN_SOURCE, platform: "", author: "", memoryType: "fact", project_id: projectId,
      metadata: { source: "regex", regex_category: "decision", regex_score: 0.8, pending_review: false },
      provenance: regexFragmentProvenance(parent), ...vector(content),
    });
    ids.fragments.push(id);
    return id;
  };

  // ── 정규식 조각 23: 옛 글자값 21(공유 1 포함) + 원본과 같은 프로젝트 2. 조각 셋은 손자 문장을 둔다 ──
  // 마지막 둘(i 20·21)은 문장 자식이 없는 원본(사람 1, AI 1)에 붙여 "조각만 있는 원본" 보고 대상을 만든다.
  const fragmentParents = [...human.slice(12, 32), human[9]!, ai[26]!];
  for (const [i, parent] of fragmentParents.entries()) {
    const parentProject = (db.query("SELECT project_id FROM knowledge_nodes WHERE id = ?").get(parent) as { project_id: string | null }).project_id;
    const literal = i < 20 ? literalOf(parentProject) : parentProject;
    const fragment = await addFragment(parent, literal);
    if (i < 20) ids.literalProjectDerived.push(fragment);
    if (i < 3) await addSentence(fragment);
  }
  // 두 원본(서로 다른 프로젝트)이 함께 가리키는 조각 — 프로젝트를 맞출 수 없다(R33 skippedShared).
  const shared = await addFragment(human[12]!, OPS_LEGACY_PROJECTS.warehouse);
  const otherOrigin = ai.find((id) => (db.query("SELECT project_id FROM knowledge_nodes WHERE id = ?").get(id) as { project_id: string }).project_id
    !== (db.query("SELECT project_id FROM knowledge_nodes WHERE id = ?").get(human[12]!) as { project_id: string | null }).project_id)!;
  await store.addEdge({ sourceId: shared, targetId: otherOrigin, relation: "merged_into", provenance: "regex", sourceNodeId: shared, weight: 1 });
  ids.sharedFragment.push(shared);
  ids.literalProjectDerived.push(shared);

  // ── 충돌: 같은 계보 8, 질문·아이디어 낀 5, 진짜 후보 4 + 원본 1 ──
  const contradicts = (source: number, target: number) =>
    store.addEdge({ sourceId: source, targetId: target, relation: "contradicts", provenance: "system", sourceNodeId: source, weight: CONTRADICTS_WEIGHT });
  for (let i = 0; i < 8; i += 1) {
    const parent = ai[15 + i]!;
    const source = await addSentence(parent);
    const sibling = await addSentence(parent);
    await contradicts(source, sibling);
    ids.sameLineageSources.push(source);
  }
  const questionTargets = [ai[10]!, ai[11]!, ai[12]!, ai[5]!, ai[6]!];
  for (const [i, target] of questionTargets.entries()) {
    const source = await addSentence(human[20 + i]!);
    await contradicts(source, target);
    ids.questionSources.push(source);
  }
  for (let i = 0; i < 4; i += 1) {
    const source = await addSentence(human[26 + i]!);
    const target = await addSentence(ai[0 + i]!);
    await contradicts(source, target);
    ids.realSources.push(source);
  }
  const originTarget = await addSentence(ai[4]!);
  await contradicts(human[11]!, originTarget);
  ids.disputedSources.push(...ids.sameLineageSources, ...ids.questionSources, ...ids.realSources, human[11]!);

  // ── 선호 문장 10, 사람 후보 3, 정규식 키 남은 문장 4, 장소 3, 날짜 2, 옛 글자값 문장 8 ──
  for (let i = 0; i < 10; i += 1) await addSentence(human[i % 4]!, { memoryType: "preference" });
  const personSets = [["나", "김하늘"], ["회의실3", "박바다"], ["창고지기팀", "이구름"]];
  for (const [i, names] of personSets.entries()) {
    ids.personNodes.push(await addSentence(ai[16 + i]!, { metadata: { personCandidates: names } }));
  }
  for (let i = 0; i < 4; i += 1) {
    ids.staleKeyNodes.push(await addSentence(ai[19 + i]!, { metadata: { regex_category: "fact", regex_pattern_id: "p1", pending_review: true } }));
  }
  for (let i = 0; i < 2; i += 1) {
    const id = await addSentence(human[30 + i]!);
    const result = await store.setPlace(id, i === 0 ? "부산" : "제주", "system");
    if (!result.wrote) throw new Error(`ops-legacy-db: 장소를 쓰지 못했다(${id})`);
    ids.placeBad.push(id);
  }
  {
    const content = `부산에서 ${text()}`;
    const id = await store.addNode({
      content, sourceType: SENTENCE_SOURCE, memoryType: "fact", metadata: { source: "llm" },
      provenance: { kind: "derived", parentId: human[32]!, relation: "merged_into", edgeProvenance: "llm_extract", extractionOriginId: human[32]! },
      ...vector(content),
    });
    ids.sentences.push(id);
    await store.setPlace(id, "부산", "system");
    ids.placeGood.push(id);
  }
  for (let i = 0; i < 2; i += 1) {
    const id = await addSentence(human[33]!);
    if (!(await store.setEventAt(id, `2026-0${3 + i}-0${1 + i}`, "system"))) throw new Error(`ops-legacy-db: 날짜를 쓰지 못했다(${id})`);
    ids.dateNodes.push(id);
  }
  for (let i = 0; i < 8; i += 1) {
    const parent = ai[i * 3]!;
    const parentProject = (db.query("SELECT project_id FROM knowledge_nodes WHERE id = ?").get(parent) as { project_id: string | null }).project_id;
    ids.literalProjectDerived.push(await addSentence(parent, { projectId: literalOf(parentProject) }));
  }
  // 나머지 문장으로 103 을 채운다.
  const fillerParents = [...human.slice(12, 34), ...ai];
  for (let i = 0; ids.sentences.length < 103 * (copy + 1); i += 1) await addSentence(fillerParents[i % fillerParents.length]!);

  // ── 정리 AI 일정 노드 2: 메모는 프로젝트가 있는데 일정 노드는 비어 있다 ──
  const memo = human[13]!; // 프로젝트가 있는 사람 메모(projectOf(13))
  for (let i = 0; i < 2; i += 1) {
    const content = text();
    const id = await store.addNode({
      content, sourceType: SENTENCE_SOURCE, memoryType: "fact", project_id: null,
      metadata: { scheduleOccurrence: true, scheduleSourceNodeId: memo },
      provenance: { kind: "derived", parentId: memo, relation: "merged_into", edgeProvenance: "evolver", extractionOriginId: memo },
      ...vector(content),
    });
    ids.scheduleNodes.push(id);
  }

  // ── 숫자 태그 연결 3: 82 는 다른 역할 연결이 남아 개념이 남고, 3번 은 고아가 된다 ──
  const cid82 = await store.findOrCreateTagConcept(copy === 0 ? "82" : `8${copy}2`);
  const cid3 = await store.findOrCreateTagConcept(copy === 0 ? "3번" : `${copy + 3}번`);
  const cidTag = await store.findOrCreateTagConcept("ai기록");
  const numericNodes = [ai[23]!, ai[24]!, ai[25]!];
  for (const [i, node] of numericNodes.entries()) {
    const row = db.query("SELECT metadata_json FROM knowledge_nodes WHERE id = ?").get(node) as { metadata_json: string };
    const metadata = JSON.parse(row.metadata_json) as { tags: string[] };
    metadata.tags.push(i < 2 ? (copy === 0 ? "82" : `8${copy}2`) : (copy === 0 ? "3번" : `${copy + 3}번`));
    db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(JSON.stringify(metadata), node);
    await store.addNodeConceptEdge(node, i < 2 ? cid82 : cid3, "tag", "hashtag", node);
    await store.addNodeConceptEdge(node, cidTag, "tag", "hashtag", node);
  }
  await store.addNodeConceptEdge(human[2]!, cid82, "mention", "llm_extract", human[2]!);
  ids.numericTagNodes.push(...numericNodes);
  ids.orphanConceptNames.push(copy === 0 ? "3번" : `${copy + 3}번`);
  ids.keptConceptNames.push(copy === 0 ? "82" : `8${copy}2`, "ai기록");

  // ── 청크 5: 긴 메모(사람 6)에 청크 3 — 0·2 는 살아 있고 1 은 휴지통(살아 있는 2 가 1 의 글을 품는 옛 세대, 되살리지 않음).
  //    다른 메모(사람 7)에 청크 2 — 둘 다 휴지통(원본에 살아 있는 청크가 없어 되살릴 대상) ──
  const chunkTexts = [text(), text(), text(), text()];
  const chunkPlan: ReadonlyArray<{ parent: number; index: number; content: string }> = [
    { parent: human[6]!, index: 0, content: chunkTexts[0]! },
    { parent: human[6]!, index: 1, content: chunkTexts[1]! },
    { parent: human[6]!, index: 2, content: `${chunkTexts[1]!} 덧붙인 문장` },
    { parent: human[7]!, index: 0, content: chunkTexts[2]! },
    { parent: human[7]!, index: 1, content: chunkTexts[3]! },
  ];
  const chunks: number[] = [];
  for (const { parent, index, content } of chunkPlan) {
    chunks.push(await store.addNode({
      content, sourceType: "document_chunk", memoryType: "fact",
      project_id: (db.query("SELECT project_id FROM knowledge_nodes WHERE id = ?").get(parent) as { project_id: string | null }).project_id,
      metadata: { parentNodeId: parent, chunkIndex: index }, provenance: chunkProvenance(parent), ...vector(content),
    }));
  }
  const trashed = [chunks[1]!, chunks[3]!, chunks[4]!];
  const moved = await store.trashNodes(trashed, "selected_only");
  if (moved.movedIds.length !== 3) throw new Error(`ops-legacy-db: 청크 셋을 휴지통으로 옮기지 못했다(${moved.movedIds.join(",")})`);
  ids.trashedChunks.push(chunks[3]!, chunks[4]!);
  ids.oldGenerationChunks.push(chunks[1]!);

  // ── 깨진 metadata: 살아 있는 표 2, 휴지통 표 1 ──
  const archivedMemo = human[34]!;
  const movedMemo = await store.trashNodes([archivedMemo], "selected_only");
  if (!movedMemo.movedIds.includes(archivedMemo)) throw new Error("ops-legacy-db: 메모를 휴지통으로 옮기지 못했다");
  ids.origins.splice(ids.origins.indexOf(archivedMemo), 1);
  for (const id of [human[4]!, human[5]!]) {
    db.query("UPDATE knowledge_nodes SET metadata_json = ? WHERE id = ?").run(`{"tags": ["깨진 글${id}"`, id);
    ids.brokenLive.push(id);
  }
  db.query("UPDATE knowledge_nodes_archive SET metadata_json = ? WHERE id = ?").run(`{"memo": ${archivedMemo}`, archivedMemo);
  ids.brokenArchive.push(archivedMemo);

  // ── 벡터 없음 1, 길이 0 1 ──
  db.query("DELETE FROM vec_nodes WHERE node_id = ?").run(human[7]!);
  ids.missingVector.push(human[7]!);
  db.query("DELETE FROM vec_nodes WHERE node_id = ?").run(human[8]!);
  db.query("INSERT INTO vec_nodes (node_id, embedding) VALUES (?, ?)").run(human[8]!, new Float32Array(store.embedder.dimension));
  ids.zeroVector.push(human[8]!);

  // ── disputed 18, 옛 임베딩 입력(AI 기록의 사슬 붙은 글) ──
  for (const id of ids.disputedSources.slice(-18)) {
    db.query(`UPDATE knowledge_nodes SET metadata_json = json_set(metadata_json, '$.sharedMemory', json('{"status":"disputed","revision":0,"assertionKind":"unknown"}')) WHERE id = ?`)
      .run(id);
  }
  for (const id of ai) db.query("UPDATE knowledge_nodes SET embedding_text = NULL WHERE id = ?").run(id);

  // ── 판정 기록: 살아 있는 짝 2, 사라진 글의 짝 2 ──
  const insertJudgment = db.query(
    "INSERT INTO conflict_judgments (pair_key, judge_model, prompt_version, verdict, judged_at) VALUES (?, 'ollama:test', 1, 'compatible', '2026-12-01 10:00:00')",
  );
  const liveText = (id: number) => (db.query("SELECT content FROM knowledge_nodes WHERE id = ?").get(id) as { content: string }).content;
  insertJudgment.run(conflictJudgmentPairKey(liveText(ids.realSources.at(-4)!), liveText(ids.realSources.at(-3)!)));
  insertJudgment.run(conflictJudgmentPairKey(liveText(human[11]!), `${copy} 사라진 글 하나`));
  insertJudgment.run(conflictJudgmentPairKey(`${copy} 사라진 글 둘`, `${copy} 사라진 글 셋`));
  insertJudgment.run(conflictJudgmentPairKey(`${copy} 사라진 글 넷`, `${copy} 사라진 글 다섯`));
  ids.deadJudgments += 2;
}

/** 합성 DB 파일 경로 아래 시험 폴더(백업 배선 등). */
export function opsLegacySideDir(legacy: OpsLegacyDb, name: string): string {
  return join(legacy.dir, name);
}
