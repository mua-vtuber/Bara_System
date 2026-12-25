/**
 * embedding/onnx-session-options.ts — 로컬 ONNX 모델(글·이미지 임베딩, 리랭커)이 쓰는 CPU 스레드 수.
 *
 * ONNX Runtime 은 스레드 수를 안 정하면 모델마다 물리 코어 수만큼 만든다. 프로세스 여럿이 한 PC 에서 동시에 모델을 쓰면
 * (테스트 병렬 실행, 여러 에이전트의 동시 작업) 스레드가 코어 수의 몇 배로 늘어 서로를 기다리며 CPU 만 태운다. 그때
 * BARA_ONNX_THREADS 로 프로세스마다 쓸 수를 정한다. 정하지 않으면 지금까지와 똑같이 ONNX Runtime 이 정한다.
 */
export const ONNX_THREADS_ENV = "BARA_ONNX_THREADS";

/** transformers.js 의 `session_options` 로 그대로 넘기는 값. 정하지 않았으면 빈 객체(ONNX Runtime 기본값). */
export function onnxSessionOptions(
  env: Record<string, string | undefined> = process.env,
): { intraOpNumThreads?: number } {
  const raw = env[ONNX_THREADS_ENV]?.trim();
  if (!raw) return {};
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${ONNX_THREADS_ENV} 는 1 이상의 정수여야 한다(받은 값: ${raw})`);
  }
  return { intraOpNumThreads: Number(raw) };
}
