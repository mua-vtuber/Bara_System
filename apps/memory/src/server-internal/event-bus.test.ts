/**
 * event-bus.test.ts — EVENT_TYPES 카탈로그 + EventBus 발행/구독 통합 검증.
 *
 * mock 0 — 실제 SQLite(in-memory) + 실 EventRepository 로 검증한다
 * (CLAUDE.md "DB 의존 모듈은 실제 구현체와 통합 검증", 프로젝트 정책 "Mock 객체 금지").
 * EventBus 자체에 기존 단위 테스트가 없어, 그래프 라이브 연출 타입을 더하면서
 * 카탈로그 정합과 발행 흐름을 같이 본다.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../db/migrations.ts";
import { EventRepository, type EventRecord } from "../db/store-internal/event-repository.ts";
import { EVENT_TYPES, EventBus, type Subscription } from "./event-bus.ts";

describe("EVENT_TYPES — 그래프 라이브 연출 타입(Phase 2)", () => {
  it("세 타입이 snake_case 문자열로 존재한다", () => {
    expect(EVENT_TYPES.GRAPH_CHANGED).toBe("graph_changed");
    expect(EVENT_TYPES.GRAPH_MERGE).toBe("graph_merge");
    expect(EVENT_TYPES.GRAPH_EMERGE).toBe("graph_emerge");
  });

  it("기존 타입은 그대로 보존된다", () => {
    expect(EVENT_TYPES.CLEANUP_PROPOSALS_READY).toBe("cleanup_proposals_ready");
    expect(EVENT_TYPES.RELATIONS_DISCOVERED).toBe("relations_discovered");
  });

  it("백업 실패 알림 타입이 snake_case 문자열로 존재한다(단계 G 설계 3.2)", () => {
    expect(EVENT_TYPES.BACKUP_FAILED).toBe("backup_failed");
  });
});

describe("EventBus — 그래프 라이브 타입 발행/구독", () => {
  let db: Database;
  let bus: EventBus;

  beforeEach(() => {
    db = openMemoryDatabase(":memory:", { embeddingDim: 384 });
    bus = new EventBus(new EventRepository(db));
  });
  afterEach(() => {
    db.close();
  });

  it("graph_changed 를 발행하면 구독자가 같은 type·payload 를 받는다", () => {
    const received: EventRecord[] = [];
    bus.subscribe("test-adapter", (record) => received.push(record), () => {});

    bus.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "memory-added" });

    expect(received).toHaveLength(1);
    expect(received[0]!.type).toBe("graph_changed");
    expect(received[0]!.payload).toEqual({ reason: "memory-added" });
  });

  it("graph_merge·graph_emerge payload 모양이 그대로 흘러 적재된다", () => {
    const repo = new EventRepository(db);
    bus.emit(EVENT_TYPES.GRAPH_MERGE, { from: "concept:1", into: "concept:2" });
    bus.emit(EVENT_TYPES.GRAPH_EMERGE, { nodeId: "concept:9", fromSources: ["7", "8"] });

    const stored = repo.listSince(0);
    expect(stored).toHaveLength(2);
    expect(stored[0]!.type).toBe("graph_merge");
    expect(stored[0]!.payload).toEqual({ from: "concept:1", into: "concept:2" });
    expect(stored[1]!.type).toBe("graph_emerge");
    expect(stored[1]!.payload).toEqual({ nodeId: "concept:9", fromSources: ["7", "8"] });
  });
});

describe("EventBus.closeAll — 서버 종료 때 모든 구독 닫기(G1d)", () => {
  let db: Database;
  let bus: EventBus;

  beforeEach(() => {
    db = openMemoryDatabase(":memory:", { embeddingDim: 384 });
    bus = new EventBus(new EventRepository(db));
  });
  afterEach(() => {
    db.close();
  });

  it("구독마다 닫기 함수를 부르고, 닫은 수를 돌려주며, 구독을 모두 뗀다", () => {
    const closed: string[] = [];
    bus.subscribe("a", () => {}, () => closed.push("a"));
    bus.subscribe("b", () => {}, () => closed.push("b"));

    expect(bus.closeAll()).toBe(2);
    expect(closed.sort()).toEqual(["a", "b"]);
    expect(bus.subscriberCount()).toBe(0);
    expect(bus.closeAll()).toBe(0);
  });

  it("한 구독의 닫기가 실패해도 나머지는 닫고, 실패한 것은 수에서 뺀다", () => {
    const closed: string[] = [];
    bus.subscribe("broken", () => {}, () => {
      throw new Error("닫기 실패 시험");
    });
    bus.subscribe("healthy", () => {}, () => closed.push("healthy"));

    expect(bus.closeAll()).toBe(1);
    expect(closed).toEqual(["healthy"]);
    expect(bus.subscriberCount()).toBe(0);
  });

  it("닫은 뒤 emit 은 큐에만 쌓이고 떼어진 구독에는 가지 않는다", () => {
    const received: EventRecord[] = [];
    bus.subscribe("a", (r) => received.push(r), () => {});
    bus.closeAll();
    bus.emit(EVENT_TYPES.GRAPH_CHANGED, { reason: "after-close" });
    expect(received).toHaveLength(0);
    expect(new EventRepository(db).listSince(0)).toHaveLength(1);
  });

  it("closeAll 뒤에 붙는 구독(종료 게이트를 지났지만 아직 구독 전이던 연결)은 목록에 넣지 않고 곧바로 닫는다", async () => {
    bus.closeAll();
    const closed: string[] = [];
    let handle: Subscription | null = null;
    handle = bus.subscribe("late", () => {}, () => {
      // 닫기는 호출부가 돌려받은 핸들을 담은 뒤에 불린다(routes/events.ts 가 닫기 안에서 핸들을 쓴다).
      closed.push(handle === null ? "no-handle" : handle.adapterId);
    });
    expect(bus.subscriberCount()).toBe(0);
    expect(closed).toEqual([]);
    await Promise.resolve();
    expect(closed).toEqual(["late"]);
  });
});
