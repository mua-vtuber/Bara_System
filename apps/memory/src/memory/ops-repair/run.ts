/**
 * memory/ops-repair/run.ts — 미리보기·전체 보기·실행 흐름(단계 I, 작업 I1).
 *
 * 실행 흐름(execute: true):
 *   실행 가능 항목인지 → 한 번에 한 실행(모듈 안 표시, 겹치면 409) → 깨진 metadata 가 남았으면 다른 항목 거부 → 지문 필수 →
 *   미리보기 지문 견주기(다르면 409 와 새 미리보기) → 고른 번호 확인(선택 항목은 번호 필수, 미리보기 밖 번호는 400) →
 *   고른 값 확인(choices — acceptsChoices 항목만, 후보 있는 건너뜀 번호와 그 후보 값만, 아니면 400) →
 *   바꿀 것이 없으면 백업 없이 끝(쓰지 않음) → 백업 회차 하나(done 이어야 진행) → 적용.
 *   적용: 임베딩이 없는 항목은 쓰기 잠금 안에서 미리보기를 다시 계산해 지문을 한 번 더 견준 뒤 적용한다. 임베딩 항목은 잠금 밖에서
 *   지문을 견주고, 항목이 행마다 잠금 안에서 본문을 다시 본다.
 * 백업은 부르는 쪽(라우트)이 함수로 넘긴다 — memory 층은 서버 배선을 모른다.
 */

import { withMemoryMutationLock, withMemoryWriteActivity } from "../shared-memory-mutation-lock.ts";
import { opsRepairFingerprint } from "./fingerprint.ts";
import {
  OPS_REPAIR_ERROR_CODES,
  OPS_REPAIR_FIRST_ITEM,
  OPS_REPAIR_ITEMS,
  OpsRepairPartialError,
  OpsRepairTargetChangedError,
  type OpsRepairContext,
  type OpsRepairErrorCode,
  type OpsRepairItemName,
  type OpsRepairPreview,
  type OpsRepairSkip,
  type OpsRepairTarget,
  type OpsRepairTargetId,
} from "./items.ts";
import { OPS_REPAIR_DEFS } from "./registry.ts";

/** 깨진 metadata 행 수(살아 있는 표 + 휴지통 표) — 0 이 아니면 다른 항목은 계산·실행하지 않는다. */
export function countInvalidMetadata(ctx: OpsRepairContext): number {
  const sql = (table: string) =>
    `SELECT COUNT(*) AS n FROM ${table} WHERE metadata_json IS NOT NULL AND json_valid(metadata_json) = 0`;
  return (ctx.db.query(sql("knowledge_nodes")).get() as { n: number }).n
    + (ctx.db.query(sql("knowledge_nodes_archive")).get() as { n: number }).n;
}

function invalidMetadataBlock(invalid: number): { code: OpsRepairErrorCode; message: string } {
  return {
    code: OPS_REPAIR_ERROR_CODES.INVALID_METADATA_FIRST,
    message: `깨진 metadata 행 ${invalid}건이 남아 있다 — ${OPS_REPAIR_FIRST_ITEM} 항목을 먼저 실행한다`,
  };
}

/** 항목 하나의 미리보기. 쓰지 않는다. */
export async function previewOpsRepairItem(ctx: OpsRepairContext, name: OpsRepairItemName): Promise<OpsRepairPreview> {
  const def = OPS_REPAIR_DEFS[name];
  const base = {
    item: name,
    selectable: def.selectable,
    acceptsChoices: def.acceptsChoices === true,
    executable: def.notExecutableReason === null,
    notExecutableReason: def.notExecutableReason,
  };
  if (name !== OPS_REPAIR_FIRST_ITEM) {
    const invalid = countInvalidMetadata(ctx);
    if (invalid > 0) {
      return { ...base, count: null, blocked: invalidMetadataBlock(invalid), targets: [], skipped: [], notes: {}, fingerprint: opsRepairFingerprint(name, []) };
    }
  }
  const body = await def.preview(ctx);
  return {
    ...base, ...body, count: body.targets.length, blocked: null,
    fingerprint: opsRepairFingerprint(name, body.targets, body.skipped),
  };
}

export interface OpsRepairOverviewItem {
  item: OpsRepairItemName;
  count: number | null;
  skipped: number | null;
  selectable: boolean;
  executable: boolean;
  blocked: OpsRepairPreview["blocked"];
}

/** 모든 항목의 대상 수(권장 실행 순서). 쓰지 않는다. */
export async function overviewOpsRepair(ctx: OpsRepairContext): Promise<OpsRepairOverviewItem[]> {
  const out: OpsRepairOverviewItem[] = [];
  for (const name of OPS_REPAIR_ITEMS) {
    const preview = await previewOpsRepairItem(ctx, name);
    out.push({
      item: name, count: preview.count, skipped: preview.blocked === null ? preview.skipped.length : null,
      selectable: preview.selectable, executable: preview.executable, blocked: preview.blocked,
    });
  }
  return out;
}

export type OpsRepairBackupResult =
  | { ok: true; round: string }
  | { ok: false; status: 409 | 500 | 503; code: OpsRepairErrorCode; message: string };

export interface OpsRepairExecuteRequest {
  fingerprint?: unknown;
  ids?: unknown;
  /** 번호(글자) → 고른 값. acceptsChoices 항목에서만 받는다(건너뛴 번호의 candidates 가운데 하나). */
  choices?: unknown;
}

export type OpsRepairExecuteOutcome = {
  status: 200 | 400 | 409 | 500 | 503;
  body: Record<string, unknown>;
};

let runningItem: OpsRepairItemName | null = null;

function fail(status: OpsRepairExecuteOutcome["status"], code: OpsRepairErrorCode, error: string, extra: Record<string, unknown> = {}): OpsRepairExecuteOutcome {
  return { status, body: { error, code, ...extra } };
}

function parseIds(raw: unknown): OpsRepairTargetId[] | null | "invalid" {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || !raw.every((id) => (typeof id === "number" && Number.isSafeInteger(id)) || (typeof id === "string" && id.length > 0))) {
    return "invalid";
  }
  return raw as OpsRepairTargetId[];
}

function parseChoices(raw: unknown): Map<string, string> | null | "invalid" {
  if (raw === undefined) return null;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "invalid";
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0 || !entries.every(([, value]) => typeof value === "string" && value.length > 0)) return "invalid";
  return new Map(entries as Array<[string, string]>);
}

/**
 * 고른 값을 미리보기의 건너뜀(후보 있음)에 맞춰 대상으로 바꾼다. 후보가 없는 번호나 후보 밖 값이 있으면 그 항목들을 돌려준다.
 */
function choiceTargets(
  skipped: readonly OpsRepairSkip[],
  choices: ReadonlyMap<string, string>,
): { targets: OpsRepairTarget[]; invalid: Record<string, string> } {
  const byId = new Map(skipped.filter((s) => s.candidates !== undefined).map((s) => [String(s.id), s]));
  const targets: OpsRepairTarget[] = [];
  const invalid: Record<string, string> = {};
  for (const [id, value] of choices) {
    const skip = byId.get(id);
    if (skip === undefined || !skip.candidates!.includes(value)) invalid[id] = value;
    else targets.push({ id: skip.id, current: null, next: value });
  }
  return { targets, invalid };
}

/** 실행. 응답 본문과 상태를 돌려준다(라우트가 그대로 싣는다). */
export async function executeOpsRepairItem(
  ctx: OpsRepairContext,
  name: OpsRepairItemName,
  request: OpsRepairExecuteRequest,
  runBackup: () => Promise<OpsRepairBackupResult>,
): Promise<OpsRepairExecuteOutcome> {
  const def = OPS_REPAIR_DEFS[name];
  if (def.notExecutableReason !== null || def.apply === undefined) {
    return fail(400, OPS_REPAIR_ERROR_CODES.NOT_EXECUTABLE, `${name} 은(는) 실행할 수 없다 — ${def.notExecutableReason ?? "적용이 없다"}`);
  }
  if (runningItem !== null) {
    return fail(409, OPS_REPAIR_ERROR_CODES.BUSY, `수리 항목 ${runningItem} 실행이 아직 끝나지 않았다`);
  }
  runningItem = name;
  try {
    return await withMemoryWriteActivity(ctx.store, () => executeLocked(ctx, name, request, runBackup));
  } finally {
    runningItem = null;
  }
}

async function executeLocked(
  ctx: OpsRepairContext,
  name: OpsRepairItemName,
  request: OpsRepairExecuteRequest,
  runBackup: () => Promise<OpsRepairBackupResult>,
): Promise<OpsRepairExecuteOutcome> {
  const def = OPS_REPAIR_DEFS[name];
  const apply = def.apply!;
  if (name !== OPS_REPAIR_FIRST_ITEM) {
    const invalid = countInvalidMetadata(ctx);
    if (invalid > 0) {
      const block = invalidMetadataBlock(invalid);
      return fail(409, block.code, block.message);
    }
  }
  if (typeof request.fingerprint !== "string" || request.fingerprint.length === 0) {
    return fail(400, OPS_REPAIR_ERROR_CODES.FINGERPRINT_REQUIRED, "execute 에는 미리보기의 fingerprint 가 있어야 한다");
  }
  const ids = parseIds(request.ids);
  if (ids === "invalid") return fail(400, OPS_REPAIR_ERROR_CODES.IDS_OUT_OF_PREVIEW, "ids 는 번호(정수 또는 글자) 배열이어야 한다");
  if (!def.selectable && ids !== null) {
    return fail(400, OPS_REPAIR_ERROR_CODES.IDS_NOT_ACCEPTED, `${name} 은(는) 고르는 항목이 아니다 — ids 를 받지 않는다`);
  }
  if (def.selectable && (ids === null || ids.length === 0)) {
    return fail(400, OPS_REPAIR_ERROR_CODES.IDS_REQUIRED, `${name} 은(는) 고른 번호(ids)만 바꾼다 — 바꿀 번호를 보낸다`);
  }
  const choices = parseChoices(request.choices);
  if (choices !== null && def.acceptsChoices !== true) {
    return fail(400, OPS_REPAIR_ERROR_CODES.CHOICES_NOT_ACCEPTED, `${name} 은(는) 고른 값(choices)을 받지 않는다`);
  }
  if (choices === "invalid") {
    return fail(400, OPS_REPAIR_ERROR_CODES.CHOICES_INVALID, "choices 는 { \"번호\": \"고른 값\" } 꼴의 비어 있지 않은 객체여야 한다");
  }
  const preview = await previewOpsRepairItem(ctx, name);
  if (preview.fingerprint !== request.fingerprint) {
    return fail(409, OPS_REPAIR_ERROR_CODES.STALE, "미리보기 뒤 대상이 바뀌었다 — 새 미리보기를 확인하고 다시 실행한다", { preview });
  }
  let chosenCount = 0;
  if (choices !== null) {
    const { targets, invalid } = choiceTargets(preview.skipped, choices);
    if (Object.keys(invalid).length > 0) {
      return fail(400, OPS_REPAIR_ERROR_CODES.CHOICES_INVALID,
        `미리보기의 후보와 맞지 않는 고른 값이 있다(후보 있는 건너뜀 번호와 그 후보만 받는다): ${Object.keys(invalid).join(", ")}`,
        { choices: invalid });
    }
    chosenCount = targets.length;
  }
  const known = new Set(preview.targets.map((t) => String(t.id)));
  if (ids !== null) {
    const outside = ids.filter((id) => !known.has(String(id)));
    if (outside.length > 0) {
      return fail(400, OPS_REPAIR_ERROR_CODES.IDS_OUT_OF_PREVIEW, `미리보기 대상에 없는 번호가 있다: ${outside.join(", ")}`, { ids: outside });
    }
  }
  const chosen = ids === null ? null : new Set(ids.map(String));
  if (preview.targets.length === 0 && chosenCount === 0) {
    return { status: 200, body: { item: name, executed: false, reason: "바꿀 대상이 없다(백업도 돌리지 않았다)", backupRound: null, changed: [], skipped: [] } };
  }

  const backup = await runBackup();
  if (!backup.ok) return fail(backup.status, backup.code, backup.message);

  const applyFresh = async (): Promise<OpsRepairExecuteOutcome | { changed: OpsRepairTargetId[]; skipped: OpsRepairSkip[]; notes?: Record<string, unknown> }> => {
    const fresh = await previewOpsRepairItem(ctx, name);
    if (fresh.fingerprint !== request.fingerprint) {
      return fail(409, OPS_REPAIR_ERROR_CODES.STALE, "백업을 도는 사이 대상이 바뀌었다 — 새 미리보기를 확인하고 다시 실행한다",
        { preview: fresh, backupRound: backup.round });
    }
    const selected = chosen === null ? fresh.targets : fresh.targets.filter((t) => chosen.has(String(t.id)));
    // 지문이 같으니 후보 있는 건너뜀도 같다 — 고른 값을 그 미리보기에서 다시 대상으로 만든다.
    const picked = choices === null ? [] : choiceTargets(fresh.skipped, choices).targets;
    return apply(ctx, [...selected, ...picked]);
  };
  let result: Awaited<ReturnType<typeof applyFresh>>;
  try {
    result = def.embeds ? await applyFresh() : await withMemoryMutationLock(ctx.store, applyFresh);
  } catch (e) {
    if (e instanceof OpsRepairPartialError) {
      console.error(`[ops-repair] ${name} 실행이 중간에 멈췄다: ${e.message} (바뀜 ${e.changed.length}, 남음 ${e.remaining.length}, 백업 회차 ${backup.round})`);
      return fail(500, OPS_REPAIR_ERROR_CODES.PARTIAL_FAILURE, e.message,
        { changed: e.changed, remaining: e.remaining, backupRound: backup.round });
    }
    if (e instanceof OpsRepairTargetChangedError) {
      console.error(`[ops-repair] ${name} 실행이 바꾸지 않고 멈췄다: ${e.message} (백업 회차 ${backup.round})`);
      return fail(409, OPS_REPAIR_ERROR_CODES.STALE, e.message, { ids: e.ids, backupRound: backup.round });
    }
    throw e;
  }
  if ("status" in result) return result;
  console.log(`[ops-repair] ${name} 실행: 바뀜 ${result.changed.length}, 건너뜀 ${result.skipped.length}, 백업 회차 ${backup.round}`);
  return {
    status: 200,
    body: { item: name, executed: true, backupRound: backup.round, changed: result.changed, skipped: result.skipped, notes: result.notes ?? {} },
  };
}
