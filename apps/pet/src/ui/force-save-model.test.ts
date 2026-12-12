import { expect, test } from "bun:test";
import type { DuplicateRecord } from "./feedback-model.ts";
import { forceSaveParams, takeForceSave } from "./force-save-model.ts";

const record: DuplicateRecord = { feedbackId: "notice-1", requestId: "refused-1", content: "화요일 점심은 김밥", audience: "local" };
const request = { feedbackId: "notice-1", token: "t-1" };

test("a request for the kept notice is sent and consumes the record", () => {
  const taken = takeForceSave(record, request, false);
  expect(taken.plan).toEqual({ kind: "send", record });
  expect(taken.nextRecord).toBeNull();
});

test("pressing twice sends the memo once: the second request finds no record", () => {
  const first = takeForceSave(record, request, false);
  const second = takeForceSave(first.nextRecord, { feedbackId: "notice-1", token: "t-2" }, false);
  expect(first.plan.kind).toBe("send");
  expect(second.plan.kind).toBe("missing");
});

test("a request for another notice, or with no record, is refused and keeps the record", () => {
  expect(takeForceSave(record, { feedbackId: "other", token: "t" }, false)).toEqual({ plan: { kind: "missing" }, nextRecord: record });
  expect(takeForceSave(null, request, false)).toEqual({ plan: { kind: "missing" }, nextRecord: null });
});

test("a busy strip refuses the request and keeps the record so the memo can be sent later", () => {
  expect(takeForceSave(record, request, true)).toEqual({ plan: { kind: "busy" }, nextRecord: record });
});

test("the second try is sent under a new request id with force, not under the refused one", () => {
  const { params } = forceSaveParams(record, { content: "다른 글", requestId: "x" }, "new-1");
  expect(params).toEqual({ content: record.content, requestId: "new-1", audience: "local", autoClassify: true, force: true });
  expect(params.requestId).not.toBe(record.requestId);
});

test("a draft still holding the refused memo moves to the new request id", () => {
  const { draft } = forceSaveParams(record, { content: record.content, requestId: "refused-1" }, "new-1");
  expect(draft).toEqual({ content: record.content, requestId: "new-1" });
});

test("a draft that belongs to another request is left alone", () => {
  expect(forceSaveParams(record, { content: "새로 쓰는 글", requestId: "draft-9" }, "new-1").draft).toBeNull();
});
