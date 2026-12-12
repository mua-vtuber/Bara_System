/**
 * 백필 후보 — 정규식 조각과 AI 가 쓴 기록(2026-12-08 단계 B 설계 2.3·2.4·2.6). 실제 SQLite.
 * 후보 조회는 임베딩을 쓰지 않아 노드·엣지를 SQL 로 직접 넣는다(임베더는 싣지 않는다).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../migrations.ts";
import { SqliteMemoryStore } from "../store.ts";
import { Bgem3Embedder } from "../../embedding/bge-m3.ts";

let db: Database;
let store: SqliteMemoryStore;

beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, new Bgem3Embedder());
});
afterEach(() => db.close());

function insertNode(opts: {
  content: string;
  sourceType?: string;
  platform?: string;
  metadata?: Record<string, unknown>;
}): number {
  return Number(
    db.query("INSERT INTO knowledge_nodes (content, source_type, platform, metadata_json) VALUES (?, ?, ?, ?)")
      .run(opts.content, opts.sourceType ?? "auto_capture", opts.platform ?? "", JSON.stringify(opts.metadata ?? {}))
      .lastInsertRowid,
  );
}

function link(childId: number, parentId: number, relation: "merged_into" | "parent_of", provenance: string): void {
  db.query("INSERT INTO knowledge_edges (source_id, target_id, relation, provenance) VALUES (?, ?, ?, ?)")
    .run(childId, parentId, relation, provenance);
}

/** 원문 + 그 원문에 merged_into(regex) 로 붙은 정규식 조각. */
function originWithFragment(content: string): { origin: number; fragment: number } {
  const origin = insertNode({ content, platform: "pet" });
  const fragment = insertNode({
    content: "배포는 금요일로 정했다.",
    metadata: { source: "regex", regex_score: 6, auto_stored: true },
  });
  link(fragment, origin, "merged_into", "regex");
  return { origin, fragment };
}

async function candidateIds(excludeAiAuthored?: boolean): Promise<number[]> {
  return (await store.getBackfillCandidates({
    limit: 50,
    ...(excludeAiAuthored !== undefined ? { excludeAiAuthored } : {}),
  })).map((node) => node.id);
}

describe("백필 후보 — 정규식 조각 (설계 2.3)", () => {
  test("정규식 조각은 백필 후보가 아니다", async () => {
    const { fragment } = originWithFragment("회의를 마쳤다. 배포는 금요일로 정했다.");
    expect(await candidateIds()).not.toContain(fragment);
    expect(store.nodeRepo.isBackfillCandidateEligible(fragment, { excludeAiAuthored: false })).toBe(false);
  });

  test("조각만 있는 원본은 백필 후보다", async () => {
    const { origin } = originWithFragment("회의를 마쳤다. 배포는 금요일로 정했다.");
    expect(await candidateIds()).toEqual([origin]);
    expect(store.nodeRepo.isBackfillCandidateEligible(origin, { excludeAiAuthored: false })).toBe(true);
  });

  test("LLM 추출 자식이 있는 원본은 여전히 후보가 아니다", async () => {
    const { origin } = originWithFragment("회의를 마쳤다. 배포는 금요일로 정했다.");
    const llmChild = insertNode({ content: "배포일은 금요일이다", sourceType: "llm_extract", metadata: { source: "llm_extract" } });
    link(llmChild, origin, "merged_into", "system");
    expect(await candidateIds()).toEqual([]);
  });
});

describe("백필 후보 — AI 가 쓴 기록 (설계 2.4, 계획서 P1)", () => {
  function seedAiRecords(): { mcp: number; tagged: number; human: number } {
    const mcp = insertNode({ content: "AI 가 정리한 배포 결정", platform: "mcp" });
    const tagged = insertNode({ content: "#AI기록, 회의 요약", platform: "pet", metadata: { tags: ["#AI기록"] } });
    const human = insertNode({ content: "사람이 쓴 회의 메모", platform: "pet" });
    return { mcp, tagged, human };
  }

  test("AI 기록은 excludeAiAuthored 일 때 후보가 아니다", async () => {
    const { mcp, tagged, human } = seedAiRecords();
    expect(await candidateIds(true)).toEqual([human]);
    expect(store.nodeRepo.isBackfillCandidateEligible(mcp, { excludeAiAuthored: true })).toBe(false);
    expect(store.nodeRepo.isBackfillCandidateEligible(tagged, { excludeAiAuthored: true })).toBe(false);
    expect(store.nodeRepo.isBackfillCandidateEligible(human, { excludeAiAuthored: true })).toBe(true);
  });

  test("excludeAiAuthored false 면 후보다", async () => {
    const { mcp, tagged, human } = seedAiRecords();
    expect(await candidateIds(false)).toEqual([mcp, tagged, human]);
    expect(store.nodeRepo.isBackfillCandidateEligible(mcp, { excludeAiAuthored: false })).toBe(true);
  });

  test("AI 기록의 청크는 excludeAiAuthored 일 때 후보가 아니다", async () => {
    const aiOrigin = insertNode({ content: "AI 가 정리한 긴 문서 원본", platform: "mcp" });
    // 청크 자신은 플랫폼·태그를 물려받지 않은 경우 — 계보 부모로 판정한다.
    const chunk = insertNode({ content: "긴 문서의 첫 청크", sourceType: "document_chunk" });
    link(chunk, aiOrigin, "parent_of", "system");
    // 청크가 플랫폼을 물려받은 경우도 같은 결과다.
    const inheritedChunk = insertNode({ content: "긴 문서의 둘째 청크", sourceType: "document_chunk", platform: "mcp" });
    link(inheritedChunk, aiOrigin, "parent_of", "system");
    const humanOrigin = insertNode({ content: "사람이 쓴 긴 문서 원본", platform: "pet" });
    const humanChunk = insertNode({ content: "사람 문서의 청크", sourceType: "document_chunk" });
    link(humanChunk, humanOrigin, "parent_of", "system");

    expect(await candidateIds(true)).toEqual([humanChunk]);
    expect(store.nodeRepo.isBackfillCandidateEligible(chunk, { excludeAiAuthored: true })).toBe(false);
    expect(await candidateIds(false)).toEqual([chunk, inheritedChunk, humanChunk]);
  });
});
