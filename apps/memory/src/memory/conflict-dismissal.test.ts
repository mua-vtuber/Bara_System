/** memory/conflict-dismissal.ts — "충돌 아님" 기록 읽기(단계 C 3.2·3.3·16.6). 순수 함수, 데이터 입력만. */
import { describe, expect, test } from "bun:test";
import { claimHash } from "./claim-text.ts";
import {
  CONFLICT_DISMISSALS_METADATA_KEY,
  ConflictDismissalFormatError,
  isDismissedPair,
  readConflictDismissals,
} from "./conflict-dismissal.ts";

const A = { id: 11, content: "배포는 금요일 오후에 한다" };
const B = { id: 12, content: "배포는 목요일 오전에 한다" };

function record(self: { content: string }, other: { id: number; content: string }) {
  return {
    otherId: other.id, selfClaimHash: claimHash(self.content), otherClaimHash: claimHash(other.content),
    dismissedAt: "2026-12-08T10:00:00+09:00", actor: "test-owner",
  };
}

describe("claimHash", () => {
  test("태그만 다른 본문은 같은 해시", () => {
    expect(claimHash("a #x:y,")).toBe(claimHash("a"));
  });
  test("줄바꿈만 다른 본문은 같은 주장 해시", () => {
    expect(claimHash("A.\nB.")).toBe(claimHash("A. B."));
  });
  test("문장이 바뀌면 다른 해시", () => {
    expect(claimHash(A.content)).not.toBe(claimHash(B.content));
  });
});

describe("isDismissedPair", () => {
  test("한쪽 기록만 있어도 대칭으로 참", () => {
    const a = { ...A, metadata: { [CONFLICT_DISMISSALS_METADATA_KEY]: [record(A, B)] } };
    const b = { ...B, metadata: {} };
    expect(isDismissedPair(a, b)).toBe(true);
    expect(isDismissedPair(b, a)).toBe(true);
  });
  test("태그를 더한 편집은 기록을 풀지 않는다", () => {
    const a = { ...A, content: `${A.content} #배포`, metadata: { [CONFLICT_DISMISSALS_METADATA_KEY]: [record(A, B)] } };
    expect(isDismissedPair(a, { ...B, metadata: undefined })).toBe(true);
  });
  test("어느 쪽이든 주장이 바뀌면 거짓", () => {
    const a = { ...A, metadata: { [CONFLICT_DISMISSALS_METADATA_KEY]: [record(A, B)] } };
    expect(isDismissedPair(a, { ...B, content: "배포는 화요일에 한다", metadata: {} })).toBe(false);
    expect(isDismissedPair({ ...a, content: "배포는 수요일에 한다" }, { ...B, metadata: {} })).toBe(false);
  });
  test("다른 상대를 가리키는 기록은 쓰지 않는다", () => {
    const a = { ...A, metadata: { [CONFLICT_DISMISSALS_METADATA_KEY]: [record(A, { id: 99, content: B.content })] } };
    expect(isDismissedPair(a, { ...B, metadata: {} })).toBe(false);
  });
});

describe("readConflictDismissals", () => {
  test("칸이 없으면 빈 목록", () => {
    expect(readConflictDismissals({})).toEqual([]);
    expect(readConflictDismissals(undefined)).toEqual([]);
  });
  test("모양이 어긋나면 칸 이름을 적은 오류로 멈춘다", () => {
    expect(() => readConflictDismissals({ [CONFLICT_DISMISSALS_METADATA_KEY]: "x" })).toThrow(ConflictDismissalFormatError);
    expect(() => readConflictDismissals({ [CONFLICT_DISMISSALS_METADATA_KEY]: [{ otherId: "1" }] }))
      .toThrow(CONFLICT_DISMISSALS_METADATA_KEY);
  });
});
