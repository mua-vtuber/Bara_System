import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ONNX_THREADS_ENV, onnxSessionOptions } from "./onnx-session-options.ts";

test("정하지 않으면 ONNX Runtime 기본값을 그대로 쓴다", () => {
  expect(onnxSessionOptions({})).toEqual({});
  expect(onnxSessionOptions({ [ONNX_THREADS_ENV]: "  " })).toEqual({});
});

test("정한 수를 스레드 수로 넘긴다", () => {
  expect(onnxSessionOptions({ [ONNX_THREADS_ENV]: "4" })).toEqual({ intraOpNumThreads: 4 });
});

test("1 이상의 정수가 아니면 변수 이름을 밝힌 오류를 낸다", () => {
  for (const raw of ["0", "-1", "2.5", "네 개", "4x"]) {
    expect(() => onnxSessionOptions({ [ONNX_THREADS_ENV]: raw })).toThrow(ONNX_THREADS_ENV);
  }
});

test("모델을 올리는 네 곳이 모두 이 값을 넘긴다", () => {
  for (const rel of ["./bge-m3.ts", "./siglip2.ts", "./siglip2-text.ts", "../memory/reranker.ts"]) {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    expect(src, rel).toContain("session_options: onnxSessionOptions()");
  }
});
