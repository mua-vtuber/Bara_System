/**
 * mcp/usage-quality — 실제 ScopedMcpServer·실제 SDK 클라이언트(메모리 안 전송로)·실제 SQLite 로 감싸개의 오류 코드와
 * 건수 빠짐 처리를 본다 (2026-12-08 결점 6-2, 작업 H1). 도구 콜백만 시험용으로 등록한다 — 가짜 서버·기록기 클래스는 없다.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openMemoryDatabase } from "../db/migrations.ts";
import { ScopedMcpServer } from "./access.ts";
import { BARA_TOOL_ERROR_CODES } from "./errors.ts";
import { toolError, toolJson } from "./server.ts";
import { McpUsageRecorder } from "./usage-recorder.ts";
import {
  attachResultCount, ERROR_CODE_THROWN, ERROR_CODE_UNREADABLE, RESULT_COUNTED_TOOLS, readResultCount, readToolErrorCode, USAGE_ERROR_CODES,
} from "./usage-quality.ts";

let db: Database;
let recorder: McpUsageRecorder;
let server: ScopedMcpServer;
let client: Client;

beforeEach(async () => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 8 });
  recorder = new McpUsageRecorder(() => db);
  server = new ScopedMcpServer({ name: "test", version: "0.0.1" }, {}, undefined, recorder, "claude-code");
  client = new Client({ name: "test-client", version: "0.0.1" });
});
afterEach(async () => {
  await client.close();
  db.close();
});

/** 시험용 도구 등록 — 설정·콜백 형이 SDK 제네릭이라 좁히지 않고 넘긴다(access.ts 의 registerTool 재정의와 같은 방식). */
function register(name: string, cb: () => unknown): void {
  server.registerTool(name, { description: "x" } as never, cb as never);
}

async function connectBoth(): Promise<void> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
}

const errorRows = (): Array<{ name: string; code: string; calls: number }> =>
  db.query("SELECT name, code, calls FROM mcp_tool_error_daily ORDER BY name, code").all() as Array<{ name: string; code: string; calls: number }>;

describe("오류 코드 읽기와 건수 빠짐 (감싸개)", () => {
  test("처리기가 예외를 던지면 THROWN 으로 남는다", async () => {
    register("boom", async () => { throw new Error("지어낸 내부 사정"); });
    await connectBoth();
    await client.callTool({ name: "boom", arguments: {} });
    expect(errorRows()).toEqual([{ name: "boom", code: ERROR_CODE_THROWN, calls: 1 }]);
    expect(JSON.stringify(db.query("SELECT * FROM mcp_tool_error_daily").all())).not.toContain("지어낸 내부 사정");
  });

  test("봉투가 아닌 isError 응답은 UNREADABLE 이고 toolError 응답은 그 code 로 남는다", async () => {
    register("plain", async () => ({ isError: true, content: [{ type: "text" as const, text: "봉투 아님" }] }));
    register("coded", async () => toolError("CONFLICT", "지어낸 충돌 문구"));
    await connectBoth();
    await client.callTool({ name: "plain", arguments: {} });
    await client.callTool({ name: "coded", arguments: {} });
    expect(errorRows()).toEqual([
      { name: "coded", code: "CONFLICT", calls: 1 },
      { name: "plain", code: ERROR_CODE_UNREADABLE, calls: 1 },
    ]);
    expect(JSON.stringify(db.query("SELECT * FROM mcp_tool_error_daily").all())).not.toContain("지어낸 충돌 문구");
  });

  test("건수를 세는 도구가 건수 없이 ok 를 돌려주면 건수를 올리지 않고 resultCountMissing 이 오른다", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    register("list_recent", async () => toolJson({ memories: [] }));
    register("get_usage_guide", async () => toolJson({ guide: "g" }));
    await connectBoth();
    await client.callTool({ name: "list_recent", arguments: {} });
    await client.callTool({ name: "get_usage_guide", arguments: {} });
    const row = db.query("SELECT calls, timed_calls, result_measured_calls, result_rows_sum, empty_result_calls FROM mcp_tool_usage_daily WHERE name = 'list_recent'").get();
    expect(row).toEqual({ calls: 1, timed_calls: 1, result_measured_calls: 0, result_rows_sum: 0, empty_result_calls: 0 });
    // 건수를 세지 않는 도구는 건수가 없어도 빠짐이 아니다.
    expect(recorder.health().resultCountMissing).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toContain("list_recent");
    log.mockRestore();
  });

  test("건수를 붙인 ok 응답은 건수가 남고 응답 글은 건수 붙이기 전과 같다", async () => {
    register("list_recent", async () => toolJson({ memories: [1, 2] }, 2));
    await connectBoth();
    const res = await client.callTool({ name: "list_recent", arguments: {} });
    expect((res.content as Array<{ text: string }>)[0]!.text).toBe(JSON.stringify({ memories: [1, 2] }));
    expect(db.query("SELECT result_measured_calls, result_rows_sum, empty_result_calls FROM mcp_tool_usage_daily").get())
      .toEqual({ result_measured_calls: 1, result_rows_sum: 2, empty_result_calls: 0 });
  });

  test("걸린 시간은 오래 걸린 호출만큼 최댓값과 합에 반영된다", async () => {
    register("slow", async () => { await Bun.sleep(60); return toolJson({}); });
    await connectBoth();
    await client.callTool({ name: "slow", arguments: {} });
    const row = db.query("SELECT timed_calls, duration_ms_sum, duration_ms_max FROM mcp_tool_usage_daily").get() as Record<string, number>;
    expect(row.timed_calls).toBe(1);
    expect(row.duration_ms_max).toBeGreaterThanOrEqual(50);
    expect(row.duration_ms_sum).toBe(row.duration_ms_max);
  });
});

describe("순수 함수", () => {
  test("attachResultCount 는 같은 객체를 돌려주고 readResultCount 가 읽으며 안 붙은 응답은 undefined 이다", () => {
    const response = { content: [] as unknown[] };
    expect(attachResultCount(response, 3)).toBe(response);
    expect(readResultCount(response)).toBe(3);
    expect(readResultCount({ content: [] })).toBeUndefined();
    expect(readResultCount(null)).toBeUndefined();
    expect(JSON.stringify(response)).toBe('{"content":[]}');
  });

  test("건수는 0 이상 정수만 받는다", () => {
    expect(() => attachResultCount({}, -1)).toThrow("0 이상의 정수");
    expect(() => attachResultCount({}, 1.5)).toThrow("0 이상의 정수");
    expect(readResultCount(attachResultCount({}, 0))).toBe(0);
  });

  test("readToolErrorCode 는 알려진 code 만 읽고 나머지는 UNREADABLE", () => {
    const envelope = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
    expect(readToolErrorCode(envelope('{"code":"NOT_FOUND","message":"m"}'))).toBe("NOT_FOUND");
    expect(readToolErrorCode(envelope('{"code":"모르는코드","message":"m"}'))).toBe(ERROR_CODE_UNREADABLE);
    expect(readToolErrorCode(envelope("글"))).toBe(ERROR_CODE_UNREADABLE);
    expect(readToolErrorCode({ isError: true, content: [] })).toBe(ERROR_CODE_UNREADABLE);
    expect(readToolErrorCode(undefined)).toBe(ERROR_CODE_UNREADABLE);
  });

  test("오류 표 code 후보는 오류 코드 목록 전부 + THROWN + UNREADABLE 이고 건수 도구 목록에 중복이 없다", () => {
    expect(USAGE_ERROR_CODES).toEqual([...BARA_TOOL_ERROR_CODES, ERROR_CODE_THROWN, ERROR_CODE_UNREADABLE]);
    expect(new Set(RESULT_COUNTED_TOOLS).size).toBe(RESULT_COUNTED_TOOLS.length);
  });

  test("기록기는 목록 밖 오류 코드를 쓰지 않고 실패로 드러낸다", () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    recorder.record({ client: "c", kind: "tool", name: "t", outcome: "error", errorCode: "MADE_UP" });
    expect(recorder.health().writeFailures).toBe(1);
    expect(errorRows()).toEqual([]);
    log.mockRestore();
  });
});
