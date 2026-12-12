import "./hf-env.ts";
import {
  pipeline,
  type FeatureExtractionPipeline,
  type ProgressCallback,
} from "@huggingface/transformers";
import type { Embedder } from "./types";
import { truncateToEmbedBudget } from "../memory/token-counter";
import type { EmbedderModel } from "./model-id";
import { BGE_M3_REVISION } from "./model-revisions";

/**
 * bge-m3는 q8 ONNX만 사용한다. fp32는 메모리 사용량이 크고 운영 선택지로 남기면
 * 검색 시 모델 로드 비용을 헷갈리게 만들기 때문에 제거했다.
 */
export type Bgem3Dtype = "q8";

export interface Bgem3Options {
  /** Quantization variant. Only "q8" is supported. */
  dtype?: Bgem3Dtype;
  /** HuggingFace model id. Override only for testing alternate exports. */
  modelId?: string;
}

const DIMENSION = 1024;

/**
 * 임베딩 모델을 쓸 수 없다 — load() 를 부르지 않았거나(미적재) 모델을 올리다 실패했다(적재 실패).
 * 저장 뒤 충돌 검사(memory/conflict-scan-failure.ts)가 글자 비교 없이 이 클래스로 "서버 전체 원인"을 가른다.
 */
export class EmbedderNotReadyError extends Error {
  constructor(message: string, options?: { cause: unknown }) {
    super(message, options);
    this.name = "EmbedderNotReadyError";
  }
}

/**
 * 이 임베더의 모델 식별자 — 입력 상한·특수 토큰 수·상한 계수를 token-limits.ts 맵(factory.ts 가 다시 내보냄)에서 찾는 열쇠.
 *
 * 입력 한도(감사 H2, 단계 F 설계 2.3): transformers.js v4.2.0 의 feature-extraction `_call` 은 `pipe(...)` 에
 * 넘긴 max_length 를 받는 자리가 없고, 내부에서 `truncation: true` 로 `tokenizer.model_max_length`
 * (`_tokenizerConfig.model_max_length ?? Infinity`)까지 말없이 자른다. 이 리비전은 8192 로 풀리지만(F0 실측)
 * 설정이 한도를 안 실어 오면 Infinity 가 된다. 그래서 embed/embedBatch 가 `pipe` 앞에서 truncateToEmbedBudget
 * 으로 글마다 실제 토큰을 세어 token-limits.ts 의 EMBEDDING_INPUT_MAX_TOKENS − EMBEDDING_SPECIAL_TOKEN_COUNT(8190)
 * 안으로 자르고, 자른 일은 경고 로그로 남긴다. 라이브러리 안의 말없는 자르기에 닿는 입력은 없다.
 */
const EMBEDDER_MODEL: EmbedderModel = "bge-m3";

/**
 * BAAI bge-m3 글/개념 임베더 — 현재 단일 텍스트 임베딩 모델.
 *
 * `createEmbedder()` factory 기본값이 이 클래스이며 vector baseline 0.5 와
 * 연동된다(`factory.ts EMBEDDING_VECTOR_BASELINES`). 새 production 코드는
 * `createEmbedder()` factory 를 사용하라(`apps/memory/src/embedding/factory.ts`).
 * 테스트 코드는 결정성을 위해 본 클래스를 직접 인스턴스화하는 흐름을 그대로 둔다.
 */
export class Bgem3Embedder implements Embedder {
  readonly dimension = DIMENSION;
  private pipe: FeatureExtractionPipeline | null = null;
  private readonly dtype: Bgem3Dtype;
  private readonly modelId: string;

  constructor(options: Bgem3Options = {}) {
    this.dtype = options.dtype ?? "q8";
    this.modelId = options.modelId ?? "Xenova/bge-m3";
  }

  /**
   * @param progressCallback 파일별 다운로드 진행을 받을 콜백(선택). 첫 설치 prefetch
   *   스크립트만 넘기고, 생략하면 동작은 옛날과 같다.
   */
  async load(progressCallback?: ProgressCallback): Promise<void> {
    if (this.pipe) return;
    try {
      this.pipe = (await pipeline("feature-extraction", this.modelId, {
        dtype: this.dtype,
        revision: BGE_M3_REVISION,
        progress_callback: progressCallback,
      })) as FeatureExtractionPipeline;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new EmbedderNotReadyError(
        `모델 ${this.modelId}@${BGE_M3_REVISION} 로드 실패: ${reason}`,
        { cause: err },
      );
    }
  }

  async embed(text: string): Promise<Float32Array> {
    const pipe = this.requirePipe();
    const fitted = await this.fitToModelInput(pipe, text);
    const output = await pipe(fitted, { pooling: "cls", normalize: true });
    return new Float32Array(output.data as Float32Array);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const pipe = this.requirePipe();
    const fitted: string[] = [];
    for (const t of texts) fitted.push(await this.fitToModelInput(pipe, t));
    const output = await pipe(fitted, { pooling: "cls", normalize: true });
    const flat = output.data as Float32Array;
    const dim = this.dimension;

    const result: Float32Array[] = new Array(texts.length);
    for (let i = 0; i < texts.length; i++) {
      result[i] = flat.slice(i * dim, (i + 1) * dim);
    }
    return result;
  }

  /**
   * 이미 올라온 토크나이저로 글 하나의 실제 토큰을 세어 모델 입력 한도 안으로 맞춘다. 잘랐으면 원래·자른 뒤 토큰
   * 수와 원인만 경고로 남긴다(본문·노드 id 는 남기지 않는다).
   */
  private async fitToModelInput(pipe: FeatureExtractionPipeline, text: string): Promise<string> {
    const result = await truncateToEmbedBudget(text, pipe.tokenizer, EMBEDDER_MODEL);
    if (result.truncated) {
      console.warn(
        `[bge-m3] 임베딩 입력이 모델 한도를 넘어 실제 토큰 경계에서 잘랐습니다 — 원래 ${result.originalTokens} 토큰, ` +
          `자른 뒤 ${result.keptTokens} 토큰, 원인 ${result.cause}`,
      );
    }
    return result.text;
  }

  private requirePipe(): FeatureExtractionPipeline {
    if (!this.pipe) {
      throw new EmbedderNotReadyError("Bgem3Embedder.load() must be called before embed/embedBatch");
    }
    return this.pipe;
  }
}
