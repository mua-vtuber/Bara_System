import { planForceSave, type DuplicateRecord, type ForceSavePlan, type ForceSaveRequest } from "./feedback-model.ts";

/** The draft the quick strip holds: the text and the request id the next save of it is sent under. */
export interface ForceDraft { content: string; requestId: string }

/** What `quick.ts` does with a "그래도 저장" request. `nextRecord` is what the kept record becomes: a request that is
 * sent consumes the record (`null`), so a second press anywhere finds nothing to send and the memo is saved once;
 * a refused request leaves the record as it was. */
export function takeForceSave(record: DuplicateRecord | null, request: ForceSaveRequest, busy: boolean): { plan: ForceSavePlan; nextRecord: DuplicateRecord | null } {
  const plan = planForceSave(record, request, busy);
  return { plan, nextRecord: plan.kind === "send" ? null : record };
}

/** The `memory.save` params of the second try: the refused memo under a new request id with `force`, and the draft
 * moved to that id when it still holds the refused memo (same request id), so a confirmed save clears it like any
 * other save. `draft` is null when the draft already belongs to something else, which is then left alone. */
export function forceSaveParams(record: DuplicateRecord, currentDraft: ForceDraft, newRequestId: string) {
  return {
    params: { content: record.content, requestId: newRequestId, audience: record.audience, autoClassify: true, force: true as const },
    draft: currentDraft.requestId === record.requestId ? { content: currentDraft.content, requestId: newRequestId } : null,
  };
}
