/**
 * eval/ops-like/embedding-input.ts — 임베딩 입력 실험(단계 H2 측정, 단계 H3 섞인 DB 측정, 방침 P5)용 기억 벡터 다시 계산.
 *
 * 단계 H3 부터 운영 저장 경로는 기억 벡터를 태그·분류 사슬을 뗀 본문(memory/node-embedding-text.ts 의 nodeEmbeddingText)으로
 * 만든다. 이 실험은 저장 단계가 끝난 뒤, 조회를 하기 전에 평가 DB 의 기억 벡터(vec_nodes)만 다른 글로 다시 계산해 넣고 같은
 * 문항을 묻는다. 운영 코드는 바꾸지 않는다 — 저장 단계(중복 관문·충돌 검사 포함)는 운영과 같은 벡터로 돌고, 조회만 바뀐
 * 벡터를 본다.
 *
 * 벡터를 바꿀 때 knowledge_nodes.embedding_text(벡터를 만든 글의 표시, NULL 이면 content 그대로)도 같은 칸 규칙으로 적는다.
 * 그래서 옛 입력(본문 전체)으로 만든 행은 운영과 똑같이 "옛 입력 행"(findStaleEmbeddingInputNodeIds)으로 잡힌다.
 *
 * 갈래(constants.ts EMBEDDING_INPUT_MODES):
 * - recomputedFull: 모든 기억을 본문 전체(사슬 포함, H3 이전 규칙)로 — 옛 DB 를 흉내 낸다.
 * - recomputedStripped: 모든 기억을 지금 규칙(nodeEmbeddingText)으로 한 건씩 — 저장 경로(묶음 임베딩)와 계산 방식만 다른 대조군.
 * - recomputedMixed: 두 규칙의 글이 다른 기억을 번호 순으로 하나씩 번갈아 옛 규칙·지금 규칙으로 — 다시 임베딩 수리 전의
 *   옛 벡터와 새 벡터가 섞인 DB. 두 규칙의 글이 같은 기억은 지금 규칙(같은 글)이다.
 * 계산은 모두 한 건씩(embed) 한다 — 묶음 임베딩은 채움 때문에 벡터가 조금 달라진다(store-steps.ts 주석).
 */

import type { Database } from "bun:sqlite";
import type { Embedder } from "../../embedding/types.ts";
import {
  findStaleEmbeddingInputNodeIds,
  nodeEmbeddingText,
  storedEmbeddingTextOf,
} from "../../memory/node-embedding-text.ts";
import type { EmbeddingInputMode } from "./constants.ts";

export type RecomputeMode = Exclude<EmbeddingInputMode, "stored">;

export class OpsEvalEmbeddingInputError extends Error {
  constructor(message: string) {
    super(`임베딩 입력 실험 오류 — ${message}`);
    this.name = "OpsEvalEmbeddingInputError";
  }
}

/** 한 기억을 옛 규칙(본문 전체)으로 둘지 지금 규칙(nodeEmbeddingText)으로 둘지. */
type InputRule = "legacy" | "current";

/** 규칙마다 임베딩에 넣을 글. legacy 는 본문 그대로, current 는 태그·분류 사슬을 뗀 본문(운영 저장 경로와 같은 함수). */
export function embeddingTextOf(content: string, rule: InputRule): string {
  return rule === "legacy" ? content : nodeEmbeddingText(content);
}

/** 갈래와, 두 규칙의 글이 다른 기억 가운데 몇 번째인지(0부터)로 그 기억의 규칙을 정한다. */
export function inputRuleOf(mode: RecomputeMode, changedIndex: number): InputRule {
  if (mode === "recomputedFull") return "legacy";
  if (mode === "recomputedStripped") return "current";
  return changedIndex % 2 === 0 ? "legacy" : "current";
}

export interface RecomputeSummary {
  mode: RecomputeMode;
  /** 벡터를 다시 넣은 기억 수(vec_nodes 에 행이 있던 기억 전부). */
  nodes: number;
  /** 임베딩에 넣은 글이 본문과 달랐던 기억 수(지금 규칙으로 계산했고 사슬·태그·공백 정리로 글이 바뀐 기억). */
  textChanged: number;
  /** 다시 계산한 뒤 옛 입력 행으로 잡히는 기억 수(findStaleEmbeddingInputNodeIds). recomputedStripped 면 0 이어야 한다. */
  legacyNodes: number;
}

/**
 * vec_nodes 에 벡터가 있는 기억마다 갈래의 규칙대로 글을 한 건씩 임베딩해 벡터와 embedding_text 를 바꿔 넣는다.
 * 계산을 모두 마친 뒤 한 트랜잭션으로 바꿔 넣는다(중간에 실패하면 DB 는 그대로다).
 */
export async function recomputeNodeVectors(db: Database, embedder: Embedder, mode: RecomputeMode): Promise<RecomputeSummary> {
  const rows = db
    .query(
      "SELECT n.id AS id, n.content AS content FROM knowledge_nodes n WHERE n.id IN (SELECT node_id FROM vec_nodes) ORDER BY n.id",
    )
    .all() as { id: number; content: string }[];
  const planned: { id: number; vector: Float32Array; embeddingText: string | null }[] = [];
  let textChanged = 0;
  let changedIndex = 0;
  for (const row of rows) {
    const differs = nodeEmbeddingText(row.content) !== row.content;
    const rule = differs ? inputRuleOf(mode, changedIndex++) : "current";
    const text = embeddingTextOf(row.content, rule);
    if (text.trim().length === 0) throw new OpsEvalEmbeddingInputError(`기억 ${row.id} 의 ${rule} 글이 비어 있음`);
    if (text !== row.content) textChanged += 1;
    const vector = await embedder.embed(text);
    if (vector.length !== embedder.dimension) {
      throw new OpsEvalEmbeddingInputError(`기억 ${row.id} 벡터 길이 ${vector.length} 가 임베더 차원 ${embedder.dimension} 과 다름`);
    }
    planned.push({ id: row.id, vector, embeddingText: rule === "legacy" ? null : storedEmbeddingTextOf(row.content) });
  }
  const deleteVec = db.query("DELETE FROM vec_nodes WHERE node_id = ?");
  const insertVec = db.query("INSERT INTO vec_nodes (node_id, embedding) VALUES (?, ?)");
  const setEmbeddingText = db.query("UPDATE knowledge_nodes SET embedding_text = ? WHERE id = ?");
  db.transaction(() => {
    for (const { id, vector, embeddingText } of planned) {
      deleteVec.run(id);
      insertVec.run(id, vector);
      setEmbeddingText.run(embeddingText, id);
    }
  })();
  return { mode, nodes: rows.length, textChanged, legacyNodes: findStaleEmbeddingInputNodeIds(db).length };
}
