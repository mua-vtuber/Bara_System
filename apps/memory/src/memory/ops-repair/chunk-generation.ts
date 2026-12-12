/**
 * memory/ops-repair/chunk-generation.ts — 휴지통 청크를 되살려도 되는지 가르는 판정(수리 9번 trashed_chunk_restore,
 * 판정 R112 Jx4-2).
 *
 * 원본에 살아 있는 청크가 있다는 것만으로는 휴지통 청크를 '다시 만들기로 바뀐 옛 세대'라고 할 수 없다. 같은 원본의 청크
 * 일부만 되살린 뒤에는 남은 형제도 살아 있는 청크를 곁에 두기 때문이다. 그래서 글로 가른다.
 *   1. 살아 있는 청크가 없다 → 되살린다.
 *   2. 살아 있는 청크들이 원본 본문(공백 뺀 글자)을 이미 다 덮는다 → 되살리지 않는다(되살리면 같은 글이 두 번 나온다).
 *   3. 휴지통 청크의 글이 살아 있는 청크의 글을 품거나 그 글에 들어 있다 → 되살리지 않는다.
 *   4. 휴지통 청크와 살아 있는 청크가 모두 원본 본문에서 자리가 찾아지고 그 자리가 겹친다 → 되살리지 않는다.
 *   5. 모두 자리가 찾아지고 겹치지 않는다 → 되살린다(빠진 구간을 채운다).
 *   6. 그 밖(원본이 청크를 만든 뒤 고쳐져 자리를 찾지 못함 등) → 가를 근거가 없다. 대상에서 빼지 않고 경고를 붙여 사람이 고른다.
 * 청크는 원본 본문을 문단 경계로 나눈 조각이다(origin-chunks.ts chunkNodeArgs) — 글자는 NFC 로 맞춰 견준다.
 */

import { toNfc } from "../nfc.ts";

export interface ChunkText {
  id: number;
  content: string;
}

export type TrashedChunkVerdict =
  | { kind: "restore" }
  | { kind: "restore_unsure"; warning: string }
  | { kind: "skip"; reason: string };

interface Range {
  start: number;
  end: number;
}

const DUPLICATE_TEXT = "되살리면 같은 글이 두 번 나와 되살리지 않는다";

function locate(body: string, text: string, from: number): Range | null {
  if (text.length === 0) return null;
  let at = body.indexOf(text, from);
  if (at < 0 && from > 0) at = body.indexOf(text);
  return at < 0 ? null : { start: at, end: at + text.length };
}

/** 살아 있는 청크들의 자리(청크 순서대로 앞에서부터 찾는다). 하나라도 못 찾으면 null. */
function locateLive(body: string, live: readonly string[]): Range[] | null {
  const ranges: Range[] = [];
  let from = 0;
  for (const text of live) {
    const range = locate(body, text, from);
    if (range === null) return null;
    ranges.push(range);
    from = range.end;
  }
  return ranges;
}

/** 공백이 아닌 본문 글자가 모두 어느 자리 안에 드는가. */
function coversBody(body: string, ranges: readonly Range[]): boolean {
  for (let i = 0; i < body.length; i += 1) {
    if (/\s/.test(body[i]!)) continue;
    if (!ranges.some((r) => i >= r.start && i < r.end)) return false;
  }
  return true;
}

/**
 * 휴지통 청크 하나를 되살려도 되는지 가른다. live 는 같은 원본의 살아 있는 청크(청크 순서대로), originContent 는 원본의 지금 본문.
 */
export function judgeTrashedChunk(
  originId: number,
  originContent: string,
  live: readonly ChunkText[],
  trashed: ChunkText,
): TrashedChunkVerdict {
  if (live.length === 0) return { kind: "restore" };
  const body = toNfc(originContent);
  const liveTexts = live.map((chunk) => toNfc(chunk.content).trim());
  const trashedText = toNfc(trashed.content).trim();
  const liveIds = live.map((chunk) => chunk.id).join(", ");

  const liveRanges = locateLive(body, liveTexts);
  if (liveRanges !== null && coversBody(body, liveRanges)) {
    return { kind: "skip", reason: `원본 ${originId} 의 본문을 살아 있는 청크(${liveIds})가 이미 다 덮는다 — ${DUPLICATE_TEXT}` };
  }
  if (trashedText.length > 0) {
    for (const [index, text] of liveTexts.entries()) {
      if (text.length > 0 && (text.includes(trashedText) || trashedText.includes(text))) {
        return { kind: "skip", reason: `원본 ${originId} 의 살아 있는 청크 ${live[index]!.id} 와 글이 겹친다 — ${DUPLICATE_TEXT}` };
      }
    }
  }
  const trashedRange = locate(body, trashedText, 0);
  if (liveRanges !== null && trashedRange !== null) {
    const index = liveRanges.findIndex((r) => r.start < trashedRange.end && trashedRange.start < r.end);
    if (index >= 0) {
      return { kind: "skip", reason: `원본 ${originId} 의 살아 있는 청크 ${live[index]!.id} 와 본문 구간이 겹친다 — ${DUPLICATE_TEXT}` };
    }
    return { kind: "restore" };
  }
  const missing = liveRanges === null ? `살아 있는 청크(${liveIds})의 글` : "이 청크의 글";
  return {
    kind: "restore_unsure",
    warning: `원본 ${originId} 에 살아 있는 청크(${liveIds})가 있지만 ${missing}을 지금 원본 본문에서 찾지 못해, `
      + "이미 있는 글인지 가를 근거가 없다 — 되살리면 같은 글이 두 번 나올 수 있으니 확인하고 고른다",
  };
}
