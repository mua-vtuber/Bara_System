/**
 * v54 — MCP 사용 기록에 "질" 더하기 (2026-12-08 결점 6-2, 작업 H1).
 *
 * (가) mcp_tool_usage_daily 에 칸 여섯을 더한다(기존 줄은 지우거나 다시 만들지 않는다). 옛 줄은 전부 0 이다:
 *   timed_calls            걸린 시간을 잰 호출 수. 0 은 "재지 않음"이지 "0초"가 아니다.
 *   duration_ms_sum        잰 호출의 걸린 시간 합(밀리초)
 *   duration_ms_max        그날 가장 오래 걸린 한 번
 *   result_measured_calls  결과 건수를 잰 호출 수(결과 건수를 세는 도구의 ok 호출만)
 *   result_rows_sum        잰 호출이 돌려준 결과 건수의 합
 *   empty_result_calls     결과 건수가 0 이었던 호출 수
 * (나) mcp_tool_error_daily — 오류 코드별 횟수. 기본 키에 코드를 넣으려면 기존 표를 다시 만들어야 해서 따로 둔다.
 *   code 에 CHECK 목록을 걸지 않는다: 코드 집합은 코드에서 늘어나는데 마이그레이션은 동결이라 목록이 어긋난다.
 *   쓸 수 있는 값은 mcp/usage-quality.ts 의 USAGE_ERROR_CODES 이고 시험이 고정한다.
 * 질문 글·인자·기억 내용·오류 message 를 담는 칸은 없다(사생활).
 */
import type { Migration } from "../migrations.ts";
import { BASELINE_VERSION } from "../baseline-schema.ts";
import { runSqlStatements } from "../sql-statements.ts";

const SQL = `
ALTER TABLE mcp_tool_usage_daily ADD COLUMN timed_calls INTEGER NOT NULL DEFAULT 0 CHECK (timed_calls >= 0);
ALTER TABLE mcp_tool_usage_daily ADD COLUMN duration_ms_sum INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms_sum >= 0);
ALTER TABLE mcp_tool_usage_daily ADD COLUMN duration_ms_max INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms_max >= 0);
ALTER TABLE mcp_tool_usage_daily ADD COLUMN result_measured_calls INTEGER NOT NULL DEFAULT 0 CHECK (result_measured_calls >= 0);
ALTER TABLE mcp_tool_usage_daily ADD COLUMN result_rows_sum INTEGER NOT NULL DEFAULT 0 CHECK (result_rows_sum >= 0);
ALTER TABLE mcp_tool_usage_daily ADD COLUMN empty_result_calls INTEGER NOT NULL DEFAULT 0 CHECK (empty_result_calls >= 0);

CREATE TABLE IF NOT EXISTS mcp_tool_error_daily (
    day     TEXT NOT NULL,
    client  TEXT NOT NULL,
    name    TEXT NOT NULL,
    code    TEXT NOT NULL,
    calls   INTEGER NOT NULL CHECK (calls > 0),
    PRIMARY KEY (day, client, name, code)
);
`;

export const v54McpToolUsageQuality: Migration = {
  version: BASELINE_VERSION + 7,
  name: "mcp-tool-usage-quality",
  up: (db) => runSqlStatements(db, SQL, "v54-mcp-tool-usage-quality"),
};
