import { afterEach, beforeEach, expect, test } from "bun:test";
import { registerHappyDom } from "../test-happy-dom.ts";
import { _resetTokenCacheForTest } from "../api-fetch.ts";
import { renderConflictList } from "./conflict-list.ts";
import { CONFLICT_STRINGS } from "./conflict-strings.ts";
import type { OpenConflictPage, OpenConflictPageItem } from "./types.ts";
registerHappyDom();

const originalFetch = globalThis.fetch;

interface Recorded { method: string; path: string; body: Record<string, unknown> | null }
let calls: Recorded[] = [];
/** 테스트가 정한 응답 순서. GET /conflicts 호출마다 하나씩 꺼낸다. */
let listResponses: Array<() => Response> = [];
let writeResponse: () => Response = () => Response.json({});

function item(leftId: number, rightId: number, extra: Partial<OpenConflictPageItem> = {}): OpenConflictPageItem {
  const side = (id: number, text: string, revision: number) => ({
    id, excerpt: text, createdAt: "2026-12-01 09:00:00", status: "active" as const, revision, author: "writer-" + id, projectId: null,
  });
  return {
    left: side(leftId, "가상 마을 도서관은 월요일에 쉰다", 2),
    right: { ...side(rightId, "가상 마을 도서관은 월요일에도 연다", 5), status: "disputed" as const },
    similarity: 0.7143, detectedAt: "2026-12-03 14:20:15", ...extra,
  };
}

function page(items: OpenConflictPageItem[], nextCursor: string | null = null, total = items.length): OpenConflictPage {
  return { items, nextCursor, total };
}

beforeEach(() => {
  window.sessionStorage.setItem("bara.dashboard.token", "fixture");
  _resetTokenCacheForTest();
  calls = [];
  listResponses = [];
  writeResponse = () => Response.json({});
  globalThis.fetch = (async (input, init) => {
    const path = String(input);
    if (path.includes("/dashboard/sse-token")) return Response.json({ token: "fixture" });
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    calls.push({ method, path, body });
    if (method === "GET") {
      const next = listResponses.shift();
      if (!next) throw new Error("예상하지 못한 GET " + path);
      return next();
    }
    return writeResponse();
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
  window.sessionStorage.clear();
  _resetTokenCacheForTest();
});

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("조건 미충족");
}
const gets = () => calls.filter((c) => c.method === "GET");
const writes = () => calls.filter((c) => c.method === "POST");

function mount(onChanged: () => Promise<void> = async () => {}, confirmFn: (m: string) => boolean = () => true): HTMLElement {
  const host = renderConflictList(onChanged, { confirmFn });
  document.body.append(host);
  return host;
}

test("쌍 하나를 좌우 두 글과 버튼 네 종류로 그린다", async () => {
  listResponses = [() => Response.json(page([item(11, 12)]))];
  const host = mount();
  await until(() => host.querySelector(".conflict-pair") !== null);
  expect(host.querySelectorAll(".conflict-pair__excerpt")).toHaveLength(2);
  expect(host.textContent).toContain("가상 마을 도서관은 월요일에 쉰다");
  expect(host.textContent).toContain("가상 마을 도서관은 월요일에도 연다");
  expect(host.textContent).toContain(CONFLICT_STRINGS.similarity(0.7143));
  expect(host.textContent).toContain(CONFLICT_STRINGS.statusActive);
  expect(host.textContent).toContain(CONFLICT_STRINGS.statusDisputed);
  expect(host.querySelectorAll('[data-action="dismiss"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-action="keep"]')).toHaveLength(2);
  expect(host.querySelectorAll('[data-action="retract"]')).toHaveLength(2);
  expect(host.textContent).toContain(CONFLICT_STRINGS.count(1));
});

test("0건은 빈 문구를 보인다", async () => {
  listResponses = [() => Response.json(page([]))];
  const host = mount();
  await until(() => host.textContent!.includes(CONFLICT_STRINGS.empty));
  expect(host.querySelector(".conflict-pair")).toBeNull();
});

test("목록 실패는 빈 문구가 아니라 원인을 보이고 다시 불러올 수 있다", async () => {
  listResponses = [
    () => Response.json({ error: "충돌 표를 읽지 못함" }, { status: 500 }),
    () => Response.json(page([item(11, 12)])),
  ];
  const host = mount();
  await until(() => host.textContent!.includes("충돌 표를 읽지 못함"));
  expect(host.textContent).toContain("충돌 목록을 불러오지 못했습니다");
  expect(host.textContent).not.toContain(CONFLICT_STRINGS.empty);
  const retry = host.querySelector<HTMLButtonElement>("[data-conflict-more]")!;
  expect(retry.hidden).toBe(false);
  expect(retry.textContent).toBe(CONFLICT_STRINGS.retryList);
  retry.click();
  await until(() => host.querySelector(".conflict-pair") !== null);
  expect(host.textContent).not.toContain("충돌 표를 읽지 못함");
});

test("왼쪽 이쪽이 맞음은 오른쪽을 왼쪽으로 대체한다", async () => {
  listResponses = [() => Response.json(page([item(11, 12)])), () => Response.json(page([]))];
  let changed = 0;
  const host = mount(async () => { changed += 1; });
  await until(() => host.querySelector(".conflict-pair") !== null);
  host.querySelectorAll<HTMLButtonElement>('[data-memory-id="11"] [data-action="keep"]')[0]!.click();
  await until(() => writes().length === 1 && changed === 1);
  expect(writes()[0]!.path).toBe("/memories/12/supersede");
  expect(writes()[0]!.body!["replacementId"]).toBe(11);
  expect(writes()[0]!.body!["expectedRevision"]).toBe(5);
  expect(typeof writes()[0]!.body!["requestId"]).toBe("string");
  await until(() => host.textContent!.includes(CONFLICT_STRINGS.empty));
});

test("처리는 성공했는데 다른 칸 새로 고침이 실패하면 처리 실패가 아니라 새로 고침 실패로 알린다(작업 Cx2)", async () => {
  listResponses = [() => Response.json(page([item(11, 12)])), () => Response.json(page([]))];
  const host = mount(async () => { throw new Error("요약 칸 응답 없음"); });
  await until(() => host.querySelector(".conflict-pair") !== null);
  host.querySelector<HTMLButtonElement>('[data-action="dismiss"]')!.click();
  const toastHost = () => document.getElementById("form-toast-host");
  await until(() => toastHost()?.textContent?.includes("요약 칸 응답 없음") === true);
  expect(toastHost()!.textContent).toContain(CONFLICT_STRINGS.refreshFailed("요약 칸 응답 없음"));
  expect(toastHost()!.textContent).toContain(CONFLICT_STRINGS.dismissDone);
  expect(toastHost()!.textContent).not.toContain(CONFLICT_STRINGS.failed("요약 칸 응답 없음"));
  expect(writes()).toHaveLength(1);
});

test("오른쪽 이쪽이 맞음은 왼쪽을 오른쪽으로 대체한다", async () => {
  listResponses = [() => Response.json(page([item(11, 12)])), () => Response.json(page([]))];
  const host = mount();
  await until(() => host.querySelector(".conflict-pair") !== null);
  host.querySelector<HTMLButtonElement>('[data-memory-id="12"] [data-action="keep"]')!.click();
  await until(() => writes().length === 1);
  expect(writes()[0]!.path).toBe("/memories/11/supersede");
  expect(writes()[0]!.body!["replacementId"]).toBe(12);
  expect(writes()[0]!.body!["expectedRevision"]).toBe(2);
});

test("철회는 그 카드의 기억과 개정 번호로 보내고 요청마다 requestId 가 다르다", async () => {
  listResponses = [() => Response.json(page([item(11, 12)])), () => Response.json(page([item(11, 12)])), () => Response.json(page([item(11, 12)]))];
  const host = mount();
  await until(() => host.querySelector(".conflict-pair") !== null);
  host.querySelector<HTMLButtonElement>('[data-memory-id="12"] [data-action="retract"]')!.click();
  await until(() => writes().length === 1 && gets().length === 2);
  await until(() => host.querySelector<HTMLButtonElement>('[data-memory-id="11"] [data-action="retract"]') !== null);
  host.querySelector<HTMLButtonElement>('[data-memory-id="11"] [data-action="retract"]')!.click();
  await until(() => writes().length === 2);
  expect(writes()[0]!.path).toBe("/memories/12/retract");
  expect(writes()[0]!.body!["expectedRevision"]).toBe(5);
  expect(writes()[1]!.path).toBe("/memories/11/retract");
  expect(writes()[1]!.body!["expectedRevision"]).toBe(2);
  expect(writes()[0]!.body!["requestId"]).not.toBe(writes()[1]!.body!["requestId"]);
});

test("충돌 아님은 두 번호를 보낸다", async () => {
  listResponses = [() => Response.json(page([item(11, 12)])), () => Response.json(page([]))];
  const host = mount();
  await until(() => host.querySelector(".conflict-pair") !== null);
  host.querySelector<HTMLButtonElement>('[data-action="dismiss"]')!.click();
  await until(() => writes().length === 1);
  expect(writes()[0]!.path).toBe("/conflicts/dismiss");
  expect(writes()[0]!.body).toEqual({ aId: 11, bId: 12 });
});

test("확인창에서 취소하면 요청을 보내지 않는다", async () => {
  listResponses = [() => Response.json(page([item(11, 12)]))];
  const messages: string[] = [];
  const host = mount(async () => {}, (m) => { messages.push(m); return false; });
  await until(() => host.querySelector(".conflict-pair") !== null);
  host.querySelector<HTMLButtonElement>('[data-action="dismiss"]')!.click();
  host.querySelector<HTMLButtonElement>('[data-memory-id="11"] [data-action="keep"]')!.click();
  host.querySelector<HTMLButtonElement>('[data-memory-id="12"] [data-action="retract"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(messages).toEqual([CONFLICT_STRINGS.dismissConfirm, CONFLICT_STRINGS.keepConfirm, CONFLICT_STRINGS.retractConfirm]);
  expect(writes()).toHaveLength(0);
  expect(gets()).toHaveLength(1);
  for (const button of host.querySelectorAll<HTMLButtonElement>(".conflict-pair button")) expect(button.disabled).toBe(false);
});

test("409 면 안내 문구와 함께 목록을 다시 읽는다", async () => {
  listResponses = [() => Response.json(page([item(11, 12)])), () => Response.json(page([item(11, 12)]))];
  writeResponse = () => Response.json({ code: "CONFLICT", error: "memory changed since it was read" }, { status: 409 });
  const host = mount();
  await until(() => host.querySelector(".conflict-pair") !== null);
  host.querySelector<HTMLButtonElement>('[data-memory-id="11"] [data-action="keep"]')!.click();
  await until(() => gets().length === 2);
  await until(() => document.body.textContent!.includes(CONFLICT_STRINGS.staleRevision));
});

test("쓰기 실패는 원인을 보이고 목록은 그대로 두며 버튼을 다시 누를 수 있다", async () => {
  listResponses = [() => Response.json(page([item(11, 12)]))];
  writeResponse = () => Response.json({ code: "NOT_FOUND", error: "memory 12 not found" }, { status: 404 });
  const host = mount();
  await until(() => host.querySelector(".conflict-pair") !== null);
  host.querySelector<HTMLButtonElement>('[data-action="dismiss"]')!.click();
  await until(() => host.querySelector(".conflict-pair__feedback")!.textContent!.includes("memory 12 not found"));
  expect(host.querySelector(".conflict-pair__feedback")!.textContent).toContain("처리 실패");
  expect(gets()).toHaveLength(1);
  expect(host.querySelector(".conflict-pair")).not.toBeNull();
  expect(host.querySelector<HTMLButtonElement>('[data-action="dismiss"]')!.disabled).toBe(false);
});

test("응답이 오기 전에는 같은 쌍의 버튼이 잠기고 요청은 한 번만 간다", async () => {
  listResponses = [() => Response.json(page([item(11, 12)])), () => Response.json(page([]))];
  let release: (() => void) | undefined;
  writeResponse = () => { throw new Error("사용하지 않음"); };
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    if ((init?.method ?? "GET") === "POST") {
      calls.push({ method: "POST", path: String(input), body: JSON.parse(init!.body as string) });
      await new Promise<void>((resolve) => { release = resolve; });
      return Response.json({ pair: [11, 12], alreadyDismissed: false, reconciledNodeIds: [] });
    }
    return baseFetch(input, init);
  }) as typeof fetch;
  const host = mount();
  await until(() => host.querySelector(".conflict-pair") !== null);
  const dismiss = host.querySelector<HTMLButtonElement>('[data-action="dismiss"]')!;
  dismiss.click();
  await until(() => release !== undefined);
  expect(dismiss.disabled).toBe(true);
  for (const button of host.querySelectorAll<HTMLButtonElement>(".conflict-pair button")) expect(button.disabled).toBe(true);
  dismiss.click();
  host.querySelector<HTMLButtonElement>('[data-memory-id="11"] [data-action="retract"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(writes()).toHaveLength(1);
  release!();
  await until(() => host.textContent!.includes(CONFLICT_STRINGS.empty));
});

test("다음 쪽이 있으면 더 보기로 이어 붙이고 총 건수를 보인다", async () => {
  listResponses = [
    () => Response.json(page([item(11, 12)], "cursor-1", 2)),
    () => Response.json(page([item(21, 22)], null, 2)),
  ];
  const host = mount();
  await until(() => host.querySelector(".conflict-pair") !== null);
  const more = host.querySelector<HTMLButtonElement>("[data-conflict-more]")!;
  expect(more.hidden).toBe(false);
  expect(host.textContent).toContain(CONFLICT_STRINGS.count(2));
  more.click();
  await until(() => host.querySelectorAll(".conflict-pair").length === 2);
  expect(gets()[1]!.path).toContain("cursor=cursor-1");
  expect(more.hidden).toBe(true);
});

test("더 보기 실패는 읽은 쌍을 지키고 같은 자리에서 다시 시도한다", async () => {
  listResponses = [
    () => Response.json(page([item(11, 12)], "cursor-1", 2)),
    () => Response.json({ error: "일시 오류" }, { status: 500 }),
    () => Response.json(page([item(21, 22)], null, 2)),
  ];
  const host = mount();
  await until(() => host.querySelector(".conflict-pair") !== null);
  const more = host.querySelector<HTMLButtonElement>("[data-conflict-more]")!;
  more.click();
  await until(() => host.textContent!.includes("일시 오류"));
  expect(host.querySelectorAll(".conflict-pair")).toHaveLength(1);
  more.click();
  await until(() => host.querySelectorAll(".conflict-pair").length === 2);
  expect(gets()[2]!.path).toContain("cursor=cursor-1");
});
