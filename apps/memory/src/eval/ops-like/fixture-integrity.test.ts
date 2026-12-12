/**
 * eval/ops-like/fixture-integrity.test.ts — 운영형 합성 자료의 무결성 검사(순수, 모델·DB 없음).
 *
 * 1) 실제 자료 폴더(test-fixtures/ops-like)가 모든 규칙과 최소 개수를 지키는지.
 * 2) 소규모 종단 검사 자료(e2e-small)가 개수 규칙을 뺀 나머지 규칙을 지키는지.
 * 3) 규칙 위반을 실제로 잡아내는지(일부러 틀린 자료).
 * scripts/test-suite.ts 의 PURE_EVAL_TESTS 에 등록되어 가벼운 묶음에서 돈다.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OPS_LIKE_MINIMUMS } from "./constants.ts";
import { loadOpsFixture } from "./fixture-loader.ts";
import { checkFixtureIntegrity, identifierLikeTokens, lengthBand, recordBody, serverChunks } from "./fixture-integrity.ts";
import type { AiRecordDoc, OpsFixture } from "./fixture-types.ts";

const FIXTURE_DIR = join(import.meta.dir, "..", "..", "..", "test-fixtures", "ops-like");
const SMALL_DIR = join(FIXTURE_DIR, "e2e-small");

describe("실제 자료", () => {
  const fixture = loadOpsFixture(FIXTURE_DIR);

  test("모든 내용 규칙과 최소 개수를 지킨다", () => {
    expect(checkFixtureIntegrity(fixture, OPS_LIKE_MINIMUMS)).toEqual([]);
  });

  test("따로 둔 확인 문항(단계 H2)이 있고, 정답은 모두 기존 글이다", () => {
    expect(fixture.holdoutAnswered.length).toBeGreaterThanOrEqual(OPS_LIKE_MINIMUMS.holdout.answered);
    expect(fixture.holdoutUnanswered.length).toBeGreaterThanOrEqual(OPS_LIKE_MINIMUMS.holdout.unanswered);
    const keys = new Set([...fixture.records, ...fixture.memos].map((d) => d.key));
    for (const q of fixture.holdoutAnswered) for (const g of q.answers) for (const k of g) expect(keys.has(k)).toBe(true);
    // 확인 문항은 기존 문항과 이름표(id)를 공유하지 않는다 — 결과 칸을 섞지 않기 위해.
    const mainIds = new Set([...fixture.answered, ...fixture.unanswered].map((q) => q.id));
    for (const q of [...fixture.holdoutAnswered, ...fixture.holdoutUnanswered]) expect(mainIds.has(q.id)).toBe(false);
  });

  test("AI 기록 본문 합계가 정한 규모에 든다(단계 A 약 6만 자 + 단계 D 보강 약 2.6만 자)", () => {
    const total = fixture.records.reduce((s, r) => s + (recordBody(r.content) ?? "").length, 0);
    expect(total).toBeGreaterThan(45_000);
    expect(total).toBeLessThan(100_000);
  });

  test("거의 같은 글 쌍은 서로 다르고, 글자까지 같은 쌍은 정말 같다", () => {
    const byGroup = new Map<string, AiRecordDoc[]>();
    for (const r of fixture.records) {
      for (const g of r.groups) {
        const id = `${g.kind}:${g.id}`;
        byGroup.set(id, [...(byGroup.get(id) ?? []), r]);
      }
    }
    for (const [id, members] of byGroup) {
      if (id.startsWith("exact_dup:")) expect(members[0]!.content).toBe(members[1]!.content);
      if (id.startsWith("near_dup:")) expect(members[0]!.content).not.toBe(members[1]!.content);
    }
  });
});

describe("소규모 종단 검사 자료", () => {
  test("개수 규칙을 뺀 나머지 규칙을 지킨다", () => {
    expect(checkFixtureIntegrity(loadOpsFixture(SMALL_DIR), null)).toEqual([]);
  });
});

describe("규칙 위반을 잡아낸다", () => {
  const chain = "#프로젝트:코딩, #코딩:시험상자, #AI기록, ";
  const body = (n: number) => "가".repeat(n);
  const rec = (key: string, content: string, extra: Partial<AiRecordDoc> = {}): AiRecordDoc => ({
    docKind: "ai_record", key, tool: "store_memory", project: "시험상자", groups: [], daysAgo: 1, content, sourceFile: "records-x.yaml", ...extra,
  });
  const base = (): OpsFixture => ({
    dir: "mem",
    projects: [{ name: "시험상자", category: "코딩", file: "records-x.yaml" }],
    records: [rec("r1", chain + body(400))],
    memos: [{ docKind: "memo", key: "m1", tool: "ingest", project: null, traits: [], daysAgo: 0, content: "내일 저녁에 시장에서 장보기", sourceFile: "memos.yaml" }],
    answered: [{ id: "q1", query: "장보기", categories: ["plain"], scope: null, pair: null, paraphrased: false, detail: null, tail: null, answerPhrase: null, answers: [["m1"]], why: "w" }],
    unanswered: [],
    holdoutAnswered: [],
    holdoutUnanswered: [],
  });

  test("확인 문항에도 같은 내용 규칙을 걸고, 문항 id 는 기존 문항과도 겹치지 않아야 한다", () => {
    const f = base();
    f.holdoutAnswered.push({ ...f.answered[0]!, id: "h1", answers: [["없는글"]] });
    f.holdoutAnswered.push({ ...f.answered[0]!, id: "q1" });
    f.holdoutUnanswered.push({ id: "hu1", query: "아무것", category: "off_topic", scope: "없는프로젝트", why: "w" });
    const v = checkFixtureIntegrity(f, null).join("\n");
    expect(v).toContain("h1: 정답 key '없는글'");
    expect(v).toContain("문항 id 'q1' 가 두 번 이상");
    expect(v).toContain("hu1: 범위 '없는프로젝트'");
  });

  test("최소 개수를 주면 모자란 확인 문항 개수·범주를 알린다", () => {
    const v = checkFixtureIntegrity(base(), OPS_LIKE_MINIMUMS).join("\n");
    expect(v).toContain(`확인 문항(답 있음) 0개 — 최소 ${OPS_LIKE_MINIMUMS.holdout.answered}개`);
    expect(v).toContain(`확인 문항 범주 'detail' 0개 — 최소 ${OPS_LIKE_MINIMUMS.holdout.answeredCategories.detail}개`);
    expect(v).toContain(`확인 문항(답 없음) 0개 — 최소 ${OPS_LIKE_MINIMUMS.holdout.unanswered}개`);
    expect(v).toContain(`확인 문항(답 없음) 범주 'same_project_vocab' 0개`);
  });

  test("기본 모양은 위반이 없다", () => {
    expect(checkFixtureIntegrity(base(), null)).toEqual([]);
  });

  test("key 중복·없는 정답 key·없는 범위", () => {
    const f = base();
    f.memos.push({ ...f.memos[0]! });
    f.answered.push({ ...f.answered[0]!, id: "q2", answers: [["nope"]], scope: "없는프로젝트" });
    const v = checkFixtureIntegrity(f, null).join("\n");
    expect(v).toContain("'m1' 가 두 번 이상");
    expect(v).toContain("정답 key 'nope'");
    expect(v).toContain("범위 '없는프로젝트'");
  });

  test("사슬이 틀리거나 길이 구간 밖이면 잡는다", () => {
    const f = base();
    f.records = [rec("r1", "#프로젝트:코딩, #코딩:다른이름, #AI기록, " + body(400)), rec("r2", chain + body(100))];
    const v = checkFixtureIntegrity(f, null).join("\n");
    expect(v).toContain("r1");
    expect(v).toContain("r2");
  });

  test("세부 문항 구절이 첫 청크에 있으면 잡는다", () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => `${i}번 문단 ${"나".repeat(160)}`);
    const long = chain + paragraphs.join("\n\n");
    expect(serverChunks(long).length).toBeGreaterThan(1);
    const f = base();
    f.records = [rec("r1", long)];
    f.answered = [{
      id: "d1", query: "q", categories: ["detail"], scope: null, pair: null, paraphrased: false,
      detail: { key: "r1", phrase: "0번 문단" }, tail: null, answerPhrase: null, answers: [["r1"]], why: "w",
    }];
    expect(checkFixtureIntegrity(f, null).join("\n")).toContain("첫 청크");
  });

  test("다른 말로 묻는다면서 구절을 그대로 쓰면 잡는다", () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => `${i}번 문단 ${"나".repeat(160)}`);
    const f = base();
    f.records = [rec("r1", chain + paragraphs.join("\n\n"))];
    f.answered = [{
      id: "d1", query: "5번 문단 이야기", categories: ["detail"], scope: null, pair: null, paraphrased: true,
      detail: { key: "r1", phrase: "5번 문단" }, tail: null, answerPhrase: null, answers: [["r1"]], why: "w",
    }];
    expect(checkFixtureIntegrity(f, null).join("\n")).toContain("구절을 그대로");
  });

  test("메모 길이 밖·AI 기록 표지·선호 표시 충돌", () => {
    const f = base();
    f.memos = [
      { ...f.memos[0]!, key: "m1", content: "짧음" },
      { ...f.memos[0]!, key: "m2", content: "#AI기록, 메모인데 표지가 있음" },
      { ...f.memos[0]!, key: "m3", traits: ["standing_preference", "pseudo_preference"] },
    ];
    f.answered = [];
    const v = checkFixtureIntegrity(f, null).join("\n");
    expect(v).toContain("m1: 메모");
    expect(v).toContain("m2: 사람 메모에 AI 기록 표지");
    expect(v).toContain("m3: 지속 선호와 가짜 선호");
  });

  test("최소 개수를 주면 모자란 범주를 알린다", () => {
    const v = checkFixtureIntegrity(base(), OPS_LIKE_MINIMUMS).join("\n");
    expect(v).toContain("AI 기록 1건");
    expect(v).toContain("답 없는 문항 0개");
  });

  test("길이 구간 경계", () => {
    expect(lengthBand(300)).toBe("short");
    expect(lengthBand(299)).toBe("outside");
    expect(lengthBand(1200)).toBe("mid");
    expect(lengthBand(1500)).toBe("long");
    expect(lengthBand(3001)).toBe("outside");
    // long_unchunked(1050~1450)는 mid 와 겹치는 쪽은 mid 로, 그 뒤는 long_unchunked 로 고른다
    expect(lengthBand(1100)).toBe("mid");
    expect(lengthBand(1201)).toBe("long_unchunked");
    expect(lengthBand(1450)).toBe("long_unchunked");
    expect(lengthBand(1451)).toBe("outside");
  });

  // tail 글: 청크 안 됨(추정 2000 이하) + 본문 1,050~1,450자 + 구절은 본문 1,000자 이후.
  // 채움 글은 "다 " 반복(한글 반, 빈칸 반) — 한글만 쓰면 추정 토큰이 2000 을 넘어 청크로 나뉜다.
  const filler = (n: number): string => "다 ".repeat(Math.ceil(n / 2)).slice(0, n);
  const tailBody = (phraseAt: number, phrase: string, total: number): string =>
    filler(phraseAt) + phrase + filler(total - phraseAt - phrase.length);
  const tailQ = (extra: Partial<OpsFixture["answered"][number]> = {}): OpsFixture["answered"][number] => ({
    id: "t1", query: "뒤쪽 세부는?", categories: ["tail"], scope: null, pair: null, paraphrased: true, detail: null,
    tail: { key: "r1", phrase: "정답구절" }, answerPhrase: "정답구절", answers: [["r1"]], why: "w", ...extra,
  });

  test("tail 문항 — 맞는 자료는 위반이 없다", () => {
    const f = base();
    f.records = [rec("r1", chain + tailBody(1100, "정답구절", 1300))];
    f.answered = [tailQ()];
    expect(checkFixtureIntegrity(f, null)).toEqual([]);
  });

  test("tail 문항 — 구절이 앞쪽이거나 다른 글에도 있거나 길이 구간 밖이면 잡는다", () => {
    const f = base();
    f.records = [rec("r1", chain + tailBody(500, "정답구절", 1300)), rec("r2", chain + "정답구절" + "마".repeat(400))];
    f.answered = [tailQ()];
    const v = checkFixtureIntegrity(f, null).join("\n");
    expect(v).toContain("1000 이후여야 함");
    expect(v).toContain("다른 글 r2 에도 있음");
    const g = base();
    g.records = [rec("r1", chain + tailBody(950, "정답구절", 1000))];
    g.answered = [tailQ()];
    expect(checkFixtureIntegrity(g, null).join("\n")).toContain("long_unchunked");
  });

  test("tail 문항 — 청크로 나뉘는 글이면 잡고, tail 칸이 없으면 잡는다", () => {
    const f = base();
    f.records = [rec("r1", chain + tailBody(1100, "정답구절", 1450) + "\n\n" + "바".repeat(400))];
    f.answered = [tailQ(), tailQ({ id: "t2", tail: null })];
    const v = checkFixtureIntegrity(f, null).join("\n");
    expect(v).toContain("청크로 나뉨");
    expect(v).toContain("t2: tail 범주인데 tail 칸 없음");
  });

  test("answerPhrase — 정답 글 본문에 없으면 잡고, 공백만 다른 것은 통과, 필수 범주에서 빠지면 잡는다", () => {
    const f = base();
    f.answered = [
      { ...f.answered[0]!, id: "a1", answerPhrase: "시장에서   장보기" },
      { ...f.answered[0]!, id: "a2", answerPhrase: "마트에서 장보기" },
      { ...f.answered[0]!, id: "a3", categories: ["identifier"], query: "fooBarBaz 는?", answerPhrase: null },
    ];
    const v = checkFixtureIntegrity(f, null);
    expect(v.some((x) => x.startsWith("a1:"))).toBe(false);
    expect(v.join("\n")).toContain("a2: answerPhrase '마트에서 장보기'");
    expect(v.join("\n")).toContain("a3: identifier 문항인데 answerPhrase 칸 없음");
  });

  test("identifier 문항 — 답 있는 문항은 정답 글에, 답 없는 문항은 어느 글에도 식별자가 없어야 한다", () => {
    expect(identifierLikeTokens("4d1c9ab07 커밋에서 뭘 바꿨지? quietWindowGuard 는 어디서 불러? snooze_limit_max, 2026년 GitHub API")).toEqual(
      ["4d1c9ab07", "quietWindowGuard", "snooze_limit_max"],
    );
    const f = base();
    f.records = [rec("r1", chain + "커밋 4d1c9ab07 에서 화면 문구를 고쳤다. " + "가".repeat(380))];
    f.answered = [
      { ...f.answered[0]!, id: "i1", categories: ["identifier"], query: "4d1c9ab07 커밋은?", answerPhrase: "화면 문구를 고쳤다", answers: [["r1"]] },
      { ...f.answered[0]!, id: "i2", categories: ["identifier"], query: "커밋 해시로 묻기", answerPhrase: "화면 문구를 고쳤다", answers: [["r1"]] },
    ];
    f.unanswered = [{ id: "u1", query: "4d1c9ab07 은 뭐였지?", category: "identifier", scope: null, why: "w" }];
    const v = checkFixtureIntegrity(f, null).join("\n");
    expect(v).not.toContain("i1:");
    expect(v).toContain("i2: 식별자 범주인데 질의에 식별자 모양 낱말이 없음");
    expect(v).toContain("u1: 답 없는 식별자 '4d1c9ab07' 가 글 r1 에 있음");
  });

  test("long_mixed 정답 글은 글자 수 구간을 보지 않고 청크로 나뉘지 않는지만 본다", () => {
    const english = Array.from({ length: 600 }, (_, i) => `word${i}`).join(" ");
    const f = base();
    f.records = [rec("r1", chain + english)];
    f.answered = [{ ...f.answered[0]!, id: "l1", categories: ["long_mixed"], answerPhrase: "word599", answers: [["r1"]] }];
    expect(checkFixtureIntegrity(f, null)).toEqual([]);
    const tooLong = Array.from({ length: 3000 }, (_, i) => `word${i}`).join(" ");
    f.records = [rec("r1", chain + tooLong)];
    expect(checkFixtureIntegrity(f, null).join("\n")).toContain("long_mixed 정답)인데 청크로 나뉨");
  });
});
