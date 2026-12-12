/** Evidence-aware writes shared by MCP and REST; original events are not repeated votes. */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { SqliteMemoryStore } from "../db/store.ts";
import { nowKst } from "../db/store-internal/helpers.ts";
import { contentHash } from "../memory/content-hash.ts";
import { normalizeProjectId } from "../memory/project-scope.ts";
import { planEntityInput } from "../memory/entity-input-plan.ts";
import { isCurrentMemory, readSharedMemory, sharedMemorySchema } from "../memory/shared-memory-contract.ts";
import { withMemoryMutationLock, withMemoryWriteActivity } from "../memory/shared-memory-mutation-lock.ts";
import { readMemoryVisibility } from "../memory/shared-memory-read.ts";
import {
  findServerOwnedMetadataKey, immediateExtractionArgs, inputSourceOf, prepareImmediateExtraction, saveTextInput,
  type PreparedImmediateExtraction, type SaveTextInputArgs, type SaveTextInputResult,
} from "./save-input.ts";
import { PreparedExtractionMismatchError } from "./save-input-immediate.ts";
import { resolveWriteProject } from "./save-input-project.ts";
import { applyWriteGuard, SecretDetectedError, type WriteGuardOptions } from "./write-guard/write-guard.ts";
import {
  predictWriteProject, type ProjectAttachmentPlan, type WriteProjectPrediction,
} from "../memory/project-attachment-plan.ts";
import { projectGroupForWrite } from "../memory/project-scope-resolver.ts";
import { loadReservedKeys, requireSingleReservedKey } from "../memory/parsers/hashtag-reserved-keys.ts";

// Clients describe evidence, but cannot set lifecycle state, revisions, or author identity.
export const memoryEvidenceSchema = z.object({
  assertionKind: sharedMemorySchema.shape.assertionKind,
  sourceEventId: sharedMemorySchema.shape.sourceEventId,
  claimKey: sharedMemorySchema.shape.claimKey,
  sessionRef: sharedMemorySchema.shape.sessionRef,
  evidenceRefs: sharedMemorySchema.shape.evidenceRefs,
  validFrom: sharedMemorySchema.shape.validFrom,
  validUntil: sharedMemorySchema.shape.validUntil,
}).strict();
export type MemoryEvidenceInput = z.input<typeof memoryEvidenceSchema>;

export class MemoryEvidenceError extends Error {
  readonly code = "INVALID_INPUT";
  constructor(message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

/** One side of an evidence project mismatch, as shown to the caller. */
interface EvidenceProjectSide {
  projectId: string | null;
  name: string | null;
}

/**
 * Evidence project mismatch wording (2026-10-21 spec 20.5): both sides are named so the caller can see
 * which project the evidence is in and where this memory will land.
 */
export const EVIDENCE_PROJECT_MESSAGES = {
  evidenceSide: (id: number, side: EvidenceProjectSide) =>
    `evidence memory ${id} is in project "${side.name}" (${side.projectId ?? "no project id"})`,
  chainSide: (side: EvidenceProjectSide, projectKey: string) =>
    `this memory will be saved in project "${side.name}" (${side.projectId ?? "new project"}, from the #${projectKey} chain)`,
  argumentSide: (side: EvidenceProjectSide) =>
    `this memory will be saved in project "${side.name}" (${side.projectId ?? "no project id"}, from the project argument)`,
  noProjectSide: () => "this memory will be saved with no project",
} as const;

/**
 * Evidence must be global or in the project this memory will be saved in (spec 20.4). The project is
 * predicted the same way the save attaches it (planProjectAttachment), and "same project" uses the read
 * resolver's grouping (prj_ id + older plain values of its name and aliases).
 */
async function assertEvidenceProject(
  store: SqliteMemoryStore,
  evidenceId: number,
  evidenceProjectId: string,
  prediction: WriteProjectPrediction,
): Promise<void> {
  if (prediction.group !== null && prediction.group.projectIds.includes(evidenceProjectId)) return;
  const evidenceGroup = await projectGroupForWrite(store, { kind: "value", value: evidenceProjectId });
  const evidenceSide = { projectId: evidenceGroup.projectId, name: evidenceGroup.projectName ?? evidenceGroup.label };
  const memorySide = prediction.group === null
    ? { projectId: null, name: null }
    : { projectId: prediction.group.projectId, name: prediction.group.projectName ?? prediction.group.label };
  const projectKey = requireSingleReservedKey(loadReservedKeys(), "entity_project");
  const memoryText = prediction.source === "none"
    ? EVIDENCE_PROJECT_MESSAGES.noProjectSide()
    : prediction.source === "chain"
      ? EVIDENCE_PROJECT_MESSAGES.chainSide(memorySide, projectKey)
      : EVIDENCE_PROJECT_MESSAGES.argumentSide(memorySide);
  throw new MemoryEvidenceError(`${EVIDENCE_PROJECT_MESSAGES.evidenceSide(evidenceId, evidenceSide)}; ${memoryText}`, {
    evidenceId,
    evidenceProject: evidenceSide,
    memoryProject: { ...memorySide, source: prediction.source },
  });
}

/** saveSharedMemoryInput options. */
export interface SharedMemoryWriteOptions {
  /**
   * Project attachment plan already computed for this (guarded) content before the save. Used only by the
   * check outside the write lock; the check inside the lock recomputes it, since a project can appear while
   * this call waits.
   */
  projectPlan?: ProjectAttachmentPlan;
}

function guardedEvidence(input: MemoryEvidenceInput | undefined, options?: WriteGuardOptions) {
  const guarded: Record<string, unknown> = { ...input };
  for (const [key, value] of Object.entries(guarded)) {
    if (typeof value === "string") guarded[key] = applyWriteGuard(value, options);
  }
  const parsed = memoryEvidenceSchema.safeParse(guarded);
  if (!parsed.success) throw new MemoryEvidenceError(parsed.error.message);
  return parsed.data;
}

/**
 * A memory_source_events.evidence_json row. bodyHash (stage B design 5.2) is contentHash of the
 * guarded body that event delivered; a resend compares against it. Rows written before it have
 * none. The base schema is strict, so the key must be declared here or such rows would be
 * dropped from evidence reads as malformed.
 */
const recordedEvidenceSchema = memoryEvidenceSchema.extend({
  producer: z.string().nullable().default(null),
  bodyHash: z.string().optional(),
});
/** Evidence as shown to callers. bodyHash is the server's resend check, not evidence, so it is left out. */
export type MemoryEvidenceRecord = Omit<z.output<typeof recordedEvidenceSchema>, "bodyHash"> & { createdAt: string };

/** Wording of SourceEventBodyMismatchError (stage B design 5.2). */
export const SOURCE_EVENT_BODY_MISMATCH_MESSAGES = {
  differentBody: "같은 sourceEventId 로 다른 본문을 보냈습니다",
  comparedWithCurrentBody: "기록된 본문 지문이 없어 현재 기억 본문과 비교했습니다",
} as const;

/**
 * A resend of a recorded source event carried a different body (stage B design 5.2). Nothing is
 * written and the earlier result is not replayed: the caller learns which memory holds that event.
 * The body itself is never put in the error.
 */
export class SourceEventBodyMismatchError extends Error {
  readonly code = "CONFLICT";
  constructor(
    readonly nodeId: number,
    readonly sourceEventId: string,
    /** True when no recorded body hash existed and the memory's current body was compared instead. */
    readonly comparedWithCurrentBody: boolean,
  ) {
    super(comparedWithCurrentBody
      ? `${SOURCE_EVENT_BODY_MISMATCH_MESSAGES.differentBody}. ${SOURCE_EVENT_BODY_MISMATCH_MESSAGES.comparedWithCurrentBody}`
      : SOURCE_EVENT_BODY_MISMATCH_MESSAGES.differentBody);
    this.name = "SourceEventBodyMismatchError";
  }

  /** Fields REST and MCP add next to the message. */
  details(): { nodeId: number; sourceEventId: string } {
    return { nodeId: this.nodeId, sourceEventId: this.sourceEventId };
  }
}

/**
 * Rows listMemoryEvidence dropped, by cause (WP-B1-16 / SA-8). Never the row's own content —
 * only a count, so a caller can say "1 ledger entry was omitted" without saying what it held
 * (a malformed row's shape or a credential string would defeat the reason it is safety-dropped).
 */
export interface EvidenceOmitted {
  /** JSON.parse or schema validation failed: the row is not a well-formed evidence record. */
  malformed: number;
  /** The row parsed fine but a field (commonly `producer`) looks like a credential. */
  unsafe: number;
}

export interface ListMemoryEvidenceResult {
  records: MemoryEvidenceRecord[];
  omitted: EvidenceOmitted;
}

/** Return validated event evidence, never raw ledger JSON or credentials from old rows. */
export function listMemoryEvidence(store: SqliteMemoryStore, nodeId: number): ListMemoryEvidenceResult {
  const rows = store.getRawDb().query(`SELECT evidence_json, created_at FROM memory_source_events
    WHERE node_id = ? ORDER BY created_at, rowid`).all(nodeId) as Array<{ evidence_json: string; created_at: string }>;
  const records: MemoryEvidenceRecord[] = [];
  const omitted: EvidenceOmitted = { malformed: 0, unsafe: 0 };
  for (const row of rows) {
    let parsed: z.output<typeof recordedEvidenceSchema>;
    try {
      parsed = recordedEvidenceSchema.parse(JSON.parse(row.evidence_json));
    } catch {
      omitted.malformed += 1;
      continue;
    }
    try {
      const { producer, bodyHash: _resendCheckOnly, ...evidence } = parsed;
      records.push({ ...guardedEvidence(evidence), producer: producer === null ? null : applyWriteGuard(producer), createdAt: row.created_at });
    } catch (e) {
      if (e instanceof SecretDetectedError) { omitted.unsafe += 1; continue; }
      omitted.malformed += 1;
    }
  }
  return { records, omitted };
}

function replayResult(id: number, title: string): SaveTextInputResult {
  return {
    kind: "memory", originNodeId: id, nodeIds: [id], chunkNodeIds: [], title,
    extracted: [], bumped: [], immediateExtractionRan: false, entities: [], warnings: [], cacheHit: true,
  };
}

/**
 * Evidence-aware save (MCP store_memory and save_*, REST writes with evidence).
 *
 * WP-B1-08: when the input takes the immediate-extraction branch, the LLM call runs outside
 * the write lock. Outside: validate, skip the LLM for a resend of the same source event,
 * otherwise prepareImmediateExtraction. Inside: validate and check resends again, then
 * saveTextInput(preparedExtraction); a resend or content absorption found there discards
 * the prepared result. Other inputs join the lock queue without awaiting anything first, so
 * call order stays lock order.
 *
 * WP-B1-08R (Minor 1): skipping preparation outside the lock because this looked like a
 * resend is a bet that the lock-side recheck will still call it a resend. If the original
 * memory is deleted while this call waits for the lock (its memory_source_events row goes
 * with it, ON DELETE CASCADE), the recheck no longer finds a resend, and there is no
 * prepared result to fall back on. saveSharedMemoryInputLocked is told that preparation
 * was skipped as a resend bet, so it can refuse instead of calling the LLM inside the lock.
 */
export async function saveSharedMemoryInput(
  store: SqliteMemoryStore,
  args: SaveTextInputArgs,
  evidenceInput?: MemoryEvidenceInput,
  options: SharedMemoryWriteOptions = {},
): Promise<SaveTextInputResult> {
  return withMemoryWriteActivity(store, () => prepareAndSaveSharedMemoryInput(store, args, evidenceInput, options));
}

async function prepareAndSaveSharedMemoryInput(
  store: SqliteMemoryStore,
  args: SaveTextInputArgs,
  evidenceInput: MemoryEvidenceInput | undefined,
  options: SharedMemoryWriteOptions,
): Promise<SaveTextInputResult> {
  if (immediateExtractionArgs(args) === null) {
    return withMemoryMutationLock(store, () => saveSharedMemoryInputLocked(store, args, evidenceInput, undefined, false));
  }
  const checked = await checkSharedMemoryInput(store, args, evidenceInput, options.projectPlan);
  const resent = checked.eventKey !== null && findResentOrigin(store, checked.eventKey, checked) !== null;
  const prepared = resent ? undefined : await prepareImmediateExtraction(store, writeArgs(args, checked));
  return withMemoryMutationLock(store, () => saveSharedMemoryInputLocked(store, args, evidenceInput, prepared, resent));
}

interface CheckedSharedMemoryInput {
  /** Content after the write guard. */
  content: string;
  /** Client metadata without the trusted state it may not set. */
  metadata: Record<string, unknown>;
  evidence: ReturnType<typeof guardedEvidence>;
  projectId: string | null;
  /**
   * The stored values that name the same project as this save (resolveWriteProject, stage B design
   * 3.4/3.6); null = outside any project. Resend recovery and content absorption look here, because
   * a chained origin is stored under its prj_ id while the argument may be a name or absent.
   */
  comparisonProjectIds: readonly string[] | null;
  /** Resend key; null without a sourceEventId. */
  eventKey: string | null;
}

/**
 * Input checks, run before preparing (outside the lock) and again before writing (inside),
 * because an evidence memory can be withdrawn in between. Reads only.
 */
async function checkSharedMemoryInput(
  store: SqliteMemoryStore,
  args: SaveTextInputArgs,
  evidenceInput: MemoryEvidenceInput | undefined,
  projectPlan?: ProjectAttachmentPlan,
): Promise<CheckedSharedMemoryInput> {
  // Even replay requests must pass the credential guard. Trusted state never travels in
  // free-form metadata: REST routes reject server-owned keys with 400 first; for MCP
  // store_memory a free sharedMemory is replaced by the state built below, and the
  // lineage keys (extracted, extractedTo) are rejected rather than dropped.
  const content = applyWriteGuard(args.content, args.writeGuard);
  const { sharedMemory: _replacedByTrustedState, ...metadata } = args.extraMetadata ?? {};
  const serverOwnedKey = findServerOwnedMetadataKey(metadata);
  if (serverOwnedKey !== undefined) {
    throw new MemoryEvidenceError(`metadata.${serverOwnedKey} is managed by the server`);
  }
  const evidence = guardedEvidence(evidenceInput, args.writeGuard);
  const projectId = normalizeProjectId(args.projectId);
  if (evidence.claimKey && !evidence.sourceEventId) {
    throw new MemoryEvidenceError("claimKey requires sourceEventId");
  }
  if (evidence.validFrom && evidence.validUntil && Date.parse(evidence.validFrom) >= Date.parse(evidence.validUntil)) {
    throw new MemoryEvidenceError("validUntil must be after validFrom");
  }
  const visible = evidence.evidenceRefs?.length ? readMemoryVisibility(store).allowedIds : undefined;
  let prediction: WriteProjectPrediction | undefined;
  for (const id of evidence.evidenceRefs ?? []) {
    const reference = await store.getNode(id);
    if (!reference || !isCurrentMemory(reference.metadata) || (visible !== undefined && !visible.has(id))) {
      throw new MemoryEvidenceError(`evidence memory ${id} is missing or inactive`);
    }
    if (reference.projectId !== null) {
      prediction ??= await predictWriteProject(store, content, projectId, projectPlan);
      await assertEvidenceProject(store, id, reference.projectId, prediction);
    }
  }
  if (evidenceInput && planEntityInput(content).mode !== "memory_text") {
    throw new MemoryEvidenceError("evidence requires memory text, not an entity-only update");
  }
  // The key formula is unchanged (stage B design 3.6): it uses the normalized argument, so
  // already recorded memory_source_events rows keep matching.
  const eventKey = evidence.sourceEventId
    ? createHash("sha256")
      .update(JSON.stringify([projectId, evidence.sourceEventId, evidence.claimKey ?? ""]))
      .digest("hex")
    : null;
  const { comparisonProjectIds } = await resolveWriteProject(store, { ...args, content, projectId }, projectPlan);
  return { content, metadata, evidence, projectId, comparisonProjectIds, eventKey };
}

/** The saveTextInput input: preparing and writing use the same content and project. */
function writeArgs(args: SaveTextInputArgs, checked: CheckedSharedMemoryInput): SaveTextInputArgs {
  return { ...args, content: checked.content, projectId: checked.projectId };
}

/**
 * The memory an earlier delivery of this source event already saved: a recorded event, or a
 * new origin whose event recording was interrupted (same sourceEventId and claimKey).
 */
function findResentOrigin(
  store: SqliteMemoryStore,
  eventKey: string,
  checked: CheckedSharedMemoryInput,
): ResentOrigin | null {
  const db = store.getRawDb();
  // A row whose JSON does not parse has no readable body hash; it is compared like a row written
  // before bodyHash existed (against the memory's current body), never skipped.
  const recorded = db.query(`SELECT node_id,
      CASE WHEN json_valid(evidence_json) THEN json_extract(evidence_json, '$.bodyHash') END AS body_hash
    FROM memory_source_events WHERE event_key = ?`)
    .get(eventKey) as { node_id: number; body_hash: unknown } | null;
  if (recorded) {
    return {
      nodeId: recorded.node_id,
      recorded: true,
      bodyHash: typeof recorded.body_hash === "string" ? recorded.body_hash : null,
    };
  }
  // The interrupted origin is looked up in the same project group as absorption (stage B design 3.6):
  // a chained origin carries its prj_ id, not the argument value. An empty group has no rows.
  const projectIds = checked.comparisonProjectIds;
  if (projectIds !== null && projectIds.length === 0) return null;
  const projectCondition = projectIds === null
    ? "project_id IS NULL"
    : `project_id IN (${projectIds.map(() => "?").join(", ")})`;
  const recovered = db
    // dynamic SQL: placeholder count varies, keep prepare()
    .prepare(`SELECT id AS node_id FROM knowledge_nodes
    WHERE source_type = 'auto_capture' AND ${projectCondition} AND json_extract(metadata_json, '$.sharedMemory.sourceEventId') = ?
    AND COALESCE(json_extract(metadata_json, '$.sharedMemory.claimKey'), '') = ? ORDER BY id LIMIT 1`)
    .get(...(projectIds ?? []), checked.evidence.sourceEventId ?? null, checked.evidence.claimKey ?? "") as { node_id: number } | null;
  return recovered ? { nodeId: recovered.node_id, recorded: false, bodyHash: null } : null;
}

interface ResentOrigin {
  nodeId: number;
  /** True when a memory_source_events row exists; false for an origin whose recording was interrupted. */
  recorded: boolean;
  /** The recorded row's bodyHash; null when the row predates it or there is no row. */
  bodyHash: string | null;
}

/**
 * Refuse a resend whose body differs from the one the source event first delivered (stage B
 * design 5.2). Without a recorded hash, the origin's current body is the comparison: the same
 * value as its content_hash column, from the same function (memory/content-hash.ts).
 */
function assertSameResentBody(
  resent: ResentOrigin,
  origin: { id: number; content: string },
  bodyHash: string,
  sourceEventId: string,
): void {
  const compared = resent.bodyHash ?? contentHash(origin.content);
  if (compared !== bodyHash) {
    throw new SourceEventBodyMismatchError(origin.id, sourceEventId, resent.bodyHash === null);
  }
}

/** The sourceEventId of a checked input that has a resend key. */
function requireSourceEventId(checked: CheckedSharedMemoryInput): string {
  const sourceEventId = checked.evidence.sourceEventId;
  if (sourceEventId === undefined) {
    throw new MemoryEvidenceError("a resend key exists without evidence.sourceEventId");
  }
  return sourceEventId;
}

async function saveSharedMemoryInputLocked(
  store: SqliteMemoryStore,
  args: SaveTextInputArgs,
  evidenceInput: MemoryEvidenceInput | undefined,
  prepared: PreparedImmediateExtraction | undefined,
  /**
   * WP-B1-08R (Minor 1): preparation outside the lock was skipped because the input looked
   * like a resend at that time. If the recheck below no longer finds a resend, that bet was
   * wrong and there is no prepared result — the immediate-extraction branch must not call
   * the LLM inside the lock as a silent fallback, so it refuses with 409/CONFLICT instead.
   */
  skippedPreparationAsResend: boolean,
): Promise<SaveTextInputResult> {
  const checked = await checkSharedMemoryInput(store, args, evidenceInput);
  const { content, metadata, evidence } = checked;
  const state = { ...readSharedMemory({}), ...evidence, status: "active" as const, revision: 0 };
  const write = () => saveTextInput(store, {
    ...writeArgs(args, checked),
    extraMetadata: metadata,
    sharedMemory: state,
    ...(prepared !== undefined ? { preparedExtraction: prepared } : {}),
  });
  if (checked.eventKey === null) return write();
  const key = checked.eventKey;

  const db = store.getRawDb();
  const resent = findResentOrigin(store, key, checked);
  if (resent === null && skippedPreparationAsResend && prepared === undefined
    && immediateExtractionArgs(writeArgs(args, checked)) !== null) {
    throw new PreparedExtractionMismatchError(
      "준비 없이 재전송으로 판정해 건너뛴 즉시 추출이 저장 시점에는 재전송이 아니게 되었습니다" +
        "(원래 기억이 잠금을 기다리는 사이 지워짐). 쓰기 잠금 안에서는 LLM 을 부르지 않습니다.",
    );
  }
  // Stage B design 5.2: the guarded body's hash is recorded with the event and checked on resend.
  const bodyHash = contentHash(content);
  if (resent?.recorded) {
    const node = await store.getNode(resent.nodeId);
    if (!node) throw new MemoryEvidenceError("source event points to a missing memory");
    assertSameResentBody(resent, node, bodyHash, requireSourceEventId(checked));
    return replayResult(node.id, String(node.metadata.title ?? ""));
  }
  // A new origin already contains its complete original evidence. Recover that
  // evidence and producer after interruption, not the retry's possibly different claims.
  // The retry must carry the same body as that origin.
  if (resent) {
    const node = await store.getNode(resent.nodeId);
    if (!node) throw new MemoryEvidenceError("source event points to a missing memory");
    assertSameResentBody(resent, node, bodyHash, requireSourceEventId(checked));
    const originalState = readSharedMemory(node.metadata);
    const originalEvidence = Object.fromEntries(Object.keys(memoryEvidenceSchema.shape)
      .map((field) => [field, originalState[field as keyof typeof originalState]]));
    const original = guardedEvidence(originalEvidence, args.writeGuard);
    db.query("INSERT INTO memory_source_events(event_key,node_id,evidence_json,created_at) VALUES (?,?,?,?)")
      .run(key, node.id, JSON.stringify({ ...original, producer: node.author ?? null, bodyHash }), nowKst());
    return replayResult(node.id, String(node.metadata.title ?? ""));
  }

  const evidenceJson = JSON.stringify({ ...evidence, producer: args.author ?? null, bodyHash });
  // Preserve the repository's existing content/project absorption semantics. An
  // absorbed origin cannot carry a second event in its single sharedMemory object,
  // so event recording and its one reinforcement must be one synchronous commit.
  const existingId = store.nodeRepo.findAbsorbingOriginIdInProjects(content, checked.comparisonProjectIds);
  if (existingId !== null) {
    const node = (await store.getNode(existingId))!;
    // WP-B1-20T design 3.3, 5.1: this save's source row (MCP: save:mcp:<actor>) holds the absorbing
    // node alongside the event row, the same source a new origin would get from saveTextInput. The
    // event row is evidence and the resend key; the source row decides survival.
    const source = inputSourceOf({ ...writeArgs(args, checked), extraMetadata: metadata });
    db.transaction(() => {
      db.query("INSERT INTO memory_source_events(event_key,node_id,evidence_json,created_at) VALUES (?,?,?,?)")
        .run(key, node.id, evidenceJson, nowKst());
      if (isCurrentMemory(node.metadata)) {
        store.nodeRepo.absorbInputSync(node.id, { kind: "source", source });
      } else {
        // A withdrawn memory is not revived (no reinforcement), but it keeps the source row, so
        // this save holds it when its original source is deleted later.
        store.nodeRepo.recordSourceSync(node.id, source);
      }
    })();
    // Historical memories stay withdrawn even when a new event repeats their text.
    return replayResult(node.id, String(node.metadata.title ?? ""));
  }
  const result = await write();
  if (result.originNodeId === null) throw new MemoryEvidenceError("source event did not create a memory");
  db.query("INSERT INTO memory_source_events(event_key,node_id,evidence_json,created_at) VALUES (?,?,?,?)")
    .run(key, result.originNodeId, evidenceJson, nowKst());
  return result;
}
