/**
 * save-input-project.test.ts — 저장 프로젝트 확정(resolveWriteProject·materializeWriteProject)과
 * 파생물 프로젝트 맞추기(alignDerivedProjectsToOrigin) (2026-12-08 단계 B 설계 3.2·3.3, 판정 R23·R33).
 *
 * 실제 bun:sqlite + sqlite-vec + Bgem3Embedder 통합 검증이다(Mock 객체 금지). 글·프로젝트 이름은 전부
 * 새로 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { RegexL0Extractor } from "../memory/regex-l0/extractor.ts";
import { REGEX_ATOM_SOURCE } from "../memory/shared-memory-contract.ts";
import { resolveMemoryReadScope } from "../memory/project-scope-resolver.ts";
import { readMemoryVisibility } from "../memory/shared-memory-read.ts";
import { saveTextInput } from "./save-input.ts";
import {
  alignDerivedProjectsToOrigin,
  countDerivedProjectMismatch,
  materializeWriteProject,
  resolveWriteProject,
  WriteProjectLookupError,
  writeProjectBindingKey,
} from "./save-input-project.ts";
import type { SaveTextInputArgs } from "./save-input-types.ts";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => db.close());

const NAME = "가상탐사선";
const BODY = "착륙 지점은 북쪽 분화구로 정했다. 예비 지점은 남쪽 평원이다.";
const CHAINED = `#프로젝트:${NAME}, ${BODY}`;

function scoped(content: string, projectId: string | null): SaveTextInputArgs {
  return { content, source: "dashboard:manual", projectId, aiRecordsDecompose: false };
}

describe("resolveWriteProject — 경우별 저장 값·비교 묶음 (먼저 확인할 것 2)", () => {
  test("사슬 existing: 저장 = 그 prj_ 번호, 묶음 = 번호 + 쓰이는 옛 글자값", async () => {
    const project = await store.findOrCreateProject({ name: NAME });
    await store.addNode({ content: "이름 글자값으로 저장된 옛 기억", project_id: NAME });
    const resolved = await resolveWriteProject(store, scoped(CHAINED, null));
    expect(resolved).toEqual({
      storedProjectId: project.projectId,
      comparisonProjectIds: [NAME, project.projectId].sort(),
      pendingNewProjectName: null,
    });
  });

  test("사슬 existing + 이름 인자: 사슬이 이기고 묶음은 같다", async () => {
    const project = await store.findOrCreateProject({ name: NAME });
    const resolved = await resolveWriteProject(store, scoped(CHAINED, NAME));
    expect(resolved).toEqual({
      storedProjectId: project.projectId,
      comparisonProjectIds: [project.projectId],
      pendingNewProjectName: null,
    });
  });

  test("사슬 new: 저장 값은 아직 없고 만들 이름을 남긴다, 묶음은 그 이름으로 쓰인 옛 값뿐", async () => {
    const empty = await resolveWriteProject(store, scoped(CHAINED, null));
    expect(empty).toEqual({ storedProjectId: null, comparisonProjectIds: [], pendingNewProjectName: NAME });
    expect(writeProjectBindingKey(empty)).toBe(`new:${NAME}`);

    await store.addNode({ content: "이름 글자값으로 저장된 옛 기억", project_id: NAME });
    const legacy = await resolveWriteProject(store, scoped(CHAINED, null));
    expect(legacy.comparisonProjectIds).toEqual([NAME]);
    // 읽기만 한다 — 프로젝트 행을 만들지 않는다.
    expect((await store.findProjectByNameOrAlias(NAME)).project).toBeNull();
  });

  test("사슬 없음 + 이름·별칭·prj_ 인자: 저장 = 인자 글자값 그대로, 묶음 = 번호 + 그 값", async () => {
    const project = await store.findOrCreateProject({ name: NAME });
    store.entitiesRepo.setKoAliases(project.projectId, ["탐사"]);
    expect(await resolveWriteProject(store, scoped(BODY, NAME))).toEqual({
      storedProjectId: NAME,
      comparisonProjectIds: [NAME, project.projectId].sort(),
      pendingNewProjectName: null,
    });
    expect(await resolveWriteProject(store, scoped(BODY, "탐사"))).toEqual({
      storedProjectId: "탐사",
      comparisonProjectIds: ["탐사", project.projectId].sort(),
      pendingNewProjectName: null,
    });
    expect(await resolveWriteProject(store, scoped(BODY, project.projectId))).toEqual({
      storedProjectId: project.projectId,
      comparisonProjectIds: [project.projectId],
      pendingNewProjectName: null,
    });
  });

  test("사슬 없음 + 모르는 글자값 인자: 저장 = 그 값, 묶음 = 그 값", async () => {
    expect(await resolveWriteProject(store, scoped(BODY, "가상우물"))).toEqual({
      storedProjectId: "가상우물",
      comparisonProjectIds: ["가상우물"],
      pendingNewProjectName: null,
    });
  });

  test("둘 다 없음: 저장 null, 묶음 null(무소속 범위)", async () => {
    expect(await resolveWriteProject(store, scoped(BODY, null))).toEqual({
      storedProjectId: null,
      comparisonProjectIds: null,
      pendingNewProjectName: null,
    });
  });

  test("모호한 사슬 이름: 붙이지 않으니 인자(없으면 무소속)를 쓴다", async () => {
    const a = await store.findOrCreateProject({ name: "가상알파" });
    const b = await store.findOrCreateProject({ name: "가상베타" });
    store.entitiesRepo.setKoAliases(a.projectId, ["겹침"]);
    store.entitiesRepo.setKoAliases(b.projectId, ["겹침"]);
    const content = `#프로젝트:겹침, ${BODY}`;
    expect(await resolveWriteProject(store, scoped(content, null))).toEqual({
      storedProjectId: null, comparisonProjectIds: null, pendingNewProjectName: null,
    });
    expect(await resolveWriteProject(store, scoped(content, "가상우물"))).toEqual({
      storedProjectId: "가상우물", comparisonProjectIds: ["가상우물"], pendingNewProjectName: null,
    });
  });

  test("프로젝트 조회가 DB 오류로 실패하면 원인을 담은 WriteProjectLookupError 로 멈추고 저장도 하지 않는다(판정 R68)", async () => {
    db.run("ALTER TABLE entities RENAME TO entities_hidden_for_test");
    try {
      const failure = await resolveWriteProject(store, scoped(CHAINED, "가상우물")).then(
        () => null,
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(WriteProjectLookupError);
      const error = failure as WriteProjectLookupError;
      expect(error.message).toContain('"가상우물"');
      expect(error.message).toMatch(/no such table: entities/);
      expect(error.cause).toBeInstanceOf(Error);

      await expect(saveTextInput(store, scoped(CHAINED, null))).rejects.toBeInstanceOf(WriteProjectLookupError);
      expect((db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get() as { n: number }).n).toBe(0);
    } finally {
      db.run("ALTER TABLE entities_hidden_for_test RENAME TO entities");
    }
  });
});

describe("materializeWriteProject", () => {
  test("사슬 new 면 프로젝트를 만들고 번호를 돌려준다, 아니면 저장 값 그대로", async () => {
    const resolved = await resolveWriteProject(store, scoped(CHAINED, null));
    const id = await materializeWriteProject(store, resolved);
    const lookup = await store.findProjectByNameOrAlias(NAME);
    expect(id).toBe(lookup.project!.projectId);
    expect(await materializeWriteProject(store, await resolveWriteProject(store, scoped(BODY, "가상우물"))))
      .toBe("가상우물");
  });

  test("사슬 new 저장 뒤 원본의 project_id 는 처음부터 그 번호이고 사슬 배선이 바꾸지 않는다", async () => {
    const saved = await saveTextInput(store, { aiRecordsDecompose: false, content: CHAINED, source: "dashboard:manual" });
    const project = (await store.findProjectByNameOrAlias(NAME)).project!;
    expect((await store.getNode(saved.originNodeId!))!.projectId).toBe(project.projectId);
  });
});

/** 정규식 조각 노드를 원본 계보로 붙인다(저장 경로가 만드는 모양과 같은 표시). */
async function addFragment(content: string, parentId: number, projectId: string | null): Promise<number> {
  return store.addNode({
    content,
    sourceType: "auto_capture",
    metadata: { source: REGEX_ATOM_SOURCE },
    project_id: projectId,
    provenance: { kind: "derived", parentId, relation: "merged_into", edgeProvenance: "regex" },
  });
}

/** LLM 추출 문장(또는 일정 기록) 노드를 parentId 계보로 붙인다. */
async function addLlmChild(
  content: string,
  parentId: number,
  originId: number,
  projectId: string | null,
  metadata: Record<string, unknown> = {},
): Promise<number> {
  return store.addNode({
    content,
    sourceType: "llm_extract",
    metadata,
    project_id: projectId,
    provenance: {
      kind: "derived", parentId, relation: "merged_into", edgeProvenance: "system", extractionOriginId: originId,
    },
  });
}

const LONG_MEMO = [
  "가상 연구소의 주간 정리를 적는다. 배포는 금요일로 정했다.",
  "",
  "둘째 문단은 장비 이야기다. 냉각 장치를 새로 들이기로 했다.",
  "",
  "셋째 문단은 일정 이야기다. 다음 점검은 월말에 한다.",
].join("\n");

/** 청크·정규식 조각·LLM 문장(청크 아래 후손 포함)·일정 기록을 가진 원본 하나를 만든다. */
async function originWithDerivatives(projectId: string): Promise<{ originId: number; derived: number[] }> {
  const saved = await saveTextInput(store, {
    aiRecordsDecompose: false,
    content: LONG_MEMO,
    source: "dashboard:manual",
    projectId,
    chunking: { tokenCap: 20, minChunkTokens: 1 },
    regexL0: new RegexL0Extractor({ patternPaths: [], boosterPaths: [], userRepo: undefined, langs: ["ko"] }),
    regexEnabled: true,
  });
  const originId = saved.originNodeId!;
  expect(saved.chunkNodeIds.length).toBeGreaterThan(0);
  expect(saved.extracted.length).toBeGreaterThan(0);
  const llm = await addLlmChild("가상 연구소는 냉각 장치를 새로 들인다.", saved.chunkNodeIds[0]!, originId, projectId);
  const schedule = await addLlmChild("가상 연구소 월말 점검", originId, originId, projectId, { scheduleOccurrence: true });
  const derived = [...saved.chunkNodeIds, ...saved.extracted, llm, schedule].sort((a, b) => a - b);
  for (const id of derived) expect((await store.getNode(id))!.projectId).toBe(projectId);
  return { originId, derived };
}

describe("alignDerivedProjectsToOrigin (판정 R23·R33)", () => {
  test("원본의 project_id 를 바꾼 뒤 부르면 청크·조각·LLM 문장·일정 기록이 모두 따라온다", async () => {
    const { originId, derived } = await originWithDerivatives("가상알파");
    await store.setNodeProjectId(originId, "가상베타");
    const result = await alignDerivedProjectsToOrigin(store, [originId]);
    expect(result).toEqual({ aligned: derived, skippedShared: [] });
    for (const id of derived) expect((await store.getNode(id))!.projectId).toBe("가상베타");
    expect((await store.getNode(originId))!.projectId).toBe("가상베타");
  });

  test("이미 같으면 빈 결과이고 DB 개정 번호가 그대로다", async () => {
    const { originId } = await originWithDerivatives("가상알파");
    const revision = store.getDbRevision();
    expect(await alignDerivedProjectsToOrigin(store, [originId])).toEqual({ aligned: [], skippedShared: [] });
    expect(store.getDbRevision()).toBe(revision);
  });

  test("다른 원본의 파생물은 그대로다", async () => {
    const first = await originWithDerivatives("가상알파");
    const other = await store.addNode({ content: "다른 가상 원본: 창고 열쇠는 관리실에 둔다.", project_id: "가상알파" });
    const otherChild = await addLlmChild("창고 열쇠는 관리실에 있다.", other, other, "가상알파");
    await store.setNodeProjectId(first.originId, "가상베타");
    await store.setNodeProjectId(other, "가상감마");
    const result = await alignDerivedProjectsToOrigin(store, [first.originId]);
    expect(result.aligned).toEqual(first.derived);
    expect((await store.getNode(otherChild))!.projectId).toBe("가상알파");
  });

  test("맞춘 뒤 새 프로젝트 범위 검색에 파생물이 나오고 옛 프로젝트 범위에는 나오지 않는다", async () => {
    const oldProject = await store.findOrCreateProject({ name: "가상알파" });
    const newProject = await store.findOrCreateProject({ name: "가상베타" });
    // 옛 프로젝트 범위가 비지 않게 옛 프로젝트에 남는 원본을 하나 둔다.
    await store.addNode({ content: "옛 프로젝트에 남는 가상 원본", project_id: oldProject.projectId });
    const { originId, derived } = await originWithDerivatives(oldProject.projectId);
    await store.setNodeProjectId(originId, newProject.projectId);
    await alignDerivedProjectsToOrigin(store, [originId]);

    const fragmentId = derived.find((id) => !db.query(
      "SELECT 1 FROM knowledge_nodes WHERE id = ? AND source_type <> 'auto_capture'",
    ).get(id))!;
    const fragment = (await store.getNode(fragmentId))!;
    const queryVec = await embedder.embed(fragment.content);
    async function scopedHits(projectId: string): Promise<number[]> {
      const scope = await resolveMemoryReadScope(store, { projectId }, "global");
      const { allowedIds } = readMemoryVisibility(store, scope);
      return (await store.searchByVectorRaw(queryVec, 10, [...allowedIds!])).map((hit) => hit.nodeId);
    }
    expect(await scopedHits(newProject.projectId)).toContain(fragmentId);
    expect(await scopedHits(oldProject.projectId)).not.toContain(fragmentId);
  });

  test("같은 프로젝트의 두 원본이 함께 가리키는 조각은 맞춘다", async () => {
    const a = await store.addNode({ content: "가상 원본 하나: 회의 결론을 적는다. 배포는 금요일로 정했다.", project_id: "가상알파" });
    const b = await store.addNode({ content: "가상 원본 둘: 다시 적는다. 배포는 금요일로 정했다.", project_id: "가상알파" });
    const fragment = await addFragment("배포는 금요일로 정했다.", a, "가상감마");
    // 같은 본문·같은 프로젝트 조각을 둘째 원본에서 저장하면 흡수되며 둘째 원본으로 가는 계보가 생긴다.
    expect(await addFragment("배포는 금요일로 정했다.", b, "가상감마")).toBe(fragment);
    expect(await alignDerivedProjectsToOrigin(store, [a, b])).toEqual({ aligned: [fragment], skippedShared: [] });
    expect((await store.getNode(fragment))!.projectId).toBe("가상알파");
  });

  test("프로젝트가 다른 두 원본이 함께 가리키는 조각은 건드리지 않고 skippedShared 로 돌려준다", async () => {
    const a = await store.addNode({ content: "가상 원본 하나: 회의 결론을 적는다. 배포는 금요일로 정했다.", project_id: "가상알파" });
    const b = await store.addNode({ content: "가상 원본 둘: 다시 적는다. 배포는 금요일로 정했다.", project_id: "가상베타" });
    const fragment = await addFragment("배포는 금요일로 정했다.", a, null);
    expect(await addFragment("배포는 금요일로 정했다.", b, null)).toBe(fragment);
    const revision = store.getDbRevision();
    expect(await alignDerivedProjectsToOrigin(store, [a])).toEqual({ aligned: [], skippedShared: [fragment] });
    expect((await store.getNode(fragment))!.projectId).toBeNull();
    expect(store.getDbRevision()).toBe(revision);
  });

  test("없는 번호나 파생물 번호를 넘기면 그 번호를 밝혀 멈춘다", async () => {
    const { derived } = await originWithDerivatives("가상알파");
    await expect(alignDerivedProjectsToOrigin(store, [987654])).rejects.toThrow("987654");
    await expect(alignDerivedProjectsToOrigin(store, [derived[0]!])).rejects.toThrow("파생물");
  });
});

describe("countDerivedProjectMismatch — doctor 의 derivedProjectMismatch 와 맞추기 함수의 같은 기준 (단계 G 설계 10.2)", () => {
  test("어긋난 것이 없으면 0, 원본의 프로젝트를 바꾸면 맞출 수 있는 파생물 수와 같고 맞춘 뒤 0", async () => {
    const { originId, derived } = await originWithDerivatives("가상알파");
    expect(countDerivedProjectMismatch(db)).toBe(0);
    await store.setNodeProjectId(originId, "가상베타");
    expect(countDerivedProjectMismatch(db)).toBe(derived.length);
    const result = await alignDerivedProjectsToOrigin(store, [originId]);
    expect(result.aligned.length).toBe(derived.length);
    expect(countDerivedProjectMismatch(db)).toBe(0);
  });

  test("원본이 무소속(null)이면 프로젝트가 있는 파생물도 어긋난 것으로 센다", async () => {
    const origin = await store.addNode({ content: "무소속 가상 원본: 창고 열쇠는 관리실에 둔다." });
    await addLlmChild("창고 열쇠는 관리실에 있다.", origin, origin, "가상알파");
    expect(countDerivedProjectMismatch(db)).toBe(1);
  });

  test("프로젝트가 다른 두 원본이 함께 가리키는 공유 조각은 맞출 수 없으므로 세지 않는다", async () => {
    const a = await store.addNode({ content: "가상 원본 하나: 회의 결론을 적는다. 배포는 금요일로 정했다.", project_id: "가상알파" });
    const b = await store.addNode({ content: "가상 원본 둘: 다시 적는다. 배포는 금요일로 정했다.", project_id: "가상베타" });
    const fragment = await addFragment("배포는 금요일로 정했다.", a, null);
    expect(await addFragment("배포는 금요일로 정했다.", b, null)).toBe(fragment);
    expect(countDerivedProjectMismatch(db)).toBe(0);
    expect((await alignDerivedProjectsToOrigin(store, [a])).skippedShared).toEqual([fragment]);
  });

  test("같은 프로젝트의 두 원본이 함께 가리키는 조각은 파생물의 프로젝트가 다를 때만 센다", async () => {
    const a = await store.addNode({ content: "가상 원본 하나: 회의 결론을 적는다. 배포는 금요일로 정했다.", project_id: "가상알파" });
    const b = await store.addNode({ content: "가상 원본 둘: 다시 적는다. 배포는 금요일로 정했다.", project_id: "가상알파" });
    const fragment = await addFragment("배포는 금요일로 정했다.", a, "가상감마");
    expect(await addFragment("배포는 금요일로 정했다.", b, "가상감마")).toBe(fragment);
    expect(countDerivedProjectMismatch(db)).toBe(1);
    await alignDerivedProjectsToOrigin(store, [a, b]);
    expect(countDerivedProjectMismatch(db)).toBe(0);
  });

  test("원본뿐인 DB 는 0", async () => {
    await store.addNode({ content: "가상 원본만 있다.", project_id: "가상알파" });
    expect(countDerivedProjectMismatch(db)).toBe(0);
  });
});
