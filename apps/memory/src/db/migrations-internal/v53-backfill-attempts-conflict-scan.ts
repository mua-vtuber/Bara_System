/**
 * v53 — 백필 실패 기록 표(backfill_attempts)의 종류 목록에 conflict_scan 을 더한다
 * (2026-12-08 기억 시스템 결점 수정 단계 C 설계 16.7.8, 작업 C-3b).
 *
 * 저장 뒤 문장 단위 충돌 검사의 실패도 추출·캡션과 같은 표·같은 재시도 규칙으로 다시 대상이 된다. SQLite 는 CHECK 를
 * 고칠 수 없어 표를 다시 만든다: 새 표 만들기 → 줄 옮기기 → 옛 표 지우기 → 이름 바꾸기 → 색인. 열·기본 키·외래 키
 * (node_id → knowledge_nodes(id) ON DELETE CASCADE)·색인은 v50 과 같고 kind CHECK 만 넓어진다. 마이그레이션 실행기가
 * 한 트랜잭션으로 감싸므로 중간에 실패하면 옛 표가 그대로 남는다. 옮기는 줄은 v50 CHECK 를 지난 값뿐이라 새 CHECK 를
 * 늘 지난다(값을 바꾸거나 버리는 줄이 없다).
 *
 * 이 표를 가리키는 외래 키가 없어 옛 표를 지워도 다른 표에 영향이 없다. 글 형식 이사(portable/collections.ts)에서
 * 이 표는 "넣지 않는 일시 상태"(since 50)라 열 목록은 그대로다.
 *
 * 동결된 마이그레이션이라 CHECK 목록은 글자 그대로 적는다(store-internal/backfill-attempts-sql.ts 의 목록과 같은 값 —
 * v53 시험이 둘을 대조한다).
 *
 * 같은 이행에서 충돌 판정 결과 기록 표 conflict_judgments 도 만든다(설계 16.10.4, 판정 R80). 판정 결과는 노드가 아니라
 * 글 두 개의 쌍에 딸리므로 노드 metadata 가 아니라 이 표에 둔다. pair_key 는 두 글의 contentHash(claimComparisonKey(글))
 * 둘을 정렬해 '|' 로 이은 값(순서와 무관), judge_model 은 판정 클라이언트 이름, prompt_version 은 판정 문구 버전이다.
 * 판정 전에 찾아 있으면 다시 부르지 않는다. 노드 id 가 없어 휴지통·삭제를 따라 지워지지 않는다(정리 작업은 단계 I 후보).
 * 글 형식 이사는 이 표를 내보내지 않는다(portable/collections.ts EXCLUDED_TABLE_SPECS, since 53).
 */
import type { Migration } from "../migrations.ts";
import { BASELINE_VERSION } from "../baseline-schema.ts";
import { runSqlStatements } from "../sql-statements.ts";

const SQL = `
CREATE TABLE backfill_attempts_v53 (
    kind              TEXT NOT NULL CHECK (kind IN ('extraction', 'caption', 'conflict_scan')),
    target_key        TEXT NOT NULL,
    node_id           INTEGER NOT NULL REFERENCES knowledge_nodes(id) ON DELETE CASCADE,
    input_fingerprint TEXT NOT NULL,
    status            TEXT NOT NULL CHECK (status IN ('retryable_failure', 'terminal_failure')),
    attempt_count     INTEGER NOT NULL,
    next_retry_at     TEXT,
    last_error        TEXT NOT NULL,
    last_attempt_at   TEXT NOT NULL,
    PRIMARY KEY (kind, target_key)
);
INSERT INTO backfill_attempts_v53
    (kind, target_key, node_id, input_fingerprint, status, attempt_count, next_retry_at, last_error, last_attempt_at)
  SELECT kind, target_key, node_id, input_fingerprint, status, attempt_count, next_retry_at, last_error, last_attempt_at
    FROM backfill_attempts;
DROP TABLE backfill_attempts;
ALTER TABLE backfill_attempts_v53 RENAME TO backfill_attempts;
CREATE INDEX IF NOT EXISTS idx_backfill_attempts_block ON backfill_attempts(kind, status, next_retry_at);
CREATE TABLE IF NOT EXISTS conflict_judgments (
    pair_key       TEXT NOT NULL,
    judge_model    TEXT NOT NULL,
    prompt_version INTEGER NOT NULL,
    verdict        TEXT NOT NULL CHECK (verdict IN ('contradiction', 'compatible')),
    judged_at      TEXT NOT NULL,
    PRIMARY KEY (pair_key, judge_model, prompt_version)
);
`;

export const v53BackfillAttemptsConflictScan: Migration = {
  version: BASELINE_VERSION + 6,
  name: "backfill-attempts-conflict-scan",
  up: (db) => runSqlStatements(db, SQL, "v53-backfill-attempts-conflict-scan"),
};
