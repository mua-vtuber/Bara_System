/**
 * server-internal/save-input-duplicate-gate.ts — saveTextInput 의 같은 본문 흡수 확인과 유사-중복 관문
 * (T16 / 결정 D-A). save-input.ts 에서 옮겼다(WP-B1-08): 저장(잠금 안)과 즉시 추출 준비
 * (잠금 밖, save-input-immediate.ts)가 같은 관문을 같은 순서로 돌려야 하기 때문이다.
 *
 * 2026-12-08 단계 B 설계 3.4·3.5: 비교 범위는 resolveWriteProject 가 정한 **같은 프로젝트 값 묶음**이고,
 * 비교 대상은 **원본만**이다. 긴 글(청크 한도를 넘는 글)도 원본 전체 글의 임베딩으로 유사 중복을 본다.
 */

import type { SqliteMemoryStore } from "../db/store.ts";
import {
  checkDuplicateBeforeStore,
  resolveDuplicateThreshold,
} from "./write-guard/duplicate-check.ts";
import {
  DEFAULT_EMBEDDER_MODEL,
  storeDuplicateThresholdForText,
} from "../embedding/factory.ts";
import { toNfc } from "../memory/nfc.ts";
import { nodeEmbeddingText } from "../memory/node-embedding-text.ts";
import type { SaveTextInputArgs } from "./save-input-types.ts";

/** 관문 결과 — 흡수할 원본이 있으면 그 번호, 없으면 저장이 재사용할 임베딩(관문이 계산했으면). */
export interface DuplicateGateResult {
  /** 같은 프로젝트 묶음 안 같은 본문 원본. 있으면 이 입력은 그 원본에 흡수된다(성공 경로). */
  absorbingOriginId: number | null;
  /** 유사-중복 검사가 계산한 이 글의 임베딩. 저장 INSERT 가 재사용한다. 검사를 안 했으면 undefined. */
  embedding: Float32Array | undefined;
}

/**
 * 같은 본문 흡수 확인 → 유사-중복 검사 순서로 돈다.
 *
 * 흡수 확인은 force·길이·설정과 무관하게 늘 한다 — 같은 글 두 번 저장은 흡수(성공)이지 거부가 아니다
 * (P0-A 멱등 계약). 흡수 대상이 있으면 유사-중복 검사를 하지 않는다(게이트 순서: 비밀값 → sanitize →
 * 정확-중복 흡수 → 유사-중복).
 *
 * 유사-중복 검사를 건너뛰는 경우:
 *   - force=true — 호출자가 "알고도 따로 남기겠다"고 명시했다. 비밀값 관문과 sanitize 는 force 로 못
 *     넘는다(그쪽은 안전 문제라 협상 대상이 아니다).
 *   - settings 로 꺼짐 — checkDuplicateBeforeStore 안에서 임베딩 계산 전에 판정.
 * 짧은 글·긴 글 모두 검사한다(설계 3.5). 긴 글은 원본 전체 글의 임베딩으로 비교한다 — 첫 청크와 비교하면
 * 앞부분만 같은 다른 문서를 잡는다. 구간으로 나눠 추론하는 긴 글은 벡터가 구간 평균이라 더 높은 임계를 쓴다
 * (storeDuplicateThresholdForText). 이 임베딩은 원본 INSERT 가 그대로 쓰므로 추가 임베딩이 없다.
 *
 * precomputedEmbedding 은 같은 본문으로 잠금 밖 준비가 이미 계산한 임베딩이다. 잠금 안 재검사는 그 사이
 * 들어온 닮은 기억을 잡으려고 KNN 만 다시 하고 임베딩은 다시 계산하지 않는다.
 */
export async function runDuplicateGate(
  store: SqliteMemoryStore,
  args: SaveTextInputArgs,
  comparisonProjectIds: readonly string[] | null,
  precomputedEmbedding?: Float32Array,
): Promise<DuplicateGateResult> {
  const absorbingOriginId = store.nodeRepo.findAbsorbingOriginIdInProjects(
    args.content,
    comparisonProjectIds,
  );
  if (absorbingOriginId !== null) return { absorbingOriginId, embedding: undefined };
  if (args.force === true) return { absorbingOriginId: null, embedding: undefined };
  const result = await checkDuplicateBeforeStore(
    store,
    args.content,
    // 모델 연동 임계 단일 출처 — concept-alias-detect 가 aliasThresholdOf 를 얻는
    // 방식과 같은 양식(DEFAULT_EMBEDDER_MODEL 기준). Embedder 인터페이스는 모델
    // 식별자를 노출하지 않으므로 factory 의 운영 default 모델로 조회한다.
    resolveDuplicateThreshold(
      storeDuplicateThresholdForText(DEFAULT_EMBEDDER_MODEL, nodeEmbeddingText(toNfc(args.content))),
      args.duplicateCheck?.threshold,
    ),
    // 위 흡수 확인과 **같은 묶음**을 넘긴다 — 한쪽만 다른 범위를 보면
    // "흡수는 못 찾았는데 KNN 이 남의 프로젝트 글로 막는" 어긋남이 생긴다.
    comparisonProjectIds,
    args.duplicateCheck,
    precomputedEmbedding,
  );
  return { absorbingOriginId: null, embedding: result.embedding };
}
