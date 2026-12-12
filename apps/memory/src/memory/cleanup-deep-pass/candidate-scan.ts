/**
 * candidate-scan.ts — 정리 후보를 "걸러낸 뒤에" 상한으로 자르는 공용 훑기 도우미.
 *
 * 왜 필요한가: 정리 후보 쿼리가 SQL `LIMIT n` 으로 먼저 자른 뒤, 그 n 개를 JS(이름 거르기·정규식
 * 판정)나 결과 원장(`filterCandidatesByLedger`)으로 걸러 왔다. 앞쪽 n 개가 매번 걸러지면(이미 처리됨,
 * 조건 미달) 뒤쪽 노드는 정렬상 영영 앞 n 개에 못 들어 후보가 될 수 없다. 이 도우미는 정렬 키
 * 기준 쪽(page)으로 읽으며 쪽마다 거르고, 받아들인 후보가 `limit` 개 차거나 끝까지 읽으면 멈춘다.
 *
 * 커서 규칙 (설계 8.1, 판정 R67 M5):
 *   1. 커서는 마지막으로 "읽은" 행의 (정렬 값, id) 다. 받아들인 행 기준이면 걸러진 행 뒤에서 같은 쪽을
 *      다시 읽어 끝나지 않을 수 있다.
 *   2. 정렬 값이 계산식이라 훑는 도중 바뀔 수 있는 단계(`mutable`)는 훑기 전체를 한 동기 실행 안에서
 *      끝낸다. 동기 갈래의 `accept` 는 값을 바로 돌려주므로 쪽 사이에 `await` 가 끼어들 수 없다.
 *   3. `accept` 가 비동기인 단계는 바뀌지 않는 키(id·생성 시각, `immutable`)로만 정렬한다. 비동기
 *      갈래의 형이 `sortKind: "immutable"` 만 받아 이것을 강제한다.
 *
 * OFFSET 을 쓰지 않는다 — 호출처의 `fetchPage` 가 커서보다 뒤 행만 SQL 로 읽어 온다.
 */

/** 정렬 값의 종류. immutable = id·생성 시각처럼 훑는 중 안 바뀜. mutable = 접근순 계산식처럼 바뀔 수 있음. */
export type CandidateSortKind = "immutable" | "mutable";

/** 쪽 크기 단일 출처(설계 13장 Q5). 쪽 조회는 최대 ceil(대상 수 / 이 값) 번이다. */
export const CANDIDATE_SCAN_PAGE_SIZE = 200;

/** 읽은 행이 커서가 되려면 가져야 하는 두 값. */
export interface ScanRow {
  id: number;
  /** 정렬 값(숫자 또는 문자열). SQL 정렬식의 값과 같아야 한다. */
  sortValue: number | string;
}

/** 마지막으로 읽은 행의 (정렬 값, id). null 이면 처음부터. */
export interface ScanCursor {
  sortValue: number | string;
  id: number;
}

interface ScanBase<R extends ScanRow> {
  /**
   * 커서 "뒤"의 행을 정렬 순서대로 최대 pageSize 개 읽어 온다. 커서가 null 이면 처음부터.
   * 커서와 같은 (정렬 값, id) 행은 포함하지 않는다.
   */
  fetchPage(cursor: ScanCursor | null, pageSize: number): R[];
  /** 받아들인 후보가 이 수에 이르면 바로 멈춘다. */
  limit: number;
  /** 쪽 크기. 생략하면 CANDIDATE_SCAN_PAGE_SIZE. */
  pageSize?: number;
}

/** 동기 거르기 — 정렬 값이 mutable 이어도 된다(쪽 사이에 await 이 없으므로). */
export interface SyncKeysetScan<R extends ScanRow, T> extends ScanBase<R> {
  sortKind: CandidateSortKind;
  accept(rows: readonly R[]): T[];
}

/** 비동기 거르기 — 정렬 값은 immutable 만 허용한다. */
export interface AsyncKeysetScan<R extends ScanRow, T> extends ScanBase<R> {
  sortKind: "immutable";
  acceptAsync(rows: readonly R[]): Promise<T[]>;
}

function resolvePageSize(pageSize: number | undefined): number {
  const size = pageSize ?? CANDIDATE_SCAN_PAGE_SIZE;
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`후보 훑기: 쪽 크기는 1 이상 정수여야 함 (받은 값: ${size})`);
  }
  return size;
}

function resolveLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`후보 훑기: limit 은 0 이상 정수여야 함 (받은 값: ${limit})`);
  }
  return limit;
}

/** 다음 커서 = 방금 읽은 쪽의 마지막 행. 이전 커서와 같으면 훑기가 안 나아가므로 멈추지 않고 오류로 드러낸다. */
function nextCursor<R extends ScanRow>(
  rows: readonly R[],
  previous: ScanCursor | null,
): ScanCursor {
  const last = rows[rows.length - 1]!;
  if (previous !== null && previous.id === last.id && previous.sortValue === last.sortValue) {
    throw new Error(
      `후보 훑기: fetchPage 가 커서 뒤 행을 돌려주지 않아 같은 쪽을 다시 읽음 (id=${last.id}, sortValue=${String(last.sortValue)})`,
    );
  }
  return { sortValue: last.sortValue, id: last.id };
}

export function collectCandidatesKeyset<R extends ScanRow, T>(
  scan: SyncKeysetScan<R, T>,
): T[];
export function collectCandidatesKeyset<R extends ScanRow, T>(
  scan: AsyncKeysetScan<R, T>,
): Promise<T[]>;
export function collectCandidatesKeyset<R extends ScanRow, T>(
  scan: SyncKeysetScan<R, T> | AsyncKeysetScan<R, T>,
): T[] | Promise<T[]> {
  const limit = resolveLimit(scan.limit);
  const pageSize = resolvePageSize(scan.pageSize);
  if ("acceptAsync" in scan) {
    return scanAsync(scan, limit, pageSize);
  }
  return scanSync(scan, limit, pageSize);
}

function scanSync<R extends ScanRow, T>(
  scan: SyncKeysetScan<R, T>,
  limit: number,
  pageSize: number,
): T[] {
  const accepted: T[] = [];
  if (limit === 0) return accepted;
  let cursor: ScanCursor | null = null;
  for (;;) {
    const rows = scan.fetchPage(cursor, pageSize);
    if (rows.length === 0) break;
    accepted.push(...scan.accept(rows));
    if (accepted.length >= limit) break;
    // 한 쪽이 pageSize 보다 적으면 끝까지 읽은 것이다.
    if (rows.length < pageSize) break;
    cursor = nextCursor(rows, cursor);
  }
  return accepted.length > limit ? accepted.slice(0, limit) : accepted;
}

async function scanAsync<R extends ScanRow, T>(
  scan: AsyncKeysetScan<R, T>,
  limit: number,
  pageSize: number,
): Promise<T[]> {
  const accepted: T[] = [];
  if (limit === 0) return accepted;
  let cursor: ScanCursor | null = null;
  for (;;) {
    const rows = scan.fetchPage(cursor, pageSize);
    if (rows.length === 0) break;
    accepted.push(...(await scan.acceptAsync(rows)));
    if (accepted.length >= limit) break;
    if (rows.length < pageSize) break;
    cursor = nextCursor(rows, cursor);
  }
  return accepted.length > limit ? accepted.slice(0, limit) : accepted;
}
