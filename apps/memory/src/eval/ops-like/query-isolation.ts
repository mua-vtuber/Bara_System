/**
 * eval/ops-like/query-isolation.ts — 문항 결과가 앞 문항 조회에 기대지 않게 하는 되돌리기.
 *
 * 왜 필요한가: 운영 검색은 응답을 다 만든 뒤 응답에 실은 노드의 접근 기록을 고친다
 * (server-internal/routes/search-service.ts touchReturnedNodes → db/store-internal/
 * node-repo-lifecycle-mixin.ts touchNodesBatch: last_accessed_at = 지금, access_count + 1).
 * 검색기(memory/retriever.ts)는 DB 에 쓰지 않는다.
 * 접근 시각은 다음 검색의 최근성(recency)·시간 감쇠 중요도(effectiveImportance) 점수에 들어가므로,
 * 앞 문항이 건드린 노드가 뒤 문항의 상위 후보로 밀려 올라온다. 그래서 문항 순서나 앞 문항 결과가
 * 조금만 달라져도 뒤 문항 결과가 줄줄이 달라졌다(2026-12-08 결정성 수정, A-report "결정성 수정" 절).
 *
 * 처방: 저장 단계가 끝난 직후 knowledge_nodes 의 "검색이 쓰는 칸"을 찍어 두고, 조회 한 번마다 그
 * 상태로 되돌린다. 이 파일이 조회 단계에서 DB 에 쓰는 유일한 곳이다(저장 단계의 유일한 쓰기는
 * save-phase.ts 의 shiftWriteTimes).
 *
 * 되돌린 뒤에는 knowledge_nodes 행 전체(모든 칸)의 지문을 저장 직후 지문과 견준다. 운영 코드가
 * 조회 중에 다른 칸을 쓰거나 행을 더하게 바뀌면 조용히 지나가지 않고 이름 붙인 오류로 멈춘다 —
 * 그때는 SEARCH_WRITTEN_COLUMNS 를 그 변화에 맞게 고쳐야 한다.
 *
 * 서버 검색 캐시(memory/search-cache.ts)는 접근 기록 변화로 무효화되지 않는다(touchNodesBatch 는
 * dbRevision 을 올리지 않는다). 되돌리기도 같은 이유로 캐시를 건드리지 않는데, 모든 조회가 같은
 * "저장 직후 상태"에서 시작하므로 캐시가 내주는 결과도 그 상태에서 계산된 것뿐이다.
 */

import type { Database } from "bun:sqlite";
import type { EvalServer } from "./eval-server.ts";

/** 운영 검색(touchNodesBatch)이 쓰는 knowledge_nodes 칸. 조회 사이에 이 칸만 되돌린다. */
export const SEARCH_WRITTEN_COLUMNS = ["last_accessed_at", "access_count"] as const;

export class OpsEvalIsolationError extends Error {
  constructor(detail: string) {
    super(`평가 조회 되돌리기 실패 — ${detail}`);
    this.name = "OpsEvalIsolationError";
  }
}

interface WrittenRow {
  id: number;
  last_accessed_at: string;
  access_count: number;
}

/** 저장 직후 상태 — 되돌릴 값과 행 전체 지문. */
export interface QueryBaseline {
  rows: WrittenRow[];
  fingerprint: string;
}

/** knowledge_nodes 행 전체(모든 칸, id 순)의 지문. */
function tableFingerprint(db: Database): { count: number; hash: string } {
  const rows = db.query("SELECT * FROM knowledge_nodes ORDER BY id").all();
  return { count: rows.length, hash: String(Bun.hash(JSON.stringify(rows))) };
}

/** 저장 단계가 끝난 직후 한 번 부른다. */
export function captureQueryBaseline(db: Database): QueryBaseline {
  const rows = db
    .query(`SELECT id, ${SEARCH_WRITTEN_COLUMNS.join(", ")} FROM knowledge_nodes ORDER BY id`)
    .all() as WrittenRow[];
  const fp = tableFingerprint(db);
  return { rows, fingerprint: `${fp.count}:${fp.hash}` };
}

/**
 * 검색이 쓴 칸을 저장 직후 값으로 되돌리고, 행 전체가 저장 직후와 같은지 확인한다.
 * 조회 호출(search_memory·REST /search·recall_context·get_profile) 한 번 앞마다 부른다.
 */
export function restoreQueryBaseline(db: Database, baseline: QueryBaseline): void {
  const update = db.prepare(
    `UPDATE knowledge_nodes SET ${SEARCH_WRITTEN_COLUMNS.map((c, i) => `${c} = ?${i + 1}`).join(", ")}
     WHERE id = ?${SEARCH_WRITTEN_COLUMNS.length + 1}`,
  );
  db.transaction(() => {
    for (const r of baseline.rows) update.run(r.last_accessed_at, r.access_count, r.id);
  })();
  const fp = tableFingerprint(db);
  const now = `${fp.count}:${fp.hash}`;
  if (now !== baseline.fingerprint) {
    throw new OpsEvalIsolationError(
      `되돌린 뒤 knowledge_nodes 가 저장 직후와 다름(행 수·지문 ${baseline.fingerprint} → ${now}). ` +
        `조회가 ${SEARCH_WRITTEN_COLUMNS.join("·")} 밖의 칸을 쓰거나 행을 더한 것 — SEARCH_WRITTEN_COLUMNS 를 다시 확인할 것`,
    );
  }
}

/**
 * 조회 단계용 서버 손잡이 — 도구 호출·HTTP 요청 한 번 앞마다 저장 직후 상태로 되돌린다.
 * 그래서 문항마다, 그리고 한 문항 안의 index·full·REST 호출마다 같은 DB 상태에서 검색이 시작된다.
 */
export function withQueryIsolation(server: EvalServer, baseline: QueryBaseline): EvalServer {
  return {
    ...server,
    async callTool(name, args) {
      restoreQueryBaseline(server.db, baseline);
      return server.callTool(name, args);
    },
    async postJson(path, body, as) {
      restoreQueryBaseline(server.db, baseline);
      return server.postJson(path, body, as);
    },
  };
}
