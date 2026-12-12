/**
 * routes/cleanup-proposals-conflict-merge.ts — 충돌 정리·중복 합치기 제안의 승인·되돌리기 라우트 몸통
 * (2026-12-08 단계 F 설계 4.2·4.3). cleanup-proposals.ts 는 kind 분기 한 줄로 여기에 넘긴다.
 *
 * 승인 본문: conflict_resolve 는 { decision? }(사람이 AI 결정을 바꾸거나 철회를 고름), memory_merge 는 { swapSurvivor? }.
 * 본문이 없으면 제안 그대로 적용한다. 행위자는 토큰에 묶인 이름(resolveRestWriter pinToToken)이다. 전체 권한 토큰만
 * 이 경로에 닿는다(federation/token-scope 허용 표에 넣지 않음).
 * 응답: 성공 200, 본문·payload 오류 400(pending 유지), 그 사이 바뀜 409(needs_revision 으로 닫힘, 바뀐 번호 동봉).
 * 되돌리기: 성공 200(status undone), 적용 뒤 바뀜 409 { code: CLEANUP_UNDO_STALE, changedNodeIds }.
 */
import type { Context } from "hono";
import type { CleanupProposal, CleanupProposalsRepository } from "../../db/store-internal/cleanup-proposals-repository.ts";
import { approveConflictMergeProposal, undoConflictMergeProposal, type ConflictMergeOutcome } from "../cleanup-apply/conflict-merge-apply.ts";
import { err } from "../http-helpers.ts";
import type { MemoryApiDeps } from "../types.ts";
import { resolveRestWriter } from "./memories-shared.ts";

function reply(c: Context, outcome: ConflictMergeOutcome): Response {
  return outcome.ok ? c.json(outcome.body) : c.json(outcome.body, outcome.status);
}

async function readOptionalJson(c: Context): Promise<{ ok: true; body: unknown } | { ok: false }> {
  const text = await c.req.text();
  if (text.trim().length === 0) return { ok: true, body: undefined };
  try {
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export async function approveConflictMergeRoute(
  c: Context, deps: MemoryApiDeps, repo: CleanupProposalsRepository, proposal: CleanupProposal,
): Promise<Response> {
  const actor = resolveRestWriter(c, undefined, { pinToToken: true });
  if (actor instanceof Response) return actor;
  const parsed = await readOptionalJson(c);
  if (!parsed.ok) return err(c, 400, "승인 본문은 JSON 이어야 함");
  return reply(c, await approveConflictMergeProposal(deps, repo, proposal.id, parsed.body, actor.writer));
}

export async function undoConflictMergeRoute(
  c: Context, deps: MemoryApiDeps, repo: CleanupProposalsRepository, proposalId: string,
): Promise<Response> {
  const actor = resolveRestWriter(c, undefined, { pinToToken: true });
  if (actor instanceof Response) return actor;
  return reply(c, await undoConflictMergeProposal(deps, repo, proposalId, actor.writer));
}
