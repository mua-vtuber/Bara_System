/**
 * save-input.project-children.test.ts — 원본에서 나온 기록이 원본의 최종 프로젝트 값을 쓴다
 * (2026-12-08 단계 B 설계 3.3·3.7, 결점 W-a).
 *
 * 프로젝트는 쓰기 전에 정해지므로(사슬 `#프로젝트:<이름>` 이 있으면 prj_… 번호) 청크·정규식 조각·즉시 추출
 * 문장이 원본과 같은 값을 받는다. 예전에는 원본만 사슬로 나중에 붙고 자식들은 인자 글자값(없으면 null)에
 * 남았다. 일정 기록(본문 없는 `#일정:` 입력)은 사슬이 없으므로 인자 값을 그대로 쓴다.
 *
 * 실제 bun:sqlite + Bgem3Embedder + 실제 MemoryExtractor·OllamaClient(Mock 객체 금지). LLM 은 테스트 안
 * 루프백 서버(test-utils/prompt-ollama-chat-server.ts)가 정해 둔 항목을 돌려준다. 글은 전부 지어낸 글이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { EMBEDDING_CONFLICT_THRESHOLDS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { OllamaClient } from "../llm/ollama-client.ts";
import { createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";
import { MemoryExtractor } from "../memory/extractor.ts";
import { exceedsChunkTokenCap } from "../memory/origin-chunks.ts";
import { RegexL0Extractor } from "../memory/regex-l0/extractor.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { startPromptOllamaChatServer, type PromptOllamaChatServer } from "../test-utils/prompt-ollama-chat-server.ts";
import { saveTextInput } from "./save-input.ts";

const BGE_M3 = EMBEDDING_CONFLICT_THRESHOLDS["bge-m3"];
const PROJECT_NAME = "가상등대";

/** 즉시 추출 원문(사슬 포함)과 LLM 이 돌려줄 문장 — 원문과 다른 두 문장이라 자식이 된다. */
const IMMEDIATE_BODY = "가상 등대의 불빛은 이번 달부터 초록색으로 바꾼다. 점검은 매주 목요일 새벽에 한다.";
const IMMEDIATE_ITEMS = [
  { content: "가상 등대 불빛 색은 초록색이다", memoryType: "fact", importance: 0.7 },
  { content: "가상 등대 점검 요일은 목요일이다", memoryType: "fact", importance: 0.6 },
] as const;

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
let llm: PromptOllamaChatServer | null = null;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => {
  llm?.stop();
  llm = null;
  db.close();
});

async function chainProjectId(): Promise<string> {
  const lookup = await store.findProjectByNameOrAlias(PROJECT_NAME);
  return lookup.project!.projectId;
}

function childProjects(originId: number): Array<{ id: number; project_id: string | null; source_type: string }> {
  return db.query(
    `SELECT kn.id, kn.project_id, kn.source_type FROM knowledge_nodes kn
      JOIN knowledge_edges e ON e.source_id = kn.id
     WHERE e.target_id = ? AND e.relation IN ('parent_of', 'merged_into') ORDER BY kn.id`,
  ).all(originId) as Array<{ id: number; project_id: string | null; source_type: string }>;
}

describe("원본에서 나온 기록의 프로젝트 (설계 3.3, W-a)", () => {
  test("사슬 프로젝트 긴 글 — 청크가 원본의 prj 번호를 쓴다", async () => {
    const chunking = { tokenCap: 60, minChunkTokens: 10 };
    const paragraphs = [
      "가상 등대 관리 일지 첫째 날. 바람이 세서 문을 일찍 닫았다. 기름 통을 두 개 채웠다.",
      "둘째 날. 유리 닦기를 마쳤고 계단 난간의 나사 세 개를 조였다. 저녁에는 비가 왔다.",
      "셋째 날. 배 두 척이 지나갔다. 불빛 회전 속도를 기록지와 맞춰 보았더니 같았다.",
      "넷째 날. 창고의 예비 전구 수를 세었다. 열두 개가 남아 있고 두 개는 금이 갔다.",
    ];
    const content = `#프로젝트:${PROJECT_NAME}, ${paragraphs.join("\n\n")}`;
    expect(exceedsChunkTokenCap(content, chunking)).toBe(true);

    const saved = await saveTextInput(store, { aiRecordsDecompose: false, content, source: "dashboard:manual", chunking });
    const projectId = await chainProjectId();
    expect((await store.getNode(saved.originNodeId!))!.projectId).toBe(projectId);
    const chunks = childProjects(saved.originNodeId!).filter((row) => row.source_type === "document_chunk");
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.project_id).toBe(projectId);
  });

  test("사슬 프로젝트 짧은 글 — 정규식 조각이 원본의 prj 번호를 쓴다", async () => {
    const saved = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: `#프로젝트:${PROJECT_NAME}, 가상 등대 회의를 했다. 배포 알림은 운영팀 채널로 보내기로 확정했다.`,
      source: "dashboard:manual",
      regexL0: new RegexL0Extractor({ patternPaths: [], boosterPaths: [], userRepo: undefined, langs: ["ko"] }),
      regexEnabled: true,
    });
    const projectId = await chainProjectId();
    expect(saved.extracted.length).toBeGreaterThan(0);
    for (const id of saved.extracted) expect((await store.getNode(id))!.projectId).toBe(projectId);
    expect((await store.getNode(saved.originNodeId!))!.projectId).toBe(projectId);
  });

  test("사슬 프로젝트 짧은 글 — 즉시 추출 문장이 원본의 prj 번호를 쓴다", async () => {
    llm = startPromptOllamaChatServer([{ source: IMMEDIATE_BODY, items: IMMEDIATE_ITEMS }]);
    const extractor = new MemoryExtractor(
      new OllamaClient({ baseUrl: llm.url, model: "test-model" }), store, embedder,
      { conflictScan: createTestConflictScan(store, embedder), duplicateSim: BGE_M3.dedupSim },
    );
    const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
    settings.llm.extractor.enabled = true;
    settings.llm.extractor.mode = "immediate";

    const saved = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: `#프로젝트:${PROJECT_NAME}, ${IMMEDIATE_BODY}`,
      source: "dashboard:manual",
      extractor,
      extractorSettings: settings.llm.extractor,
    });
    const projectId = await chainProjectId();
    expect(llm.requestCount()).toBeGreaterThan(0);
    const extracted = childProjects(saved.originNodeId!).filter((row) => row.source_type === "llm_extract");
    expect(extracted.map((row) => row.id).sort()).toEqual([...saved.extracted].sort());
    expect(extracted.length).toBe(IMMEDIATE_ITEMS.length);
    for (const row of extracted) expect(row.project_id).toBe(projectId);
    expect((await store.getNode(saved.originNodeId!))!.projectId).toBe(projectId);
  });

  test("일정 기록은 사슬이 없으므로 프로젝트 인자 값을 그대로 쓴다", async () => {
    const saved = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: "#일정:가상 등대 점검, #날짜:2000년 01월 06일",
      source: "dashboard:manual",
      projectId: PROJECT_NAME,
    });
    const node = await store.getNode(saved.originNodeId!);
    expect(node!.metadata.scheduleOccurrence).toBe(true);
    expect(node!.projectId).toBe(PROJECT_NAME);
  });
});
