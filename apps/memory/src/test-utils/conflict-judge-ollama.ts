/**
 * test-utils/conflict-judge-ollama.ts — 실제 로컬 Ollama 로 충돌 판정기를 만드는 시험 도움(2026-12-08 단계 C 16.9.9).
 *
 * 판정이 필요한 시험은 가짜 판정 함수 없이 실제 Ollama(설정 기본 추출 모델)로 돈다. Ollama 나 그 모델이 없으면 시험이
 * ollamaJudgeAvailable() 로 확인해 이유를 적은 경고와 함께 그 시험만 건너뛴다(entity-type-classifier-llm.test.ts 관례).
 * 운영 코드는 이 파일을 가져오지 않는다.
 */
import { OllamaClient } from "../llm/ollama-client.ts";
import { createConflictJudge, type ConflictJudgeAvailability } from "../memory/conflict-judge.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";

const EXTRACTOR = MEMORY_DEFAULTS.llm.extractor;
/**
 * 판정 시험이 부르는 Ollama 주소 — 기본은 설정 기본값. 환경 변수 OLLAMA_BASE_URL(extractor.int.test.ts 와 같은 이름)로
 * 바꿀 수 있다: 닿지 않는 주소를 주면 Ollama 가 꺼진 상태에서 시험이 정직하게 건너뛰는지 확인할 수 있다.
 */
export const OLLAMA_JUDGE_URL = process.env.OLLAMA_BASE_URL ?? EXTRACTOR.ollamaUrl;
export const OLLAMA_JUDGE_MODEL = EXTRACTOR.ollamaModel;

/** 로컬 Ollama 가 떠 있고 기본 추출 모델이 받아져 있는가. */
export async function ollamaJudgeAvailable(): Promise<boolean> {
  try {
    const res = await fetch(`${OLLAMA_JUDGE_URL}/api/tags`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return false;
    const json = (await res.json()) as { models?: Array<{ name: string }> };
    return (json.models ?? []).some((m) => m.name === OLLAMA_JUDGE_MODEL);
  } catch {
    return false;
  }
}

export function ollamaJudgeSkipMessage(testName: string): string {
  return `[skip] ${testName}: ollama(${OLLAMA_JUDGE_MODEL}) 미가동 — 실제 판정이 필요한 시험이라 건너뜀(통과로 세지 않음)`;
}

/** 운영 배선과 같은 옵션(기본 설정의 형식 강제·출력 한도)으로 만든 실제 Ollama 판정기. */
export function createOllamaConflictJudge(): ConflictJudgeAvailability {
  return createConflictJudge(new OllamaClient({ baseUrl: OLLAMA_JUDGE_URL, model: OLLAMA_JUDGE_MODEL }), {
    disabledReason: null,
    forceJsonFormat: EXTRACTOR.forceJsonFormat,
    maxOutputTokens: EXTRACTOR.maxOutputTokens,
    provider: EXTRACTOR.provider,
  });
}
