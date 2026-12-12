/**
 * Reranker — cross-encoder 재정렬 + graceful degrade (Phase 6b T5).
 *
 * 테스트 정책(프로젝트 CLAUDE.md): mock 객체 금지. RetrievalResult 모양
 * fixture 데이터를 직접 작성해 입력하고, 실제 cross-encoder 모델로 점수를
 * 매긴다(인터페이스 가짜 구현체 안 만든다). 긍정 경로는 실제 모델 로드(첫 1회
 * 캐시 다운로드 ~13초) — embedding 테스트와 같은 넉넉한 timeout 를 둔다.
 *
 * graceful degrade 경로는 *실제로 부재하는* 모델 ID 로 load 를 실패시켜
 * 정직한 RRF 순서 보존을 단언한다. 가짜 점수로 실패를 가리는 일은 금지 —
 * 부재 = "재정렬 안 함" 정직한 진술(spec 11.2).
 */

import { describe, test, expect, beforeAll } from "bun:test";
import "../embedding/hf-env.ts";
import { AutoTokenizer } from "@huggingface/transformers";
import { RERANKER_REVISION } from "../embedding/model-revisions.ts";
import { Reranker, rerankTokenizerOf, type RerankerConfig, type RerankLimits } from "./reranker.ts";
import type { RetrievalResult } from "./retriever.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import { RERANKER_MAX_WINDOWS_PER_CANDIDATE, RERANKER_WINDOW_SELECTION } from "./reranker-limits.ts";
import {
  measurePairOverhead,
  planRerankWindows,
  rerankWindowRanges,
  rerankWindowStep,
  type RerankTokenizer,
} from "./rerank-windows.ts";

const MODEL_LOAD_TIMEOUT_MS = 180_000;
const RERANK_TIMEOUT_MS = 60_000;

/** Task 1 settings default(model/topK_input/topK_output/host)와 같은 운영 값. */
const REAL_CONFIG: RerankerConfig = {
  model: "onnx-community/bge-reranker-v2-m3-ONNX",
  topKInput: 30,
  topKOutput: 5,
  host: "local",
  maxPairTokens: MEMORY_DEFAULTS.reranker.maxPairTokens,
};

/**
 * 최소 RetrievalResult fixture. content 가 (query, content) pair 의 doc 텍스트가
 * 된다. score = RRF finalScore — 재정렬 후에도 audit 용으로 보존돼야 한다.
 */
function makeResult(
  id: number,
  content: string,
  score: number,
  sourceType: RetrievalResult["node"]["sourceType"] = "user_explicit",
): RetrievalResult {
  return {
    node: {
      id,
      content,
      memoryType: "fact",
      sourceType,
      author: "tester",
      platform: "test",
      importance: 0.5,
      confidence: 0.9,
      createdAt: "2026-05-27T00:00:00Z",
      updatedAt: null,
      lastAccessedAt: "2026-05-27T00:00:00Z",
      accessCount: 0,
      mentionCount: 0,
      lastMentionedAt: null,
      metadata: {},
      polarity: null,
      eventAt: null,
      eventUntil: null,
      projectId: null,
    },
    score,
    sources: ["vector", "fts"],
    components: {
      rrf: score,
      boostedRrf: score,
      bm25Cross: 0,
      recency: 0,
      importance: 0.5,
      mentionBoost: 0,
      supersedePenalty: 1.0,
      precisionStrength: 0,
      relevance: score,
      relevanceScaled: 1,
      cueGraphBoost: 1.0,
    },
  };
}

/** 인스턴스 설정의 topKInput(쌍 수 상한)·topKOutput 을 채점 한도로 — 서비스 호출과 같은 연결. */
function limitsOf(r: Reranker): RerankLimits {
  return { maxPairs: r.topKInput, outputLimit: r.topKOutput };
}
/** 활성 청크가 있는 원본이 없는 후보 묶음. */
const NO_CHUNKS: ReadonlySet<number> = new Set<number>();

// ── 실제 모델 로드 + 재정렬 ──────────────────────────────────────────────
let real: Reranker;

beforeAll(async () => {
  real = new Reranker(REAL_CONFIG);
  await real.load();
}, MODEL_LOAD_TIMEOUT_MS);

describe("Reranker — 실제 모델 로드 + 재정렬", () => {
  test("load() 후 available=true", () => {
    expect(real.available).toBe(true);
  });

  test(
    "query 에 직접 관련된 후보가 RRF 하위에 있어도 재정렬 후 1위로 오른다",
    async () => {
      const query = "고양이는 어떤 동물인가?";
      // RRF 순서로는 관련 없는 후보(score 높음)가 앞, 관련 후보(score 낮음)가 뒤.
      // 재정렬이 query↔content pair 적합도로 순서를 바꾸는지 본다.
      const candidates: RetrievalResult[] = [
        makeResult(1, "오늘 점심으로 김치찌개를 먹었다.", 0.9),
        makeResult(2, "주식 시장이 어제 크게 하락했다.", 0.8),
        makeResult(3, "고양이는 포유류이며 야행성 동물이다.", 0.2),
      ];

      const t0 = performance.now();
      const out = await real.rerank(query, candidates, limitsOf(real), NO_CHUNKS);
      const elapsedMs = performance.now() - t0;
      console.log(
        `[reranker.test] 실제 재정렬 ${candidates.length}개 처리 시간: ${elapsedMs.toFixed(1)}ms`,
      );

      // 관련 후보(id 3)가 1위.
      expect(out[0]!.node.id).toBe(3);
      // rerankerScore 가 components 에 붙었다 + 1위가 가장 높다.
      expect(out[0]!.components.rerankerScore).toBeGreaterThan(0.5);
      for (let i = 1; i < out.length; i++) {
        expect(out[0]!.components.rerankerScore!).toBeGreaterThanOrEqual(
          out[i]!.components.rerankerScore!,
        );
      }
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "RRF score(finalScore)는 보존되고 정렬 키만 reranker score 로 바뀐다",
    async () => {
      const query = "강아지 산책";
      const candidates: RetrievalResult[] = [
        makeResult(10, "강아지를 매일 아침 공원에서 산책시킨다.", 0.3),
        makeResult(11, "세금 신고 기한이 다음 주로 다가왔다.", 0.95),
      ];
      const out = await real.rerank(query, candidates, limitsOf(real), NO_CHUNKS);

      // 각 결과의 audit score 는 입력 RRF score 그대로(보존).
      const byId = new Map(out.map((r) => [r.node.id, r] as const));
      expect(byId.get(10)!.score).toBe(0.3);
      expect(byId.get(11)!.score).toBe(0.95);
      // 관련 후보(id 10)가 RRF 로는 뒤였으나 재정렬 1위.
      expect(out[0]!.node.id).toBe(10);
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "topKInput 한도 — 입력 후보가 한도보다 많으면 상위 topKInput 만 채점, topKOutput 만 회신",
    async () => {
      const small = new Reranker({ ...REAL_CONFIG, topKInput: 3, topKOutput: 2 });
      await small.load();
      // RRF score 내림차순 5개. topKInput=3 이라 상위 3개만 채점 대상.
      const candidates: RetrievalResult[] = [
        makeResult(1, "고양이는 포유류 동물이다.", 0.99),
        makeResult(2, "고양이는 야행성이다.", 0.98),
        makeResult(3, "고양이 사료를 매일 준다.", 0.97),
        makeResult(4, "전혀 무관한 주제 — 자동차 정비.", 0.96),
        makeResult(5, "전혀 무관한 주제 — 부동산 시세.", 0.95),
      ];
      const out = await small.rerank("고양이", candidates, limitsOf(small), NO_CHUNKS);
      // topKOutput=2 만 회신.
      expect(out.length).toBe(2);
      // 회신된 노드는 모두 상위 topKInput=3 안의 후보(id 1~3)에서 나온다.
      for (const r of out) {
        expect([1, 2, 3]).toContain(r.node.id);
      }
    },
    RERANK_TIMEOUT_MS,
  );
});

// ── graceful degrade — 부재 모델 ──────────────────────────────────────────
describe("Reranker — 동점 순서", () => {
  test(
    "같은 글·같은 RRF 점수의 후보는 입력 순서가 달라도 노드 번호 오름차순으로 나온다",
    async () => {
      const content = "고양이는 포유류이며 야행성 동물이다.";
      const forward = [makeResult(1, content, 0.5), makeResult(2, content, 0.5), makeResult(3, content, 0.5)];
      const backward = [...forward].reverse();
      const out1 = await real.rerank("고양이는 어떤 동물인가?", forward, limitsOf(real), NO_CHUNKS);
      const out2 = await real.rerank("고양이는 어떤 동물인가?", backward, limitsOf(real), NO_CHUNKS);
      expect(out1.map((r) => r.node.id)).toEqual([1, 2, 3]);
      expect(out2.map((r) => r.node.id)).toEqual([1, 2, 3]);
    },
    RERANK_TIMEOUT_MS,
  );
});

describe("Reranker — graceful degrade(모델 부재)", () => {
  test(
    "부재하는 모델 ID → load() 가 available=false + RRF 순서 보존",
    async () => {
      const broken = new Reranker({
        ...REAL_CONFIG,
        model: "onnx-community/this-model-does-not-exist-bara-6b-t5",
      });
      await broken.load(); // throw 안 함 — graceful degrade.
      expect(broken.available).toBe(false);

      // RRF score 내림차순(0.9, 0.5, 0.2). 재정렬 못하므로 이 순서 그대로 + topKOutput.
      const candidates: RetrievalResult[] = [
        makeResult(1, "관련 없는 문장 A.", 0.9),
        makeResult(2, "관련 없는 문장 B.", 0.5),
        makeResult(3, "고양이는 포유류이며 야행성 동물이다.", 0.2),
      ];
      const out = await broken.rerank("고양이는 어떤 동물인가?", candidates, limitsOf(broken), NO_CHUNKS);

      // RRF 순서(score 내림차순) 그대로 — 모델이 있었으면 id 3 이 올랐겠지만
      // 부재 경로는 정직하게 RRF 순서를 회신한다.
      expect(out.map((r) => r.node.id)).toEqual([1, 2, 3]);
      // 가짜 reranker score 안 붙인다 — 재정렬 안 했으니 undefined.
      expect(out[0]!.components.rerankerScore).toBeUndefined();
      // audit score 보존.
      expect(out[0]!.score).toBe(0.9);
    },
    MODEL_LOAD_TIMEOUT_MS,
  );

  test("load() 호출 전 rerank() — available=false 라 RRF 순서로 degrade", async () => {
    const notLoaded = new Reranker(REAL_CONFIG);
    expect(notLoaded.available).toBe(false);
    const candidates: RetrievalResult[] = [
      makeResult(1, "문장 하나.", 0.7),
      makeResult(2, "문장 둘.", 0.4),
    ];
    const out = await notLoaded.rerank("질의", candidates, limitsOf(notLoaded), NO_CHUNKS);
    expect(out.map((r) => r.node.id)).toEqual([1, 2]);
    expect(out[0]!.components.rerankerScore).toBeUndefined();
  });

  test("RRF 점수가 같으면 입력 순서가 아니라 노드 번호 오름차순", async () => {
    const notLoaded = new Reranker({ ...REAL_CONFIG, topKOutput: 3 });
    const forward = [makeResult(1, "문장 A.", 0.5), makeResult(2, "문장 B.", 0.5), makeResult(3, "문장 C.", 0.5)];
    const backward = [...forward].reverse();
    const out1 = await notLoaded.rerank("질의", forward, limitsOf(notLoaded), NO_CHUNKS);
    const out2 = await notLoaded.rerank("질의", backward, limitsOf(notLoaded), NO_CHUNKS);
    expect(out1.map((r) => r.node.id)).toEqual([1, 2, 3]);
    expect(out2.map((r) => r.node.id)).toEqual([1, 2, 3]);
  });

  test("쌍 수 상한이 1 미만이거나 정수가 아니면 채점을 건너뛰지 않고 이름 붙은 오류", async () => {
    const notLoaded = new Reranker(REAL_CONFIG);
    const candidates = [makeResult(1, "문장 하나.", 0.7)];
    for (const maxPairs of [0, -1, 2.5]) {
      await expect(notLoaded.rerankWithStats("질의", candidates, { maxPairs, outputLimit: 5 }, NO_CHUNKS))
        .rejects.toThrow("reranker.topK_input");
    }
  });

  test("채점 안 한 경로의 stats 는 얼어 있어 공유 객체를 바꿀 수 없다", async () => {
    const notLoaded = new Reranker(REAL_CONFIG);
    const { stats } = await notLoaded.rerankWithStats("질의", [
      makeResult(1, "문장 하나.", 0.7),
    ], limitsOf(notLoaded), NO_CHUNKS);
    expect(stats.scored).toBe(false);
    expect(Object.isFrozen(stats)).toBe(true);
  });

  test("degrade 경로도 topKOutput 한도를 지킨다", async () => {
    const notLoaded = new Reranker({ ...REAL_CONFIG, topKOutput: 1 });
    const candidates: RetrievalResult[] = [
      makeResult(1, "A.", 0.7),
      makeResult(2, "B.", 0.4),
      makeResult(3, "C.", 0.1),
    ];
    const out = await notLoaded.rerank("질의", candidates, limitsOf(notLoaded), NO_CHUNKS);
    expect(out.length).toBe(1);
    expect(out[0]!.node.id).toBe(1);
  });
});

describe("Reranker — 빈 입력", () => {
  test("후보 0개면 모델 호출 없이 [] 회신", async () => {
    const out = await real.rerank("질의", [], limitsOf(real), NO_CHUNKS);
    expect(out).toEqual([]);
  });
});

// ── Phase 11e T2 (G1) — image_asset 분리 + RRF 순위 슬롯 보존 ─────────────────
//
// spec DCL-3: 이미지는 cross-encoder 채점에서 빼고 image_vec 합류 최종 점수(RRF
// score) 순위 자리를 그대로 지킨다. quota(최소 N건 보장)는 폐기 — 관련 없으면
// 자연 탈락. 캡션 노드(image_caption)는 content 가 글이라 글 갈래에서 채점된다.

/**
 * image_asset fixture. content 는 운영처럼 짧은 라벨이라 cross-encoder 적합도가
 * 바닥 — 글과 한 묶음으로 채점하면 전멸한다. 분리 보존이 이를 살린다. sources 에
 * imageVec 를 넣어 image_vec 채널 합류 후보임을 드러낸다(슬롯 분기는 sourceType
 * 만 보므로 sources 는 단언 의도 표시용).
 */
function makeImageResult(id: number, score: number): RetrievalResult {
  const r = makeResult(id, `이미지 자산 sha256-${id}`, score, "image_asset");
  return { ...r, sources: ["imageVec"] };
}

describe("Reranker — 이미지 자산 분리 + RRF 순위 슬롯 보존 (Phase 11e G1)", () => {
  test(
    "이미지 0건이면 글-only 재정렬과 동일 — image_asset 없는 입력은 cross-encoder 순서 그대로",
    async () => {
      const query = "고양이는 어떤 동물인가?";
      const candidates: RetrievalResult[] = [
        makeResult(1, "오늘 점심으로 김치찌개를 먹었다.", 0.9),
        makeResult(2, "주식 시장이 어제 크게 하락했다.", 0.8),
        makeResult(3, "고양이는 포유류이며 야행성 동물이다.", 0.2),
      ];
      const out = await real.rerank(query, candidates, limitsOf(real), NO_CHUNKS);

      // 이미지 0건이라 모든 슬롯이 글 → 병합 = 옛 reranked.slice(topKOutput) 와 동일.
      // 관련 후보(id 3)가 cross-encoder 로 1위에 오르고 전부 rerankerScore 가 붙는다.
      expect(out[0]!.node.id).toBe(3);
      for (const r of out) {
        expect(r.node.sourceType).not.toBe("image_asset");
        expect(typeof r.components.rerankerScore).toBe("number");
      }
      // rerankerScore 내림차순(글 갈래 재정렬 그대로).
      for (let i = 1; i < out.length; i++) {
        expect(out[i - 1]!.components.rerankerScore!).toBeGreaterThanOrEqual(
          out[i]!.components.rerankerScore!,
        );
      }
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "이미지가 RRF 상위면 슬롯에 그대로 살아남고 rerankerScore 는 undefined",
    async () => {
      // image_asset 이 가장 높은 RRF score → 첫 슬롯이 이미지.
      const candidates: RetrievalResult[] = [
        makeImageResult(100, 0.95),
        makeResult(1, "강아지를 매일 공원에서 산책시킨다.", 0.7),
        makeResult(2, "세금 신고 기한이 다음 주다.", 0.6),
      ];
      const out = await real.rerank("강아지 산책", candidates, limitsOf(real), NO_CHUNKS);

      // 이미지가 살아남았다 — cross-encoder 가 라벨을 강등해 버리지 못한다(옛 고장 해결).
      const img = out.find((r) => r.node.id === 100);
      expect(img).toBeDefined();
      expect(img!.node.sourceType).toBe("image_asset");
      // 이미지는 RRF 순위만 쓰고 가짜 rerankerScore 를 안 붙인다(정직한 "재정렬 안 함").
      expect(img!.components.rerankerScore).toBeUndefined();
      // RRF score 보존(audit).
      expect(img!.score).toBe(0.95);
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "이미지가 RRF 하위면 글이 슬롯을 먼저 채워 자연 탈락 — quota 0 (억지 보장 없음)",
    async () => {
      // topKOutput=2. 글 2개가 image 보다 높은 RRF score, 이미지는 맨 아래.
      const small = new Reranker({ ...REAL_CONFIG, topKInput: 30, topKOutput: 2 });
      await small.load();
      const candidates: RetrievalResult[] = [
        makeResult(1, "고양이는 포유류 동물이다.", 0.9),
        makeResult(2, "고양이는 야행성이다.", 0.8),
        makeImageResult(100, 0.1), // RRF 최하위 이미지.
      ];
      const out = await small.rerank("고양이", candidates, limitsOf(small), NO_CHUNKS);

      // topKOutput=2 를 글이 먼저 채워 이미지는 결과에 안 나온다 — 억지 보장 없음(quota 0).
      expect(out.length).toBe(2);
      expect(out.some((r) => r.node.id === 100)).toBe(false);
      for (const r of out) {
        expect(r.node.sourceType).not.toBe("image_asset");
      }
    },
    MODEL_LOAD_TIMEOUT_MS,
  );

  test(
    "글 슬롯 내부는 여전히 cross-encoder 적합도로 순서가 바뀐다 (글 재정렬 보존)",
    async () => {
      const query = "고양이는 어떤 동물인가?";
      // 글끼리 RRF 순서로는 관련 후보가 뒤(0.2)지만 cross-encoder 가 앞으로 끌어온다.
      // 이미지는 중간 RRF 순위에 섞어 글 갈래 재정렬과 독립임을 본다.
      const candidates: RetrievalResult[] = [
        makeResult(1, "오늘 점심으로 김치찌개를 먹었다.", 0.9),
        makeImageResult(100, 0.5),
        makeResult(3, "고양이는 포유류이며 야행성 동물이다.", 0.2),
      ];
      const out = await real.rerank(query, candidates, limitsOf(real), NO_CHUNKS);

      // 글만 모으면 관련 후보(id 3)가 무관 글(id 1)보다 앞에 온다(cross-encoder 재정렬).
      const textOrder = out
        .filter((r) => r.node.sourceType !== "image_asset")
        .map((r) => r.node.id);
      expect(textOrder.indexOf(3)).toBeLessThan(textOrder.indexOf(1));
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "글·이미지 섞이면 이미지는 원래 RRF 순위 자리에 온다 (슬롯 위치 보존)",
    async () => {
      // RRF 순서: 글(0.9) → 이미지(0.5) → 글(0.3). 이미지 슬롯은 2번째 자리.
      // 글끼리는 cross-encoder 로 순서가 바뀔 수 있으나, 이미지 슬롯 위치(2번째)는 고정.
      const candidates: RetrievalResult[] = [
        makeResult(1, "오늘 회의록을 정리했다.", 0.9),
        makeImageResult(100, 0.5),
        makeResult(2, "내일 일정은 비어 있다.", 0.3),
      ];
      const out = await real.rerank("회의록", candidates, limitsOf(real), NO_CHUNKS);

      // 이미지는 2번째 슬롯(인덱스 1) — byRrf 의 이미지 원래 자리.
      expect(out.length).toBe(3);
      expect(out[1]!.node.id).toBe(100);
      expect(out[1]!.node.sourceType).toBe("image_asset");
      // 0번째·2번째 슬롯은 글(cross-encoder 재정렬된 글이 순서대로 채움).
      expect(out[0]!.node.sourceType).not.toBe("image_asset");
      expect(out[2]!.node.sourceType).not.toBe("image_asset");
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "이미지만(글 0건) 입력 → cross-encoder 빈 호출 안 하고 image_vec(RRF) 순위 보존",
    async () => {
      // 이미지 보관소에서 그림만 검색하는 흐름(spec §4.6). 글 후보가 0건이라
      // 빈 입력으로 토크나이저를 부르면 transformers 가 throw → 옛 경계 버그.
      // 빈 가드가 cross-encoder 호출을 건너뛰고 RRF 순위를 그대로 보존해야 한다.
      const candidates: RetrievalResult[] = [
        makeImageResult(100, 0.9),
        makeImageResult(101, 0.6),
        makeImageResult(102, 0.3),
      ];

      // throw 0 — 빈 입력 채점을 안 한다.
      const out = await real.rerank("노란 후드 캐릭터", candidates, limitsOf(real), NO_CHUNKS);

      // image_vec(RRF score) 순위 그대로 — 내림차순(0.9, 0.6, 0.3).
      expect(out.map((r) => r.node.id)).toEqual([100, 101, 102]);
      // 전부 image_asset 이고 가짜 rerankerScore 안 붙는다(재정렬할 글이 없음).
      for (const r of out) {
        expect(r.node.sourceType).toBe("image_asset");
        expect(r.components.rerankerScore).toBeUndefined();
      }
      // audit score 보존.
      expect(out[0]!.score).toBe(0.9);
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "캡션 노드(image_caption)는 글로 취급돼 cross-encoder 채점된다 ((A)+(C) 병행)",
    async () => {
      const query = "노란 후드를 입은 캐릭터";
      // image_caption 은 content 가 한국어 캡션이라 글 갈래에서 채점·재정렬된다.
      // 무관 글(높은 RRF)보다 query 적합 캡션(낮은 RRF)이 앞으로 와야 한다.
      const candidates: RetrievalResult[] = [
        makeResult(1, "오늘 점심으로 김치찌개를 먹었다.", 0.9, "user_explicit"),
        makeResult(2, "노란 후드티를 입은 캐릭터 일러스트.", 0.3, "image_caption"),
      ];
      const out = await real.rerank(query, candidates, limitsOf(real), NO_CHUNKS);

      // 캡션 노드가 글로 채점돼 rerankerScore 가 붙는다(image_asset 처럼 보존되지 않음).
      const caption = out.find((r) => r.node.id === 2)!;
      expect(typeof caption.components.rerankerScore).toBe("number");
      // query 적합 캡션이 무관 글보다 앞.
      expect(out[0]!.node.id).toBe(2);
    },
    RERANK_TIMEOUT_MS,
  );
});

// ── maxPairTokens 한도 + rerankWithStats 관측값 (speed-step1 spec 3.2~3.4) ──
const LONG_FILLER = "오늘 시장에서 사과와 배를 사고 저녁에는 산책을 했다. ".repeat(400);
const LONG_RELEVANT_FIRST = `고양이는 포유류이며 야행성 동물이다. ${LONG_FILLER}`;
const PAIR_QUERY = "고양이는 어떤 동물인가?";

describe("Reranker — maxPairTokens 한도와 rerankWithStats", () => {
  test("생성자: 범위 밖 maxPairTokens(63) 는 키 이름이 든 오류로 던진다", () => {
    expect(() => new Reranker({ ...REAL_CONFIG, maxPairTokens: 63 })).toThrow(
      "reranker.maxPairTokens",
    );
  });

  test(
    "긴 글(창 4개 넘음) + 짧은 글 둘 → 긴 글은 창 4개(부분 채점), pairs 6, 가장 긴 쌍이 maxPairTokens",
    async () => {
      const { results, stats } = await real.rerankWithStats(PAIR_QUERY, [
        makeResult(1, LONG_RELEVANT_FIRST, 0.9),
        makeResult(2, "주식 시장이 어제 크게 하락했다.", 0.8),
        makeResult(3, "오늘 점심으로 김치찌개를 먹었다.", 0.7),
      ], limitsOf(real), NO_CHUNKS);
      expect(results.length).toBe(3);
      expect(stats.scored).toBe(true);
      // 단계 D 설계 5.4: 쌍은 (질의, 창) 단위. 긴 글은 후보당 상한 4개만 채점하고 부분 채점으로 드러낸다.
      expect(stats.pairs).toBe(RERANKER_MAX_WINDOWS_PER_CANDIDATE + 2);
      expect(stats.windows).toBe(stats.pairs);
      expect(stats.partialCandidates).toBe(1);
      expect(stats.queryTruncated).toBe(false);
      // 꽉 찬 창의 쌍 = 특수 토큰 + 질의 + 창 자리 = maxPairTokens 정확히(토크나이저 잘라내기 없이).
      expect(stats.seqLen).toBe(MEMORY_DEFAULTS.reranker.maxPairTokens);
      const long = results.find((r) => r.node.id === 1)!;
      expect(long.components.rerankWindows!.scored).toBe(RERANKER_MAX_WINDOWS_PER_CANDIDATE);
      expect(long.components.rerankWindows!.total).toBeGreaterThan(RERANKER_MAX_WINDOWS_PER_CANDIDATE);
      expect(long.rerankPartial).toBe(true);
      const short = results.find((r) => r.node.id === 2)!;
      expect(short.components.rerankWindows).toEqual({ scored: 1, total: 1 });
      expect(short.rerankPartial).toBeUndefined();
      expect(typeof stats.tokenizeMs).toBe("number");
      expect(typeof stats.inferMs).toBe("number");
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "maxPairTokens 256 → 가장 긴 쌍이 256",
    async () => {
      const small = new Reranker({ ...REAL_CONFIG, maxPairTokens: 256 });
      await small.load();
      const { stats } = await small.rerankWithStats(PAIR_QUERY, [
        makeResult(1, LONG_RELEVANT_FIRST, 0.9),
        makeResult(2, "짧은 글.", 0.8),
      ], limitsOf(small), NO_CHUNKS);
      expect(stats.seqLen).toBe(256);
    },
    MODEL_LOAD_TIMEOUT_MS,
  );

  test(
    "짧은 글만 → seqLen 이 한도보다 작다(지금과 같음)",
    async () => {
      const { stats } = await real.rerankWithStats(PAIR_QUERY, [
        makeResult(1, "고양이는 포유류이며 야행성 동물이다.", 0.9),
        makeResult(2, "오늘 점심으로 김치찌개를 먹었다.", 0.8),
      ], limitsOf(real), NO_CHUNKS);
      expect(stats.seqLen).not.toBeNull();
      expect(stats.seqLen!).toBeLessThan(MEMORY_DEFAULTS.reranker.maxPairTokens);
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "앞부분이 질의와 관련된 긴 글이 512 에서 잘려도 무관한 짧은 글보다 점수가 높다",
    async () => {
      const { results } = await real.rerankWithStats(PAIR_QUERY, [
        makeResult(1, "주식 시장이 어제 크게 하락했다.", 0.9),
        makeResult(2, LONG_RELEVANT_FIRST, 0.1),
      ], limitsOf(real), NO_CHUNKS);
      const long = results.find((r) => r.node.id === 2)!;
      const short = results.find((r) => r.node.id === 1)!;
      expect(long.components.rerankerScore!).toBeGreaterThan(
        short.components.rerankerScore!,
      );
    },
    RERANK_TIMEOUT_MS,
  );

  test("미가용 인스턴스 → scored false, pairs 0, seqLen 과 시간은 null(RRF 순서)", async () => {
    const notLoaded = new Reranker(REAL_CONFIG);
    const { results, stats } = await notLoaded.rerankWithStats(PAIR_QUERY, [
      makeResult(1, "A.", 0.7),
      makeResult(2, "B.", 0.4),
    ], limitsOf(notLoaded), NO_CHUNKS);
    expect(results.map((r) => r.node.id)).toEqual([1, 2]);
    expect(stats).toEqual({
      scored: false,
      scoredCandidates: 0,
      pairs: 0,
      seqLen: null,
      tokenizeMs: null,
      inferMs: null,
      windows: 0,
      partialCandidates: 0,
      queryTruncated: false,
    });
  });
});

// ── 긴 글 창 나눠 채점 (단계 D 설계 5.1·5.4·5.6) ──────────────────────────────
// 글은 모두 지어낸 것이다. 창 수는 운영과 같은 토크나이저·창 나누기 식으로 확인한다.

const PAY_QUERY = "누리 결제 모듈 재시도 간격 최종적으로 몇 초로 정했지";
const PAY_HEAD = [
  "누리 결제 모듈 주간 회의 기록이다. 이번 주에는 결제 실패가 늘어난 원인과 재시도 정책을 다시 보기로 했다.",
  "지난달부터 카드사 응답이 늦어지는 일이 잦아졌고, 그때마다 사용자 화면에 결제 실패 안내가 떴다는 문의가 들어왔다.",
  "회의 참석자는 결제 담당 서지안, 서버 담당 한도윤, 화면 담당 오하린이었고 진행은 한도윤이 맡았다.",
];
const PAY_FILLER = [
  "먼저 지난 2주 동안 쌓인 실패 기록을 함께 훑었다. 실패의 대부분은 카드사 쪽 시간 초과였고, 잔액 부족이나 카드 정지 같은 실제 거절은 전체의 일부였다.",
  "시간 초과가 몰린 시간대는 저녁 아홉 시 전후였다. 이 시간에는 다른 서비스의 정산 작업도 같이 돌아서 카드사 응답이 늦어진다는 설명을 들었다.",
  "화면 쪽에서는 실패 안내 문구가 너무 단정적이라는 의견이 나왔다. 실제로는 잠시 뒤 다시 시도하면 성공하는 경우가 많은데, 사용자는 카드에 문제가 있다고 오해한다는 것이다.",
  "서버 쪽에서는 요청 기록을 남기는 방식도 손보자는 이야기가 있었다. 지금은 실패한 요청의 응답 본문을 남기지 않아서 원인을 나중에 따지기 어렵다.",
  "중간에 테스트 환경에서 같은 상황을 재현해 보자는 제안이 있었고, 다음 주까지 재현 절차를 문서로 정리하기로 했다.",
  "정산 작업 시간을 옮길 수 있는지도 물었지만, 그쪽은 다른 팀 소관이라 이번 회의에서는 결론을 내지 않았다.",
  "실패 안내 문구는 잠시 뒤 다시 시도해 달라는 방향으로 고치되, 정확한 문장은 화면 담당이 초안을 가져오기로 했다.",
  "기록 보관 기간도 짧다는 지적이 있어서 실패 요청 기록만큼은 보관 기간을 늘리는 쪽으로 의견이 모였다.",
];
const PAY_ANSWER = "마지막으로 재시도 정책을 정했다. 재시도는 최대 세 번까지 하고, 재시도 간격은 최종적으로 37초로 정했다. 담당은 서지안이다.";
const PAY_COMPETITOR_TAILS = [
  "이번 회의에서는 실패 안내 문구만 정리했고 재시도 정책은 다음 회의로 미뤘다.",
  "결제 실패 기록을 보관하는 기간을 늘리는 일은 서버 담당이 맡기로 했다.",
  "정산 작업 시간 조정은 다른 팀에 공식적으로 요청하기로 했다.",
];

/** 정답 문장이 첫 창 끝에서 몇 토큰 뒤에 시작하는지 — 설계 5.1 측정의 정답 시작(535~724토큰)과 같은 자리. */
const PAY_ANSWER_PAST_FIRST_WINDOW = 60;

let windowTok: RerankTokenizer;
let windowOverhead: number;

beforeAll(async () => {
  const tokenizer = await AutoTokenizer.from_pretrained(REAL_CONFIG.model, { revision: RERANKER_REVISION });
  windowTok = rerankTokenizerOf(tokenizer);
  windowOverhead = measurePairOverhead(windowTok);
}, MODEL_LOAD_TIMEOUT_MS);

/** 회의 기록 앞부분 + 채움 문장(돌려 씀)을 첫 창 자리보다 조금 넘게 쌓고 끝에 정답 문장을 둔 글(설계 5.1 의 정답 위치). */
function payTarget(): string {
  const span = REAL_CONFIG.maxPairTokens - windowOverhead - windowTok.encode(PAY_QUERY).length;
  const parts = [...PAY_HEAD];
  for (let i = 0; windowTok.encode(parts.join("\n")).length < span + PAY_ANSWER_PAST_FIRST_WINDOW; i++) {
    parts.push(PAY_FILLER[i % PAY_FILLER.length]!);
  }
  return [...parts, PAY_ANSWER].join("\n");
}

/** 이 질의로 나눈 글의 창 수(운영 창 나누기 식). */
function windowCount(content: string, query: string): number {
  const span = REAL_CONFIG.maxPairTokens - windowOverhead - windowTok.encode(query).length;
  return rerankWindowRanges(windowTok.encode(content).length, span).length;
}

/** 채움 문장을 붙여 창이 정확히 target 개인 글. keyword 는 마지막 창 가운데쯤(앞 창과 겹치지 않는 자리)에 넣는다. */
function docWithWindows(target: number, query: string, filler: string, keyword: string | null): string {
  const span = REAL_CONFIG.maxPairTokens - windowOverhead - windowTok.encode(query).length;
  const { stride } = rerankWindowStep(span);
  const parts: string[] = [];
  let placed = keyword === null;
  while (windowCount(parts.join(" "), query) < target || !placed) {
    const len = windowTok.encode(parts.join(" ")).length;
    if (!placed && len >= (target - 1) * stride + span / 2) {
      parts.push(keyword!);
      placed = true;
    } else {
      parts.push(filler);
    }
  }
  const doc = parts.join(" ");
  expect(windowCount(doc, query)).toBe(target);
  return doc;
}

describe("Reranker — 청크 없는 긴 글을 창으로 나눠 채점", () => {
  test(
    "뒷부분에 정답이 있는 글이 앞부분만 같은 경쟁 글을 이기고 창 {2,2} 를 채점받는다",
    async () => {
      const target = payTarget();
      const competitors = PAY_COMPETITOR_TAILS.map((tail, k) => [...PAY_HEAD, ...PAY_FILLER.slice(k, k + 3), tail].join("\n"));
      expect(windowCount(target, PAY_QUERY)).toBe(2);
      // 정답 문장은 첫 창(512토큰 쌍) 밖에서 시작한다 — 지금까지는 리랭커가 못 보던 자리.
      const span = REAL_CONFIG.maxPairTokens - windowOverhead - windowTok.encode(PAY_QUERY).length;
      expect(windowTok.encode(target.slice(0, target.indexOf(PAY_ANSWER))).length).toBeGreaterThan(span);
      const candidates = [
        ...competitors.map((c, k) => makeResult(k + 1, c, 0.9 - k * 0.1)),
        makeResult(10, target, 0.1),
      ];
      const { results } = await real.rerankWithStats(PAY_QUERY, candidates, { maxPairs: 30, outputLimit: 5 }, NO_CHUNKS);
      expect(results[0]!.node.id).toBe(10);
      expect(results[0]!.components.rerankWindows).toEqual({ scored: 2, total: 2 });
      expect(results[0]!.rerankPartial).toBeUndefined();
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "같은 글이라도 활성 청크가 있는 원본이면 첫 창만 채점한다(나머지는 청크가 맡는다)",
    async () => {
      const target = payTarget();
      const { results, stats } = await real.rerankWithStats(PAY_QUERY, [makeResult(10, target, 0.5)], { maxPairs: 30, outputLimit: 5 }, new Set([10]));
      expect(results[0]!.components.rerankWindows).toEqual({ scored: 1, total: 1 });
      expect(stats.pairs).toBe(1);
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "배정: 상한 5, 후보 [창 2, 창 4, 창 1] → 2쌍, 3쌍(부분, 정한 규칙의 창), 셋째는 상한 밖, pairs 5",
    async () => {
      const q = "등대지기 교대 시간";
      const filler = "섬마을 부두에는 아침마다 고깃배가 들어오고 사람들은 그물을 말린다.";
      const two = docWithWindows(2, q, filler, null);
      // 창 3(마지막) 가운데에만 질의 낱말이 든다 → query-overlap 은 0 + 낱말 많은 창 3 + 동점(0개) 중 번호 작은 창 1.
      const four = docWithWindows(4, q, filler, "등대지기 교대 시간은 저녁 여섯 시로 옮겼다.");
      const expected = { front: [0, 1, 2], even: [0, 2, 3], "query-overlap": [0, 1, 3] }[RERANKER_WINDOW_SELECTION];
      const plan = planRerankWindows(four, 21, q, windowTok, windowOverhead, REAL_CONFIG.maxPairTokens, false, RERANKER_WINDOW_SELECTION, 3);
      expect(plan.totalWindows).toBe(4);
      expect(plan.windowIndexes).toEqual(expected);

      const { results, stats } = await real.rerankWithStats(
        q,
        [makeResult(20, two, 0.9), makeResult(21, four, 0.8), makeResult(22, "등대지기는 교대 일지를 쓴다.", 0.7)],
        { maxPairs: 5, outputLimit: 10 },
        NO_CHUNKS,
      );
      expect(stats.pairs).toBe(5);
      expect(stats.partialCandidates).toBe(1);
      const byId = new Map(results.map((r) => [r.node.id, r] as const));
      expect(byId.get(20)!.components.rerankWindows).toEqual({ scored: 2, total: 2 });
      expect(byId.get(21)!.components.rerankWindows).toEqual({ scored: 3, total: 4 });
      expect(byId.get(21)!.rerankPartial).toBe(true);
      expect(byId.has(22)).toBe(false);

      // 둘째 후보 점수 = 고른 창(정한 규칙의 식)을 하나씩 채점한 최댓값과 정확히 같다.
      for (const w of plan.windows) expect(windowTok.decode(windowTok.encode(w))).toBe(w);
      const single = await real.rerankWithStats(
        q,
        plan.windows.map((w, i) => makeResult(100 + i, w, 0.5)),
        { maxPairs: 30, outputLimit: 10 },
        NO_CHUNKS,
      );
      const best = Math.max(...single.results.map((r) => r.components.rerankerScore!));
      expect(byId.get(21)!.components.rerankerScore).toBe(best);
    },
    MODEL_LOAD_TIMEOUT_MS,
  );
});

// ── 돌려주는 순서·상한 밖 후보·이미지 자리 (단계 D 설계 7.2·7.3·7.5) ─────────────
// 글은 모두 지어낸 것이다.

describe("Reranker — 채점 구역·상한 밖 후보(unscored)·이미지 자리", () => {
  test(
    "구멍 막기: maxPairs 3, outputLimit 10, 짧은 글 6개 → results 3, unscored 3, 빈 자리 없음",
    async () => {
      const candidates = [
        makeResult(1, "해솔 마을 도서관은 월요일에 쉰다.", 0.9),
        makeResult(2, "해솔 마을 도서관의 대출 기간은 2주다.", 0.8),
        makeResult(3, "해솔 마을 도서관 2층에는 열람실이 있다.", 0.7),
        makeResult(4, "해솔 마을 도서관은 저녁 아홉 시에 문을 닫는다.", 0.6),
        makeResult(5, "해솔 마을 도서관 앞에는 작은 공원이 있다.", 0.5),
        makeResult(6, "해솔 마을 도서관에서 매달 독서 모임이 열린다.", 0.4),
      ];
      const { results, unscored, stats } = await real.rerankWithStats(
        "해솔 마을 도서관 쉬는 날",
        candidates,
        { maxPairs: 3, outputLimit: 10 },
        NO_CHUNKS,
      );
      expect(results.length).toBe(3);
      expect(unscored.length).toBe(3);
      for (const r of results) {
        expect(r).toBeDefined();
        expect(typeof r.components.rerankerScore).toBe("number");
      }
      // 채점된 것은 검색기 순서 앞 셋, 상한 밖은 그 뒤 셋을 검색기 순서 그대로.
      expect(results.map((r) => r.node.id).sort((a, b) => a - b)).toEqual([1, 2, 3]);
      expect(unscored.map((r) => r.node.id)).toEqual([4, 5, 6]);
      expect(stats.scoredCandidates).toBe(3);
      expect(stats.pairs).toBe(3);
    },
    RERANK_TIMEOUT_MS,
  );

  test(
    "설계 7.2 의 예(상한 5): [T1(창 2), I1, T2(창 4), T3, I2, T4] → results [T2, I1, T1], unscored [T3, I2, T4]",
    async () => {
      const q = "등대지기 교대 시간";
      const filler = "섬마을 부두에는 아침마다 고깃배가 들어오고 사람들은 그물을 말린다.";
      const t1 = docWithWindows(2, q, filler, null);
      const t2 = docWithWindows(4, q, filler, "등대지기 교대 시간은 저녁 여섯 시로 옮겼다.");
      const candidates: RetrievalResult[] = [
        makeResult(31, t1, 0.9),
        makeImageResult(41, 0.85),
        makeResult(32, t2, 0.8),
        makeResult(33, "등대지기는 교대 일지를 쓴다.", 0.7),
        makeImageResult(42, 0.6),
        makeResult(34, "등대 불빛은 십 초마다 깜박인다.", 0.5),
      ];
      const index = await real.rerankWithStats(q, candidates, { maxPairs: 5, outputLimit: candidates.length }, NO_CHUNKS);
      const t2Row = index.results.find((r) => r.node.id === 32)!;
      const t1Row = index.results.find((r) => r.node.id === 31)!;
      expect(t2Row.components.rerankerScore!).toBeGreaterThan(t1Row.components.rerankerScore!);
      expect(index.results.map((r) => r.node.id)).toEqual([32, 41, 31]);
      expect(index.unscored.map((r) => r.node.id)).toEqual([33, 42, 34]);
      // 표시 칸: 구역 안 이미지는 자리를 지킴, T2 는 창 4개 중 3개만 채점(부분), T1 은 전부 채점.
      expect(index.results[1]!.positionPreserved).toBe(true);
      expect(index.results[1]!.components.rerankerScore).toBeUndefined();
      expect(t2Row.rerankPartial).toBe(true);
      expect(t2Row.components.rerankWindows).toEqual({ scored: 3, total: 4 });
      expect(t1Row.rerankPartial).toBeUndefined();
      expect(t1Row.positionPreserved).toBeUndefined();
      expect(index.stats.pairs).toBe(5);
      expect(index.stats.scoredCandidates).toBe(2);
      expect(index.stats.partialCandidates).toBe(1);

      // full 쓰임(outputLimit 5): results 는 같은 셋. 상한 밖으로 채우는 것은 호출자가 하지 않는다.
      const full = await real.rerankWithStats(q, candidates, { maxPairs: 5, outputLimit: 5 }, NO_CHUNKS);
      expect(full.results.map((r) => r.node.id)).toEqual([32, 41, 31]);
      expect(full.unscored.map((r) => r.node.id)).toEqual([33, 42]);
    },
    MODEL_LOAD_TIMEOUT_MS,
  );

  test(
    "모든 글이 쌍을 받으면 채점 구역은 목록 전체 — 마지막 글 뒤 이미지도 자리를 지키고 unscored 는 빈 배열",
    async () => {
      const candidates: RetrievalResult[] = [
        makeResult(1, "고양이는 포유류 동물이다.", 0.9),
        makeResult(2, "고양이는 야행성이다.", 0.8),
        makeImageResult(100, 0.3),
      ];
      const { results, unscored } = await real.rerankWithStats("고양이", candidates, limitsOf(real), NO_CHUNKS);
      expect(results.map((r) => r.node.id).slice(2)).toEqual([100]);
      expect(results[2]!.positionPreserved).toBe(true);
      expect(unscored).toEqual([]);
    },
    RERANK_TIMEOUT_MS,
  );

  test("모델 미가용이면 검색기 순서 앞 outputLimit 줄, unscored 는 빈 배열, 표시 칸 없음", async () => {
    const notLoaded = new Reranker(REAL_CONFIG);
    const { results, unscored } = await notLoaded.rerankWithStats(
      "질의",
      [makeResult(1, "A.", 0.7), makeImageResult(100, 0.6), makeResult(2, "B.", 0.4)],
      { maxPairs: 1, outputLimit: 2 },
      NO_CHUNKS,
    );
    expect(results.map((r) => r.node.id)).toEqual([1, 100]);
    expect(results[1]!.positionPreserved).toBeUndefined();
    expect(unscored).toEqual([]);
  });

  test("outputLimit 이 0 이상 정수가 아니면 이름 붙은 오류", async () => {
    const notLoaded = new Reranker(REAL_CONFIG);
    for (const outputLimit of [-1, 1.5, Number.NaN]) {
      await expect(
        notLoaded.rerankWithStats("질의", [makeResult(1, "A.", 0.7)], { maxPairs: 5, outputLimit }, NO_CHUNKS),
      ).rejects.toThrow("outputLimit");
    }
  });
});
