/**
 * revision-repository.test.ts — getRevisionSummariesForNodes (단계 E 설계 4.3·4.6).
 * 실제 SQLite 스키마(openMemoryDatabase)로, 개정 0·2·7건 노드를 한 번에 묻는다.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../migrations.ts";
import { RevisionRepository } from "./revision-repository.ts";

let db: Database;
let repo: RevisionRepository;

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  repo = new RevisionRepository(db);
});
afterEach(() => db.close());

async function addRevisions(oldNodeId: number, count: number, newNodeId: number | null = null): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(await repo.insertRevision({
      oldNodeId, newNodeId, revisionType: "manual", reason: `사유 ${i}`, oldContent: `옛 본문 ${i} ${"나".repeat(30)}`, editor: "시험",
    }));
  }
  return ids;
}

describe("getRevisionSummariesForNodes", () => {
  test("개정 0·2·7건 → total 0·2·7, recent 0·2·5, 최신순", async () => {
    await addRevisions(2, 2);
    const seven = await addRevisions(3, 7);
    const map = repo.getRevisionSummariesForNodes([1, 2, 3], 5, 80);
    expect(map.get(1)).toEqual({ total: 0, recent: [] });
    expect(map.get(2)!.total).toBe(2);
    expect(map.get(2)!.recent).toHaveLength(2);
    expect(map.get(3)!.total).toBe(7);
    expect(map.get(3)!.recent.map((r) => r.id)).toEqual([...seven].reverse().slice(0, 5));
  });

  test("맞은편 노드를 가리킨다 — 옛 노드에서는 새 노드, 새 노드에서는 옛 노드", async () => {
    await addRevisions(10, 1, 11);
    const map = repo.getRevisionSummariesForNodes([10, 11], 5, 80);
    expect(map.get(10)!.recent[0]!.otherNodeId).toBe(11);
    expect(map.get(11)!.recent[0]!.otherNodeId).toBe(10);
    expect(map.get(11)!.total).toBe(1);
  });

  test("순수 비활성화(새 노드 없음)는 otherNodeId 가 null, 본문이 지워졌으면 oldExcerpt 도 null", async () => {
    const [id] = await addRevisions(20, 1);
    db.run("UPDATE memory_revisions SET old_content = NULL WHERE id = ?", [id!]);
    const item = repo.getRevisionSummariesForNodes([20], 5, 80).get(20)!.recent[0]!;
    expect(item.otherNodeId).toBeNull();
    expect(item.oldExcerpt).toBeNull();
    expect(item.editor).toBe("시험");
  });

  test("oldExcerpt 는 앞 excerptMaxChars 글자만", async () => {
    await addRevisions(30, 1);
    const item = repo.getRevisionSummariesForNodes([30], 5, 8).get(30)!.recent[0]!;
    expect([...item.oldExcerpt!]).toHaveLength(8);
    expect(item.oldExcerpt!.startsWith("옛 본문 0")).toBe(true);
  });

  test("입력 id 마다 한 칸, 중복 id 는 한 칸, 빈 입력은 빈 맵", () => {
    expect(repo.getRevisionSummariesForNodes([], 5, 80).size).toBe(0);
    expect(repo.getRevisionSummariesForNodes([4, 4, 5], 5, 80).size).toBe(2);
  });

  test("limit·excerptMaxChars 가 양의 정수가 아니면 이름 붙은 오류", () => {
    expect(() => repo.getRevisionSummariesForNodes([1], 0, 80)).toThrow("revision summary limit");
    expect(() => repo.getRevisionSummariesForNodes([1], 5, 0)).toThrow("revision excerpt length");
  });
});
