/**
 * memory/conflict-sentence-vectors.ts — 충돌 후보를 문장으로 펼쳐 견줄 때 쓰는 문장 벡터 공급자
 * (2026-12-08 단계 C 설계 16.7.3, 판정 R71).
 *
 * AI 기록은 재분해하지 않으므로(설정 extractor.aiRecords.decompose 꺼짐) 여러 문장 AI 기록에는 추출 문장
 * 노드가 없다. 새 한 문장 주장이 그런 기록의 한 문장과 어긋나도 기록 전체 벡터로는 띠 밖으로 묻힐 수 있다.
 * 그래서 후보 고르기(findConflictPairCandidates)는 이 공급자를 받으면 그런 후보의 문장을 그 자리에서 나눠
 * 임베딩해 문장마다 견준다.
 *
 * 펼치는 후보 = 원본(derivedKindOf === null)이고, AI 기록(aiAuthoredNodeSql)이고, 한 문장이 아니고
 * (isSingleClaimText 거짓), 재분해가 꺼져 있을 때. 같은 (노드 id, claimHash) 는 이 객체가 사는 동안 한 번만
 * 임베딩한다. 표에 남기지 않는다 — 추출 한 건(또는 C-3b 의 한 주기)마다 새로 만든다.
 */

import type { Database } from "bun:sqlite";
import type { Embedder } from "../embedding/types.ts";
import { aiAuthoredNodeSql } from "./ai-authored.ts";
import { claimHash, claimSentences } from "./claim-text.ts";
import { derivedKindOf } from "./derived-node.ts";
import type { MemoryNode } from "./types.ts";

export interface CandidateSentence {
  text: string;
  vector: Float32Array;
}

export interface CandidateSentenceVectorSource {
  /**
   * 이 후보를 문장으로 펼쳐야 하면 문장 글과 벡터, 아니면 null. 같은 (노드 id, claimHash) 는 한 번만
   * 임베딩한다(이 객체 수명 동안만 — 표에 남기지 않는다).
   *
   * hint.aiAuthored 를 주면 AI 기록 여부를 다시 묻지 않는다 — 후보 고르기가 후보 id 묶음으로 한 번에
   * 물은 값(aiAuthoredNodeIds)을 넘긴다. 주지 않으면 이 노드 하나를 묻는다.
   */
  sentencesOf(node: MemoryNode, hint?: { aiAuthored: boolean }): Promise<CandidateSentence[] | null>;
}

/** ids 가운데 AI 가 쓴 기록(aiAuthoredNodeSql)인 것. 질의 한 번. */
export function aiAuthoredNodeIds(db: Database, ids: readonly number[]): Set<number> {
  if (ids.length === 0) return new Set();
  const placeholders = ids.map(() => "?").join(", ");
  const rows = db
    // dynamic SQL: placeholder count varies, keep prepare()
    .prepare(`SELECT n.id AS id FROM knowledge_nodes n WHERE n.id IN (${placeholders}) AND ${aiAuthoredNodeSql("n")}`)
    .all(...ids) as Array<{ id: number }>;
  return new Set(rows.map((row) => row.id));
}

export function createCandidateSentenceVectorSource(deps: {
  db: Database;
  embedder: Embedder;
  aiRecordsDecompose: () => boolean;
}): CandidateSentenceVectorSource {
  const cache = new Map<string, Promise<CandidateSentence[]>>();
  return {
    async sentencesOf(node, hint) {
      if (derivedKindOf(node) !== null) return null;
      const sentences = claimSentences(node.content);
      if (sentences.length <= 1) return null;
      const aiAuthored = hint?.aiAuthored ?? aiAuthoredNodeIds(deps.db, [node.id]).has(node.id);
      if (!aiAuthored) return null;
      if (deps.aiRecordsDecompose()) return null;
      const key = `${node.id}:${claimHash(node.content)}`;
      let pending = cache.get(key);
      if (pending === undefined) {
        pending = deps.embedder.embedBatch(sentences).then((vectors) => {
          if (vectors.length !== sentences.length) {
            throw new Error(
              `후보 ${node.id} 문장 임베딩 수가 맞지 않습니다: 문장 ${sentences.length}개, 벡터 ${vectors.length}개`,
            );
          }
          return sentences.map((text, index) => ({ text, vector: vectors[index]! }));
        });
        // 실패한 임베딩은 캐시에 남기지 않는다 — 다음 호출이 다시 시도하고 같은 오류를 그대로 받는다.
        pending.catch(() => cache.delete(key));
        cache.set(key, pending);
      }
      return pending;
    },
  };
}
