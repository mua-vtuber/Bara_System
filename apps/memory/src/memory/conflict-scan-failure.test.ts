/**
 * conflict-scan-failure.test.ts — 저장 뒤 충돌 검사의 실패 분류(2026-12-08 단계 C 16.8.3, C-M3).
 * 실제 오류 객체만 쓴다: 적재하지 않은 실제 임베더, 실제 차원 불일치 오류, 실제 SQLite 가 던진 오류, 시험 파일이 띄운
 * HTTP 서버를 실제 OllamaClient 판정기로 불러 받은 오류(판정 R83 — 429·5xx·연결 실패는 judge_unavailable, 그 밖의 4xx·
 * 깨진 응답·잘린 응답은 센 실패).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bgem3Embedder, EmbedderNotReadyError } from "../embedding/bge-m3.ts";
import { EmbeddingDimMismatchError } from "../db/vec-dimension-guard.ts";
import { classifyConflictScanFailure, ConflictScanServerError } from "./conflict-scan-failure.ts";
import { OllamaClient } from "../llm/ollama-client.ts";
import {
  ConflictJudgeOutputTruncatedError,
  ConflictJudgeUnavailableError,
  ConflictVerdictParseError,
  createConflictJudge,
} from "./conflict-judge.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function caught(work: () => unknown): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error("오류가 나야 하는데 나지 않았다");
}

describe("classifyConflictScanFailure", () => {
  test("적재하지 않은 실제 임베더 → server_wide / embedder_not_ready", async () => {
    const error = await caught(() => new Bgem3Embedder().embedBatch(["지어낸 문장"]));
    expect(error).toBeInstanceOf(EmbedderNotReadyError);
    expect(classifyConflictScanFailure(error)).toEqual({ klass: "server_wide", reason: "embedder_not_ready" });
  });

  test("EmbeddingDimMismatchError → server_wide / embedding_dim_mismatch", () => {
    expect(classifyConflictScanFailure(new EmbeddingDimMismatchError(384, 1024))).toEqual({
      klass: "server_wide", reason: "embedding_dim_mismatch",
    });
  });

  test("읽기 전용 DB 쓰기(실제 SQLITE_READONLY) → server_wide / database_unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conflict-scan-failure-"));
    dirs.push(dir);
    const path = join(dir, "ro.sqlite");
    const writer = new Database(path);
    writer.run("CREATE TABLE t (x INTEGER)");
    writer.close();
    const reader = new Database(path, { readonly: true });
    const error = await caught(() => reader.run("INSERT INTO t VALUES (1)"));
    reader.close();
    expect((error as { code?: string }).code?.startsWith("SQLITE_READONLY")).toBe(true);
    expect(classifyConflictScanFailure(error)).toEqual({ klass: "server_wide", reason: "database_unavailable" });
  });

  test("그 밖의 SQLite 오류(실제 제약 위반)와 일반 오류 → counted", async () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE t (x INTEGER NOT NULL)");
    const constraint = await caught(() => db.run("INSERT INTO t VALUES (NULL)"));
    db.close();
    expect(classifyConflictScanFailure(constraint)).toEqual({ klass: "counted" });
    expect(classifyConflictScanFailure(new Error("벡터 줄 없음"))).toEqual({ klass: "counted" });
    expect(classifyConflictScanFailure("문자열 오류")).toEqual({ klass: "counted" });
  });

  test("다른 오류가 cause 로 감싸도 cause 를 따라 같은 규칙으로 본다, 순환 cause 에서도 끝난다", async () => {
    const inner = await caught(() => new Bgem3Embedder().embed("지어낸 문장"));
    const wrapped = new Error("바깥 오류", { cause: new Error("가운데 오류", { cause: inner }) });
    expect(classifyConflictScanFailure(wrapped)).toEqual({ klass: "server_wide", reason: "embedder_not_ready" });
    const loop = new Error("순환");
    (loop as { cause?: unknown }).cause = loop;
    expect(classifyConflictScanFailure(loop)).toEqual({ klass: "counted" });
  });

  test("ConflictScanServerError 는 사유와 원인을 이름 붙여 남긴다", () => {
    const cause = new EmbeddingDimMismatchError(384, 1024);
    const error = new ConflictScanServerError("embedding_dim_mismatch", cause);
    expect(error.name).toBe("ConflictScanServerError");
    expect(error.message.startsWith("conflict scan stopped: embedding_dim_mismatch — 임베딩 차원 불일치")).toBe(true);
    expect(error.cause).toBe(cause);
    expect(classifyConflictScanFailure(error)).toEqual({ klass: "server_wide", reason: "embedding_dim_mismatch" });
  });
});

/** 정해진 HTTP 상태나 본문으로 답하는 서버를 띄우고, 그 서버를 부르는 실제 판정기로 한 쌍을 판정해 난 오류를 돌려준다. */
async function judgeError(respond: () => Response): Promise<unknown> {
  const server = Bun.serve({ port: 0, fetch: () => respond() });
  try {
    const { judge } = createConflictJudge(new OllamaClient({ baseUrl: `http://127.0.0.1:${server.port}`, model: "test-judge" }), {
      disabledReason: null, forceJsonFormat: false, maxOutputTokens: 4096, provider: "ollama",
    });
    return await caught(() => judge!({ newText: "가상 등대는 저녁 6시에 켠다.", otherText: "가상 등대는 저녁 8시에 켠다." }, () => true));
  } finally {
    server.stop(true);
  }
}

const chatReply = (content: string, doneReason = "stop") =>
  Response.json({ model: "test-judge", message: { role: "assistant", content }, done: true, done_reason: doneReason });

describe("판정 LLM 오류의 분류(판정 R83)", () => {
  test.each([429, 500, 503])("HTTP %d → server_wide / judge_unavailable", async (status) => {
    const error = await judgeError(() => new Response("지어낸 오류", { status }));
    expect(classifyConflictScanFailure(error)).toEqual({ klass: "server_wide", reason: "judge_unavailable" });
  });

  test("연결 거부 → server_wide / judge_unavailable", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("") });
    const url = `http://127.0.0.1:${server.port}`;
    server.stop(true);
    const { judge } = createConflictJudge(new OllamaClient({ baseUrl: url, model: "test-judge" }), {
      disabledReason: null, forceJsonFormat: false, maxOutputTokens: 4096, provider: "ollama",
    });
    const error = await caught(() => judge!({ newText: "가", otherText: "나" }, () => true));
    expect(classifyConflictScanFailure(error)).toEqual({ klass: "server_wide", reason: "judge_unavailable" });
  });

  test("그 밖의 4xx(400·401·403·404) → counted", async () => {
    for (const status of [400, 401, 403, 404]) {
      const error = await judgeError(() => new Response("지어낸 오류", { status }));
      expect(classifyConflictScanFailure(error)).toEqual({ klass: "counted" });
    }
  });

  test("깨진 응답(다시 묻기 뒤에도) → ConflictVerdictParseError, counted", async () => {
    const error = await judgeError(() => chatReply("모순 같습니다"));
    expect(error).toBeInstanceOf(ConflictVerdictParseError);
    expect(classifyConflictScanFailure(error)).toEqual({ klass: "counted" });
  });

  test("잘린 응답 → ConflictJudgeOutputTruncatedError, counted", async () => {
    const error = await judgeError(() => chatReply('{"verdict":"contra', "length"));
    expect(error).toBeInstanceOf(ConflictJudgeOutputTruncatedError);
    expect(classifyConflictScanFailure(error)).toEqual({ klass: "counted" });
  });

  test("판정기 없음(ConflictJudgeUnavailableError)과 그것을 cause 로 감싼 오류 → judge_unavailable", () => {
    const error = new ConflictJudgeUnavailableError("llm.extractor.enabled 가 false");
    expect(classifyConflictScanFailure(error)).toEqual({ klass: "server_wide", reason: "judge_unavailable" });
    expect(classifyConflictScanFailure(new Error("바깥", { cause: error }))).toEqual({ klass: "server_wide", reason: "judge_unavailable" });
  });
});
