/**
 * save-input.decompose.test.ts — 정규식 조각의 문장 단위 저장·AI 기록 분해 중단(P1)·저장 종류 기록
 * (2026-12-08 단계 B 설계 2.2·2.4·2.5·2.6).
 *
 * save-input.test.ts 가 800줄을 넘어 이 작업의 저장 경로 테스트는 이 파일에 둔다. 실제 bun:sqlite +
 * Bgem3Embedder 통합 검증이다(Mock 객체 금지). LLM 을 부르는 경로는 없다 — 즉시 추출 판정은 순수
 * 함수(wantsImmediateExtraction·immediateExtractionArgs)로 본다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { MemoryExtractor } from "../memory/extractor.ts";
import { RegexL0Extractor } from "../memory/regex-l0/extractor.ts";
import { EXTRACTOR_MAX_OUTPUT_TOKENS_DEFAULT } from "../memory/extractor-output-limit.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import type { ObservableLlmClient } from "../llm/types.ts";
import type { MemoryNode } from "../memory/types.ts";
import { immediateExtractionArgs, saveTextInput, type SaveTextInputArgs } from "./save-input.ts";
import { wantsImmediateExtraction } from "./save-input-immediate.ts";
import { exceedsChunkTokenCap } from "./save-input-plain.ts";
import { writeOriginChunksAtomic } from "../memory/origin-chunks.ts";
import { createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";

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
afterEach(() => {
  db.close();
});

/** 실제 한국어 builtin 양식만 쓰는 정규식 추출기. */
function builtinRegexL0(): RegexL0Extractor {
  return new RegexL0Extractor({ patternPaths: [], boosterPaths: [], userRepo: undefined, langs: ["ko"] });
}

const TWO_SENTENCES = "회의를 마쳤다. 배포는 금요일로 정했다.";

function regexArgs(extra: Partial<SaveTextInputArgs> & Pick<SaveTextInputArgs, "content" | "source">): SaveTextInputArgs {
  return {
    chunking: { tokenCap: 2000 },
    regexL0: builtinRegexL0(),
    regexEnabled: true,
    duplicateCheck: { enabled: false },
    aiRecordsDecompose: false,
    ...extra,
  };
}

/** 원본에 merged_into 로 붙은 정규식 조각들. */
async function regexFragmentsOf(originId: number): Promise<MemoryNode[]> {
  const rows = db.query(
    `SELECT child.id FROM knowledge_edges edge JOIN knowledge_nodes child ON child.id = edge.source_id
      WHERE edge.target_id = ? AND edge.relation = 'merged_into' AND child.metadata_json ->> '$.source' = 'regex'
      ORDER BY child.id`,
  ).all(originId) as Array<{ id: number }>;
  const nodes: MemoryNode[] = [];
  for (const row of rows) nodes.push((await store.getNode(row.id))!);
  return nodes;
}

/** 즉시 추출 슬롯 — enabled·mode 만 판정에 쓰인다. */
function immediateSlot(): MemorySettings["llm"]["extractor"] {
  return {
    enabled: true,
    provider: "ollama",
    ollamaUrl: "http://127.0.0.1:11434",
    ollamaModel: "qwen3:4b-instruct",
    anthropicApiKey: "",
    anthropicModel: "",
    openaiBaseUrl: "http://127.0.0.1:1234/v1",
    openaiModel: "qwen3:4b-instruct",
    openaiApiKey: "",
    gptApiKey: "",
    gptModel: "",
    geminiApiKey: "",
    geminiModel: "",
    mode: "immediate",
    minImportance: 0.3,
    forceJsonFormat: false,
    timeoutMs: 900000,
    maxOutputTokens: EXTRACTOR_MAX_OUTPUT_TOKENS_DEFAULT,
    backfill: { intervalMin: 30, batchSize: 10, minImportance: 0, maxAttempts: 5, retryDelayMin: 30, retryMaxDelayMin: 1440 },
  };
}

/** 판정만 보는 추출기 — 부르면 실패한다(이 파일의 어느 경로도 LLM 을 부르지 않아야 한다). */
function neverCalledExtractor(): MemoryExtractor {
  const llm: ObservableLlmClient = {
    name: "fixture:never-called",
    chat: async () => {
      throw new Error("LLM should not be called in save-input.decompose.test.ts");
    },
    chatDetailed: async () => {
      throw new Error("LLM should not be called in save-input.decompose.test.ts");
    },
  };
  return new MemoryExtractor(llm, store, embedder, { conflictScan: createTestConflictScan(store, embedder), duplicateSim: 0.99 });
}

describe("정규식 조각 — 문장 단위·갈래 종류 (설계 2.2)", () => {
  test("여러 문장 글의 조각은 문장 단위·갈래 종류", async () => {
    const result = await saveTextInput(store, regexArgs({
      content: TWO_SENTENCES, source: "dashboard:manual", memoryType: "preference",
    }));
    const fragments = await regexFragmentsOf(result.originNodeId!);
    expect(fragments).toHaveLength(1);
    expect(fragments[0]!.content).toBe("배포는 금요일로 정했다.");
    expect(fragments[0]!.memoryType).toBe("fact");
    // 포획 묶음은 metadata.extracted_content 에 그대로 남는다.
    expect(typeof fragments[0]!.metadata.extracted_content).toBe("string");
  });

  test("한 문장 글은 조각을 만들지 않는다", async () => {
    const result = await saveTextInput(store, regexArgs({
      content: "배포는 금요일로 정했다.", source: "dashboard:manual",
    }));
    expect(await regexFragmentsOf(result.originNodeId!)).toHaveLength(0);
    expect(result.extracted).toHaveLength(0);
  });
});

describe("P1 — AI 가 쓴 기록은 다시 쪼개지 않는다 (설계 2.4)", () => {
  test("P1 꺼짐(기본): mcp 저장은 조각·즉시추출 없음", async () => {
    const result = await saveTextInput(store, regexArgs({ content: TWO_SENTENCES, source: "mcp" }));
    expect(await regexFragmentsOf(result.originNodeId!)).toHaveLength(0);

    const immediateArgs: SaveTextInputArgs = {
      aiRecordsDecompose: false,
      content: TWO_SENTENCES,
      source: "mcp",
      extractor: neverCalledExtractor(),
      extractorSettings: immediateSlot(),
      chunking: { tokenCap: 2000 },
    };
    expect(wantsImmediateExtraction(immediateArgs, false, true)).toBe(false);
    expect(wantsImmediateExtraction(immediateArgs, false, false)).toBe(true);
    // 잠금 밖 준비 판정도 같은 함수로 맞는다 — mcp 저장은 즉시 추출 갈래가 아니다.
    expect(immediateExtractionArgs(immediateArgs)).toBeNull();
    expect(immediateExtractionArgs({ ...immediateArgs, aiRecordsDecompose: true })).not.toBeNull();
  });

  test("P1 꺼짐(기본): mcp 저장은 즉시 추출 모드여도 LLM 을 부르지 않고 원본만 남긴다", async () => {
    const result = await saveTextInput(store, regexArgs({
      content: TWO_SENTENCES,
      source: "mcp",
      extractor: neverCalledExtractor(),
      extractorSettings: immediateSlot(),
    }));
    expect(result.immediateExtractionRan).toBe(false);
    expect(result.extracted).toHaveLength(0);
    expect((await store.getNode(result.originNodeId!))?.content).toBe(TWO_SENTENCES);
  });

  test("P1 켜짐: aiRecordsDecompose true 면 예전처럼 조각", async () => {
    const result = await saveTextInput(store, regexArgs({
      content: TWO_SENTENCES, source: "mcp", aiRecordsDecompose: true,
    }));
    const fragments = await regexFragmentsOf(result.originNodeId!);
    expect(fragments).toHaveLength(1);
    expect(fragments[0]!.content).toBe("배포는 금요일로 정했다.");
  });

  test("#AI기록 태그 글도 P1 대상", async () => {
    const result = await saveTextInput(store, regexArgs({
      content: "#AI기록, 회의를 마쳤다. 배포는 금요일로 정했다.", source: "pet",
    }));
    expect(await regexFragmentsOf(result.originNodeId!)).toHaveLength(0);
  });

  test("인자 hashtags 의 #AI기록 도 P1 대상, 다른 태그는 아니다", async () => {
    const tagged = await saveTextInput(store, regexArgs({
      content: TWO_SENTENCES, source: "pet", hashtags: ["AI기록"],
    }));
    expect(await regexFragmentsOf(tagged.originNodeId!)).toHaveLength(0);
    const other = await saveTextInput(store, regexArgs({
      content: "회의를 끝냈다. 출시는 월요일로 정했다.", source: "pet", hashtags: ["회의"],
    }));
    expect(await regexFragmentsOf(other.originNodeId!)).toHaveLength(1);
  });
});

/** 청크 시험용 여러 문단 글(지어낸 내용) — 작은 한도(SMALL_CHUNKING)에서 청크가 둘 이상 나온다. */
const LONG_PARAGRAPHS = [
  "첫 문단은 탐사선 착륙 일정을 다룬다. 북쪽 분화구에 먼저 내리고 남쪽 평원은 예비로 둔다.",
  "둘째 문단은 통신 계획이다. 궤도선이 하루 두 번 신호를 중계하고 지상국은 밤에 받는다.",
  "셋째 문단은 점검 목록이다. 착륙 전날 배터리와 바퀴 모터를 다시 확인하기로 했다.",
].join("\n\n");
const SMALL_CHUNKING = { tokenCap: 80, minChunkTokens: 1 };

async function nodesOf(ids: readonly number[]): Promise<MemoryNode[]> {
  const nodes: MemoryNode[] = [];
  for (const id of ids) nodes.push((await store.getNode(id))!);
  return nodes;
}

describe("저장 종류 기록 — inputKind (설계 2.5)", () => {
  test("inputKind 기록", async () => {
    const result = await saveTextInput(store, regexArgs({
      content: "다음 회의 장소는 어디가 좋을까", source: "mcp", inputKind: "question",
    }));
    const origin = await store.getNode(result.originNodeId!);
    expect(origin?.metadata.inputKind).toBe("question");
  });

  test("조각은 원본의 inputKind 를 갖는다", async () => {
    const result = await saveTextInput(store, regexArgs({
      content: TWO_SENTENCES, source: "dashboard:manual", inputKind: "memo",
    }));
    const fragments = await regexFragmentsOf(result.originNodeId!);
    expect(fragments).toHaveLength(1);
    expect(fragments[0]!.metadata.inputKind).toBe("memo");
  });

  test("긴 글의 청크는 원본의 inputKind 를 갖는다", async () => {
    expect(exceedsChunkTokenCap(LONG_PARAGRAPHS, SMALL_CHUNKING)).toBe(true);
    const result = await saveTextInput(store, regexArgs({
      content: LONG_PARAGRAPHS, source: "dashboard:manual", inputKind: "question", chunking: SMALL_CHUNKING,
    }));
    const chunks = await nodesOf(result.chunkNodeIds);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) expect(chunk.metadata.inputKind).toBe("question");
  });

  test("inputKind 없는 원본의 청크에는 칸이 없다", async () => {
    const result = await saveTextInput(store, regexArgs({
      content: LONG_PARAGRAPHS, source: "dashboard:manual", chunking: SMALL_CHUNKING,
    }));
    const chunks = await nodesOf(result.chunkNodeIds);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) expect(Object.hasOwn(chunk.metadata, "inputKind")).toBe(false);
  });

  test("재청크한 청크도 원본의 inputKind 를 갖는다", async () => {
    // 저장 때는 기본 한도(2000)라 청크가 없고, 작은 한도로 재청크하면 청크가 생긴다.
    const result = await saveTextInput(store, regexArgs({
      content: LONG_PARAGRAPHS, source: "dashboard:manual", inputKind: "idea",
    }));
    expect(result.chunkNodeIds).toEqual([]);
    const origin = (await store.getNode(result.originNodeId!))!;
    const chunkIds = await writeOriginChunksAtomic(store, origin, SMALL_CHUNKING, { clearPending: false });
    const chunks = await nodesOf(chunkIds);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) expect(chunk.metadata.inputKind).toBe("idea");
  });

  test("extraMetadata 로 inputKind 를 넘기면 프로그래밍 오류로 멈춘다", async () => {
    await expect(saveTextInput(store, regexArgs({
      content: "회의 메모", source: "dashboard:manual", extraMetadata: { inputKind: "memo" },
    }))).rejects.toThrow("extraMetadata.inputKind");
  });
});
