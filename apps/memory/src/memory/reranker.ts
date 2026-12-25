import "../embedding/hf-env.ts";

/**
 * Reranker — cross-encoder 기반 검색 결과 재정렬 (Phase 6b T5 / spec 11.1·11.2).
 *
 * 역할: RRF 통합 검색이 회신한 상위 후보를 (query, 후보 content) pair 적합도로
 * 다시 점수 매겨 순서를 바꾼다. RRF 는 세 채널(글자/의미/연결)을 동등 합산해
 * "관련 후보를 빠짐없이 모으는" 데 강하지만, 후보들 사이의 *미세한 적합도 차이*
 * 는 (query, content) 를 함께 본 cross-encoder 가 더 잘 가른다(spec 11.1).
 *
 * 모델: bge-reranker-v2-m3(XLM-RoBERTa 계열). `@huggingface/transformers` v4 에는
 * 전용 reranking 파이프라인이 없어 `AutoModelForSequenceClassification` + 토크나이저
 * `text_pair` 로 (query, doc) 한 쌍을 단일 logit 적합도로 채점한다. logit 에
 * sigmoid 를 씌워 0~1 적합도로 만든다(bge-reranker = single-logit relevance).
 * Task 4(WSL) 에서 이 EXACT 조합으로 한국어 관련 pair 0.9590 vs 무관 0.0000 확인.
 *
 * LLM chat 호출 0 — 작은 로컬 cross-encoder 의 pair 채점일 뿐이다
 * ([[graceful-degradation-principle-2026-05-22]] / "LLM 없이도 좋은 모듈, 있으면
 * 더 좋은 모듈"). reranker 는 *있으면 더 좋은* 보강 단계다.
 *
 * Quantization: q8 only. q8 export 가 없거나 로드가 실패하면 fp32 로 자동 전환하지
 * 않고 graceful degrade 로 RRF 순서를 그대로 회신한다(메모리 보호 우선).
 *
 * Graceful degrade(spec 11.2): 모델 로드가 실패하면(미설치 / ONNX 부재 / 네트워크)
 * load() 가 *구체 사유* 를 warn 으로 남기고 available=false 로 둔다. 이후 rerank() 는
 * 입력 후보를 *기존 RRF score 내림차순* 그대로(상위 topKOutput) 회신한다 —
 * 재정렬을 *하지 않았다* 는 정직한 진술이다. 가짜 reranker score 로 실패를 가리는
 * 일은 금지(프로젝트 No-fallback 정책). degrade = 실제 RRF 점수를 그대로 회신할 뿐
 * 데이터를 꾸며내지 않는다.
 */

import {
  AutoTokenizer,
  AutoModelForSequenceClassification,
  type PreTrainedTokenizer,
  type PreTrainedModel,
  type ProgressCallback,
} from "@huggingface/transformers";
import type { RetrievalResult } from "./retriever.ts";
import { RERANKER_REVISION } from "../embedding/model-revisions";
import { onnxSessionOptions } from "../embedding/onnx-session-options";
import type { MemorySettings } from "../settings/memory-settings-types.ts";
import {
  pairTokensExceedModelReason,
  RERANKER_MAX_WINDOWS_PER_CANDIDATE,
  RERANKER_WINDOW_SELECTION,
  rerankerMaxPairTokensError,
} from "./reranker-limits.ts";
import {
  measurePairOverhead,
  planRerankWindows,
  rerankQueryForBudget,
  type RerankTokenizer,
} from "./rerank-windows.ts";

/**
 * `RERANKER_REVISION` 이 실제로 대조를 마친 저장소는 이 상수(운영 default 모델
 * id)뿐이다. `RerankerConfig.model` 은 `settings.reranker.model`(자유 문자열
 * — memory-schema-groups-retrieval.ts) 을 그대로 받는 설정 가능 필드라, 사용자가
 * 다른 모델 id 를 설정한 경우 그 저장소에 이 commit hash 를 강제하면 거의 항상
 * 404 로 로드가 깨진다(PR-10 이 요구하는 "호환성 영향 없음" 과 정면 충돌).
 * 그래서 리비전은 config.model 이 이 default 저장소와 정확히 같을 때만 적용한다
 * — 다른 모델을 설정한 사용자는 지금처럼 그 저장소의 main 을 그대로 받는다.
 */
const RERANKER_PINNED_MODEL_ID = "onnx-community/bge-reranker-v2-m3-ONNX";

/** cross-encoder quantization 변형. 검색 메모리 보호를 위해 q8 만 허용한다. */
export const RERANKER_DTYPE = "q8";
export type RerankerDtype = typeof RERANKER_DTYPE;

/**
 * Reranker 설정. T6(search 라우트)가 settings.reranker(T1) 에서 매핑해 생성한다:
 *   model      ← settings.reranker.model
 *   topKInput  ← settings.reranker.topK_input (30)
 *   topKOutput ← settings.reranker.topK_output (5)
 *   host       ← settings.reranker.host ("local")
 *
 * model/topK 는 *설정 주입값* — rerank 로직 안에 리터럴로 두지 않는다(No-hardcoding).
 */
export interface RerankerConfig {
  /** HuggingFace ONNX 모델 id(settings.reranker.model). Task 4 확정 default 는 bge-reranker-v2-m3-ONNX. */
  model: string;
  /** 검색 한 번에 채점하는 (질의, 창) 쌍 수 상한(settings.reranker.topK_input). 호출자가 RerankLimits.maxPairs 로 넘긴다. */
  topKInput: number;
  /** 회신 후보 수(settings.reranker.topK_output). 재정렬·degrade 둘 다 이 한도를 지킨다. */
  topKOutput: number;
  /**
   * (질의, 글 조각) 한 쌍의 최대 토큰 수(settings.reranker.maxPairTokens). 글을 자르지 않고 이 한도에 맞는
   * 조각 여러 개로 나눠 채점한다(rerank-windows.ts, 넘는 글은 부분 채점).
   */
  maxPairTokens: number;
  /** 실행 위치(settings.reranker.host). 현재 "local" 한정 — 작은 로컬 cross-encoder. */
  host: "local";
  /** q8 기본값(미지정 = q8). q8 로드 실패 시 fp32 fallback 없이 degrade. */
  dtype?: RerankerDtype;
}

/**
 * 재정렬 결과. RetrievalResult 를 그대로 확장하되 components 에 rerankerScore 를
 * 더한다(retriever.ts 의 RetrievalResult.components 는 닫힌 형이라 retriever.ts 를
 * 수정하지 않고 여기서 교집합으로 확장한다 — T5 범위 외 파일 무수정 제약).
 *
 * audit score(RRF finalScore)는 보존된다. 정렬 키만 rerankerScore 로 바뀐다(모델
 * 가용 시). degrade 경로는 rerankerScore 를 붙이지 않는다(재정렬 안 함의 정직한 표시).
 */
export type RerankedResult = Omit<RetrievalResult, "components"> & {
  components: RetrievalResult["components"] & {
    /** cross-encoder (query, 창) 적합도(0~1) — 채점한 창 점수의 최댓값. 재정렬한 결과에만 존재. */
    rerankerScore?: number;
    /** 이 후보에서 채점한 창 수(scored)와 글 전체 창 수(total). 재정렬한 결과에만 존재(설계 5.4). */
    rerankWindows?: { scored: number; total: number };
  };
  /** 창 일부만 채점했다(scored < total). 재정렬한 결과 중 그런 줄에만 true(설계 5.4). */
  rerankPartial?: true;
  /** 채점 구역 안 이미지(image_asset)가 검색기 자리를 지킨 줄. 리랭커가 채점한 응답에서만 true(설계 7.2·7.4). */
  positionPreserved?: true;
};

/**
 * 검색 한 번의 채점 한도(설계 7.3).
 *   - maxPairs: 채점하는 (질의, 창) 쌍 수 상한(reranker.topK_input). index·full 공통.
 *   - outputLimit: results 와 unscored 를 합쳐 돌려주는 줄 수의 상한. full 은 topK_output(5),
 *     index 는 접기 앞에서 자르지 않도록 후보 수 전체를 넘긴다(접은 뒤 limit 자르기는 index 조립이 한다).
 */
export interface RerankLimits {
  maxPairs: number;
  outputLimit: number;
}

/**
 * 채점 관측값(speed-step1 spec 3.4, 단계 D 설계 5.4). null 은 "그 단계가 돌지 않았다" 는 뜻이며 0 으로 채우지 않는다.
 */
export interface RerankStats {
  /** cross-encoder 로 실제 채점했는가. 모델 미가용·글 후보 0건이면 false. */
  scored: boolean;
  /** 쌍을 하나 이상 받은 글 후보 수(리랭커를 거친 수 — 하한·outputLimit 자르기 전). scored=false 면 0. */
  scoredCandidates: number;
  /** 채점한 (질의, 창) 쌍 수. scored=false 면 0. */
  pairs: number;
  /** 채점한 쌍 가운데 가장 긴 쌍의 길이(토큰, 특수 토큰 포함). 쌍마다 따로 추론하므로 채움이 없다. scored=false 면 null. */
  seqLen: number | null;
  /** 쌍마다 토크나이저 시간의 합(ms). scored=false 면 null. */
  tokenizeMs: number | null;
  /** 쌍마다 모델 추론 시간의 합(ms). scored=false 면 null. */
  inferMs: number | null;
  /** 채점한 창 수의 합(쌍 하나 = 창 하나). scored=false 면 0. */
  windows: number;
  /** 창 일부만 채점한 후보 수. scored=false 면 0. */
  partialCandidates: number;
  /** 질의가 길어 창 자리가 모자라 질의를 잘라 썼는가(설계 5.3). scored=false 면 false. */
  queryTruncated: boolean;
}

/** 채점이 돌지 않은 경로의 관측값. 모든 호출자가 같은 객체를 받으므로 얼려 둔다. */
const NOT_SCORED_STATS: RerankStats = Object.freeze({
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

/** 창 계획에 넘기는 토크나이저 모양 — 글은 특수 토큰 없이, 쌍은 특수 토큰을 포함한 전체 길이. */
export function rerankTokenizerOf(tokenizer: PreTrainedTokenizer): RerankTokenizer {
  return {
    encode: (text) => tokenizer.encode(text, { add_special_tokens: false }),
    decode: (ids) => tokenizer.decode(ids, { skip_special_tokens: true }),
    pairLength: (q, doc) => tokenizer.encode(q, { text_pair: doc }).length,
  };
}

/**
 * settings.reranker → RerankerConfig. server.ts 와 prefetch 스크립트가 같은 매핑을 쓴다.
 * topK_input 의 뜻(단계 D 설계 5.4): 검색 한 번에 리랭커가 채점하는 (질의, 창) 쌍 수 상한 — index·full 공통.
 * 긴 글은 창 여러 개(후보당 최대 RERANKER_MAX_WINDOWS_PER_CANDIDATE)를 쓰므로 채점되는 후보 수는 이 값 이하다.
 */
export function rerankerConfigFromSettings(
  r: MemorySettings["reranker"],
): RerankerConfig {
  return {
    model: r.model,
    topKInput: r.topK_input,
    topKOutput: r.topK_output,
    maxPairTokens: r.maxPairTokens,
    host: r.host,
  };
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

export class Reranker {
  readonly model: string;
  readonly topKInput: number;
  readonly topKOutput: number;
  readonly maxPairTokens: number;
  readonly host: "local";

  private readonly dtype: RerankerDtype;
  /**
   * config.model 이 PR-10 이 대조를 마친 default 저장소와 정확히 같을 때만 채워지는
   * 고정 리비전. 다른 모델 id 를 설정한 사용자는 이 값이 undefined 라
   * `from_pretrained` 가 revision 옵션 없이(main) 그대로 호출된다 — 지금까지의
   * 동작 보존.
   */
  private readonly pinnedRevision: string | undefined;
  private tokenizer: PreTrainedTokenizer | null = null;
  private encoder: PreTrainedModel | null = null;
  /**
   * 모델이 로드돼 재정렬이 가능한지. load() 성공 시에만 true. load() 실패(graceful
   * degrade)·load() 미호출이면 false → rerank 는 RRF 순서로 degrade.
   */
  private loaded = false;
  /** 쌍 하나에 토크나이저가 더하는 특수 토큰 수. load() 때 토크나이저로 한 번 잰다(설계 5.3). 로드 전·실패면 null. */
  private pairOverhead: number | null = null;

  constructor(config: RerankerConfig) {
    this.model = config.model;
    this.topKInput = config.topKInput;
    this.topKOutput = config.topKOutput;
    const pairTokensError = rerankerMaxPairTokensError(config.maxPairTokens);
    if (pairTokensError !== null) throw new Error(pairTokensError);
    this.maxPairTokens = config.maxPairTokens;
    this.host = config.host;
    this.dtype = config.dtype ?? RERANKER_DTYPE;
    this.pinnedRevision =
      this.model === RERANKER_PINNED_MODEL_ID ? RERANKER_REVISION : undefined;
  }

  get available(): boolean {
    return this.loaded;
  }

  /**
   * cross-encoder 토크나이저 + 모델을 q8 로드한다. *어떤* 로드 실패든(모델 미존재 /
   * q8 ONNX 부재 / 네트워크) graceful degrade 로 흡수한다(spec 11.2) — throw 하지
   * 않고 구체 사유를 warn 으로 남기고 available=false 로 둔다.
   *
   * idempotent — 이미 로드됐으면 즉시 회신.
   *
   * @param progressCallback 파일별 다운로드 진행을 받을 콜백(선택). 첫 설치 prefetch
   *   스크립트만 넘기고, 생략하면 동작은 옛날과 같다.
   */
  async load(progressCallback?: ProgressCallback): Promise<void> {
    if (this.loaded) return;
    try {
      this.tokenizer = await AutoTokenizer.from_pretrained(this.model, {
        revision: this.pinnedRevision,
        progress_callback: progressCallback,
      });
      const modelMaxLength = (
        this.tokenizer as unknown as { model_max_length?: unknown }
      ).model_max_length;
      if (typeof modelMaxLength !== "number") {
        throw new Error(
          `토크나이저 "${this.model}" 에 model_max_length 숫자가 없음 (받은 값 ${String(modelMaxLength)})`,
        );
      }
      const exceedReason = pairTokensExceedModelReason(
        this.maxPairTokens,
        modelMaxLength,
      );
      if (exceedReason !== null) {
        // 모델 로드 실패와 같은 길(spec 3.2): 서버는 멈추지 않고 재정렬 없이 RRF 순서.
        // 모델 본체는 읽지 않는다.
        console.error(
          `[reranker] ${exceedReason} — 재정렬 없이 RRF 순서로 degrade (모델 "${this.model}")`,
        );
        this.tokenizer = null;
        this.pairOverhead = null;
        this.encoder = null;
        this.loaded = false;
        return;
      }
      this.encoder = await this.loadEncoderWithDtype(progressCallback);
      this.pairOverhead = measurePairOverhead(rerankTokenizerOf(this.tokenizer));
      this.loaded = true;
    } catch (err) {
      // graceful degrade(spec 11.2): 로드 실패를 가짜 점수로 가리지 않는다.
      // 구체 사유를 남기고 available=false → rerank 는 RRF 순서를 정직하게 회신.
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `[reranker] 모델 "${this.model}" 로드 실패 — 재정렬 없이 RRF 순서로 degrade (spec 11.2). 사유: ${reason}`,
      );
      this.tokenizer = null;
      this.pairOverhead = null;
      this.encoder = null;
      this.loaded = false;
    }
  }

  /**
   * q8 전용 로드. 실패는 load() 의 graceful degrade 로 전파하고, fp32 fallback 은
   * 검색 중 메모리 폭주를 막기 위해 두지 않는다.
   */
  private async loadEncoderWithDtype(
    progressCallback?: ProgressCallback,
  ): Promise<PreTrainedModel> {
    return await AutoModelForSequenceClassification.from_pretrained(this.model, {
      dtype: this.dtype,
      revision: this.pinnedRevision,
      session_options: onnxSessionOptions(),
      progress_callback: progressCallback,
    });
  }

  /**
   * 후보를 (query, content) pair 적합도로 재정렬하되, 이미지 자산(image_asset)은
   * cross-encoder 채점에서 빼고 RRF 순위 자리를 그대로 지킨다(Phase 11e G1 / spec DCL-3).
   *
   * 왜 이미지를 가르나(spec §9.1): image_asset 노드의 content 는 "이미지 자산 abc..."
   * 짧은 라벨이라 (query, content) cross-encoder 적합도가 바닥이다. 글과 한 묶음으로
   * 채점하면 적합도 낮은 라벨이 글 문서에 밀려 상위 topKOutput 밖으로 전멸한다 —
   * image_vec(SigLIP) 가 모은 *관련 있는* 이미지를 cross-encoder 가 부당 탈락시키는
   * 옛 고장이다. 그래서 이미지는 image_vec 합류 최종 점수(RRF score) 순위로 보존한다.
   *
   * 슬롯 보존(DCL-3 — quota 폐기, 단계 D 설계 7.2): 억지로 최소 N건을 채우지 않는다. "채점 구역" 안의
   * 검색기 순위 자리를 앞에서부터 순회하며, 그 자리가 글이면 cross-encoder 재정렬된 글을, 이미지면
   * 그 이미지를 그대로 넣는다(positionPreserved). 구역 뒤 후보는 unscored 로 따로 돌려준다.
   *
   * - 캡션 노드(image_caption)는 content 가 한국어 캡션이라 *글* 로 취급돼 글 갈래에서
   *   cross-encoder 채점된다(spec DCL-3 — (A)+(C) 병행). 분리 대상은 image_asset 뿐.
   * - 모델 부재(degrade)·채점할 글 0건: 검색기 점수 내림차순 그대로 상위 outputLimit 회신.
   *   rerankerScore 를 붙이지 않는다 — 재정렬 안 했다는 정직한 표시(stats.scored=false).
   * rerank() 는 rerankWithStats 의 results 만 돌려준다(구역 뒤 후보는 버린다 — full 모드와 같은 쓰임).
   */
  async rerank(
    query: string,
    candidates: RetrievalResult[],
    limits: RerankLimits,
    chunkedOrigins: ReadonlySet<number>,
  ): Promise<RerankedResult[]> {
    return (await this.rerankWithStats(query, candidates, limits, chunkedOrigins)).results;
  }

  /**
   * rerank() 와 같은 재정렬에 채점 관측값(RerankStats)을 더해 돌려준다.
   * rerank() 는 이 함수의 results 만 돌려주는 얇은 함수다.
   *
   * 채점 흐름(단계 D 설계 5.3·5.4): 질의 예산 → 글 후보마다 창 계획 → 쌍 수 상한(limits.maxPairs) 배정 →
   * 쌍마다 따로 추론 → 후보 점수 = 채점한 창 점수의 최댓값.
   *   - 배정: 글 후보를 검색기 순서(byRrf)로 돌며 후보마다 min(창 계획 수, 남은 칸) 개 창을 준다. 멈추지 않는다 —
   *     칸이 모자란 후보는 같은 고르는 규칙으로 남은 칸만큼 채점(부분 채점)하고, 칸이 0 이 된 뒤의 후보만 상한 밖이다.
   *   - chunkedOrigins: 활성 청크(휴지통에 가지 않은 document_chunk 자식)가 있는 원본 노드 id. 그 원본은 첫 창만 채점한다.
   *   - 쌍마다 따로 추론하므로 한 쌍의 점수는 함께 채점되는 다른 쌍과 무관하다(판정 R47).
   *
   * 돌려주는 순서(단계 D 설계 7.2 한 규칙):
   *   - 채점 구역 = 검색기 순서에서 쌍을 못 받은(상한 밖) 첫 글 후보 앞까지의 자리. 모든 글이 쌍을 받았으면 전체다.
   *   - results: ① 채점한 글을 리랭커 점수 내림차순(같으면 노드 번호)으로, ② 구역 안 이미지는 구역 안 검색기 자리
   *     번호를 지켜 그 사이에 끼운다(positionPreserved). 합쳐서 앞 outputLimit 줄.
   *   - unscored: ③ 구역 뒤 후보(글·이미지)를 검색기 순서로, results 와 합쳐 outputLimit 을 넘지 않게.
   *     full 은 이것을 쓰지 않고(상한 밖으로 채우지 않음), index 는 results 뒤에 붙여 rerankScored:false 로 표시한다.
   *   - 모델 부재(degrade)·채점할 글 0건: results = 검색기 순서 앞 outputLimit 줄, unscored 는 빈 배열, stats.scored=false.
   */
  async rerankWithStats(
    query: string,
    candidates: RetrievalResult[],
    limits: RerankLimits,
    chunkedOrigins: ReadonlySet<number>,
  ): Promise<{ results: RerankedResult[]; unscored: RetrievalResult[]; stats: RerankStats }> {
    if (!Number.isInteger(limits.maxPairs) || limits.maxPairs < 1) {
      throw new Error(`리랭커 쌍 수 상한(reranker.topK_input) 은 1 이상 정수여야 함 (받은 값 ${String(limits.maxPairs)})`);
    }
    if (!Number.isInteger(limits.outputLimit) || limits.outputLimit < 0) {
      throw new Error(`리랭커가 돌려줄 줄 수(outputLimit) 는 0 이상 정수여야 함 (받은 값 ${String(limits.outputLimit)})`);
    }
    if (candidates.length === 0) {
      return { results: [], unscored: [], stats: NOT_SCORED_STATS };
    }

    // 입력 RRF score 내림차순 정렬(audit score 기준). 동점은 노드 번호 오름차순.
    // 이 byRrf 순서가 retriever 가 매긴 진실의 순위 = 슬롯 보존의 기준이다.
    const byRrf = [...candidates].sort((a, b) => b.score - a.score || a.node.id - b.node.id);

    // 분리(spec DCL-3): image_asset 은 cross-encoder 채점에서 제외해 RRF 순위 보존.
    // texts 는 그 외 전부(캡션 노드 image_caption 포함 — content 가 글이라 채점 가능).
    const texts = byRrf.filter((r) => r.node.sourceType !== "image_asset");

    // graceful degrade(모델 미가용) 또는 이미지뿐이라 채점할 글이 없음: 빈 입력으로 모델을 부르지 않고
    // 검색기 순서 그대로 상위 outputLimit 을 돌려준다. rerankerScore 를 만들지 않는다(No-fallback).
    if (!this.loaded || !this.tokenizer || !this.encoder || this.pairOverhead === null || texts.length === 0) {
      return {
        results: byRrf.slice(0, limits.outputLimit) as RerankedResult[],
        unscored: [],
        stats: NOT_SCORED_STATS,
      };
    }

    const scoredRun = await this.scoreWindows(query, texts, limits.maxPairs, chunkedOrigins);
    const scoredIds = new Set(scoredRun.results.map((r) => r.node.id));
    // 정렬 키만 rerankerScore — RRF finalScore(score)는 audit 용으로 보존.
    const textReranked = [...scoredRun.results].sort(
      (a, b) => b.components.rerankerScore! - a.components.rerankerScore! || a.node.id - b.node.id,
    );

    // 채점 구역의 끝: 쌍을 못 받은 첫 글 후보의 자리. 배정은 검색기 순서로 앞에서부터 하므로 구역 안 글은 전부 채점됐다.
    const firstUnscoredText = byRrf.findIndex(
      (r) => r.node.sourceType !== "image_asset" && !scoredIds.has(r.node.id),
    );
    const zoneEnd = firstUnscoredText === -1 ? byRrf.length : firstUnscoredText;

    // 병합(슬롯 보존): 구역 안 자리를 앞에서부터 순회한다. 이미지 자리는 그 이미지를, 글 자리는 재정렬된 글을 차례로.
    // 구역 안 글 자리 수와 채점된 글 수는 같아야 한다 — 어긋나면 빈 자리(undefined)를 넣지 않고 멈춘다.
    const ordered: RerankedResult[] = [];
    let ti = 0;
    for (const slot of byRrf.slice(0, zoneEnd)) {
      if (slot.node.sourceType === "image_asset") {
        // 이미지 = 원래 검색기 순위 자리 그대로. 가짜 rerankerScore 안 붙인다(정직한 "재정렬 안 함").
        ordered.push({ ...slot, positionPreserved: true });
        continue;
      }
      const next = textReranked[ti];
      if (next === undefined) {
        throw new Error(
          `리랭커 병합 계약 위반 — 채점 구역 안 글 자리(노드 ${slot.node.id})에 넣을 채점된 글이 없음 (채점된 글 ${textReranked.length}개)`,
        );
      }
      ordered.push(next);
      ti++;
    }
    if (ti !== textReranked.length) {
      throw new Error(`리랭커 병합 계약 위반 — 채점된 글 ${textReranked.length}개 중 ${ti}개만 구역 안에 놓임`);
    }

    const results = ordered.slice(0, limits.outputLimit);
    const unscored = byRrf.slice(zoneEnd, zoneEnd + Math.max(0, limits.outputLimit - results.length));
    return { results, unscored, stats: scoredRun.stats };
  }

  /** 글 후보(검색기 순서)에 쌍을 배정하고 쌍마다 따로 추론해 후보별 최댓값을 붙인다. */
  private async scoreWindows(
    rawQuery: string,
    texts: RetrievalResult[],
    maxPairs: number,
    chunkedOrigins: ReadonlySet<number>,
  ): Promise<{ results: RerankedResult[]; stats: RerankStats }> {
    const tok = rerankTokenizerOf(this.tokenizer!);
    const pairOverhead = this.pairOverhead!;
    const budget = rerankQueryForBudget(rawQuery, tok, pairOverhead, this.maxPairTokens);
    const query = budget.query;

    const results: RerankedResult[] = [];
    let remaining = maxPairs;
    let pairs = 0;
    let partialCandidates = 0;
    let seqLen = 0;
    let tokenizeMs = 0;
    let inferMs = 0;
    for (const candidate of texts) {
      if (remaining === 0) break;
      const plan = planRerankWindows(
        candidate.node.content,
        candidate.node.id,
        query,
        tok,
        pairOverhead,
        this.maxPairTokens,
        chunkedOrigins.has(candidate.node.id),
        RERANKER_WINDOW_SELECTION,
        Math.min(RERANKER_MAX_WINDOWS_PER_CANDIDATE, remaining),
      );
      remaining -= plan.windows.length;
      let best = -Infinity;
      for (const window of plan.windows) {
        const scored = await this.scorePair(query, window, candidate.node.id);
        best = Math.max(best, scored.score);
        seqLen = Math.max(seqLen, scored.seqLen);
        tokenizeMs += scored.tokenizeMs;
        inferMs += scored.inferMs;
        pairs++;
      }
      const partial = plan.windows.length < plan.totalWindows;
      if (partial) partialCandidates++;
      results.push({
        ...candidate,
        components: {
          ...candidate.components,
          rerankerScore: best,
          rerankWindows: { scored: plan.windows.length, total: plan.totalWindows },
        },
        ...(partial ? { rerankPartial: true as const } : {}),
      });
    }
    return {
      results,
      stats: {
        scored: true,
        scoredCandidates: results.length,
        pairs,
        seqLen,
        tokenizeMs,
        inferMs,
        windows: pairs,
        partialCandidates,
        queryTruncated: budget.truncated,
      },
    };
  }

  /**
   * (질의, 창) 쌍 하나를 따로 추론한다(묶음 크기 1, 판정 R47). 창 계획이 쌍 길이를 maxPairTokens 안에 맞췄으므로
   * 토크나이저에 잘라내기를 맡기지 않는다 — 넘으면 조용히 잘리게 두지 않고 노드 id 를 적은 오류로 멈춘다.
   */
  private async scorePair(
    query: string,
    window: string,
    nodeId: number,
  ): Promise<{ score: number; seqLen: number; tokenizeMs: number; inferMs: number }> {
    const tokenizeStart = performance.now();
    const inputs = this.tokenizer!(query, { text_pair: window, padding: false, truncation: false });
    const tokenizeMs = performance.now() - tokenizeStart;
    const seqLen = (inputs.input_ids as { dims: number[] }).dims[1]!;
    if (seqLen > this.maxPairTokens) {
      throw new Error(
        `노드 ${nodeId} 의 리랭커 쌍이 ${seqLen}토큰 — reranker.maxPairTokens(${this.maxPairTokens}) 초과(창 계획이 맞추지 못함)`,
      );
    }
    const inferStart = performance.now();
    const output = (await this.encoder!(inputs)) as { logits: { tolist(): number[][] } };
    const inferMs = performance.now() - inferStart;
    // bge-reranker = single-logit relevance → sigmoid 로 0~1 적합도.
    return { score: sigmoid(output.logits.tolist()[0]![0]!), seqLen, tokenizeMs, inferMs };
  }
}
