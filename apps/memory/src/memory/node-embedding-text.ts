/**
 * memory/node-embedding-text.ts — 기억 노드의 벡터(vec_nodes)에 넣을 글의 단일 출처(2026-12-08 결점 6-1, 방침 P5, 단계 H3).
 *
 * 기억 본문 앞의 분류 사슬(`#프로젝트:…, #…:…`)과 `#태그` 는 뜻이 아니라 분류 표시다. 그대로 임베딩하면 같은 프로젝트
 * 글끼리 사슬 때문에 서로 닮아 보이고, 답이 없는 질문에도 같은 프로젝트 글이 하한을 넘어 딸려 나왔다(H2 측정: 답 없는
 * 평균 반환 index 2.75 → 1.96, 답 있는 지표는 그대로). 그래서 기억 벡터는 태그를 뗀 본문으로 만든다.
 *
 * 태그를 뗀 본문은 새 규칙을 만들지 않고 추출기·충돌 검사가 쓰는 "주장 본문"(claim-text.ts 의 extractionClaimText —
 * parseTags(...).cleanContent 를 NFC·LF 로 맞춘 값)을 그대로 쓴다. 저장되는 content 는 바꾸지 않는다(검색 글자 색인·화면은
 * 사슬을 그대로 본다). 질의 쪽 임베딩도 바꾸지 않는다.
 *
 * 기억 본문을 임베딩하는 모든 자리(저장·묶음 저장·편집·공유 기억 고치기·저장 중복 관문·청크·파생물 다시 만들기·추출 항목·
 * 해시태그 본문·일정 노드·휴지통 되살리기·문서 그래프)는 이 파일의 nodeEmbeddingText 를 거친다.
 *
 * 어떤 입력으로 만든 벡터인지는 knowledge_nodes.embedding_text 칸이 말한다(칸 뜻: "벡터를 만든 글, NULL 이면 content 그대로").
 * 새로 쓰는 행은 임베딩한 글이 content 와 다를 때만 그 글을 적고(storedEmbeddingTextOf), 같으면 NULL 로 둔다 — 사슬 없는
 * 행에 본문을 두 번 저장하지 않기 위해서다. H3 이전에 쓴 행은 이 칸이 모두 NULL 이고 벡터는 content 전체로 만들었으므로
 * 칸 뜻과 맞는다. 그래서 "지금 규칙과 다른 입력으로 만든 벡터"는 (embedding_text ?? content) !== nodeEmbeddingText(content)
 * 인 행이다(findStaleEmbeddingInputNodeIds — 단계 I 의 다시 임베딩 수리 도구가 이 목록을 쓴다).
 */

import type { Database } from "bun:sqlite";
import { extractionClaimText } from "./claim-text.ts";

/**
 * 기억 본문 → 벡터에 넣을 글. 태그·분류 사슬을 뗀 본문이다.
 * 태그만 있는 글(뗀 본문이 비는 글)은 그 태그가 글의 전부이므로 본문 그대로를 임베딩한다 — 빈 글을 임베딩하지 않는다.
 */
export function nodeEmbeddingText(content: string): string {
  const body = extractionClaimText(content);
  return body.length > 0 ? body : content;
}

/**
 * knowledge_nodes.embedding_text 칸에 적을 값 — nodeEmbeddingText(content) 가 content 와 다르면 그 글, 같으면 NULL.
 * content 는 저장되는 값(NFC)을 받는다. 벡터를 nodeEmbeddingText(content) 로 만든 행에만 쓴다.
 */
export function storedEmbeddingTextOf(content: string): string | null {
  const text = nodeEmbeddingText(content);
  return text === content ? null : text;
}

/** 칸 규칙대로 이 행의 벡터를 만든 글 — embedding_text 가 NULL 이면 content 그대로. */
export function embeddedTextOfRow(content: string, embeddingText: string | null): string {
  return embeddingText ?? content;
}

/** 이 행의 벡터가 지금 규칙(nodeEmbeddingText)의 글로 만들어졌는가. */
export function isNodeEmbeddingInputCurrent(content: string, embeddingText: string | null): boolean {
  return embeddedTextOfRow(content, embeddingText) === nodeEmbeddingText(content);
}

/**
 * 지금 규칙과 다른 입력으로 만든 벡터를 가진 기억 번호(오름차순) — vec_nodes 에 벡터가 있는 행만 본다(이미지 노드는
 * vec_nodes 에 없다). H3 이전에 사슬·태그가 붙은 채 저장된 행이 여기 든다. 사슬도 태그도 없고 공백 정리로도 글이 같은
 * 행은 두 규칙의 글이 같아 들지 않는다. 읽기만 한다.
 */
export function findStaleEmbeddingInputNodeIds(db: Database): number[] {
  const rows = db
    .query(
      `SELECT n.id AS id, n.content AS content, n.embedding_text AS embedding_text
         FROM knowledge_nodes n
        WHERE n.id IN (SELECT node_id FROM vec_nodes)
        ORDER BY n.id`,
    )
    .all() as { id: number; content: string; embedding_text: string | null }[];
  return rows.filter((row) => !isNodeEmbeddingInputCurrent(row.content, row.embedding_text)).map((row) => row.id);
}
