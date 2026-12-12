/**
 * server-internal/doctor.ts — bara_doctor 자가 진단 내부 함수 (T23 / spec E).
 *
 * AI 가 검색 0건을 받았을 때 "이 주제 기억이 없다"와 "임베더가 죽어 검색 자체가
 * 안 됐다"를 구분할 방법이 없었다 — 전자로 오판(hallucination)하는 게 이 결함의
 * 실제 피해다. runDoctor 는 인자 0개 읽기 전용 진단으로 그 간극을 메운다.
 *
 * 계약(spec E):
 *   1. 응답 = { stages, firstBlockingCause, counters }.
 *   2. firstBlockingCause 는 의존 순서상 *가장 먼저* 실패한 단계 정확히 하나 —
 *      전건 통과면 null. 여러 단계가 동시에 깨져도 사용자가 고칠 것은 하나뿐이다
 *      (뒤 단계는 앞 단계가 원인일 수 있어 동시에 나열하면 오히려 혼란).
 *   3. 각 단계는 개별 try-catch — 한 단계 예외가 전체 진단을 죽이지 않는다.
 *      예외 자체가 "이 단계는 unhealthy"라는 정직한 관측이다.
 *   4. COUNT/메타데이터 쿼리만 — 전체 스캔 금지(D-D). embedder 단계는 로드 상태 +
 *      설정 정합만 보고 라이브 embed 호출은 하지 않는다(비용 회피 — 로드 여부와
 *      차원 일치만으로 "동작 가능"을 충분히 판정할 수 있다).
 *   5. 읽기 전용 — 이 함수는 어떤 테이블에도 쓰지 않는다(최종 체크 타임스탬프도
 *      기록하지 않음).
 *
 * REST(GET /doctor)·MCP(bara_doctor) 양쪽이 이 한 함수를 그대로 재노출한다 — 두
 * 표면이 같은 문구·같은 순서를 갖는다는 계약은 이 단일 출처에서 자동으로 나온다.
 */

import type { MemoryApiDeps } from "./types.ts";
import { embeddingDimensionOf, type EmbedderModel } from "../embedding/factory.ts";
import { getBackupStatus } from "../backup/backup-status.ts";
import {
  collectStateCounts,
  conflictJudgeOffNotice,
  DOCTOR_NOTICE_CODES,
  DOCTOR_PROBLEMS,
  evaluateBackupStage,
  evaluateCleanupStage,
  evaluateDiskStage,
  processStartedAtMs,
  repairNeededNotice,
} from "./doctor-stages-health.ts";
import { KEEP_OLD_MEMORY_ASSET_FOLDER_GUIDANCE } from "../db/migration-stop-guidance.ts";
import { describeRerankerFloor, type RerankerFloorSetting } from "./routes/search-result-floor.ts";
import { isReadableProtectUntil } from "../memory/protect-until.ts";

/** 한 진단 단계의 결과. detail 은 사람이 읽는 부연 — healthy=true 여도 참고 정보로 실을 수 있다. */
export interface DoctorStageResult {
  name: string;
  healthy: boolean;
  detail?: string;
}

/** 처음 실패한 단계 하나 — 사용자가 지금 당장 손댈 것. fix 는 구체적 설정 키·명령을 이름으로 부른다. */
export interface DoctorFirstBlockingCause {
  stage: string;
  problem: string;
  fix: string;
}

export interface DoctorReport {
  stages: DoctorStageResult[];
  firstBlockingCause: DoctorFirstBlockingCause | null;
  counters: {
    knowledgeNodes: number;
    vecNodes: number;
    ftsRows: number;
  };
  /**
   * AI 검색 리랭커 점수 하한과 출처(단계 D 설계 6.5) — 서버 시작 때 정한 값. label 은
   * "리랭커 하한 <값> (모델 등록값)" 같은 한 줄(값은 factory.ts RERANKER_RESULT_FLOORS 또는 사용자 설정). 리랭커가 꺼져 있으면(reranker.enabled=false) null.
   */
  rerankerFloor: (RerankerFloorSetting & { label: string }) | null;
  /**
   * 읽을 수 없는 metadata.protectUntil 을 가진 노드 수(단계 E 설계 6.2·15장 Q4). 자동 정리는 그런 노드를
   * 보호로 둔다 — 조용히 지워지지 않는 대신 영영 정리되지 않으므로 여기서 드러낸다. 조회 자체가 실패하면
   * null 이고 그 원인이 warnings 에 실린다. 검색을 막는 문제가 아니라서 단계(stages)로 넣지 않는다.
   */
  unreadableProtectUntil: number | null;
  /** 검색을 막지는 않지만 사람이 볼 것(한 줄씩). 없으면 빈 배열. */
  warnings: string[];
  /**
   * 막지 않는 알림(단계 G 설계 10.2) — 정상이지만 알아 둘 것(정기 정리·백업이 꺼짐, 서버 밖 사본 오래됨, 수리 필요).
   * 판정(stages·firstBlockingCause)에 들어가지 않는다. code 로 거를 수 있다. 없으면 빈 배열.
   */
  notices: DoctorNotice[];
  /** 상태 건수 일곱 개 — 세기만 하고 판정에 넣지 않는다. */
  stateCounts: DoctorStateCounts;
}

/**
 * 막지 않는 알림 한 건. code 는 doctor-stages-health.ts `DOCTOR_NOTICE_CODES`. CONFLICT_JUDGE_OFF 알림은 같은 두 칸에 더해
 * cause·reason·pendingMemories(설정 꺼짐이면 settingKey 도)를 싣는다(memory/conflict-judge-off.ts ConflictJudgeOffNotice).
 */
export interface DoctorNotice {
  code: string;
  message: string;
}

/**
 * 상태 건수. 조회가 실패한 건수는 null 이고 그 원인이 warnings 에 실린다(0 으로 숨기지 않는다 — unreadableProtectUntil 과
 * 같은 정직 규칙). `originsWithoutInputKind`·`derivedProjectMismatch` 는 단계 I 수리 도구를 돌려야 한다는 신호다.
 */
export interface DoctorStateCounts {
  /** 바꿀 수 있는 옛 규칙 파생물(다시 만들기 도구가 처리할 일의 크기). */
  oldRuleDerivatives: number | null;
  /** 열린 충돌 쌍. */
  openConflicts: number | null;
  /** 화면에 보이는 대기 정리 제안. */
  pendingProposals: number | null;
  /** 정리 대상 거름에 걸려 화면에서 숨은 대기 정리 제안. */
  hiddenPendingProposals: number | null;
  /** 가장 최근 전체 정리 실행부터 이어진 실패 수. */
  consecutiveFailedCleanupRuns: number | null;
  /** 원본 중 저장 종류 기록(inputKind)이 없는 것. */
  originsWithoutInputKind: number | null;
  /** 파생물 중 프로젝트가 원본과 다르고 맞출 수 있는 것(원본이 여럿이면 원본들이 모두 같을 때만 센다). */
  derivedProjectMismatch: number | null;
}

/**
 * 읽을 수 없는 보호 기한 수를 센다. SQL 한 번으로 값이 있는 행만 가져오고, 읽을 수 있는지는 자동 정리와 같은
 * 함수(isReadableProtectUntil)로 판정한다 — SQL 로 따로 흉내 내면 두 판정이 어긋날 수 있다.
 */
function countUnreadableProtectUntil(store: MemoryApiDeps["store"]): number {
  const rows = store
    .getRawDb()
    .query(
      `SELECT metadata_json ->> '$.protectUntil' AS value FROM knowledge_nodes
        WHERE metadata_json ->> '$.protectUntil' IS NOT NULL`,
    )
    .all() as Array<{ value: unknown }>;
  return rows.filter((row) => !isReadableProtectUntil(row.value)).length;
}

/**
 * 한 단계를 실행하고 예외를 잡아 unhealthy 결과로 바꾼다. 계약 3 — 한 단계
 * 예외가 전체 진단을 죽이지 않는다(그 단계 결과 자체가 "예외 발생 = unhealthy").
 */
function runStage(
  name: string,
  fn: () => DoctorStageResult,
): DoctorStageResult {
  try {
    return fn();
  } catch (e) {
    return {
      name,
      healthy: false,
      detail: `단계 실행 중 예외 — ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * bara_doctor 진단 본체. REST GET /doctor · MCP bara_doctor 가 그대로 호출한다.
 *
 * 의존 순서(앞 단계가 무너지면 뒤 단계 판정 자체가 무의미해지는 순서)로 8단계를
 * 돈다: DB open → embedder → vec 정합 → FTS 정합 → image_vec 정합 → cleanup →
 * backup → disk. firstBlockingCause 는 이 순서에서 처음 unhealthy 인 단계 하나만
 * 취한다.
 */
export function runDoctor(deps: MemoryApiDeps): DoctorReport {
  const { store } = deps;

  // ── 1) DB open/readable ────────────────────────────────────────────────
  const dbStage = runStage("db", () => {
    const row = store.getRawDb().query("SELECT 1 AS ok").get() as { ok: number } | null;
    if (!row || row.ok !== 1) {
      return { name: "db", healthy: false, detail: "SELECT 1 프로브가 예상 결과를 반환하지 않음" };
    }
    return { name: "db", healthy: true };
  });

  // ── 2) embedder — 로드 상태 + 설정 차원 vs factory 차원 정합 ────────────
  // 라이브 embed 호출은 비용이라 하지 않는다(계약 4) — 로드 여부 + 차원 일치만으로
  // "검색이 임베딩 계산을 할 수 있는 상태인가"를 충분히 판정할 수 있다.
  //
  // 정직 한계(리뷰 Minor) — 이 단계는 *설정 정합*만 본다. 차원이 맞아도 모델이
  // 내부적으로 깨져 embed() 호출이 항상 실패하는 경우(예: ONNX 런타임 손상)는 이
  // 단계를 통과한다 — 라이브 probe 를 안 하기로 한 계약 4 의 직접적 대가다. detail
  // 문구에 그 한계를 명시해 "healthy=true"가 "실동작 확인됨"으로 오독되지 않게 한다.
  const embedderStage = runStage("embedder", () => {
    const embedder = store.embedder;
    const configuredModel: EmbedderModel = deps.getSettings?.().db.embeddingModel ?? "bge-m3";
    const expectedDim = embeddingDimensionOf(configuredModel);
    if (embedder.dimension !== expectedDim) {
      return {
        name: "embedder",
        healthy: false,
        detail:
          `임베더 차원 불일치 — 설정 모델(${configuredModel})의 기대 차원 ${expectedDim}, ` +
          `실제 로드된 임베더 차원 ${embedder.dimension}`,
      };
    }
    return {
      name: "embedder",
      healthy: true,
      detail:
        `모델 ${configuredModel}, 차원 ${embedder.dimension} — 설정 정합 확인일 뿐 ` +
        `실동작 probe 아님(라이브 embed 호출 없음)`,
    };
  });

  // ── 3) vec 정합 — vec_nodes count vs knowledge_nodes(임베딩 보유분) count ──
  const vecStage = runStage("vecConsistency", () => {
    const db = store.getRawDb();
    const vecCount = (db.query("SELECT COUNT(*) AS n FROM vec_nodes").get() as { n: number }).n;
    // source_type='image_asset' 노드는 Phase 11a 설계상 embedding_text=NULL 로
    // 저장되고 vec_nodes(bge-m3 텍스트 벡터)에 절대 안 들어간다 — 이미지는 SigLIP
    // image_vec 별도 채널을 쓴다(image-asset.ts addImageAssetNode, node-repo-ingest-mixin.ts
    // 주석 근거). 이 예외를 빼지 않으면 이미지가 하나라도 있는 실 DB 는 vec_nodes 가
    // 항상 knowledge_nodes 보다 적어 vecConsistency 가 영구 unhealthy 로 오판된다
    // (리뷰 High 1 — 도구의 목적을 뒤집는 false positive였다).
    const nodeCount = (
      db
        .query("SELECT COUNT(*) AS n FROM knowledge_nodes WHERE source_type != 'image_asset'")
        .get() as { n: number }
    ).n;
    // image 쪽 대칭 확인 — image_vec 이 image_asset 노드 수와 맞는지도 COUNT 로만
    // 곁들인다(본 stage 의 healthy 판정에는 안 넣는다 — vecConsistency 는 텍스트
    // 벡터 채널 전용이라는 이름 그대로 좁게 유지하고, image_vec 어긋남은 detail 로만
    // 노출해 정보 손실 없이 판정 책임은 분리한다).
    const imageAssetCount = (
      db.query("SELECT COUNT(*) AS n FROM knowledge_nodes WHERE source_type = 'image_asset'").get() as {
        n: number;
      }
    ).n;
    const imageVecCount = (db.query("SELECT COUNT(*) AS n FROM image_vec").get() as { n: number }).n;
    const imageNote =
      imageAssetCount > 0
        ? ` (image_asset ${imageAssetCount}건 별도 — image_vec ${imageVecCount}건, ` +
          `임베딩 실패로 skip 된 이미지가 있으면 자연히 낮을 수 있음)`
        : "";
    if (vecCount !== nodeCount) {
      return {
        name: "vecConsistency",
        healthy: false,
        detail: `vec_nodes ${vecCount}건 vs knowledge_nodes(텍스트 임베딩 대상) ${nodeCount}건 — 불일치${imageNote}`,
      };
    }
    return {
      name: "vecConsistency",
      healthy: true,
      detail: `${vecCount}건 정합${imageNote}`,
    };
  });

  // ── 4) FTS 정합 — knowledge_nodes_fts_docsize count vs knowledge_nodes count ──
  const ftsStage = runStage("ftsConsistency", () => {
    const db = store.getRawDb();
    // contentless FTS5(content='knowledge_nodes')는 본 가상 테이블에 대한
    // `SELECT COUNT(*) FROM knowledge_nodes_fts` 가 실제 인덱스 상태를 반영하지
    // 않는다(개별 'delete' 명령으로 문서를 지워도 그대로 옛 건수를 돌려주는 실측
    // 확인 — FTS5 가상 테이블 특성). 대신 FTS5 가 매 문서 크기를 기록하는 shadow
    // table `_docsize` 를 직접 세면 실제 색인된 문서 수를 정확히 반영한다(메타데이터
    // 카운트 — 계약 4, 본문 스캔 아님).
    const ftsCount = (
      db.query("SELECT COUNT(*) AS n FROM knowledge_nodes_fts_docsize").get() as { n: number }
    ).n;
    const nodeCount = (
      db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get() as { n: number }
    ).n;
    if (ftsCount !== nodeCount) {
      return {
        name: "ftsConsistency",
        healthy: false,
        detail: `knowledge_nodes_fts ${ftsCount}건 vs knowledge_nodes ${nodeCount}건 — 불일치`,
      };
    }
    return { name: "ftsConsistency", healthy: true, detail: `${ftsCount}건 정합` };
  });

  // ── 5) imageVecConsistency — SigLIP 이미지 벡터 채널 전용 판정 ──────────
  // vecConsistency(3단계)는 텍스트 벡터 채널 전용이라 image_vec 어긋남을 detail
  // 로만 곁들인다(판정 책임 분리). 그 분리의 대가로 SigLIP 채널이 통째로 죽어도
  // (이미지 노드는 있는데 image_vec 0건) doctor 가 healthy 를 내는 구멍이 있었다
  // — 이 단계가 그 채널을 정면으로 판정한다.
  //
  // 순서 근거 — 텍스트 검색 코어(embedder→vec→FTS) 뒤, 운영 단계(cleanup·backup·
  // disk) 앞. firstBlockingCause 는 앞선 단계를 취하므로, 주 검색 경로(텍스트)
  // 결함이 이미지 전용 채널 결함보다 먼저 사용자에게 가야 하고, 데이터 정합 결함은
  // 운영 유지보수 결함보다 먼저 가야 한다.
  //
  // 판정 기준 — 부분 결측은 정식 경로다: addImageAssetNode(image-asset.ts)는
  // embedding=null 이면 노드만 만들고 warn 후 image_vec 을 skip 한다(모델 미로드
  // 등). 개별 skip 은 ingest 시점에 warn 으로 이미 드러난 산발 실패라 doctor 가
  // 결함으로 격상하지 않는다. 반면 커버리지가 절반 아래면 이미지 검색이 보유
  // 이미지의 다수를 못 찾는 상태 — 산발 실패의 우연한 누적이 아니라 모델이
  // 지속적으로 안 뜨는 체계적 원인을 가리키므로 결함으로 판정한다. 0.5 는 "검색이
  // 놓치는 쪽이 다수가 되는 경계"라는 다수결 기준 — 산발/체계 구분선으로 이보다
  // 덜 자의적인 값이 없어 채택(전멸 0건은 비율과 무관하게 별도 분기로 명시 실패).
  //
  // 정직 한계 — SigLIP 임베더의 현재 가용성(모델 로드 여부)은 여기서 확인하지
  // 않는다: deps 에 이미지 임베더 핸들이 없고, 확인하려면 ONNX 모델 로드가 필요해
  // 계약 4(라이브 probe 금지)와 어긋난다. 이 단계는 DB 에 남은 결과(커버리지)로만
  // 판정한다 — embedder 단계가 텍스트 모델에 대해 갖는 한계와 같은 성질.
  const IMAGE_VEC_MIN_COVERAGE_RATIO = 0.5;
  const imageVecStage = runStage("imageVecConsistency", () => {
    const db = store.getRawDb();
    const imageAssetCount = (
      db.query("SELECT COUNT(*) AS n FROM knowledge_nodes WHERE source_type = 'image_asset'").get() as {
        n: number;
      }
    ).n;
    const imageVecCount = (db.query("SELECT COUNT(*) AS n FROM image_vec").get() as { n: number }).n;
    if (imageVecCount > imageAssetCount) {
      // 정상 경로로는 불가능한 방향(insert 는 노드와 한 트랜잭션, delete 는
      // image_vec_delete 트리거 동기화) — 고아 벡터는 트리거·수동 조작 결함 신호.
      return {
        name: "imageVecConsistency",
        healthy: false,
        detail: `image_vec ${imageVecCount}건 > image_asset 노드 ${imageAssetCount}건 — 고아 벡터(image_vec_delete 트리거 동기화 결함 추정)`,
      };
    }
    if (imageAssetCount === 0) {
      return {
        name: "imageVecConsistency",
        healthy: true,
        detail: "image_asset 노드 없음 — 이미지 채널 점검 대상 아님(실제 빈 상태)",
      };
    }
    if (imageVecCount === 0) {
      return {
        name: "imageVecConsistency",
        healthy: false,
        detail: `image_asset ${imageAssetCount}건 전부 image_vec 없음 — SigLIP 이미지 임베딩 채널 전멸(이미지 검색 불능)`,
      };
    }
    const coverage = imageVecCount / imageAssetCount;
    if (coverage < IMAGE_VEC_MIN_COVERAGE_RATIO) {
      return {
        name: "imageVecConsistency",
        healthy: false,
        detail:
          `image_vec ${imageVecCount}/${imageAssetCount}건(커버리지 ${Math.round(coverage * 100)}%) — ` +
          `절반 미만, 산발 skip 이 아닌 체계적 임베딩 실패 추정`,
      };
    }
    const missing = imageAssetCount - imageVecCount;
    return {
      name: "imageVecConsistency",
      healthy: true,
      detail:
        `image_vec ${imageVecCount}/${imageAssetCount}건 정합` +
        (missing > 0 ? ` — 결측 ${missing}건은 ingest 시 warn 된 산발 skip 허용치 이내` : ""),
    };
  });

  // ── 6) cleanup — 일정 켜짐·꺼짐, 정체된 run, 연속 실패, 예정보다 오래 안 돎 ─────────
  // 판정 본체는 doctor-stages-health.ts(단계 G 설계 10.3). 시각은 여기서 한 번 잡아 세 단계가 같은 지금을 본다.
  const nowMs = Date.now();
  const notices: DoctorNotice[] = [];
  const cleanupStage = runStage("cleanup", () =>
    evaluateCleanupStage(store.getRawDb(), deps.cleanupSchedule(), nowMs, processStartedAtMs(nowMs), notices),
  );

  // ── 7) backup — 꺼짐은 정상 + 알림, 켜졌으면 검증 회차·주기·연속 실패·건강 기록 ──────
  const backupStage = runStage("backup", () => {
    const backup = deps.backup;
    if (!backup) {
      return { name: "backup", healthy: true, detail: "backup 미배선 — 점검 대상 아님(정직한 비활성)" };
    }
    return evaluateBackupStage(backup, nowMs, getBackupStatus().healthWriteError, notices);
  });

  // ── 8) disk — 데이터 폴더 쓰기 가능 + 데이터·백업 폴더의 실제 쓸 수 있는 여유 ────────
  const diskStage = runStage("disk", () => evaluateDiskStage(deps.backup));

  const stages: DoctorStageResult[] = [
    dbStage,
    embedderStage,
    vecStage,
    ftsStage,
    imageVecStage,
    cleanupStage,
    backupStage,
    diskStage,
  ];

  const firstFailure = stages.find((s) => !s.healthy);
  const firstBlockingCause: DoctorFirstBlockingCause | null = firstFailure
    ? {
        stage: firstFailure.name,
        problem: firstFailure.detail ?? `${firstFailure.name} 단계 비정상`,
        fix: fixMessageFor(firstFailure.name, firstFailure.detail),
      }
    : null;

  // counters 는 표시용 부가 정보라 이 단계 하나의 실패로 전체 응답이 죽으면 안 된다
  // (계약 3 과 같은 정신 — DB 자체가 unhealthy 인 경우 dbStage 가 이미 그 사실을
  // stages 에 담았으니, 여기서는 0 으로 정직하게 떨어뜨린다. silent fallback 이
  // 아니라 — stages[0].healthy=false 가 진짜 원인을 이미 밝혔고, 이 0 은 그 뒤에
  // 딸린 표시값일 뿐이다).
  let counters = { knowledgeNodes: 0, vecNodes: 0, ftsRows: 0 };
  try {
    const db = store.getRawDb();
    counters = {
      knowledgeNodes: (db.query("SELECT COUNT(*) AS n FROM knowledge_nodes").get() as { n: number }).n,
      vecNodes: (db.query("SELECT COUNT(*) AS n FROM vec_nodes").get() as { n: number }).n,
      ftsRows: (
        db.query("SELECT COUNT(*) AS n FROM knowledge_nodes_fts_docsize").get() as { n: number }
      ).n,
    };
  } catch {
    // dbStage 가 이미 unhealthy 로 원인을 기록했다 — 여기서는 표시값만 0 으로 둔다.
  }

  const rerankerFloor = deps.rerankerFloor
    ? { ...deps.rerankerFloor, label: describeRerankerFloor(deps.rerankerFloor) }
    : null;

  const warnings: string[] = [];
  let unreadableProtectUntil: number | null = null;
  try {
    unreadableProtectUntil = countUnreadableProtectUntil(store);
    if (unreadableProtectUntil > 0) {
      warnings.push(
        `읽을 수 없는 metadata.protectUntil ${unreadableProtectUntil}건 — 자동 정리가 보호로 두어 휴지통에 보내지 않는다. ` +
          `값을 "YYYY-MM-DD" 날짜로 고치거나 지우면 다시 정리 대상이 된다(자동 정리 로그 [auto-cleanup] 줄에 노드 id 와 값이 있다)`,
      );
    }
  } catch (e) {
    warnings.push(`보호 기한(metadata.protectUntil) 점검 실패 — ${e instanceof Error ? e.message : String(e)}`);
  }

  // 상태 건수는 세기만 한다. 한 건수의 조회 실패는 그 건수만 null 로 두고 원인을 경고로 남긴다.
  const { counts: stateCounts, failures } = collectStateCounts(store.getRawDb());
  for (const failure of failures) {
    warnings.push(`상태 건수(${failure.name}) 조회 실패 — ${failure.message}`);
  }
  const repairNotice = repairNeededNotice(stateCounts);
  if (repairNotice !== null) notices.push(repairNotice);
  try {
    const judgeOff = conflictJudgeOffNotice(deps);
    if (judgeOff !== null) notices.push(judgeOff);
  } catch (e) {
    warnings.push(`판정 AI 꺼짐 알림(${DOCTOR_NOTICE_CODES.CONFLICT_JUDGE_OFF}) 점검 실패 — ${e instanceof Error ? e.message : String(e)}`);
  }

  return { stages, firstBlockingCause, counters, rerankerFloor, unreadableProtectUntil, warnings, notices, stateCounts };
}

/**
 * 단계 이름 → 구체적 조치 문구(한글, 설정 키·명령 이름 지정 — 비밀값은 절대 담지
 * 않는다). 각 stage 함수가 이미 detail 로 원인을 말했으니, 여기서는 "무엇을 할지"만
 * 좁혀 말한다.
 */
export function fixMessageFor(stageName: string, detail: string | undefined): string {
  switch (stageName) {
    case "db":
      return "DB 파일 경로(BARA_DB_PATH 또는 data/bara.sqlite)와 프로세스 권한을 확인 — 서버 재시작 필요할 수 있음";
    case "embedder":
      return (
        "settings.db.embeddingModel 값과 실제 로드된 임베더가 같은 모델인지 확인 후 서버 재시작(빈 DB 재시작이 필요한 모델 전환일 수 있음). " +
        KEEP_OLD_MEMORY_ASSET_FOLDER_GUIDANCE
      );
    case "vecConsistency":
      return "일부 텍스트 노드가 임베딩 없이 저장됨(image_asset 은 정상적으로 제외됨) — 결측 노드 재저장 또는 재임베딩 절차 필요";
    case "ftsConsistency":
      return "FTS 색인이 본 테이블과 어긋남 — DB 재구성(REINDEX) 또는 서버 재시작 후 재확인 필요";
    case "imageVecConsistency":
      return detail?.includes("고아 벡터")
        ? "image_vec 에 대응 노드 없는 행이 남음 — image_vec_delete 트리거와 수동 DB 조작 이력 확인 필요"
        : "SigLIP 이미지 임베딩이 저장 시점에 계산되지 않음 — 서버 로그의 [image-asset]/[re-embed] warn 확인 후 POST /admin/re-embed-images 로 재임베딩 필요";
    case "disk":
      return detail?.includes(DOCTOR_PROBLEMS.DISK_NOT_WRITABLE)
        ? "데이터 폴더의 쓰기 권한(서버 실행 계정의 소유·권한)과 읽기 전용 마운트 여부를 확인 — 고친 뒤 서버 재시작 필요할 수 있음"
        : detail?.includes(DOCTOR_PROBLEMS.DISK_LOW)
          ? "데이터·백업 폴더의 여유 공간을 확보 — 오래된 백업 회차·휴지통·불필요한 파일을 정리하거나 디스크를 늘림"
          : "데이터·백업 폴더의 디스크 상태(statfs)를 확인 — 마운트와 권한 점검";
    case "cleanup":
      if (detail?.includes(DOCTOR_PROBLEMS.CLEANUP_STALLED)) {
        return "정체된 run을 POST /api/cleanup-runs/:id/cancel 로 취소하거나 서버 재시작으로 스케줄러를 복구";
      }
      if (detail?.includes(DOCTOR_PROBLEMS.CLEANUP_FAILED_STREAK)) {
        return "위 문구의 마지막 실패 원인(stopReason)을 확인하고 정리 AI 설정(llm.cleanup)을 고친 뒤 서버 재시작";
      }
      return "서버 로그의 [memory-api] cleanup deep-pass 줄로 스케줄러가 켜졌는지 확인하고, 꺼졌다면 서버 재시작 또는 llm.cleanup 설정 확인";
    case "backup":
      if (detail?.includes(DOCTOR_PROBLEMS.BACKUP_NO_VERIFIED)) {
        return "backup.dir 설정과 서버 로그를 확인 — 켠 직후라면 5분 뒤 보충 회차가 첫 검증 회차를 만든다. 계속 없으면 GET /backup/status 의 health 를 확인";
      }
      if (detail?.includes(DOCTOR_PROBLEMS.BACKUP_FAILING) || detail?.includes(DOCTOR_PROBLEMS.BACKUP_HEALTH_FILE)) {
        return "GET /backup/status 의 health(마지막 실패 단계·원인)와 서버 로그를 확인하고, 백업 폴더의 쓰기 권한·여유 공간을 점검";
      }
      return "백업이 하루 안에 성공하지 못함 — GET /backup/status 와 서버 로그를 확인하고 수동 GET /backup/download 로 상태 점검";
    default:
      return "server-internal/doctor.ts 의 해당 단계 로직 확인 필요";
  }
}
