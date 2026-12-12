/**
 * cleanup-apply/conflict-merge-apply.ts — 충돌 정리(conflict_resolve)·중복 합치기(memory_merge) 제안의 승인·되돌리기 몸통
 * (2026-12-08 단계 F 설계 4.2·4.3, 판정 R59·R60·R71·R80·R97).
 *
 * 두 종류는 대시보드(전체 권한 토큰 REST)의 승인 라우트로만 적용된다 — 서버 회차·외부 제출·MCP 는 제안만 넣는다(R61 가).
 * 승인 적용표(설계 4.2):
 *   not_conflict / keep_both  → dismissConflictRecorded(keep_both 는 reason 앞에 "keep_both:") — 어느 쪽도 대체·철회 안 함
 *   left_newer / right_newer  → supersedeSharedMemoryRecorded — 오래된 쪽이 대체됨
 *   retract_left / retract_right → retractSharedMemoryRecorded — 승인 본문으로 사람만 고른다
 *   memory_merge              → supersedeSharedMemoryRecorded({ nodeId: mergedId, replacementId: survivorId }), swapSurvivor 면 반대
 * requestId = "cleanup:<proposalId>", expectedRevision = fingerprintGuard. 적용 전 다시 보는 것: 두 기억이 있고 지금
 * 기억인가(충돌 정리는 열린 충돌 당사자), revision 이 제안 때와 같은가, 같은 프로젝트(isSameProjectSync)인가, 충돌 정리는
 * 열린 contradicts 엣지가 아직 있는가(충돌 화면에서 먼저 풀렸으면 닫는다 — R97 4), 중복 합치기는 두 계보 사이 열린 충돌·
 * 판정 대기가 없는가(R80). 걸리면 아무것도 바꾸지 않고 needs_revision + 409.
 *
 * 성공하면 저널 item_key='apply', status='applied', detail = { fn, targetNodeId, changeSet }, 제안 상태 applied — 이 둘은
 * 대체·철회·충돌 아님과 같은 트랜잭션 안에서 쓴다(변경 함수의 onCommitting, 판정 R111 Jx2-1). 그래서 변경만 커밋되고
 * 기록이 빠진 채 멈추는 일이 없다(그 상태는 영구 500·되돌리기 불가였다).
 * 되돌리기는 그 기록으로 reverseSharedMemoryChanges 를 부르고, 같은 트랜잭션에서 저널 item_key='undo'·제안 상태 undone.
 * 전체가 기억 쓰기 잠금 하나 안이라 같은 승인을 두 번 눌러도 한 번만 적용된다.
 */
import type { CleanupProposal, CleanupProposalsRepository } from "../../db/store-internal/cleanup-proposals-repository.ts";
import { EVENT_TYPES } from "../../memory/events/event-contract.ts";
import { conflictMergeBlockSync } from "../../memory/conflict-band.ts";
import { ConflictDismissError, dismissConflictRecorded } from "../../memory/conflict-dismiss.ts";
import { isOpenConflictParty } from "../../memory/open-conflicts.ts";
import { isSameProjectSync } from "../../memory/same-project.ts";
import { isCurrentMemory, readSharedMemory } from "../../memory/shared-memory-contract.ts";
import type { SharedMemoryChangeCommitHook, SharedMemoryChangeSet } from "../../memory/shared-memory-change-set.ts";
import { withMemoryMutationLock } from "../../memory/shared-memory-mutation-lock.ts";
import {
  SharedMemoryMutationError, retractSharedMemoryRecorded, supersedeSharedMemoryRecorded,
} from "../../memory/shared-memory-mutations.ts";
import {
  parseChangeSet, reverseSharedMemoryChanges, serializeChangeSet, SharedMemoryReversalStaleError,
} from "../../memory/shared-memory-reversal.ts";
import {
  CONFLICT_MERGE_KINDS, CONFLICT_RESOLVE_KIND, parseConflictMergeApproveBody, validateConflictResolvePayload,
  validateMemoryMergePayload, type ConflictDecision, type ConflictResolvePayload, type MemoryMergePayload,
} from "../cleanup-external/conflict-merge-payload.ts";
import type { MemoryApiDeps } from "../types.ts";

/** 저널 item_key — 적용 기록과 되돌리기 기록. */
export const CONFLICT_MERGE_APPLY_JOURNAL_KEY = "apply";
export const CONFLICT_MERGE_UNDO_JOURNAL_KEY = "undo";

export type ConflictMergeOutcome =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: 400 | 404 | 409; body: Record<string, unknown> };

/** 재생인데 적용 기록(저널)이 없다 — 앞선 승인이 기억은 바꿨지만 기록을 남기기 전에 멈춘 경우. 조용히 성공하지 않는다. */
export class ConflictMergeJournalMissingError extends Error {
  constructor(proposalId: string, what: string) {
    super(`정리 제안 ${proposalId}: ${what} — 저널(cleanup_proposal_item_journal item_key='apply') 기록이 없습니다`);
    this.name = "ConflictMergeJournalMissingError";
  }
}

interface ApplyPlan {
  fn: "dismissConflictRecorded" | "supersedeSharedMemoryRecorded" | "retractSharedMemoryRecorded";
  targetNodeId: number;
  /** onCommitting 은 변경과 같은 트랜잭션 안에서 불린다(저널·상태 쓰기). 재생이면 불리지 않고 null 이 돌아온다. */
  run: (onCommitting: SharedMemoryChangeCommitHook) => Promise<SharedMemoryChangeSet | null>;
}

interface NodeRow { id: number; project_id: string | null; metadata_json: string }

const fail = (status: 400 | 404 | 409, error: string, extra: Record<string, unknown> = {}): ConflictMergeOutcome =>
  ({ ok: false, status, body: { error, ...extra } });

function readNodes(deps: MemoryApiDeps, ids: number[]): Map<number, NodeRow> {
  const select = deps.store.getRawDb().query("SELECT id, project_id, metadata_json FROM knowledge_nodes WHERE id = ?");
  const rows = new Map<number, NodeRow>();
  for (const id of ids) {
    const row = select.get(id) as NodeRow | null;
    if (row !== null) rows.set(id, row);
  }
  return rows;
}

function aiRecordsDecompose(deps: MemoryApiDeps): boolean {
  if (!deps.getSettings) throw new Error("conflict-merge-apply: getSettings 가 배선되지 않아 extractor.aiRecords.decompose 를 읽을 수 없습니다");
  return deps.getSettings().extractor.aiRecords.decompose === true;
}

function hasOpenPairEdge(deps: MemoryApiDeps, a: number, b: number): boolean {
  return deps.store.getRawDb().query(`SELECT 1 FROM knowledge_edges WHERE relation = 'contradicts'
    AND ((source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?)) LIMIT 1`).get(a, b, b, a) !== null;
}

/** 적용 전 재확인 — 통과하면 null, 걸리면 needs_revision 으로 닫을 사유와 번호. */
function precheck(
  deps: MemoryApiDeps, proposal: CleanupProposal, guard: Array<{ id: number; revision: number }>,
): { message: string; nodeIds: number[] } | null {
  const ids = guard.map((g) => g.id);
  const rows = readNodes(deps, ids);
  const missing = ids.filter((id) => !rows.has(id));
  if (missing.length > 0) return { message: `기억이 없습니다: ${missing.map((id) => `#${id}`).join(", ")}`, nodeIds: missing };
  const at = Date.now();
  const notCurrent = ids.filter((id) => {
    const json = rows.get(id)!.metadata_json;
    return proposal.kind === CONFLICT_RESOLVE_KIND
      ? !isOpenConflictParty(json, at)
      : !isCurrentMemory(JSON.parse(json) as Record<string, unknown>, at);
  });
  if (notCurrent.length > 0) {
    return { message: `지금 기억이 아닙니다(대체·철회·기간 밖): ${notCurrent.map((id) => `#${id}`).join(", ")}`, nodeIds: notCurrent };
  }
  const changed = guard.filter((g) => readSharedMemory(JSON.parse(rows.get(g.id)!.metadata_json) as Record<string, unknown>).revision !== g.revision)
    .map((g) => g.id);
  if (changed.length > 0) return { message: `제안 뒤 바뀐 기억이 있습니다: ${changed.map((id) => `#${id}`).join(", ")}`, nodeIds: changed };
  const [a, b] = ids as [number, number];
  if (!isSameProjectSync(deps.store, rows.get(a)!.project_id, rows.get(b)!.project_id)) {
    return { message: `두 기억(#${a}, #${b})이 같은 프로젝트가 아닙니다`, nodeIds: [a, b] };
  }
  if (proposal.kind === CONFLICT_RESOLVE_KIND) {
    if (!hasOpenPairEdge(deps, a, b)) return { message: `두 기억(#${a}, #${b}) 사이 충돌 표시가 이미 풀렸습니다`, nodeIds: [a, b] };
    return null;
  }
  const block = conflictMergeBlockSync(deps.store.getRawDb(), a, b, { aiRecordsDecompose: aiRecordsDecompose(deps) });
  if (block.blocked) {
    return { message: `충돌 판정이 있거나 대기 중이라 합치지 않습니다: ${block.nodeIds.map((id) => `#${id}`).join(", ")}`, nodeIds: block.nodeIds };
  }
  return null;
}

function conflictPlan(deps: MemoryApiDeps, proposal: CleanupProposal, p: ConflictResolvePayload, decision: ConflictDecision, actor: string): ApplyPlan {
  const store = deps.store;
  const requestId = `cleanup:${proposal.id}`;
  const g = p.fingerprintGuard;
  switch (decision) {
    case "not_conflict":
    case "keep_both":
      return {
        fn: "dismissConflictRecorded", targetNodeId: p.leftId,
        run: async (onCommitting) => (await dismissConflictRecorded(store, {
          aId: p.leftId, bId: p.rightId, actor, reason: decision === "keep_both" ? `keep_both:${p.reason}` : p.reason,
        }, { onCommitting })).changes,
      };
    case "left_newer":
    case "right_newer": {
      const [oldId, oldRevision, newId] = decision === "left_newer" ? [p.rightId, g.rightRevision, p.leftId] : [p.leftId, g.leftRevision, p.rightId];
      return {
        fn: "supersedeSharedMemoryRecorded", targetNodeId: oldId,
        run: async (onCommitting) => (await supersedeSharedMemoryRecorded(store, {
          nodeId: oldId, replacementId: newId, expectedRevision: oldRevision, requestId, actor, reason: p.reason,
        }, { onCommitting })).changes,
      };
    }
    case "retract_left":
    case "retract_right": {
      const [id, revision] = decision === "retract_left" ? [p.leftId, g.leftRevision] : [p.rightId, g.rightRevision];
      return {
        fn: "retractSharedMemoryRecorded", targetNodeId: id,
        run: async (onCommitting) => (await retractSharedMemoryRecorded(store, {
          nodeId: id, expectedRevision: revision, requestId, actor, reason: p.reason,
        }, { onCommitting })).changes,
      };
    }
  }
}

function mergePlan(deps: MemoryApiDeps, proposal: CleanupProposal, p: MemoryMergePayload, swap: boolean, actor: string): ApplyPlan {
  const [survivor, merged, mergedRevision] = swap
    ? [p.mergedId, p.survivorId, p.fingerprintGuard.survivorRevision]
    : [p.survivorId, p.mergedId, p.fingerprintGuard.mergedRevision];
  return {
    fn: "supersedeSharedMemoryRecorded", targetNodeId: merged,
    run: async (onCommitting) => (await supersedeSharedMemoryRecorded(deps.store, {
      nodeId: merged, replacementId: survivor, expectedRevision: mergedRevision, requestId: `cleanup:${proposal.id}`, actor, reason: p.reason,
    }, { onCommitting })).changes,
  };
}

function needsRevision(repo: CleanupProposalsRepository, id: string, message: string, nodeIds: number[]): ConflictMergeOutcome {
  repo.updateStatus(id, "needs_revision");
  return fail(409, message, { status: "needs_revision", changedNodeIds: nodeIds });
}

function applyJournal(repo: CleanupProposalsRepository, id: string): { fn: string; targetNodeId: number; changeSet: SharedMemoryChangeSet } | null {
  const entry = repo.listJournal(id).find((j) => j.itemKey === CONFLICT_MERGE_APPLY_JOURNAL_KEY && j.status === "applied");
  if (entry === undefined) return null;
  if (entry.detail === null) throw new ConflictMergeJournalMissingError(id, "적용 기록의 detail 이 비었습니다");
  const detail = JSON.parse(entry.detail) as { fn?: unknown; targetNodeId?: unknown; changeSet?: unknown };
  if (typeof detail.fn !== "string" || typeof detail.targetNodeId !== "number") {
    throw new ConflictMergeJournalMissingError(id, "적용 기록에 fn·targetNodeId 가 없습니다");
  }
  return { fn: detail.fn, targetNodeId: detail.targetNodeId, changeSet: parseChangeSet(detail.changeSet) };
}

export async function approveConflictMergeProposal(
  deps: MemoryApiDeps, repo: CleanupProposalsRepository, proposalId: string, rawBody: unknown, actor: string,
): Promise<ConflictMergeOutcome> {
  return withMemoryMutationLock(deps.store, async () => {
    const proposal = repo.findById(proposalId);
    if (!proposal) return fail(404, "proposal 없음 — id 확인");
    if (proposal.status !== "pending") return fail(400, `이미 처리된 proposal — status: ${proposal.status}`);
    const check = proposal.kind === CONFLICT_RESOLVE_KIND
      ? validateConflictResolvePayload(proposal.payload) : validateMemoryMergePayload(proposal.payload);
    if (!check.ok) return fail(400, check.message);
    const body = parseConflictMergeApproveBody(proposal.kind, rawBody);
    if (!body.ok) return fail(400, body.message);

    // 앞선 승인이 기록까지 남기고 상태만 못 바꾼 채 멈췄으면 그 기록을 그대로 쓴다(두 번 적용하지 않는다).
    const previous = applyJournal(repo, proposal.id);
    if (previous !== null) {
      repo.updateStatus(proposal.id, "applied");
      return { ok: true, body: { approved: proposal.id, status: "applied", fn: previous.fn, replayed: true } };
    }

    let plan: ApplyPlan;
    let guard: Array<{ id: number; revision: number }>;
    if (proposal.kind === CONFLICT_RESOLVE_KIND) {
      const p = proposal.payload as unknown as ConflictResolvePayload;
      plan = conflictPlan(deps, proposal, p, body.decision ?? p.decision, actor);
      guard = [{ id: p.leftId, revision: p.fingerprintGuard.leftRevision }, { id: p.rightId, revision: p.fingerprintGuard.rightRevision }];
    } else {
      const p = proposal.payload as unknown as MemoryMergePayload;
      plan = mergePlan(deps, proposal, p, body.swapSurvivor === true, actor);
      guard = [{ id: p.survivorId, revision: p.fingerprintGuard.survivorRevision }, { id: p.mergedId, revision: p.fingerprintGuard.mergedRevision }];
    }

    // 같은 requestId 의 변경이 이미 있으면(변경과 기록을 따로 커밋하던 옛 판이 기록 전에 멈춘 경우) 재확인 없이 재생으로 보내 이름 붙은 오류로 드러낸다.
    const mutated = deps.store.getRawDb().query("SELECT 1 FROM memory_mutations WHERE request_id = ?").get(`cleanup:${proposal.id}`) !== null;
    if (!mutated) {
      const blocked = precheck(deps, proposal, guard);
      if (blocked !== null) return needsRevision(repo, proposal.id, blocked.message, blocked.nodeIds);
    }

    // 저널 줄과 제안 상태는 변경과 같은 트랜잭션에서 쓴다 — 여기서 던지면 기억 변경도 함께 되돌아간다.
    const recordApplied: SharedMemoryChangeCommitHook = (_db, changeSet) => {
      repo.recordJournalEntry(proposal.id, CONFLICT_MERGE_APPLY_JOURNAL_KEY, "applied", JSON.stringify({
        fn: plan.fn, targetNodeId: plan.targetNodeId, changeSet: JSON.parse(serializeChangeSet(changeSet)) as unknown,
      }));
      repo.updateStatus(proposal.id, "applied");
    };
    let changes: SharedMemoryChangeSet | null;
    try {
      changes = await plan.run(recordApplied);
    } catch (e) {
      if (e instanceof SharedMemoryMutationError) {
        if (e.code === "CONFLICT") return needsRevision(repo, proposal.id, `적용 실패: ${e.message}`, e.nodeId === undefined ? [] : [e.nodeId]);
        return fail(400, `적용 실패: ${e.message}`);
      }
      if (e instanceof ConflictDismissError) {
        if (e.code === "CONFLICT_NOT_FOUND") return needsRevision(repo, proposal.id, `적용 실패: ${e.message}`, guard.map((g) => g.id));
        return fail(400, `적용 실패: ${e.message}`);
      }
      throw e;
    }
    if (changes === null) throw new ConflictMergeJournalMissingError(proposal.id, "변경은 이미 적용됐는데(재생)");
    deps.eventBus?.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "memory-edited", nodeId: plan.targetNodeId });
    return {
      ok: true,
      body: { approved: proposal.id, status: "applied", fn: plan.fn, changedNodeIds: changes.nodes.map((n) => n.id) },
    };
  });
}

export async function undoConflictMergeProposal(
  deps: MemoryApiDeps, repo: CleanupProposalsRepository, proposalId: string, actor: string,
): Promise<ConflictMergeOutcome> {
  return withMemoryMutationLock(deps.store, async () => {
    const proposal = repo.findById(proposalId);
    if (!proposal) return fail(404, "proposal 없음 — id 확인");
    if (!CONFLICT_MERGE_KINDS.has(proposal.kind)) return fail(400, `되돌리기는 충돌 정리·중복 합치기 제안만 됩니다 — kind: ${proposal.kind}`);
    if (proposal.status === "undone") return fail(400, "이미 되돌린 제안입니다");
    if (proposal.status !== "applied") return fail(400, `적용된 제안만 되돌립니다 — status: ${proposal.status}`);
    const applied = applyJournal(repo, proposal.id);
    if (applied === null) throw new ConflictMergeJournalMissingError(proposal.id, "적용 완료 상태인데");
    try {
      const result = await reverseSharedMemoryChanges(deps.store, {
        changeSet: applied.changeSet, actor, reason: `정리 제안 ${proposal.id} 되돌리기`,
        requestId: `cleanup-undo:${proposal.id}`, nodeId: applied.targetNodeId,
        onReversed: (_db, reversed) => {
          repo.recordJournalEntry(proposal.id, CONFLICT_MERGE_UNDO_JOURNAL_KEY, "applied", JSON.stringify(reversed));
          repo.updateStatus(proposal.id, "undone");
        },
      });
      deps.eventBus?.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "memory-edited", nodeId: applied.targetNodeId });
      return { ok: true, body: { undone: proposal.id, status: "undone", revertedNodeIds: result.revertedNodeIds, replayed: result.replayed } };
    } catch (e) {
      if (!(e instanceof SharedMemoryReversalStaleError)) throw e;
      return fail(409, e.message, { code: e.code, changedNodeIds: e.changedNodeIds, staleRows: e.staleRows });
    }
  });
}
