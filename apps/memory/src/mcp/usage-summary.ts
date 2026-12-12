/**
 * mcp/usage-summary.ts — 사용 횟수 줄을 클라이언트별 지표로 요약하는 순수 함수 (2026-10-21 spec 9.1).
 *
 * DB·시계를 모르고 줄(fixture 가능)과 분류 맵만 받는다. 분모가 0 인 비율은 0 으로 채우지 않고 null 이다(없는 값을 있는 값처럼 보이지 않게).
 */
import { HANDSHAKE_NAME, TOOL_USAGE_CATEGORIES, type ToolUsageCategory, type UsageKind, type UsageOutcome } from "./usage-categories.ts";

export interface McpUsageRow {
  day: string;
  client: string;
  kind: UsageKind;
  name: string;
  outcome: UsageOutcome;
  calls: number;
  /** v54 에서 더한 칸 — 옛 줄은 전부 0(재지 않음). */
  timed_calls: number;
  duration_ms_sum: number;
  duration_ms_max: number;
  result_measured_calls: number;
  result_rows_sum: number;
  empty_result_calls: number;
}

/** 도구 하나의 질 지표. 분모가 0 이면 null — 재지 않은 줄을 0 으로 채우지 않는다. */
export interface McpToolQuality {
  timedCalls: number;
  avgDurationMs: number | null;
  maxDurationMs: number | null;
  resultMeasuredCalls: number;
  avgResultRows: number | null;
  emptyResultShare: number | null;
}

export interface McpClientUsageSummary {
  client: string;
  /** 줄이 하나라도 있는 날 수(도구 호출 또는 연결 시작). */
  activeDays: number;
  handshakes: number;
  calls: Record<ToolUsageCategory, number>;
  /** 결과가 error 인 도구 호출 수. */
  errors: number;
  /** save 가 0 이면 null. */
  recallPerSave: number | null;
  /** 활동한 날 중 찾기 호출이 1회 이상 있던 날의 비율. activeDays 가 0 이면 null. */
  recallDayShare: number | null;
  /** 연결 시작이 0 이면 null. */
  recallPerHandshake: number | null;
  guidePerHandshake: number | null;
  /** 분류 맵에 없는 도구 이름(어느 분류에도 세지 않았다). */
  uncategorized: string[];
  /** 도구 이름별 걸린 시간·결과 건수·빈 결과 비율(도구 호출 줄만, ok·error 합쳐 시간, 결과 건수는 잰 호출만). */
  quality: Record<string, McpToolQuality>;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function emptyCalls(): Record<ToolUsageCategory, number> {
  return Object.fromEntries(TOOL_USAGE_CATEGORIES.map((c) => [c, 0])) as Record<ToolUsageCategory, number>;
}

interface Accumulator {
  days: Set<string>;
  recallDays: Set<string>;
  handshakes: number;
  calls: Record<ToolUsageCategory, number>;
  errors: number;
  uncategorized: Set<string>;
  quality: Map<string, { timed: number; sum: number; max: number; measured: number; rows: number; empty: number }>;
}

export function summarizeMcpUsage(
  rows: readonly McpUsageRow[],
  categories: Readonly<Record<string, ToolUsageCategory>>,
): McpClientUsageSummary[] {
  const byClient = new Map<string, Accumulator>();
  for (const row of rows) {
    let acc = byClient.get(row.client);
    if (acc === undefined) {
      acc = { days: new Set(), recallDays: new Set(), handshakes: 0, calls: emptyCalls(), errors: 0, uncategorized: new Set(), quality: new Map() };
      byClient.set(row.client, acc);
    }
    acc.days.add(row.day);
    if (row.kind === "handshake") {
      if (row.name === HANDSHAKE_NAME) acc.handshakes += row.calls;
      continue;
    }
    if (row.outcome === "error") acc.errors += row.calls;
    const q = acc.quality.get(row.name) ?? { timed: 0, sum: 0, max: 0, measured: 0, rows: 0, empty: 0 };
    q.timed += row.timed_calls;
    q.sum += row.duration_ms_sum;
    q.max = Math.max(q.max, row.duration_ms_max);
    q.measured += row.result_measured_calls;
    q.rows += row.result_rows_sum;
    q.empty += row.empty_result_calls;
    acc.quality.set(row.name, q);
    const category = categories[row.name];
    if (category === undefined) {
      acc.uncategorized.add(row.name);
      continue;
    }
    acc.calls[category] += row.calls;
    if (category === "recall") acc.recallDays.add(row.day);
  }
  return [...byClient.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([client, acc]) => ({
      client,
      activeDays: acc.days.size,
      handshakes: acc.handshakes,
      calls: acc.calls,
      errors: acc.errors,
      recallPerSave: ratio(acc.calls.recall, acc.calls.save),
      recallDayShare: ratio(acc.recallDays.size, acc.days.size),
      recallPerHandshake: ratio(acc.calls.recall, acc.handshakes),
      guidePerHandshake: ratio(acc.calls.guide, acc.handshakes),
      uncategorized: [...acc.uncategorized].sort(),
      quality: Object.fromEntries([...acc.quality.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, q]) => [name, {
        timedCalls: q.timed,
        avgDurationMs: ratio(q.sum, q.timed),
        maxDurationMs: q.timed === 0 ? null : q.max,
        resultMeasuredCalls: q.measured,
        avgResultRows: ratio(q.rows, q.measured),
        emptyResultShare: ratio(q.empty, q.measured),
      }])),
    }));
}
