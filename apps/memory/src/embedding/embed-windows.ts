/**
 * embedding/embed-windows.ts — 긴 글을 일정 토큰 길이의 구간으로 나누고, 구간 벡터를 한 벡터로 합친다.
 *
 * 모델 안의 어텐션 표는 길이²로 커진다. 약 1,000토큰까지는 추론 시간이 길이에 비례하지만 그 뒤로는 토큰당 시간이 계속
 * 늘어, 8,000토큰을 한 번에 넣으면 토큰당 약 5배가 든다(2026-12-25 실측). 추론 한 번은 서버의 이벤트 루프도 붙잡으므로
 * 긴 원문 하나를 저장하는 동안 다른 요청까지 멈춘다. 구간마다 따로 추론하면 시간이 길이에 비례하고, 구간 사이에 다른
 * 요청이 처리된다. 글자 수와 무관한 순수 계산만 두고, 모델 호출은 bge-m3.ts 가 한다.
 */

/**
 * 토큰 `total` 개를 `windowTokens` 이하 구간들로 고르게 나눈 [시작, 끝) 목록. 마지막 구간만 아주 짧아지면 몇 토큰짜리
 * 자투리가 한 구간으로 벡터에 섞이므로, 구간 수를 먼저 정하고 길이를 고르게 한다.
 */
export function embedWindowRanges(total: number, windowTokens: number): Array<[start: number, end: number]> {
  if (!Number.isInteger(windowTokens) || windowTokens < 1) {
    throw new Error(`embedWindowRanges: windowTokens 는 1 이상의 정수여야 한다(받은 값: ${windowTokens})`);
  }
  const count = Math.max(1, Math.ceil(total / windowTokens));
  return Array.from({ length: count }, (_, i) => [
    Math.floor((i * total) / count),
    Math.floor(((i + 1) * total) / count),
  ]);
}

/** 구간 벡터(길이 1)를 토큰 수로 가중 평균한 뒤 길이 1 로 맞춘 벡터. */
export function poolWindowVectors(vectors: readonly Float32Array[], weights: readonly number[]): Float32Array {
  const first = vectors[0];
  if (first === undefined || vectors.length !== weights.length) {
    throw new Error(`poolWindowVectors: 벡터 ${vectors.length}개와 가중치 ${weights.length}개가 맞지 않는다`);
  }
  const sum = new Float64Array(first.length);
  vectors.forEach((vector, index) => {
    const weight = weights[index]!;
    for (let i = 0; i < sum.length; i++) sum[i]! += vector[i]! * weight;
  });
  const norm = Math.sqrt(sum.reduce((acc, x) => acc + x * x, 0));
  if (!(norm > 0)) throw new Error("poolWindowVectors: 구간 벡터의 합이 0 이라 방향을 정할 수 없다");
  return Float32Array.from(sum, (x) => x / norm);
}
