/**
 * candidate-scan.test.ts — 공용 훑기 도우미(collectCandidatesKeyset) 검증.
 *
 * 순수 함수 시험이다 — 데이터 배열을 쪽으로 나눠 돌려주는 fetchPage 와 거르는 accept 만 쓴다
 * (인터페이스 가짜 구현체 없음). 커서 규칙 세 가지를 각각 못박는다:
 *   1. 커서는 마지막으로 읽은 행 기준(받아들인 행이 아니다)
 *   2. 동기 갈래는 쪽 사이에 await 이 끼어들 수 없다(반환이 Promise 가 아니다)
 *   3. 비동기 갈래는 sortKind 가 immutable 일 때만 형이 허용된다(@ts-expect-error 로 고정)
 */
import { describe, expect, test } from "bun:test";
import {
  CANDIDATE_SCAN_PAGE_SIZE,
  collectCandidatesKeyset,
  type ScanCursor,
  type ScanRow,
} from "./candidate-scan.ts";

interface Row extends ScanRow {
  keep: boolean;
}

/** id 1..count, 정렬 값 = id 인 행들을 커서 뒤부터 쪽 단위로 돌려주는 fetchPage 와 호출 기록. */
function makeSource(count: number, keep: (id: number) => boolean) {
  const rows: Row[] = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    sortValue: i + 1,
    keep: keep(i + 1),
  }));
  const cursors: Array<ScanCursor | null> = [];
  const fetchPage = (cursor: ScanCursor | null, pageSize: number): Row[] => {
    cursors.push(cursor);
    const after = cursor === null ? 0 : Number(cursor.sortValue);
    return rows.filter((r) => Number(r.sortValue) > after).slice(0, pageSize);
  };
  return { fetchPage, cursors };
}

describe("collectCandidatesKeyset", () => {
  test("쪽 크기 기본값은 200 이다", () => {
    expect(CANDIDATE_SCAN_PAGE_SIZE).toBe(200);
  });

  test("앞 쪽이 전부 걸러져도 뒤 쪽의 행이 limit 만큼 후보가 된다", () => {
    const src = makeSource(25, (id) => id > 20);
    const got = collectCandidatesKeyset({
      sortKind: "immutable",
      limit: 3,
      pageSize: 5,
      fetchPage: src.fetchPage,
      accept: (rows) => rows.filter((r) => r.keep).map((r) => r.id),
    });
    expect(got).toEqual([21, 22, 23]);
  });

  test("커서 규칙 1: 커서는 받아들인 행이 아니라 마지막으로 읽은 행이다", () => {
    const src = makeSource(12, (id) => id === 3 || id === 11);
    collectCandidatesKeyset({
      sortKind: "immutable",
      limit: 100,
      pageSize: 5,
      fetchPage: src.fetchPage,
      accept: (rows) => rows.filter((r) => r.keep).map((r) => r.id),
    });
    // 첫 쪽(1~5)에서 3 을 받아들였어도 다음 커서는 5, 그다음은 10 이다.
    expect(src.cursors.map((c) => (c === null ? null : c.id))).toEqual([null, 5, 10]);
  });

  test("받아들인 행이 하나도 없어도 끝까지 읽고 멈춘다(무한 반복 없음)", () => {
    const src = makeSource(23, () => false);
    const got = collectCandidatesKeyset({
      sortKind: "mutable",
      limit: 10,
      pageSize: 5,
      fetchPage: src.fetchPage,
      accept: (rows) => rows.filter((r) => r.keep).map((r) => r.id),
    });
    expect(got).toEqual([]);
    // 23 행 / 쪽 5 = 5 번(마지막 쪽 3 행 < 5 에서 끝)
    expect(src.cursors).toHaveLength(5);
  });

  test("대상 수가 쪽 크기의 배수여도 빈 쪽 한 번을 더 읽고 멈춘다", () => {
    const src = makeSource(10, () => false);
    collectCandidatesKeyset({
      sortKind: "immutable",
      limit: 10,
      pageSize: 5,
      fetchPage: src.fetchPage,
      accept: () => [],
    });
    expect(src.cursors).toHaveLength(3);
  });

  test("limit 이 차면 다음 쪽을 읽지 않고 limit 개로 자른다", () => {
    const src = makeSource(100, () => true);
    const got = collectCandidatesKeyset({
      sortKind: "immutable",
      limit: 7,
      pageSize: 5,
      fetchPage: src.fetchPage,
      accept: (rows) => rows.map((r) => r.id),
    });
    expect(got).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(src.cursors).toHaveLength(2);
  });

  test("limit 0 이면 아무것도 읽지 않는다", () => {
    const src = makeSource(10, () => true);
    const got = collectCandidatesKeyset({
      sortKind: "immutable",
      limit: 0,
      fetchPage: src.fetchPage,
      accept: (rows) => rows.map((r) => r.id),
    });
    expect(got).toEqual([]);
    expect(src.cursors).toHaveLength(0);
  });

  test("fetchPage 가 커서 뒤로 나아가지 않으면 오류로 멈춘다", () => {
    const stuck = (): Row[] => [
      { id: 1, sortValue: 1, keep: false },
      { id: 2, sortValue: 2, keep: false },
    ];
    expect(() =>
      collectCandidatesKeyset({
        sortKind: "immutable",
        limit: 5,
        pageSize: 2,
        fetchPage: stuck,
        accept: () => [],
      }),
    ).toThrow("커서 뒤 행을 돌려주지 않아");
  });

  test("쪽 크기·limit 이 정수가 아니면 오류", () => {
    const src = makeSource(3, () => true);
    expect(() =>
      collectCandidatesKeyset({
        sortKind: "immutable",
        limit: 1,
        pageSize: 0,
        fetchPage: src.fetchPage,
        accept: () => [],
      }),
    ).toThrow("쪽 크기");
    expect(() =>
      collectCandidatesKeyset({
        sortKind: "immutable",
        limit: -1,
        fetchPage: src.fetchPage,
        accept: () => [],
      }),
    ).toThrow("limit");
  });

  test("커서 규칙 2: 동기 갈래는 Promise 가 아니라 값을 바로 돌려준다(쪽 사이 await 불가)", () => {
    const src = makeSource(6, () => true);
    const got = collectCandidatesKeyset({
      sortKind: "mutable",
      limit: 6,
      pageSize: 2,
      fetchPage: src.fetchPage,
      accept: (rows) => rows.map((r) => r.id),
    });
    expect(got).not.toBeInstanceOf(Promise);
    expect(got).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("커서 규칙 3: 비동기 갈래도 같은 훑기를 하고 Promise 를 돌려준다", async () => {
    const src = makeSource(12, (id) => id > 9);
    const pending = collectCandidatesKeyset({
      sortKind: "immutable",
      limit: 2,
      pageSize: 5,
      fetchPage: src.fetchPage,
      acceptAsync: async (rows) => rows.filter((r) => r.keep).map((r) => r.id),
    });
    expect(pending).toBeInstanceOf(Promise);
    expect(await pending).toEqual([10, 11]);
  });

  test("커서 규칙 3: 비동기 accept 에 mutable 정렬은 형이 거부한다", () => {
    const src = makeSource(1, () => true);
    const acceptAsync = async (rows: readonly Row[]): Promise<number[]> => rows.map((r) => r.id);
    // 형 검사만 시험한다 — 아래 호출은 컴파일되지 않아야 하므로 실행 전에 끝나도록 함수로 감싸 부르지 않는다.
    const compileOnly = () =>
      // @ts-expect-error 비동기 accept 는 sortKind 가 immutable 이어야 한다.
      collectCandidatesKeyset({
        sortKind: "mutable",
        limit: 1,
        fetchPage: src.fetchPage,
        acceptAsync,
      });
    expect(typeof compileOnly).toBe("function");
  });
});
