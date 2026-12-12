/**
 * save-input.duplicate.test.ts — 유사-중복 저장 차단(T16 / 결정 D-A).
 *
 * 실제 bun:sqlite + 실제 Bgem3Embedder 통합으로 검증한다(mock 없음 — 유사도
 * 판정이 실물 임베딩 척도에 달려 있어 가짜 벡터로는 의미가 없다).
 * save-input.idempotency.test.ts 의 harness 양식을 그대로 따른다.
 *
 * 문장 쌍은 T14 실측 코퍼스 갈래를 따라 골랐다:
 *   - "진짜 중복(verbatim 변형)" 갈래 → 0.89 위 → 차단 대상.
 *   - "관련-비중복(같은 주제 다른 결정)" 갈래 → 0.89 아래 → 통과 대상.
 * 임계 자체(0.89)는 factory 단일 출처라 여기서 리터럴로 다시 적지 않는다.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import {
  DEFAULT_EMBEDDER_MODEL,
  EMBEDDING_CONFLICT_THRESHOLDS,
  storeDuplicateThresholdOf,
} from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { OllamaClient } from "../llm/ollama-client.ts";
import { createTestConflictScan } from "../test-utils/conflict-scan-queue.ts";
import { derivedKindOf } from "../memory/derived-node.ts";
import { MemoryExtractor } from "../memory/extractor.ts";
import { RegexL0Extractor } from "../memory/regex-l0/extractor.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import type { MemorySettings } from "../settings/memory-settings.ts";
import { startPromptOllamaChatServer, type PromptOllamaChatServer } from "../test-utils/prompt-ollama-chat-server.ts";
import { saveTextInput, type SaveTextInputArgs, type SaveTextInputResult } from "./save-input.ts";
import { saveSharedMemoryInput } from "./shared-memory-write.ts";
import { DuplicateMemoryError } from "./write-guard/duplicate-check.ts";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});
afterAll(() => {});

function count(db: Database, sql: string): number {
  return (db.prepare(sql).get() as { c: number }).c;
}

function nodeCount(db: Database): number {
  return count(db, "SELECT COUNT(*) AS c FROM knowledge_nodes");
}

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => {
  db.close();
});

/** 실측 "진짜 중복(verbatim 변형)" 갈래 — 같은 사실을 토씨만 바꿔 다시 말한 쌍. */
const ORIGINAL = "배포는 매주 화요일 오후 3시에 하기로 정했다.";
const NEAR_DUPLICATE = "배포는 매주 화요일 오후 3시에 진행하기로 했다.";
/** 실측 "관련-비중복(같은 주제 다른 결정)" 갈래 — 주제는 같지만 별개 기억. */
const RELATED_DISTINCT = "배포 실패 시 롤백은 이전 태그로 되돌리기로 정했다.";

describe("유사-중복 차단 — 기본 동작", () => {
  test("임계 이상 닮은 글은 저장을 막고 DUPLICATE 정보를 싣는다 + DB 불변", async () => {
    const first = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "dashboard:manual",
    });
    const before = nodeCount(db);

    let caught: unknown;
    try {
      await saveTextInput(store, {
        aiRecordsDecompose: false,
        content: NEAR_DUPLICATE,
        source: "dashboard:manual",
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(DuplicateMemoryError);
    const err = caught as DuplicateMemoryError;
    expect(err.existingId).toBe(first.originNodeId!);
    expect(err.similarity).toBeGreaterThanOrEqual(0.89);
    // excerpt 는 *기존* 기억 본문이라야 호출자가 무엇과 부딪혔는지 판단할 수 있다.
    expect(err.excerpt).toContain("화요일");
    expect(err.existingCreatedAt.length).toBeGreaterThan(0);
    // 저장 자체가 없었어야 한다 — 노드도 벡터도 늘지 않는다.
    expect(nodeCount(db)).toBe(before);
    expect(count(db, "SELECT COUNT(*) AS c FROM vec_nodes")).toBe(before);

    const payload = err.toPayload();
    expect(payload.code).toBe("DUPLICATE");
    expect(payload.details.existingId).toBe(first.originNodeId!);
  });

  test("force:true 면 닮았어도 저장한다(별 노드)", async () => {
    const first = await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });
    const second = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: NEAR_DUPLICATE,
      source: "x",
      force: true,
    });

    expect(second.originNodeId).not.toBe(first.originNodeId);
    expect(nodeCount(db)).toBe(2);
  });

  test("임계 아래(관련-비중복) 쌍은 평소대로 저장된다", async () => {
    await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });
    const second = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: RELATED_DISTINCT,
      source: "x",
    });

    expect(second.originNodeId).not.toBeNull();
    expect(second.cacheHit).toBe(false);
    expect(nodeCount(db)).toBe(2);
  });

  test("빈 DB 첫 저장은 비교 대상이 없어 그대로 통과한다", async () => {
    const saved = await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });
    expect(saved.originNodeId).not.toBeNull();
    expect(nodeCount(db)).toBe(1);
  });
});

describe("게이트 순서 — 정확-중복은 흡수가 먼저", () => {
  test("완전히 같은 글 재입력은 DUPLICATE 거부가 아니라 흡수(cacheHit)", async () => {
    const first = await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });
    // 던지지 않아야 한다 — 정확 중복은 성공(흡수) 경로다(P0-A 멱등 계약 보존).
    const second = await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });

    expect(second.cacheHit).toBe(true);
    expect(second.originNodeId).toBe(first.originNodeId);
    expect(nodeCount(db)).toBe(1);
  });
});

describe("적용 범위 — 긴 글도 검사한다 (2026-12-08 단계 B 설계 3.5)", () => {
  test("긴 글(청크 갈래)도 원본끼리 유사 중복을 검사한다", async () => {
    // tokenCap 을 아주 낮춰 두 입력 모두 "긴 글"로 판정되게 한다. 운영 기본 한도로 만든 긴 글 시험은
    // save-input.duplicate-long.test.ts 에 있다.
    const long = { tokenCap: 1 };
    const first = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
      chunking: long,
    });
    const nodesAfterFirst = nodeCount(db);

    const error = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: NEAR_DUPLICATE,
      source: "x",
      chunking: long,
    }).then(() => null, (e: unknown) => e);

    expect(error).toBeInstanceOf(DuplicateMemoryError);
    // 청크가 아니라 원본과 부딪힌다.
    expect((error as DuplicateMemoryError).existingId).toBe(first.originNodeId!);
    expect(nodeCount(db)).toBe(nodesAfterFirst);
  });
});

describe("프로젝트 경계 — 같은 project 안에서만 견준다 (수정 1회차 High)", () => {
  test("완전히 같은 글도 다른 project 면 저장된다(둘째 프로젝트 저장 가능)", async () => {
    // 정확-중복 흡수는 (content_hash, project_id) 스코프라 해시 프리체크를
    // 통과한다. 전역 KNN 이면 그 뒤 유사도 1.0 으로 잡혀 거부됐다 — 그 회귀 차단.
    const first = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
      projectId: "project-a",
    });
    const second = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
      projectId: "project-b",
    });

    expect(second.originNodeId).not.toBeNull();
    expect(second.originNodeId).not.toBe(first.originNodeId);
    expect(second.cacheHit).toBe(false);
    expect(nodeCount(db)).toBe(2);
  });

  test("닮은 글도 다른 project 면 막히지 않는다", async () => {
    await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
      projectId: "project-a",
    });
    const second = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: NEAR_DUPLICATE,
      source: "x",
      projectId: "project-b",
    });

    expect(second.originNodeId).not.toBeNull();
    expect(nodeCount(db)).toBe(2);
  });

  test("같은 project 안 닮은 글은 그대로 막힌다(기존 동작 불변)", async () => {
    const first = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
      projectId: "project-a",
    });

    let caught: unknown;
    try {
      await saveTextInput(store, {
        aiRecordsDecompose: false,
        content: NEAR_DUPLICATE,
        source: "x",
        projectId: "project-a",
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DuplicateMemoryError);
    expect((caught as DuplicateMemoryError).existingId).toBe(first.originNodeId!);
    expect(nodeCount(db)).toBe(1);
  });

  test("다른 project 기억의 id·발췌가 회신에 새지 않는다(경계 유출 차단)", async () => {
    // project-a 에만 기억이 있는 상태에서 project-b 로 닮은 글을 넣는다.
    await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
      projectId: "project-a",
    });
    // 던지지 않아야 한다 — 던진다면 그 payload 에 남의 프로젝트 정보가 실린다.
    const saved = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: NEAR_DUPLICATE,
      source: "x",
      projectId: "project-b",
    });
    expect(saved.originNodeId).not.toBeNull();
  });

  test("무소속(NULL)도 하나의 스코프 — NULL 끼리만 견준다", async () => {
    // project 있는 기억은 NULL 스코프 저장을 막지 않는다.
    await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
      projectId: "project-a",
    });
    const nullScoped = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
    });
    expect(nullScoped.originNodeId).not.toBeNull();

    // 그리고 NULL 스코프 안에서는 정상적으로 막힌다.
    let caught: unknown;
    try {
      await saveTextInput(store, { aiRecordsDecompose: false, content: NEAR_DUPLICATE, source: "x" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DuplicateMemoryError);
    expect((caught as DuplicateMemoryError).existingId).toBe(
      nullScoped.originNodeId!,
    );
  });

  test("대상 project 통과 집합이 k 보다 커도 진짜 중복을 회수한다", async () => {
    // 외부 project 노드가 전역 상위를 차지해도, 대상 project 안 유사-중복을
    // 놓치지 않아야 한다(sqlite-vec IN + k=1 회수 보장 — 실측 근거는 자유 함수 JSDoc).
    for (let i = 0; i < 12; i++) {
      await saveTextInput(store, {
        aiRecordsDecompose: false,
        content: `${ORIGINAL} 외부 사본 ${i}`,
        source: "x",
        projectId: "outsider",
        force: true,
      });
    }
    // 대상 project 를 여러 노드로 채운다(|통과 집합| > k). 서로 주제가 달라
    // 자기들끼리 중복 판정이 나지 않게 force 로 넣는다 — 이 테스트의 관심사는
    // filler 끼리의 관계가 아니라 "외부 project 가 전역 상위를 차지해도 대상
    // project 안 진짜 중복을 회수하는가" 하나다.
    const fillers = [
      "고양이 사료를 주문해야 한다",
      "우산을 현관에 두고 왔다",
      "다음 주 치과 예약을 잡았다",
      "베란다 화분에 물을 줬다",
      "자전거 체인에 기름을 발랐다",
    ];
    for (const filler of fillers) {
      await saveTextInput(store, {
        aiRecordsDecompose: false,
        content: filler,
        source: "x",
        projectId: "target",
        force: true,
      });
    }
    const target = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
      projectId: "target",
    });

    let caught: unknown;
    try {
      await saveTextInput(store, {
        aiRecordsDecompose: false,
        content: NEAR_DUPLICATE,
        source: "x",
        projectId: "target",
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DuplicateMemoryError);
    // 외부 project 노드가 아니라 대상 project 의 그 노드를 짚어야 한다.
    expect((caught as DuplicateMemoryError).existingId).toBe(
      target.originNodeId!,
    );
  });
});

describe("설정 — enabled / threshold sentinel", () => {
  test("enabled:false 면 닮은 글도 그대로 저장된다", async () => {
    await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });
    const second = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: NEAR_DUPLICATE,
      source: "x",
      duplicateCheck: { enabled: false },
    });

    expect(second.originNodeId).not.toBeNull();
    expect(nodeCount(db)).toBe(2);
  });

  test("threshold 오버라이드를 아주 낮추면 관련-비중복 쌍도 막힌다", async () => {
    await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });

    let caught: unknown;
    try {
      await saveTextInput(store, {
        aiRecordsDecompose: false,
        content: RELATED_DISTINCT,
        source: "x",
        // 0.89 default 로는 통과하던 쌍 — 사용자 오버라이드가 실제로 이긴다는 증거.
        duplicateCheck: { threshold: 0.3 },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DuplicateMemoryError);
    expect(nodeCount(db)).toBe(1);
  });

  test("threshold 음수 sentinel 은 모델 연동값(0.89)을 쓴다 — 관련-비중복 통과", async () => {
    await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });
    const second = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: RELATED_DISTINCT,
      source: "x",
      duplicateCheck: { threshold: -1 },
    });
    expect(second.originNodeId).not.toBeNull();
    expect(nodeCount(db)).toBe(2);
  });

  test("threshold 오버라이드를 1 초과로 올리면 어떤 글도 안 막힌다", async () => {
    await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });
    const second = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: NEAR_DUPLICATE,
      source: "x",
      duplicateCheck: { threshold: 1.1 },
    });
    expect(second.originNodeId).not.toBeNull();
    expect(nodeCount(db)).toBe(2);
  });
});

describe("단일 임베딩 불변식 — 글 1건 저장당 embed 정확히 1회", () => {
  /**
   * 실제 Bgem3Embedder 를 감싸 호출 횟수만 세는 래퍼. 결과는 실물 임베더가
   * 그대로 만든다(가짜 벡터 없음 — mock 객체 금지 규약 준수, T4 counting 선례).
   */
  function countingEmbedder(inner: Bgem3Embedder) {
    let embedCalls = 0;
    let batchCalls = 0;
    const wrapper = {
      dimension: inner.dimension,
      load: () => inner.load(),
      embed: (text: string) => {
        embedCalls += 1;
        return inner.embed(text);
      },
      embedBatch: (texts: string[]) => {
        batchCalls += 1;
        return inner.embedBatch(texts);
      },
      calls: () => embedCalls,
      batches: () => batchCalls,
    };
    return wrapper;
  }

  test("중복 검사가 도는 저장도 embed 를 1회만 부른다(검사 벡터를 저장에 재사용)", async () => {
    const counting = countingEmbedder(embedder);
    const countedStore = new SqliteMemoryStore(
      db,
      counting as unknown as Bgem3Embedder,
    );

    const saved = await saveTextInput(countedStore, {
      aiRecordsDecompose: false,
      content: ORIGINAL,
      source: "x",
    });

    expect(saved.originNodeId).not.toBeNull();
    // 검사(KNN 질의)와 저장(vec_nodes INSERT)이 같은 벡터 하나를 공유한다.
    // 2회면 검사가 임베딩을 따로 계산하고 저장이 또 계산한 것이다 — 불변식 위반.
    expect(counting.calls()).toBe(1);
    expect(counting.batches()).toBe(0);
    // 그 한 벡터가 실제로 저장까지 도달했는지 — vec_nodes 행이 있어야 한다.
    expect(count(db, "SELECT COUNT(*) AS c FROM vec_nodes")).toBe(1);
  });

  test("차단된 저장은 embed 1회만 쓰고 저장은 하지 않는다", async () => {
    await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });

    const counting = countingEmbedder(embedder);
    const countedStore = new SqliteMemoryStore(
      db,
      counting as unknown as Bgem3Embedder,
    );

    await expect(
      saveTextInput(countedStore, { aiRecordsDecompose: false, content: NEAR_DUPLICATE, source: "x" }),
    ).rejects.toBeInstanceOf(DuplicateMemoryError);

    expect(counting.calls()).toBe(1);
    expect(nodeCount(db)).toBe(1);
  });

  test("NFD 입력도 embed 1회 + 저장 벡터가 저장 content(NFC)와 같은 문자열에서 나온다", async () => {
    // 관문이 원문 그대로 임베딩하면, 저장 content 는 NFC 인데 저장 벡터는 NFD
    // 것이 되어 정규화 경계(G3-a)가 조용히 어긋난다. 관문도 toNfc 후 임베딩해야
    // 재사용 벡터가 저장 본체가 만들었을 벡터와 같아진다.
    const counting = countingEmbedder(embedder);
    const countedStore = new SqliteMemoryStore(
      db,
      counting as unknown as Bgem3Embedder,
    );

    const nfd = "한글 자모 정규화 시험 문장".normalize("NFD");
    const saved = await saveTextInput(countedStore, {
      aiRecordsDecompose: false,
      content: nfd,
      source: "x",
    });
    expect(counting.calls()).toBe(1);

    const storedContent = (
      db
        .prepare("SELECT content FROM knowledge_nodes WHERE id = ?")
        .get(saved.originNodeId!) as { content: string }
    ).content;
    // 저장 content 는 NFC 로 정규화돼 있다(addNodeIdempotent 계약).
    expect(storedContent).toBe(storedContent.normalize("NFC"));

    // 저장된 벡터가 그 NFC content 를 임베딩한 것과 같아야 한다(cos ≈ 1).
    const storedVec = (await countedStore.getVectorById(saved.originNodeId!))!;
    const freshVec = await embedder.embed(storedContent);
    let dot = 0;
    for (let i = 0; i < storedVec.length; i++) {
      dot += storedVec[i]! * freshVec[i]!;
    }
    expect(dot).toBeGreaterThan(0.9999);
  });

  test("force 우회 저장도 embed 1회(검사는 건너뛰고 저장만)", async () => {
    await saveTextInput(store, { aiRecordsDecompose: false, content: ORIGINAL, source: "x" });

    const counting = countingEmbedder(embedder);
    const countedStore = new SqliteMemoryStore(
      db,
      counting as unknown as Bgem3Embedder,
    );

    await saveTextInput(countedStore, {
      aiRecordsDecompose: false,
      content: NEAR_DUPLICATE,
      source: "x",
      force: true,
    });

    expect(counting.calls()).toBe(1);
    expect(nodeCount(db)).toBe(2);
  });
});

/**
 * 사슬 프로젝트 글 — 2026-12-08 단계 B 설계 3.7, 판정 R32(결점 1-5). 원본은 사슬로 prj_… 에 붙어 저장되므로
 * 다시 저장할 때 인자 글자값 하나가 아니라 같은 프로젝트를 가리키는 값 묶음으로 견줘야 찾는다.
 * 본문은 사슬을 뗀 같은 본문과의 유사도가 기준을 넘을 만큼 길게 지었다(bge-m3 실측: 사슬 글 대 사슬 없는
 * 본문 0.936, 사슬 글 대 거의 같은 글 0.979 — 설계 3.1 의 두 문장 글은 사슬 유무만으로 0.878 이라 기준 아래).
 */
const CHAIN_NAME = "가상탐사선";
const CHAIN_BODY = "가상 탐사선의 착륙 지점은 북쪽 분화구로 정했다. 예비 지점은 남쪽 평원이다. "
  + "착륙은 현지 시각 새벽에 하고, 통신 창이 열리는 동안 첫 사진을 보낸다. 바퀴 점검은 착륙 다음 날 한다.";
const CHAINED = `#프로젝트:${CHAIN_NAME}, ${CHAIN_BODY}`;
const CHAINED_NEAR = `#프로젝트:${CHAIN_NAME}, 가상 탐사선의 착륙 지점은 북쪽 분화구로 결정했다. 예비 지점은 남쪽 평원으로 한다. `
  + "착륙은 현지 시각 새벽에 하고, 통신 창이 열리면 첫 사진을 보낸다. 바퀴 점검은 착륙 이튿날 한다.";

function originCount(): number {
  return count(db, "SELECT COUNT(*) AS c FROM knowledge_nodes WHERE source_type = 'auto_capture'");
}

async function chainProjectId(): Promise<string> {
  const lookup = await store.findProjectByNameOrAlias(CHAIN_NAME);
  return lookup.project!.projectId;
}

async function duplicateOf(promise: Promise<unknown>): Promise<DuplicateMemoryError> {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(DuplicateMemoryError);
  return error as DuplicateMemoryError;
}

/** 저장 통로 두 가지 — MCP 저장 도구(공유 기억 쓰기, 중복 검사 설정 전달)와 펫 /ingest(검사 설정 미지정 = 가동). */
const SAVE_PATHS: Array<{ label: string; save: (content: string, projectId: string | null) => Promise<SaveTextInputResult> }> = [
  {
    label: "MCP 저장 도구",
    save: (content, projectId) => saveSharedMemoryInput(store, {
      aiRecordsDecompose: false,
      content, source: "mcp", author: "fixture-client", projectId, duplicateCheck: { enabled: true }, inputKind: "general",
    }),
  },
  {
    label: "펫 /ingest",
    save: (content, projectId) => saveTextInput(store, { aiRecordsDecompose: false, content, source: "pet", projectId, inputKind: "memo" }),
  },
];

describe("사슬 프로젝트 — 같은 프로젝트 값 묶음으로 견준다 (설계 3.7, 판정 R32)", () => {
  test("사슬 프로젝트 글을 인자 없이 다시 저장하면 흡수", async () => {
    const first = await saveTextInput(store, { aiRecordsDecompose: false, content: CHAINED, source: "x" });
    const second = await saveTextInput(store, { aiRecordsDecompose: false, content: CHAINED, source: "x" });
    expect(second.cacheHit).toBe(true);
    expect(second.originNodeId).toBe(first.originNodeId);
    expect(originCount()).toBe(1);
    expect((await store.getNode(first.originNodeId!))!.projectId).toBe(await chainProjectId());
  });

  test("같은 글을 프로젝트 이름 인자로 저장해도 같은 묶음 — 사슬 없는 같은 본문은 유사 중복 거절", async () => {
    const first = await saveTextInput(store, { aiRecordsDecompose: false, content: CHAINED, source: "x" });
    const error = await duplicateOf(saveTextInput(store, { aiRecordsDecompose: false, content: CHAIN_BODY, source: "x", projectId: CHAIN_NAME }));
    expect(error.existingId).toBe(first.originNodeId!);
    expect(originCount()).toBe(1);
  });

  test("별칭·prj_ id 인자도 같은 묶음", async () => {
    const first = await saveTextInput(store, { aiRecordsDecompose: false, content: CHAINED, source: "x" });
    const projectId = await chainProjectId();
    store.entitiesRepo.setKoAliases(projectId, ["탐사"]);
    for (const argument of ["탐사", projectId]) {
      const error = await duplicateOf(saveTextInput(store, { aiRecordsDecompose: false, content: CHAIN_BODY, source: "x", projectId: argument }));
      expect(error.existingId).toBe(first.originNodeId!);
    }
    expect(originCount()).toBe(1);
  });

  test("파생물과는 비교하지 않는다 — 원본의 정규식 조각과 거의 같은 글은 거절되지 않는다", async () => {
    // bge-m3 실측: 새 글 대 조각 0.977(기준 위), 새 글 대 원본 0.639(기준 아래).
    const regexArgs: Partial<SaveTextInputArgs> = {
      regexL0: new RegexL0Extractor({ patternPaths: [], boosterPaths: [], userRepo: undefined, langs: ["ko"] }),
      regexEnabled: true,
    };
    const origin = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: "가상 탐사 회의 메모를 정리했다. 통신 장비는 두 대를 싣고, 연료는 넉넉히 채운다. 배포 알림은 운영팀 채널로 보내기로 확정했다.",
      source: "x",
      projectId: "가상우물",
      ...regexArgs,
    });
    const fragmentIds = origin.extracted;
    expect(fragmentIds).toHaveLength(1);
    expect((await store.getNode(fragmentIds[0]!))!.content).toBe("배포 알림은 운영팀 채널로 보내기로 확정했다.");

    const saved = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: "배포 알림은 운영팀 채널로 보내기로 확정했어.", source: "x", projectId: "가상우물",
    });
    expect(saved.originNodeId).not.toBeNull();
    expect(saved.cacheHit).toBe(false);
    expect([origin.originNodeId, ...fragmentIds]).not.toContain(saved.originNodeId);
  });

  for (const path of SAVE_PATHS) {
    test(`사슬과 프로젝트 이름 인자를 함께 주고 다시 저장하면 흡수 — ${path.label}`, async () => {
      const first = await path.save(CHAINED, CHAIN_NAME);
      const second = await path.save(CHAINED, CHAIN_NAME);
      expect(second.originNodeId).toBe(first.originNodeId);
      expect(originCount()).toBe(1);
      expect((await store.getNode(first.originNodeId!))!.projectId).toBe(await chainProjectId());
    });

    test(`거의 같은 글 재저장은 DUPLICATE — 사슬만 / 사슬+이름 인자 / prj_ id 인자 (${path.label})`, async () => {
      const first = await path.save(CHAINED, null);
      const projectId = await chainProjectId();
      for (const argument of [null, CHAIN_NAME, projectId]) {
        const error = await duplicateOf(path.save(CHAINED_NEAR, argument));
        expect(error.existingId).toBe(first.originNodeId!);
        expect(error.similarity).toBeGreaterThanOrEqual(storeDuplicateThresholdOf(DEFAULT_EMBEDDER_MODEL));
      }
      expect(originCount()).toBe(1);
    });
  }
});

/**
 * 원본 저장은 파생물에 흡수되지 않는다(2026-12-08 단계 B 설계 3.2·3.3 — 비교 대상은 원본만, B2 재수정 1).
 * 관문(findAbsorbingOriginIdInProjects)은 원본만 보지만, 관문을 지나 원본을 넣는 addNodeIdempotent 가 같은
 * 프로젝트의 같은 해시 파생물에 흡수하면 사용자 글이 새 원본 없이 조각·LLM 문장에 붙는다. 그 파생물의 원본이
 * 편집·철회되면 계보 무효화와 함께 사라지므로, 글자까지 같은 글도 새 원본으로 저장돼야 한다.
 */
describe("파생물과 글자까지 같은 새 글은 새 원본으로 저장된다 (설계 3.3, B2 재수정 1)", () => {
  const PROJECT = "가상우물";
  let llm: PromptOllamaChatServer | null = null;
  afterEach(() => {
    llm?.stop();
    llm = null;
  });

  async function expectNewOrigin(saved: SaveTextInputResult, derivedId: number, before: number[]): Promise<void> {
    expect(saved.cacheHit).toBe(false);
    expect(saved.originNodeId).not.toBeNull();
    expect(before).not.toContain(saved.originNodeId);
    const node = (await store.getNode(saved.originNodeId!))!;
    expect(derivedKindOf({ sourceType: node.sourceType, metadata: node.metadata })).toBeNull();
    expect(node.projectId).toBe(PROJECT);
    // 파생물은 흡수 대상이 아니었으므로 언급 수가 오르지 않는다.
    expect((await store.getNode(derivedId))!.mentionCount).toBe(0);
  }

  test("짧은 글 — 정규식 조각과 같은 한 문장을 같은 프로젝트에 저장하면 새 원본", async () => {
    const fragmentText = "배포 알림은 운영팀 채널로 보내기로 확정했다.";
    const origin = await saveTextInput(store, {
      aiRecordsDecompose: false,
      content: `가상 탐사 회의 메모를 정리했다. 통신 장비는 두 대를 싣고, 연료는 넉넉히 채운다. ${fragmentText}`,
      source: "x",
      projectId: PROJECT,
      regexL0: new RegexL0Extractor({ patternPaths: [], boosterPaths: [], userRepo: undefined, langs: ["ko"] }),
      regexEnabled: true,
    });
    expect(origin.extracted).toHaveLength(1);
    const fragment = (await store.getNode(origin.extracted[0]!))!;
    expect(fragment.content).toBe(fragmentText);
    expect(derivedKindOf({ sourceType: fragment.sourceType, metadata: fragment.metadata })).toBe("regex_fragment");
    expect(fragment.projectId).toBe(PROJECT);

    const saved = await saveTextInput(store, { aiRecordsDecompose: false, content: fragmentText, source: "x", projectId: PROJECT });
    await expectNewOrigin(saved, fragment.id, [origin.originNodeId!, fragment.id]);
  });

  test("즉시 추출 — LLM 추출 문장과 같은 글을 같은 프로젝트에 저장하면 새 원본", async () => {
    const body = "가상 우물의 물은 이번 달부터 하루 두 번 긷는다. 두레박 줄은 매주 월요일에 점검한다.";
    const sentence = "가상 우물 물 긷기는 하루 두 번이다";
    llm = startPromptOllamaChatServer([
      { source: body, items: [{ content: sentence, memoryType: "fact", importance: 0.7 }] },
      { source: sentence, items: [{ content: "가상 우물은 하루 두 번 물을 긷는다", memoryType: "fact", importance: 0.6 }] },
    ]);
    const thresholds = EMBEDDING_CONFLICT_THRESHOLDS["bge-m3"];
    const extractor = new MemoryExtractor(
      new OllamaClient({ baseUrl: llm.url, model: "test-model" }), store, embedder,
      {
        conflictScan: createTestConflictScan(store, embedder),
        duplicateSim: thresholds.dedupSim,
      },
    );
    const settings = structuredClone(MEMORY_DEFAULTS) as unknown as MemorySettings;
    settings.llm.extractor.enabled = true;
    settings.llm.extractor.mode = "immediate";
    const immediateArgs = { extractor, extractorSettings: settings.llm.extractor };

    const origin = await saveTextInput(store, { aiRecordsDecompose: false, content: body, source: "x", projectId: PROJECT, ...immediateArgs });
    const extracted = await Promise.all(origin.extracted.map((id) => store.getNode(id)));
    const llmSentence = extracted.find((node) => node!.content === sentence)!;
    expect(llmSentence).toBeDefined();
    expect(derivedKindOf({ sourceType: llmSentence.sourceType, metadata: llmSentence.metadata })).toBe("llm_sentence");
    expect(llmSentence.projectId).toBe(PROJECT);

    const saved = await saveTextInput(store, { aiRecordsDecompose: false, content: sentence, source: "x", projectId: PROJECT, ...immediateArgs });
    expect(saved.immediateExtractionRan).toBe(true);
    await expectNewOrigin(saved, llmSentence.id, [origin.originNodeId!, ...origin.extracted]);
  });
});
