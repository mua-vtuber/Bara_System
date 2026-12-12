/**
 * eval/ops-like/settings-override.ts — 평가 한 바퀴에만 쓰는 설정 덮어쓰기(단계 H2).
 *
 * 기준값을 바꿔 가며 잴 때 운영 기본값(MEMORY_DEFAULTS)을 고치지 않고, 평가가 띄우는 서버의 설정 사본만
 * 바꾼다(eval-server.ts evalSettings 가 MEMORY_DEFAULTS 를 structuredClone 한 뒤 이 함수를 건다). 예:
 * { "search": { "resultFloor": { "absolute": 0.46, "rerankerAbsolute": 0.001 } }, "reranker": { "topK_input": 20 } }.
 *
 * 덮어쓰기는 이미 있는 칸에만 건다. 없는 칸 이름이나 형이 다른 값은 그 칸 경로를 적은 오류로 멈춘다 —
 * 철자가 틀린 칸이 조용히 무시되어 "바꿨다고 생각한 값이 안 바뀐 측정"이 나오지 않게 한다.
 * 값의 범위(예: 0~1)는 여기서 보지 않는다. 서버가 시작할 때 운영과 같은 검사(resolveRerankerResultFloor 등)를 거친다.
 */

export type SettingsOverride = Readonly<Record<string, unknown>>;

export class OpsEvalSettingsOverrideError extends Error {
  constructor(path: string, problem: string) {
    super(`평가 설정 덮어쓰기 오류 — ${path}: ${problem}`);
    this.name = "OpsEvalSettingsOverrideError";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function kindOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/**
 * target(설정 사본) 위에 override 를 칸 단위로 덮어쓴다. target 을 직접 고친다.
 * 객체 칸은 안으로 들어가 칸마다 덮어쓰고, 그 밖의 칸은 같은 형의 값으로 통째로 바꾼다.
 */
export function applySettingsOverride(target: Record<string, unknown>, override: SettingsOverride, path = "settings"): void {
  if (!isPlainObject(override)) throw new OpsEvalSettingsOverrideError(path, "덮어쓰기 값은 객체여야 함");
  for (const [key, value] of Object.entries(override)) {
    const at = `${path}.${key}`;
    if (!Object.hasOwn(target, key)) throw new OpsEvalSettingsOverrideError(at, "설정에 없는 칸");
    const current = target[key];
    if (isPlainObject(current)) {
      if (!isPlainObject(value)) throw new OpsEvalSettingsOverrideError(at, `객체 칸인데 ${kindOf(value)} 값을 줌`);
      applySettingsOverride(current, value, at);
      continue;
    }
    if (kindOf(current) !== kindOf(value)) {
      throw new OpsEvalSettingsOverrideError(at, `지금 값의 형은 ${kindOf(current)} 인데 ${kindOf(value)} 값을 줌`);
    }
    target[key] = value;
  }
}
