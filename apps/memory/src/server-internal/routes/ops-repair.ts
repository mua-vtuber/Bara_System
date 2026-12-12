/**
 * server-internal/routes/ops-repair.ts — 운영 데이터 수리 도구 REST(2026-12-08 단계 I, 작업 I1). 관리 REST 묶음이며 대시보드·MCP 에는
 * 내지 않는다. 제한 토큰 허용 표(federation/token-scope.ts)에 없으므로 전체 권한 토큰만 부를 수 있다.
 *
 *   GET  /api/maintenance/ops-repair/overview     — 모든 항목의 대상 수, 파생물 다시 만들기(F1a) 미리보기 요약, doctor 의 두 수리 신호.
 *   GET  /api/maintenance/ops-repair/items/:item  — 항목 미리보기(대상 번호·지금 값 → 바꿀 값·건너뛴 것과 이유·fingerprint).
 *   POST /api/maintenance/ops-repair/items/:item  본문 { execute?, fingerprint?, ids?, choices? } — execute 가 true 가 아니면 미리보기(기본).
 *        execute: true 면 실행 전 백업 회차(pre-write-backup.ts) 뒤에만 쓴다. 흐름과 응답 코드는 memory/ops-repair/run.ts.
 *
 * 판정·적용은 memory/ops-repair/ 에 있고, 이 파일은 의존(저장소·임베딩·파생물 프로젝트 맞추기 부품·백업)을 모아 넘긴다.
 */

import type { Hono } from "hono";
import type { MemoryApiDeps } from "../types.ts";
import { err } from "../http-helpers.ts";
import { runPreWriteBackup } from "../pre-write-backup.ts";
import { alignDerivedProjectsToOrigin, countDerivedProjectMismatch, listDerivedProjectAlignment } from "../save-input-project.ts";
import { countOriginsWithoutInputKind } from "../doctor-stages-health.ts";
import { SettingsWiringMissingError } from "../settings-wiring.ts";
import { derivedRebuildPreviewOf } from "./derived-rebuild.ts";
import { DERIVED_REBUILD_MODES } from "../../memory/derived-rebuild/plan.ts";
import { isOpsRepairItemName, type OpsRepairContext } from "../../memory/ops-repair/items.ts";
import {
  countInvalidMetadata,
  executeOpsRepairItem,
  overviewOpsRepair,
  previewOpsRepairItem,
} from "../../memory/ops-repair/run.ts";

export const OPS_REPAIR_ROUTE_BASE = "/api/maintenance/ops-repair";

export function opsRepairContextOf(deps: MemoryApiDeps): OpsRepairContext {
  const { store } = deps;
  return {
    store,
    db: store.getRawDb(),
    embed: (text) => store.embedder.embed(text),
    listDerivedProjectAlignment,
    alignDerivedProjectsToOrigin,
  };
}

/** F1a 미리보기 요약(두 mode). 설정 배선이 없으면 그 이유를 싣는다. */
function derivedRebuildSummary(deps: MemoryApiDeps): Record<string, unknown> {
  try {
    return Object.fromEntries(DERIVED_REBUILD_MODES.map((mode) => [mode, derivedRebuildPreviewOf(deps, mode)]));
  } catch (e) {
    if (e instanceof SettingsWiringMissingError) return { unavailable: e.message };
    throw e;
  }
}

export function registerOpsRepairRoutes(app: Hono, deps: MemoryApiDeps): void {
  const ctx = opsRepairContextOf(deps);

  app.get(`${OPS_REPAIR_ROUTE_BASE}/overview`, async (c) => {
    const items = await overviewOpsRepair(ctx);
    const invalid = countInvalidMetadata(ctx);
    // 깨진 metadata 가 남으면 F1a·doctor 신호의 SQL 도 그 행에서 멈춘다 — 계산하지 않고 이유를 싣는다(0 으로 숨기지 않는다).
    const blocked = invalid > 0 ? items.find((item) => item.blocked !== null)?.blocked ?? null : null;
    return c.json({
      items,
      derivedRebuild: blocked === null ? derivedRebuildSummary(deps) : { blocked },
      doctor: blocked === null
        ? { originsWithoutInputKind: countOriginsWithoutInputKind(ctx.db), derivedProjectMismatch: countDerivedProjectMismatch(ctx.db) }
        : { blocked },
    });
  });

  app.get(`${OPS_REPAIR_ROUTE_BASE}/items/:item`, async (c) => {
    const name = c.req.param("item");
    if (!isOpsRepairItemName(name)) return err(c, 404, `수리 항목 ${name} 이(가) 없다`);
    return c.json(await previewOpsRepairItem(ctx, name));
  });

  app.post(`${OPS_REPAIR_ROUTE_BASE}/items/:item`, async (c) => {
    const name = c.req.param("item");
    if (!isOpsRepairItemName(name)) return err(c, 404, `수리 항목 ${name} 이(가) 없다`);
    const text = await c.req.text();
    let body: unknown = {};
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        return err(c, 400, "본문이 JSON 이 아니다 — { execute?, fingerprint?, ids?, choices? } 를 보낸다");
      }
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return err(c, 400, "본문은 { execute?, fingerprint?, ids?, choices? } 객체여야 한다");
    }
    const request = body as { execute?: unknown; fingerprint?: unknown; ids?: unknown; choices?: unknown };
    if (request.execute !== undefined && typeof request.execute !== "boolean") return err(c, 400, "execute 는 true 또는 false 여야 한다");
    if (request.execute !== true) return c.json(await previewOpsRepairItem(ctx, name));
    const outcome = await executeOpsRepairItem(ctx, name, request, () => runPreWriteBackup(deps.backup));
    return c.json(outcome.body, outcome.status);
  });
}
