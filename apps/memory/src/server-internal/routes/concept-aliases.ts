/**
 * server-internal/routes/concept-aliases.ts — D2 별칭 후보 게이트 API 등록기
 * (Phase 6b T10 / spec 8.3 / 사용자 결정 1 = 대시보드 게이트, 디스코드 알람 아님).
 *
 * 두 라우트:
 *   1. GET  /api/concept-aliases?status=pending — 임계 이상(모델별
 *      EMBEDDING_ALIAS_THRESHOLDS) 별칭 후보 목록. 각 후보의
 *      두 개념 id 를 사람이 읽을 이름(getConcept)으로 보강해 (new ↔ candidate)
 *      cosine 과 함께 반환한다. 후보 0건이면 빈 목록(정직한 빈 게이트 — 가짜 후보
 *      0). GET 은 부수효과 0 — 절대 합류를 트리거하지 않는다(자동 합류 금지).
 *   2. POST /api/concept-aliases/:id/resolve — body { action: 'merged' | 'rejected' }.
 *      merged → store.resolveAliasSuggestion(id,'merged')(=mergeConceptAlias 호출)
 *      rejected → status 만 갱신. 사용자가 [합치기]/[거절] 을 직접 눌렀을 때만 가동.
 *   3. GET  /api/concept-aliases/merged — 합친 기록 목록(F2f, 되돌리기 후보).
 *   4. POST /api/concept-aliases/:id/undo — 합치기 되돌리기(F2f, memory/concept-alias-undo.ts).
 *      3·4 는 전체 권한 토큰만 쓴다(제한 토큰 허용 표에 넣지 않음).
 *
 * silent fallback 금지: 없는 id 는 store 가 구체 에러로 throw → 404(빈 응답으로
 * 가리지 않는다). 잘못된 action 은 구체 400. 합류는 이 한 통로뿐 — GET·목록은
 * 절대 데이터를 바꾸지 않는다.
 *
 * Phase 8 경계: 6b 게이트는 후보 목록 + 합치기/거절 결정만. 색·아이콘·그래프
 * 시각화·검색 결과 펼침은 Phase 8(W10/R9) 권위라 여기 없다.
 */

import { Hono } from "hono";
import type { MemoryApiDeps } from "../types.ts";
import { err } from "../http-helpers.ts";
import { resolveRestWriter } from "./memories-shared.ts";
import { AliasMergeAlreadyJournaledError } from "../../db/store-internal/concept-alias-merge-snapshot.ts";
import {
  ConceptAliasUndoError,
  listConceptAliasMerges,
  undoConceptAliasMerge,
} from "../../memory/concept-alias-undo.ts";

/** 게이트 결정 action — store.resolveAliasSuggestion 계약과 일치. */
const VALID_ACTIONS = ["merged", "rejected"] as const;
type ResolveAction = (typeof VALID_ACTIONS)[number];

function parseAction(raw: unknown): ResolveAction | undefined {
  return typeof raw === "string" && (VALID_ACTIONS as readonly string[]).includes(raw)
    ? (raw as ResolveAction)
    : undefined;
}

/** status 쿼리 — pending/merged/rejected 중 하나일 때만 필터, 그 외 전체. */
function parseStatus(raw: string | undefined): "pending" | "merged" | "rejected" | undefined {
  return raw === "pending" || raw === "merged" || raw === "rejected" ? raw : undefined;
}

export function registerConceptAliasRoutes(app: Hono, deps: MemoryApiDeps): void {
  const api = new Hono({ strict: false });

  // ── GET /concept-aliases — 후보 목록(두 개념 이름 + cosine) ────────────────
  api.get("/concept-aliases", async (c) => {
    const status = parseStatus(c.req.query("status"));
    const suggestions = await deps.store.listAliasSuggestions(status);

    // 두 개념 id 를 사람이 읽을 이름으로 보강 — getConcept 으로 조회. 흡수로 사라진
    // 개념(merged 후보의 new)은 null 일 수 있어 그 경우 빈 문자열로 노출(가짜 이름을
    // 만들지 않는다 — 정직). pending 후보는 두 개념 모두 살아 있다.
    const candidates = await Promise.all(
      suggestions.map(async (s) => {
        const [newConcept, candidateConcept] = await Promise.all([
          deps.store.getConcept(s.newConceptId),
          deps.store.getConcept(s.candidateConceptId),
        ]);
        return {
          suggestion_id: s.suggestionId,
          new_concept_id: s.newConceptId,
          new_concept_name: newConcept?.name ?? "",
          candidate_concept_id: s.candidateConceptId,
          candidate_concept_name: candidateConcept?.name ?? "",
          cosine: s.cosine,
          status: s.status,
          created_at: s.createdAt,
          resolved_at: s.resolvedAt,
        };
      }),
    );

    return c.json({ candidates });
  });

  // ── POST /concept-aliases/:id/resolve — 합치기/거절 ───────────────────────
  api.post("/concept-aliases/:id/resolve", async (c) => {
    const id = c.req.param("id");

    let body: { action?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return err(c, 400, "invalid JSON body");
    }

    const action = parseAction(body.action);
    if (action === undefined) {
      return err(
        c,
        400,
        `action must be one of ${VALID_ACTIONS.join("/")}`,
      );
    }

    // 없는 id 는 store 가 구체 에러로 throw — 404 로 노출(빈 응답으로 가리지 않는다).
    // merged 면 store 가 mergeConceptAlias 까지 실행한다(사용자 클릭 = 명시 합류).
    // 한 번 합치고 되돌린 제안을 다시 합치려 하면 저널 기록이 이미 있어 409.
    try {
      await deps.store.resolveAliasSuggestion(id, action);
    } catch (e) {
      if (e instanceof AliasMergeAlreadyJournaledError) return err(c, 409, e.message);
      return err(c, 404, (e as Error).message);
    }

    return c.json({ resolved: id, action });
  });

  // ── GET /concept-aliases/merged — 합친 기록(되돌리기 후보) ──────────────────
  // 저널의 alias_merge 가운데 되돌리지 않은 것(undoable=true)과, 이 기능 전에 합쳐 기록이 없는
  // 옛 제안(undoable=false). 전체 권한 토큰만(federation/token-scope.ts 허용 표에 없음).
  api.get("/concept-aliases/merged", (c) => {
    const merges = listConceptAliasMerges(deps.store).map((m) => ({
      suggestion_id: m.suggestionId,
      source_concept_name: m.sourceConceptName,
      target_concept_name: m.targetConceptName,
      cosine: m.cosine,
      merged_at: m.mergedAt,
      undoable: m.undoable,
    }));
    return c.json({ merges });
  });

  // ── POST /concept-aliases/:id/undo — 합치기 되돌리기 ────────────────────────
  // 합친 뒤 바뀐 것이 있으면 아무것도 바꾸지 않고 409 와 바뀐 개념 이름·엣지 수를 돌려준다.
  // 기록이 없으면 404, 이 기능 전에 합친 것·이미 되돌린 것은 409. 전체 권한 토큰만. MCP 에 없다.
  api.post("/concept-aliases/:id/undo", (c) => {
    const id = c.req.param("id");
    const actor = resolveRestWriter(c, undefined, { pinToToken: true });
    if (actor instanceof Response) return actor;
    try {
      const result = undoConceptAliasMerge(deps.store, id, actor.writer);
      return c.json({
        undone: result.suggestionId,
        source_concept_id: result.sourceConceptId,
        source_concept_name: result.sourceConceptName,
        target_concept_id: result.targetConceptId,
        target_concept_name: result.targetConceptName,
        reverted_edges: result.revertedEdges,
        reinserted_rows: result.reinsertedRows,
      });
    } catch (e) {
      if (!(e instanceof ConceptAliasUndoError)) throw e;
      return c.json(
        {
          error: e.message,
          code: e.code,
          changed_concept_names: e.changedConceptNames,
          changed_edge_count: e.changedEdgeCount,
        },
        e.code === "NOT_FOUND" ? 404 : 409,
      );
    }
  });

  app.route("/api", api);
}
