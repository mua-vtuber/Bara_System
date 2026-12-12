/**
 * mcp/usage-recorder.ts — MCP 도구 호출·연결 시작 횟수 기록기 (2026-10-21 mcp-usage-and-guidance spec 8.1).
 *
 * 한 호출당 한 줄 UPSERT 만 한다(동기). 오류면 오류 표에 한 줄 더한다(H1: 걸린 시간·결과 건수·오류 코드). 질문 글·인자·기억 내용은 받지도 기록하지도 않는다(D2).
 *
 * 기록이 실패해도 도구 결과는 그대로 돌려준다(P3) — 이미 실행된 도구를 기록 실패 때문에 실패로 돌리면 AI 가 저장을
 * 다시 시도해 중복 기억이 생긴다. 대신 실패를 숨기지 않는다: console.error 로 크게 남기고, health() 가 실패 횟수·마지막 오류를
 * 돌려주며 숫자 읽기 라우트(GET /api/mcp-usage)가 그것을 같은 응답에 싣는다.
 */
import type { Database } from "bun:sqlite";
import { nowKst, zoneDay } from "../db/store-internal/helpers.ts";
import type { UsageKind, UsageOutcome } from "./usage-categories.ts";
import { USAGE_ERROR_CODES } from "./usage-quality.ts";

export interface McpUsageHealth {
  /** 기록기 생성 시각(서버 시작 무렵). 아래 숫자는 이 시각 이후만 센다 — 재시작하면 0 으로 돌아간다. */
  since: string;
  writeFailures: number;
  lastFailureAt: string | null;
  /** 오류 문구만. 인자·내용은 담지 않는다. */
  lastError: string | null;
  /** 다른 비동기 단계가 연 트랜잭션 안에서 쓴 횟수 — 그 트랜잭션이 되돌려지면 이 기록도 함께 사라질 수 있다(spec 8.3). */
  recordedInsideOpenTransaction: number;
  /** 결과 건수를 세는 도구가 건수 없이 성공 응답을 돌려준 횟수 — 처리기가 건수 붙이기를 빠뜨린 배선 결함이다(0 으로 세지 않았다). */
  resultCountMissing: number;
}

export interface McpUsageEntry {
  /** 토큰에서 나온 adapterId. undefined 면 이름을 지어내지 않고 실패로 센다. */
  client: string | undefined;
  kind: UsageKind;
  name: string;
  outcome: UsageOutcome;
  /** 걸린 시간(밀리초 정수). 없으면 잰 적 없는 줄 — 연결 시작 줄이 그렇다. */
  durationMs?: number;
  /** 돌려준 결과 건수. 건수를 세는 도구의 성공 호출에만 있다. */
  resultCount?: number;
  /** outcome 이 error 일 때의 오류 코드 — mcp/usage-quality.ts 의 USAGE_ERROR_CODES 안의 값. */
  errorCode?: string;
}

const UPSERT_SQL =
  `INSERT INTO mcp_tool_usage_daily
     (day, client, kind, name, outcome, calls, timed_calls, duration_ms_sum, duration_ms_max,
      result_measured_calls, result_rows_sum, empty_result_calls)
   VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(day, client, kind, name, outcome) DO UPDATE SET
     calls = calls + 1,
     timed_calls = timed_calls + excluded.timed_calls,
     duration_ms_sum = duration_ms_sum + excluded.duration_ms_sum,
     duration_ms_max = MAX(duration_ms_max, excluded.duration_ms_max),
     result_measured_calls = result_measured_calls + excluded.result_measured_calls,
     result_rows_sum = result_rows_sum + excluded.result_rows_sum,
     empty_result_calls = empty_result_calls + excluded.empty_result_calls`;

const ERROR_UPSERT_SQL =
  `INSERT INTO mcp_tool_error_daily (day, client, name, code, calls) VALUES (?, ?, ?, ?, 1)
   ON CONFLICT(day, client, name, code) DO UPDATE SET calls = calls + 1`;

export class McpUsageRecorder {
  private readonly since = nowKst();
  private writeFailures = 0;
  private lastFailureAt: string | null = null;
  private lastError: string | null = null;
  private insideOpenTransaction = 0;
  private resultCountMissing = 0;

  /** getDb 는 첫 기록 때 불린다 — 연결을 못 얻으면(저장소 미주입 등) 기록 실패로 드러난다. */
  constructor(private readonly getDb: () => Database) {}

  record(entry: McpUsageEntry): void {
    try {
      if (entry.client === undefined || entry.client === "") {
        throw new Error("adapterId 없음 — 클라이언트 이름을 정할 수 없어 기록하지 않았다");
      }
      const db = this.getDb();
      if (db.inTransaction) this.insideOpenTransaction += 1;
      const day = zoneDay();
      const timed = entry.durationMs !== undefined;
      const measured = entry.resultCount !== undefined;
      if (entry.errorCode !== undefined && !USAGE_ERROR_CODES.includes(entry.errorCode)) {
        throw new Error(`알 수 없는 오류 코드 '${entry.errorCode}' — USAGE_ERROR_CODES 에 없어 기록하지 않았다`);
      }
      db.query(UPSERT_SQL).run(
        day, entry.client, entry.kind, entry.name, entry.outcome,
        timed ? 1 : 0, entry.durationMs ?? 0, entry.durationMs ?? 0,
        measured ? 1 : 0, entry.resultCount ?? 0, entry.resultCount === 0 ? 1 : 0,
      );
      if (entry.errorCode !== undefined) {
        db.query(ERROR_UPSERT_SQL).run(day, entry.client, entry.name, entry.errorCode);
      }
    } catch (error) {
      this.writeFailures += 1;
      this.lastFailureAt = nowKst();
      this.lastError = error instanceof Error ? error.message : String(error);
      console.error(`[mcp-usage] 사용 횟수 기록 실패: ${this.lastError}`);
    }
  }

  /** 건수를 세는 도구가 건수 없이 ok 로 끝났다 — 0 으로 세지 않고 횟수와 로그로 드러낸다. */
  noteResultCountMissing(toolName: string): void {
    this.resultCountMissing += 1;
    console.error(`[mcp-usage] 결과 건수를 세는 도구 '${toolName}' 이 건수 없이 성공 응답을 돌려줬다 — 건수 붙이기가 빠졌다`);
  }

  health(): McpUsageHealth {
    return {
      since: this.since,
      writeFailures: this.writeFailures,
      lastFailureAt: this.lastFailureAt,
      lastError: this.lastError,
      recordedInsideOpenTransaction: this.insideOpenTransaction,
      resultCountMissing: this.resultCountMissing,
    };
  }
}
