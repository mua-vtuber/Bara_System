/**
 * backup-verify.ts — 백업 스냅샷 파일 검증과 해시(단계 G 설계 2.2·2.3).
 *
 * 일꾼(snapshot-worker.ts)이 스냅샷을 뜬 뒤 이 함수들을 부른다. 시험은 일꾼 없이 직접 부른다.
 * 검증 순서: 스냅샷을 읽기 전용으로 열고 sqlite-vec 를 올림 → `PRAGMA quick_check` = "ok" →
 * 스키마 버전 = 기대값 → 모든 표 `COUNT(*)` → 비교 표마다
 * `min(before, after) ≤ snapshot ≤ max(before, after)`.
 *
 * 실패는 어느 단계에서 났는지(`SnapshotStage`)를 붙인 `SnapshotJobError` 로 던진다. 빈 결과나
 * 기본값으로 바꾸지 않는다.
 */
import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";
import { PublicFailureError, type PublicFailureDetail } from "./public-reason.ts";

export interface SnapshotVerification {
  quickCheck: "ok";
  schemaVersion: number;
  /** sqlite_master 의 모든 표(sqlite_% 제외, 가상 표와 그 그림자 표 포함)의 행 수. */
  tableCounts: Record<string, number>;
  /** 비교 표마다 스냅샷 전 원본 수, 스냅샷 수, 스냅샷 뒤 원본 수. */
  comparedTables: Record<string, { before: number; snapshot: number; after: number }>;
  /** 검증을 마친 시각(ISO). */
  verifiedAt: string;
}

export type SnapshotStage =
  | "count"
  | "vacuum"
  | "open"
  | "quick-check"
  | "schema"
  | "count-mismatch"
  | "hash"
  | "zip"
  | "worker"
  | "timeout";

/**
 * 스냅샷 일이 실패했다. `stage` 가 어느 단계에서 멈췄는지 알려 준다. `message` 는 서버 로그용 원문(경로 포함),
 * `detail` 은 바깥용 재료(고정 문장·원인 오류·파일 경로, public-reason.ts). 바깥 재료는 필수다 — 빠뜨리면
 * 바깥 이유가 "예상 밖 오류"로만 나가 무엇이 멈췄는지 알 수 없다.
 */
export class SnapshotJobError extends PublicFailureError {
  constructor(
    readonly stage: SnapshotStage,
    message: string,
    detail: PublicFailureDetail,
  ) {
    super(message, detail);
    this.name = "SnapshotJobError";
  }
}

/** 실패가 아니다 — 중단 신호(서버 종료·요청 끊김)로 멈췄다. 만들던 파일은 지운 뒤 던진다. */
export class SnapshotJobAborted extends Error {
  constructor(message = "스냅샷 일이 중단 신호로 멈췄다") {
    super(message);
    this.name = "SnapshotJobAborted";
  }
}

/** 표 이름을 SQL 식별자로 감싼다(큰따옴표 안의 큰따옴표는 두 번). */
function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * 문장 하나를 만들어 돌리고 바로 정리(finalize)한다. 이 파일은 `db.query`(연결의 문장 저장소)도,
 * 정리하지 않는 `db.prepare` 도 쓰지 않는다. Bun 1.3.6 은 저장소가 넘치면 옛 문장을 정리하지 않고
 * 버리고, 정리되지 않은 문장이 하나라도 남으면 연결을 닫아도 SQLite 가 파일 손잡이를 쥐고 있다.
 * 그러면 Windows 에서 검증한 스냅샷을 지우거나 다시 뜰 수 없다(EBUSY, 표 30개 세기에서 실측).
 */
function withStatement<T>(db: Database, sql: string, run: (stmt: ReturnType<Database["prepare"]>) => T): T {
  const stmt = db.prepare(sql);
  try {
    return run(stmt);
  } finally {
    stmt.finalize();
  }
}

/** 열린 연결에서 주어진 표들의 행 수를 센다. 없는 표면 SQLite 오류가 그대로 올라간다. */
export function countTables(db: Database, tables: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    counts[table] = withStatement(db, `SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`, (st) => (st.get() as { n: number }).n);
  }
  return counts;
}

/**
 * 스냅샷의 schema_version(가장 큰 version). db/migrations.ts 의 `getAppliedSchemaVersion` 과 같은 질의다.
 * 그 함수를 부르지 않는 이유: 그 함수는 `db.prepare` 로 만든 문장을 정리하지 않아 위 `withStatement` 설명의
 * 파일 손잡이 문제를 그대로 남긴다.
 */
function readSchemaVersion(db: Database): number | null {
  return withStatement(db, "SELECT MAX(version) AS v FROM schema_version", (st) => (st.get() as { v: number | null }).v);
}

/** sqlite_master 의 모든 표 이름(sqlite_% 내부 표 제외, 가상 표 포함), 이름순. */
function listAllTables(db: Database): string[] {
  const rows = withStatement(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name",
    (st) => st.all() as { name: string }[],
  );
  return rows.map((r) => r.name);
}

/**
 * 스냅샷 파일을 검증한다. `bracket` 은 비교 표마다 스냅샷 전·후에 원본에서 센 행 수.
 * 통과하면 검증 기록을, 아니면 단계 이름이 붙은 `SnapshotJobError` 를 던진다.
 */
export function verifySnapshotFile(
  path: string,
  expectedSchemaVersion: number,
  bracket: Record<string, { before: number; after: number }>,
): SnapshotVerification {
  let db: Database;
  try {
    db = new Database(path, { readonly: true });
  } catch (e) {
    throw new SnapshotJobError("open", `스냅샷 파일을 열 수 없다(${path}): ${(e as Error).message}`, {
      publicMessage: "스냅샷 파일을 열 수 없다", path, cause: e,
    });
  }
  try {
    try {
      sqliteVec.load(db);
    } catch (e) {
      throw new SnapshotJobError("open", `스냅샷에 sqlite-vec 를 올릴 수 없다(${path}): ${(e as Error).message}`, {
        publicMessage: "스냅샷에 sqlite-vec 를 올릴 수 없다", path, cause: e,
      });
    }

    let checks: { quick_check: string }[];
    try {
      checks = withStatement(db, "PRAGMA quick_check", (st) => st.all() as { quick_check: string }[]);
    } catch (e) {
      throw new SnapshotJobError("quick-check", `스냅샷 quick_check 실행 실패(${path}): ${(e as Error).message}`, {
        publicMessage: "스냅샷 quick_check 실행 실패", path, cause: e,
      });
    }
    if (checks.length !== 1 || checks[0]?.quick_check !== "ok") {
      const detail = checks.slice(0, 3).map((c) => c.quick_check).join(" / ");
      throw new SnapshotJobError("quick-check", `스냅샷 quick_check 가 ok 가 아니다(${path}): ${detail}`, {
        publicMessage: "스냅샷 quick_check 가 ok 가 아니다", path,
      });
    }

    let schemaVersion: number | null;
    try {
      schemaVersion = readSchemaVersion(db);
    } catch (e) {
      throw new SnapshotJobError("schema", `스냅샷의 schema_version 을 읽을 수 없다(${path}): ${(e as Error).message}`, {
        publicMessage: "스냅샷의 schema_version 을 읽을 수 없다", path, cause: e,
      });
    }
    if (schemaVersion !== expectedSchemaVersion) {
      throw new SnapshotJobError(
        "schema",
        `스냅샷 스키마 버전 ${String(schemaVersion)} 이 기대값 ${expectedSchemaVersion} 과 다르다(${path})`,
        { publicMessage: `스냅샷 스키마 버전 ${String(schemaVersion)} 이 기대값 ${expectedSchemaVersion} 과 다르다`, path },
      );
    }

    let tableCounts: Record<string, number>;
    try {
      tableCounts = countTables(db, listAllTables(db));
    } catch (e) {
      throw new SnapshotJobError("quick-check", `스냅샷 표 행 수 세기 실패(${path}): ${(e as Error).message}`, {
        publicMessage: "스냅샷 표 행 수 세기 실패", path, cause: e,
      });
    }

    const comparedTables: SnapshotVerification["comparedTables"] = {};
    for (const [table, { before, after }] of Object.entries(bracket)) {
      const snapshot = tableCounts[table];
      if (snapshot === undefined) {
        throw new SnapshotJobError("count-mismatch", `비교 표 ${table} 가 스냅샷에 없다(${path})`, {
          publicMessage: `비교 표 ${table} 가 스냅샷에 없다`, path,
        });
      }
      if (snapshot < Math.min(before, after) || snapshot > Math.max(before, after)) {
        throw new SnapshotJobError(
          "count-mismatch",
          `비교 표 ${table} 의 스냅샷 행 수 ${snapshot} 이 원본 전 ${before}·후 ${after} 사이에 없다`,
          { publicMessage: `비교 표 ${table} 의 스냅샷 행 수 ${snapshot} 이 원본 전 ${before}·후 ${after} 사이에 없다` },
        );
      }
      comparedTables[table] = { before, snapshot, after };
    }

    return {
      quickCheck: "ok",
      schemaVersion,
      tableCounts,
      comparedTables,
      verifiedAt: new Date().toISOString(),
    };
  } finally {
    db.close();
  }
}

/**
 * 스냅샷 한 번 뜨기(`attempt`)를 돌린다. 비교 표 행 수가 범위 밖(`count-mismatch`)이면 만든 파일을 지우고
 * (`discard`) 최대 `retries` 번 다시 뜬다. 다시 뜬 것도 범위 밖이면 그 count-mismatch 를 던진다. 다른 실패는
 * 다시 뜨지 않고 바로 던진다. 일꾼(snapshot-worker.ts)이 `SNAPSHOT_COUNT_RETRY` 로 부른다.
 */
export function retryOnCountMismatch<T>(retries: number, attempt: () => T, discard: () => void): T {
  for (let tried = 0; ; tried++) {
    try {
      return attempt();
    } catch (e) {
      const again = e instanceof SnapshotJobError && e.stage === "count-mismatch" && tried < retries;
      if (!again) throw e;
      discard();
    }
  }
}

/**
 * 파일의 sha256(16진수 소문자). 파일 전체를 메모리에 올리지 않고 조각 단위로 읽는다.
 * `for await` 대신 읽개(reader)를 직접 돌린다 — 대시보드 타입 검사(DOM 형)의 ReadableStream 에는
 * 비동기 반복 형이 없어 `for await` 가 TS2504 로 거절되기 때문이다(동작은 같다).
 */
export async function sha256OfFile(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  const reader = Bun.file(path).stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hasher.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return hasher.digest("hex");
}
