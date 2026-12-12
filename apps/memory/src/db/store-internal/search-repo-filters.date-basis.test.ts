/**
 * search-repo-filters.date-basis.test.ts — 날짜 범위의 두 맞음 기준(2026-12-08 단계 E 설계 6.1, 작업 E2b).
 *
 * 실제 SQLite. 저장 날짜(created_at)와 사건 날짜(event_at)를 직접 심어 SQL 판정만 본다. 글은 지어낸 것이다.
 *   - "event": 사건 범위가 겹칠 때만(계산 경로).
 *   - "event_or_saved": 사건 범위가 겹치거나 저장 날짜가 범위 안(검색).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { EMBEDDING_DIMENSIONS } from "../../embedding/factory.ts";
import { openMemoryDatabase } from "../migrations.ts";
import {
  dateRangeMatchSql,
  filterNodeIdsByDateRange,
  selectAllNodeIdsByDateRange,
  selectNodeIdsByDateRange,
  selectNodeIdsSavedOnlyInRange,
} from "./search-repo-filters.ts";

const YESTERDAY = "2026-12-09";

let db: Database;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
});
afterEach(() => db.close());

function insertNode(content: string, createdAt: string, eventAt: string | null, eventUntil: string | null = null): number {
  db.prepare("INSERT INTO knowledge_nodes (content, created_at, event_at, event_until) VALUES (?, ?, ?, ?)")
    .run(content, createdAt, eventAt, eventUntil);
  return (db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
}

/** 어제 저장·다음 주 사건 글, 한 달 전 저장·어제 사건 글, 한 달 전 저장·사건 미상 글. */
function seed() {
  const savedYesterday = insertNode("다음 주 화요일 회의 장소는 별관 2층", "2026-12-09 21:30:00", "2026-12-15");
  const eventYesterday = insertNode("어제 저녁 약속은 역 앞 분식집", "2026-11-09 10:00:00", YESTERDAY);
  const unrelated = insertNode("한 달 전에 적은 장보기 목록", "2026-11-09 11:00:00", null);
  return { savedYesterday, eventYesterday, unrelated };
}

describe("dateRangeMatchSql 두 기준", () => {
  test("어제 저장·다음 주 사건 글은 event_or_saved 에만 들고, 한 달 전 저장·어제 사건 글은 둘 다 든다", () => {
    const { savedYesterday, eventYesterday, unrelated } = seed();
    const ids = [savedYesterday, eventYesterday, unrelated];
    expect(filterNodeIdsByDateRange(db, ids, YESTERDAY, YESTERDAY, "event")).toEqual(new Set([eventYesterday]));
    expect(filterNodeIdsByDateRange(db, ids, YESTERDAY, YESTERDAY, "event_or_saved")).toEqual(
      new Set([savedYesterday, eventYesterday]),
    );
  });

  test("세 함수가 같은 조건을 쓴다(후보형 = 전역형 = 상한 넉넉한 출발 집합)", () => {
    const { savedYesterday, eventYesterday, unrelated } = seed();
    const ids = [savedYesterday, eventYesterday, unrelated];
    for (const basis of ["event", "event_or_saved"] as const) {
      const filtered = filterNodeIdsByDateRange(db, ids, YESTERDAY, YESTERDAY, basis);
      expect(selectAllNodeIdsByDateRange(db, YESTERDAY, YESTERDAY, basis)).toEqual(filtered);
      expect(selectNodeIdsByDateRange(db, YESTERDAY, YESTERDAY, 100, basis)).toEqual(filtered);
    }
  });

  test("저장 날짜가 범위 끝날 밤이어도 든다(날짜로 잘라 비교)", () => {
    const late = insertNode("밤에 적은 다음 달 일정", "2026-12-09 23:59:59", "2027-01-20");
    expect(filterNodeIdsByDateRange(db, [late], YESTERDAY, YESTERDAY, "event_or_saved").has(late)).toBe(true);
    expect(filterNodeIdsByDateRange(db, [late], "2026-12-10", "2026-12-10", "event_or_saved").has(late)).toBe(false);
  });

  test("event 기준 조각은 event_or_saved 조각 안에 그대로 들어 있다(조건의 출처가 하나)", () => {
    expect(dateRangeMatchSql("event_or_saved")).toContain(dateRangeMatchSql("event"));
  });
});

describe("selectNodeIdsSavedOnlyInRange", () => {
  test("사건 범위는 안 맞고 저장 날짜로만 맞은 id 만, 받은 순서대로", () => {
    const { savedYesterday, eventYesterday, unrelated } = seed();
    const another = insertNode("어제 적은 내년 봄 여행 계획", "2026-12-09 08:00:00", "2027-04-01");
    expect(selectNodeIdsSavedOnlyInRange(db, [another, eventYesterday, unrelated, savedYesterday], YESTERDAY, YESTERDAY))
      .toEqual([another, savedYesterday]);
  });

  test("사건 날짜가 없고 저장 날짜가 범위 안이면 사건 쪽(저장 시각으로 대신 읽음)으로 맞으므로 저장 날짜로만 맞은 것이 아니다", () => {
    const noEvent = insertNode("어제 적은 메모", "2026-12-09 12:00:00", null);
    expect(selectNodeIdsSavedOnlyInRange(db, [noEvent], YESTERDAY, YESTERDAY)).toEqual([]);
  });

  test("빈 목록은 빈 배열", () => {
    expect(selectNodeIdsSavedOnlyInRange(db, [], YESTERDAY, YESTERDAY)).toEqual([]);
  });
});
