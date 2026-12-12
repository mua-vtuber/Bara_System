/**
 * memory/backfill-attempts/targets.ts — 기록 줄의 대상이 아직 백필 후보 구조인지, 그렇다면 지금 지문은 무엇인지
 * (2026-10-14 backfill-retry-ledger spec 4.5 1·2단계). BackfillCycleGuard.reconcile 에 넘기는 판정 함수.
 * null = 더 이상 후보가 아니다(이미 추출·캡션됨, 철회·만료 등으로 기본 조회에서 빠짐) — 그 줄을 지운다.
 */
import type { SqliteMemoryStore } from "../../db/store.ts";
import type { BackfillEligibility } from "../backfill-extraction.ts";
import type { ExtractionAttemptIdentity } from "../extractor-internal/contract.ts";
import { conflictScanFingerprint, conflictScanTargetKind, isConflictScanSettled } from "../conflict-scan-targets.ts";
import { aiAuthoredNodeIds } from "../conflict-sentence-vectors.ts";
import { isCurrentMemory } from "../shared-memory-contract.ts";
import { getMemoryVisibilitySnapshot } from "../shared-memory-read.ts";
import { captionFingerprint, extractionFingerprint, type CaptionIdentity } from "./fingerprint.ts";
import type { BackfillAttemptRow } from "./ledger.ts";

/**
 * 추출 줄 — 후보 판정은 백필의 잠금 안 재확인과 같은 기준(현재 기억·기본 조회·isBackfillCandidateEligible).
 * eligibility 는 같은 주기에서 후보를 뽑을 때 쓰는 값과 같다(settings.extractor.aiRecords.decompose 에서 나온다).
 */
export async function inspectExtractionAttempt(
  store: SqliteMemoryStore,
  identity: ExtractionAttemptIdentity,
  row: BackfillAttemptRow,
  eligibility: BackfillEligibility,
): Promise<string | null> {
  const node = await store.getNode(row.nodeId);
  if (node === null || !isCurrentMemory(node.metadata)) return null;
  if (!getMemoryVisibilitySnapshot(store).isAllowed(node.id)) return null;
  if (!store.nodeRepo.isBackfillCandidateEligible(node.id, { excludeAiAuthored: eligibility.excludeAiAuthored })) return null;
  return extractionFingerprint(identity, node.content);
}

/**
 * 저장 뒤 충돌 검사 줄(2026-12-08 단계 C 16.7.6·16.9.8) — 원본이 아직 대상(conflictScanTargetVerdict)이고 표지가 끝나지
 * 않았으면 지금 지문(conflictScanFingerprint, claimHash|simLow|judgeModel). 사라졌거나 대상이 아니게 됐거나 표지가 끝났으면
 * null(줄을 지운다).
 */
export async function inspectConflictScanAttempt(
  store: SqliteMemoryStore,
  row: BackfillAttemptRow,
  opts: { aiRecordsDecompose: boolean; aiRecordsJudging: boolean; judge: { simLow: number; judgeModel: string } },
): Promise<string | null> {
  const node = await store.getNode(row.nodeId);
  if (node === null) return null;
  const kind = conflictScanTargetKind(node, {
    aiAuthored: aiAuthoredNodeIds(store.db, [node.id]).has(node.id),
    aiRecordsDecompose: opts.aiRecordsDecompose,
    visible: getMemoryVisibilitySnapshot(store).isAllowed(node.id),
  });
  if (kind === null || isConflictScanSettled(node, { aiRecordsJudging: opts.aiRecordsJudging })) return null;
  return conflictScanFingerprint(node, opts.judge);
}

/** 캡션 줄 — 부모 이미지가 기본 조회에 보이고 자동 캡션을 아직 기다리면(has_caption_auto=0) 지금 지문. */
export async function inspectCaptionAttempt(
  store: SqliteMemoryStore,
  identity: CaptionIdentity,
  row: BackfillAttemptRow,
): Promise<string | null> {
  const parent = await store.getNode(row.nodeId);
  if (parent === null || !getMemoryVisibilitySnapshot(store).isAllowed(parent.id)) return null;
  if (!store.nodeRepo.isImageAwaitingAutoCaption(row.targetKey)) return null;
  return captionFingerprint({ ...identity, assetSha256: row.targetKey });
}
