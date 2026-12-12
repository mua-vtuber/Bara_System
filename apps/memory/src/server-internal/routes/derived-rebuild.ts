/**
 * server-internal/routes/derived-rebuild.ts — 파생물 다시 만들기 관리 도구 REST(2026-12-08 단계 F 설계 3.6, 작업 F1a).
 *
 *   GET  /api/maintenance/derived-rebuild/preview?mode=all|ai_clear_only — 쓰지 않는 미리보기(대상 단위 수·옛 파생물 수 등).
 *   POST /api/maintenance/derived-rebuild/runs  본문 { mode, maxUnits? } — 실행 전 백업 회차(pre-write-backup.ts, R106-6)를 돌린 뒤
 *        백그라운드 작업 시작, 202 { jobId, backupRound }. 백업이 없거나 꺼졌으면 503, 다른 회차가 돌면 409, 실패하면 500.
 *        이미 도는 작업이 있으면 409. mode=all 인데 추출 모델이 없거나, 정규식 추출이 켜져 있는데 추출기가 없으면 503.
 *   GET  /api/maintenance/derived-rebuild/runs/:jobId — 작업 상태(processed·rebuilt·clearedOnly·rechunked·failures 등).
 *
 * 작업 상태는 서버 메모리에 하나만 둔다(한 번에 한 작업). 단위 실행은 memory/derived-rebuild/run.ts 가 맡고, 이 파일은
 * 설정·의존성을 모아 넘기고 정규식 조각 만들기를 저장 통로와 같은 함수(save-input-regex.ts)로 묶어 준다.
 */

import type { Hono } from "hono";
import type { MemoryApiDeps } from "../types.ts";
import { err } from "../http-helpers.ts";
import { runPreWriteBackup } from "../pre-write-backup.ts";
import { AI_RECORDS_DECOMPOSE_SETTING, requireLiveSettings, SettingsWiringMissingError } from "../settings-wiring.ts";
import { regexFragmentCandidates, regexFragmentNodeArgs, regexFragmentProvenance } from "../save-input-regex.ts";
import { readInputKind } from "../../memory/input-kind.ts";
import type { RegexL0Extractor } from "../../memory/regex-l0/extractor.ts";
import { outsideMemoryMutationContext } from "../../memory/shared-memory-mutation-lock.ts";
import type { MemorySettings } from "../../settings/memory-settings-types.ts";
import {
  DERIVED_REBUILD_MODES,
  derivedRebuildPreview,
  planDerivedRebuild,
  type DerivedRebuildConfig,
  type DerivedRebuildMode,
  type DerivedRebuildPreview,
  type DerivedRebuildReadiness,
} from "../../memory/derived-rebuild/plan.ts";
import {
  DerivedRebuildExtractorUnavailableError,
  newDerivedRebuildJobStatus,
  runDerivedRebuildJob,
  type DerivedRebuildDeps,
  type DerivedRebuildJobStatus,
  type RegexFragmentBuilder,
} from "../../memory/derived-rebuild/run.ts";

export const DERIVED_REBUILD_ROUTE_BASE = "/api/maintenance/derived-rebuild";

/** 추출 모델 설정 키 — 없을 때 503 메시지에 이름만 싣는다. */
const EXTRACTOR_SETTING_KEY = "llm.extractor";
/** 정규식 추출 설정 키 — 켜져 있는데 추출기가 없을 때 이름만 싣는다. */
const REGEX_ENABLED_SETTING_KEY = "extractor.regex.enabled";

function parseMode(raw: unknown): DerivedRebuildMode | null {
  return typeof raw === "string" && (DERIVED_REBUILD_MODES as readonly string[]).includes(raw)
    ? (raw as DerivedRebuildMode) : null;
}

function configOf(settings: MemorySettings, deps: MemoryApiDeps): DerivedRebuildConfig {
  return {
    aiRecordsDecompose: settings.extractor.aiRecords.decompose === true,
    extractorModelId: deps.extractor?.llmName ?? null,
    chunking: { tokenCap: settings.chunking.tokenCap, minChunkTokens: settings.chunking.minChunkTokens },
  };
}

/** 새 파생물을 만들 준비가 되었나 — 안 됐으면 빠진 설정 키. 지우기만 하는 mode 는 추출기가 없어도 된다. */
function readinessOf(settings: MemorySettings, deps: MemoryApiDeps, mode: DerivedRebuildMode): DerivedRebuildReadiness {
  if (mode === "ai_clear_only") return { extractorReady: true, extractorMissingKey: null };
  if (deps.extractor === undefined) return { extractorReady: false, extractorMissingKey: EXTRACTOR_SETTING_KEY };
  if (settings.extractor.regex.enabled && deps.regexL0 === undefined) {
    return { extractorReady: false, extractorMissingKey: REGEX_ENABLED_SETTING_KEY };
  }
  return { extractorReady: true, extractorMissingKey: null };
}

/** 정규식 조각 만들기 — 저장 통로(linkRegexAtomics)와 같은 후보·인자·출처 함수. */
export function derivedRebuildRegexFragments(regexL0: RegexL0Extractor): RegexFragmentBuilder {
  return (origin) => {
    const provenance = regexFragmentProvenance(origin.id);
    return regexFragmentNodeArgs(
      regexFragmentCandidates(origin.content, regexL0), readInputKind(origin.metadata) ?? undefined, origin.projectId,
    ).map((args) => ({ args, provenance }));
  };
}

/** 설정에서 정규식 추출이 꺼져 있으면 null(저장 통로도 조각을 만들지 않는다). 켜져 있는데 추출기가 없으면 던진다. */
function regexBuilderOf(settings: MemorySettings, deps: MemoryApiDeps): RegexFragmentBuilder | null {
  if (!settings.extractor.regex.enabled) return null;
  if (deps.regexL0 === undefined) throw new DerivedRebuildExtractorUnavailableError(REGEX_ENABLED_SETTING_KEY);
  return derivedRebuildRegexFragments(deps.regexL0);
}

function readSettings(deps: MemoryApiDeps): MemorySettings {
  return requireLiveSettings(deps.getSettings, AI_RECORDS_DECOMPOSE_SETTING);
}

/** 미리보기(쓰지 않음) — GET preview 와 운영 데이터 수리 overview(routes/ops-repair.ts)가 쓴다. 설정 배선이 없으면 던진다. */
export function derivedRebuildPreviewOf(deps: MemoryApiDeps, mode: DerivedRebuildMode): DerivedRebuildPreview {
  const settings = readSettings(deps);
  const plan = planDerivedRebuild(deps.store.getRawDb(), mode, configOf(settings, deps));
  return derivedRebuildPreview(plan, readinessOf(settings, deps, mode));
}

export function registerDerivedRebuildRoutes(app: Hono, deps: MemoryApiDeps): void {
  const { store } = deps;
  let current: DerivedRebuildJobStatus | null = null;
  let jobSeq = 0;

  app.get(`${DERIVED_REBUILD_ROUTE_BASE}/preview`, (c) => {
    const mode = parseMode(c.req.query("mode") ?? "all");
    if (mode === null) return err(c, 400, `mode 는 ${DERIVED_REBUILD_MODES.join(" | ")} 중 하나여야 한다`);
    try {
      return c.json(derivedRebuildPreviewOf(deps, mode));
    } catch (e) {
      if (e instanceof SettingsWiringMissingError) return err(c, 503, e.message);
      throw e;
    }
  });

  app.post(`${DERIVED_REBUILD_ROUTE_BASE}/runs`, async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return err(c, 400, "본문이 JSON 이 아니다 — { mode, maxUnits? } 를 보낸다");
    }
    const raw = (body ?? {}) as { mode?: unknown; maxUnits?: unknown };
    const mode = parseMode(raw.mode);
    if (mode === null) return err(c, 400, `mode 는 ${DERIVED_REBUILD_MODES.join(" | ")} 중 하나여야 한다`);
    let maxUnits: number | undefined;
    if (raw.maxUnits !== undefined) {
      if (typeof raw.maxUnits !== "number" || !Number.isInteger(raw.maxUnits) || raw.maxUnits < 1) {
        return err(c, 400, "maxUnits 는 1 이상의 정수여야 한다");
      }
      maxUnits = raw.maxUnits;
    }
    if (current !== null && current.state === "running") {
      return err(c, 409, `파생물 다시 만들기 작업 ${current.jobId} 이(가) 아직 돌고 있다`);
    }
    let settings: MemorySettings;
    try {
      settings = readSettings(deps);
    } catch (e) {
      if (e instanceof SettingsWiringMissingError) return err(c, 503, e.message);
      throw e;
    }
    const readiness = readinessOf(settings, deps, mode);
    if (!readiness.extractorReady) {
      return err(c, 503, new DerivedRebuildExtractorUnavailableError(readiness.extractorMissingKey ?? EXTRACTOR_SETTING_KEY).message);
    }
    const runDeps: DerivedRebuildDeps = {
      store,
      extractor: deps.extractor,
      regexFragments: mode === "all" ? regexBuilderOf(settings, deps) : null,
      config: configOf(settings, deps),
      reliability: {
        maxAttemptsPerTarget: settings.cleanupDeepPass.reliability.maxAttemptsPerTarget,
        circuitBreakerThreshold: settings.cleanupDeepPass.reliability.circuitBreakerThreshold,
      },
    };
    // 실행 전 백업 회차(판정 R106-6) — 운영 데이터 수리와 같은 규칙. 백업이 done 이어야 작업을 시작한다. 그 사이 다른 실행이
    // 시작됐으면(백업을 기다리는 동안) 겹치지 않게 다시 본다.
    const backup = await runPreWriteBackup(deps.backup);
    if (!backup.ok) return c.json({ error: backup.message, code: backup.code }, backup.status);
    if (current !== null && current.state === "running") {
      return err(c, 409, `파생물 다시 만들기 작업 ${current.jobId} 이(가) 아직 돌고 있다`);
    }
    jobSeq += 1;
    const status = newDerivedRebuildJobStatus(`derived-rebuild-${Date.now()}-${jobSeq}`, mode);
    current = status;
    // 요청의 잠금 문맥과 떨어진 흐름에서 돈다 — 단위마다 runDerivedRebuildUnit 이 쓰기 활동과 잠금을 잡는다.
    outsideMemoryMutationContext(() => {
      void runDerivedRebuildJob(runDeps, mode, maxUnits, status).catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        console.error(`[derived-rebuild] 작업 ${status.jobId} 이(가) 멈췄다: ${message}`);
        status.state = "failed";
        status.stopReason = message;
      });
    });
    return c.json({ jobId: status.jobId, backupRound: backup.round }, 202);
  });

  app.get(`${DERIVED_REBUILD_ROUTE_BASE}/runs/:jobId`, (c) => {
    const jobId = c.req.param("jobId");
    if (current === null || current.jobId !== jobId) return err(c, 404, `파생물 다시 만들기 작업 ${jobId} 을(를) 찾지 못했다`);
    return c.json(current);
  });
}
