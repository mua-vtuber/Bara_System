/**
 * settings/memory-settings-check.ts — 읽은 설정 파일 내용이 서버를 켤 수 있는지 보는 한 곳(단계 G 설계 8.2, 판정 R72 H2).
 *
 * 부팅(getMemorySettings)과 복원 검사(backup/restore-validation.ts parseBackupSettings)가 이 함수 하나를 부른다. 그래서
 * 복원 검사를 통과한 설정 파일은 같은 환경에서 부팅 검사도 통과한다. 부팅에 검사를 더할 때는 여기에만 더한다.
 *
 * 하는 일: 옛 키 옮기기(migrateLegacyKeys, 입력은 바꾸지 않는다) → 기본값 병합 → 부팅 검사 전부. 비밀 파일 쓰기·비밀 얹기
 * 같은 부수 효과는 하지 않는다(부팅 쪽 getMemorySettings 에 남는다).
 *
 * 한계: llmOutputLimitErrors 는 환경 변수 OLLAMA_NUM_CTX 를 읽는다. 복원 때는 복원 프로세스의 환경 기준이라, 서비스 환경이
 * 다르면 이 검사 하나는 복원 통과·부팅 실패가 될 수 있다(복원 안내에 적는다).
 */
import { rerankerMaxPairTokensError } from "../memory/reranker-limits";
import {
  extractorMaxOutputTokensError,
  extractorOutputExceedsOllamaContextError,
} from "../memory/extractor-output-limit";
import {
  metadataInferMaxOutputTokensError,
  metadataInferOutputExceedsOllamaContextError,
} from "../memory/metadata-infer-output-limit";
import { resolveOllamaNumCtx } from "../llm/ollama-num-ctx";
import { validateStageAllocation } from "../memory/cleanup-deep-pass/cycle-budget";
import { timeZoneProblem } from "../db/store-internal/helpers";
import { migrateLegacyKeys } from "./migrate-legacy-keys";
import type { SecretCopy } from "./migrate-document-ocr-api";
import { backfillRetryDelayErrors, conflictModeError } from "./memory-settings-validate";
import { deepMergeWithDefaults } from "./memory-settings-merge";
import type { MemorySettings } from "./memory-settings-types";

/** 검사를 통과한 설정: 기본값을 채운 최종 모양, 옮기기 경고, 비밀 값을 얹은 뒤 할 비밀 값 복사. */
export interface SettingsCheckResult {
  merged: MemorySettings;
  warnings: string[];
  secretCopies: SecretCopy[];
}

/**
 * 읽은 설정 객체(`raw`)를 부팅과 같은 순서로 옮기고 검사한다. 실패는 "memory-settings 검증 실패: <source> — <사유>" 오류로
 * 멈춘다(조용히 고쳐 쓰지 않는다). 옮기기 단계가 던지는 오류는 그대로 올라간다. `raw` 는 바꾸지 않는다.
 */
export function checkLoadedSettings(raw: Record<string, unknown>, source: string): SettingsCheckResult {
  const { migrated, warnings, secretCopies } = migrateLegacyKeys(raw);
  const merged = deepMergeWithDefaults(migrated as Partial<MemorySettings>);
  const problems = firstLoadedSettingsProblems(merged);
  if (problems.length > 0) {
    throw new Error(`memory-settings 검증 실패: ${source} — ${problems.join("; ")}`);
  }
  return { merged, warnings, secretCopies };
}

/** 부팅 검사 목록. 앞에서부터 보고 처음 걸린 검사의 사유만 돌려준다(부팅이 검사마다 멈추던 순서 그대로). 통과면 빈 배열. */
function firstLoadedSettingsProblems(merged: MemorySettings): string[] {
  const checks: Array<() => string[]> = [
    // 부팅의 setTimeZone(index.ts)과 같은 판정 — 잘못된 time.zone 사본이 복원 검사를 통과한 뒤 부팅에서 멈추지 않게.
    () => nonNull(timeZoneProblem(merged.time.zone, "time.zone")),
    // 효율 가동 spec 4.A-5 — stageAllocation 합 1.0. 어긋나면 일부 단계가 조용히 굶는다.
    () => {
      const allocation = validateStageAllocation(merged.cleanupDeepPass.budget.stageAllocation);
      return allocation.ok ? [] : [allocation.error];
    },
    // 2026-10-14 backfill-retry-ledger spec 4.4 — 최대 대기 < 첫 대기면 멈춘다.
    () => backfillRetryDelayErrors(merged as unknown as Record<string, unknown>),
    // 2026-12 충돌 후보 처리 방식 — 모르는 값을 기본값으로 바꾸지 않는다.
    () => nonNull(conflictModeError(merged.search.conflictMode)),
    // 2026-10-14 speed-step1 spec 3.2 — 리랭커 쌍 길이 한도.
    () => nonNull(rerankerMaxPairTokensError(merged.reranker.maxPairTokens)),
    // 2026-10-15 extractor-output-limit spec 3.2 — 추출·장소 시각 채우기 출력 한도.
    () => llmOutputLimitErrors(merged),
  ];
  for (const check of checks) {
    const problems = check();
    if (problems.length > 0) return problems;
  }
  return [];
}

function nonNull(problem: string | null): string[] {
  return problem === null ? [] : [problem];
}

/**
 * 추출 출력 한도(llm.extractor.maxOutputTokens)와 장소·시각 채우기 출력 한도(metadataInfer.maxOutputTokens)의
 * 범위와 Ollama 컨텍스트 창 관계를 본다 (extractor-output-limit spec 3.2·3.3 과 같은 규칙).
 * 환경 변수 OLLAMA_NUM_CTX 를 읽으므로 환경을 읽지 않는 validateMemorySettings 가 아닌 이 계층에 둔다.
 * 공급자가 ollama 가 아니면 환경 변수를 읽지 않는다. 잘못된 환경 변수는 던지지 않고 같은 검증 실패 문장에 담는다.
 * 저장 전 검사(putMemorySettings)도 이 함수를 부른다.
 */
export function llmOutputLimitErrors(settings: MemorySettings): string[] {
  const slot = settings.llm.extractor;
  // 장소·시각 채우기(metadataInfer)는 추출과 같은 llm.extractor 클라이언트를 타므로 같은 공급자·같은 창으로 함께 본다.
  const inferLimit = settings.metadataInfer.maxOutputTokens;
  const rangeErrors = [
    extractorMaxOutputTokensError(slot.maxOutputTokens),
    metadataInferMaxOutputTokensError(inferLimit),
  ].filter((e): e is string => e !== null);
  if (rangeErrors.length > 0) return rangeErrors;
  if (slot.provider !== "ollama") return [];
  let numCtx: number;
  try {
    numCtx = resolveOllamaNumCtx(undefined, process.env);
  } catch (err) {
    return [(err as Error).message];
  }
  return [
    extractorOutputExceedsOllamaContextError(slot.maxOutputTokens, numCtx),
    metadataInferOutputExceedsOllamaContextError(inferLimit, numCtx),
  ].filter((e): e is string => e !== null);
}
