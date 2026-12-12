/**
 * same-project.int.test.ts — 같은 프로젝트 판정(2026-12-08 단계 F 설계 4.4, 판정 R60)과 그 아래 동기판(entities 동기 읽기·
 * projectGroupForWriteSync), 정리 제안 표시 거름의 두 새 종류 분기(설계 4.1).
 * 실제 SQLite(:memory:) + 실제 bge-m3 store. 가짜 객체 없음. 글은 모두 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { CleanupProposalsRepository } from "../db/store-internal/cleanup-proposals-repository.ts";
import { AI_AUTHORED_PLATFORM } from "./ai-authored.ts";
import { projectGroupForWrite, projectGroupForWriteSync } from "./project-scope-resolver.ts";
import { isSameProjectSync } from "./same-project.ts";
import { CONFLICT_RESOLVE_KIND, MEMORY_MERGE_KIND } from "../server-internal/cleanup-external/conflict-merge-payload.ts";

let embedder: Bgem3Embedder;
let db: Database;
let store: SqliteMemoryStore;
beforeAll(async () => { embedder = new Bgem3Embedder(); await embedder.load(); }, 180_000);
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => db.close());

describe("isSameProjectSync", () => {
  test("null 규칙: 둘 다 null 이면 참, 한쪽만 null 이면 거짓", () => {
    expect(isSameProjectSync(store, null, null)).toBe(true);
    expect(isSameProjectSync(store, "알파", null)).toBe(false);
    expect(isSameProjectSync(store, null, "알파")).toBe(false);
  });

  test("prj_ 번호·이름 글자값·별칭 글자값은 같은 프로젝트, 다른 프로젝트는 아니다", async () => {
    const alpha = await store.findOrCreateProject({ name: "알파" });
    const beta = await store.findOrCreateProject({ name: "베타" });
    store.entitiesRepo.setKoAliases(alpha.projectId, ["에이"]);
    // 묶음은 실제로 기억에 쓰인 옛 글자값만 담는다(projectGroupForWrite 규칙) — 비교 대상도 늘 기억의 project_id 값이다.
    expect(isSameProjectSync(store, "에이", alpha.projectId)).toBe(false);
    await store.addNode({ content: "옛 글자값 기억", project_id: "알파" });
    await store.addNode({ content: "별칭 글자값 기억", project_id: "에이" });
    expect(isSameProjectSync(store, alpha.projectId, "알파")).toBe(true);
    expect(isSameProjectSync(store, "알파", alpha.projectId)).toBe(true);
    expect(isSameProjectSync(store, "에이", alpha.projectId)).toBe(true);
    expect(isSameProjectSync(store, alpha.projectId, beta.projectId)).toBe(false);
    expect(isSameProjectSync(store, "알파", "베타")).toBe(false);
  });

  test("두 프로젝트와 겹치는 별칭 글자값은 그 글자값 하나만 같다(모호하면 넓히지 않음)", async () => {
    const a = await store.findOrCreateProject({ name: "감마" });
    const b = await store.findOrCreateProject({ name: "델타" });
    store.entitiesRepo.setKoAliases(a.projectId, ["겹침"]);
    store.entitiesRepo.setKoAliases(b.projectId, ["겹침"]);
    expect(isSameProjectSync(store, "겹침", "겹침")).toBe(true);
    expect(isSameProjectSync(store, "겹침", a.projectId)).toBe(false);
  });
});

describe("동기판은 비동기판과 같은 결과(규칙 한 벌)", () => {
  test("projectGroupForWriteSync ≡ projectGroupForWrite, entities get·findByNameOrAlias·list 동기판 ≡ 비동기판", async () => {
    const project = await store.findOrCreateProject({ name: "엡실론" });
    store.entitiesRepo.setKoAliases(project.projectId, ["이프"]);
    await store.addNode({ content: "옛 글자값 기억", project_id: "엡실론" });
    for (const value of [project.projectId, "엡실론", "이프", "처음보는값"]) {
      expect(projectGroupForWriteSync(store, { kind: "value", value })).toEqual(await projectGroupForWrite(store, { kind: "value", value }));
    }
    expect(projectGroupForWriteSync(store, { kind: "new_project", name: "엡실론2" }))
      .toEqual(await projectGroupForWrite(store, { kind: "new_project", name: "엡실론2" }));
    const repo = store.entitiesRepo;
    expect(repo.getSync(project.projectId)).toEqual(await repo.get(project.projectId));
    expect(repo.getSync("없는번호")).toBeNull();
    expect(repo.findByNameOrAliasSync("project", "이프")).toEqual(await repo.findByNameOrAlias("project", "이프"));
    expect(repo.listSync("project")).toEqual(await repo.list("project"));
  });
});

describe("정리 제안 표시 거름 — 두 새 종류는 두 기억 모두 통과해야 보인다(설계 4.1)", () => {
  test("한쪽이 AI 가 프로젝트에 저장한 기억이면 그 제안은 대기 목록에서 빠진다", async () => {
    const repo = new CleanupProposalsRepository(db);
    const user = await store.addNode({ content: "가상 사용자 메모" });
    const other = await store.addNode({ content: "가상 사용자 메모 둘" });
    const aiProject = await store.addNode({ content: "가상 AI 프로젝트 기록", project_id: "가상프로젝트" });
    db.query("UPDATE knowledge_nodes SET platform = ? WHERE id = ?").run(AI_AUTHORED_PLATFORM, aiProject);
    const visible = repo.insert(CONFLICT_RESOLVE_KIND, { leftId: user, rightId: other });
    const hiddenLeft = repo.insert(CONFLICT_RESOLVE_KIND, { leftId: aiProject, rightId: other });
    const hiddenMerge = repo.insert(MEMORY_MERGE_KIND, { survivorId: user, mergedId: aiProject });
    const shownMerge = repo.insert(MEMORY_MERGE_KIND, { survivorId: user, mergedId: other });
    const pending = repo.findPending(50).map((p) => p.id);
    expect(pending).toEqual(expect.arrayContaining([visible, shownMerge]));
    expect(pending).not.toContain(hiddenLeft);
    expect(pending).not.toContain(hiddenMerge);
    expect(repo.isExcluded(hiddenMerge)).toBe(true);
    expect(repo.countPending()).toBe(2);
  });

  test("거름 SQL 의 종류 글자는 종류 상수와 같다", async () => {
    const source = await Bun.file(new URL("./cleanup-deep-pass/proposal-eligibility.ts", import.meta.url)).text();
    expect(source).toContain(`'${CONFLICT_RESOLVE_KIND}'`);
    expect(source).toContain(`'${MEMORY_MERGE_KIND}'`);
  });
});
