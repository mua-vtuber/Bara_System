import { expect, test } from "bun:test";
import type { SelfUpdateStatus } from "../shared/contracts.ts";
import { versionCheckView } from "./version-settings-model.ts";

const status = (part: Partial<SelfUpdateStatus>): SelfUpdateStatus => ({ check: "unknown", available: null, failure: null,
  failureNoticeId: null, announce: null, logError: null, recordError: null, ...part });
const failure = { code: "SELF_UPDATE_HTTP", message: "응답 코드: HTTP 403" };

test("no newer version reads as up to date and offers nothing", () => {
  expect(versionCheckView(status({ check: "current" }))).toEqual({ text: "최신 버전이에요.", kind: "success", offer: null });
});

test("a newer version is named and offered", () => {
  expect(versionCheckView(status({ check: "available", available: "0.1.24" })))
    .toEqual({ text: "새 버전 0.1.24가 있어요", kind: null, offer: "0.1.24" });
});

test("a failed check shows its cause as an error, never as up to date, and keeps the version found before", () => {
  expect(versionCheckView(status({ check: "failed", failure })))
    .toEqual({ text: "업데이트 확인 실패: 응답 코드: HTTP 403", kind: "error", offer: null });
  expect(versionCheckView(status({ check: "failed", failure, available: "0.1.24" }))).toMatchObject({ kind: "error", offer: "0.1.24" });
});

test("a check that ended without an outcome is an error, not up to date", () => {
  expect(versionCheckView(status({}))).toMatchObject({ kind: "error", offer: null });
});
