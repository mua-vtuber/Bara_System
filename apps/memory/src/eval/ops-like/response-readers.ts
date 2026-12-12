/**
 * eval/ops-like/response-readers.ts — 저장·조회 응답에서 평가에 필요한 값을 읽는 단일 출처.
 *
 * 뒤 단계가 응답 모양을 바꾼다(칸 추가, 조각 접기 등). 여기서 칸 이름 하나에 기대어 못 읽은 것을
 * 0건으로 세면 수치가 조용히 틀린다. 그래서 기대한 칸이 없거나 형이 다르면 어느 도구의 어느 칸인지
 * 이름 붙인 OpsEvalResponseShapeError 로 멈춘다. 응답 모양이 바뀌면 이 파일만 고치면 된다.
 */

export class OpsEvalResponseShapeError extends Error {
  constructor(source: string, path: string, problem: string, sample: unknown) {
    const excerpt = JSON.stringify(sample)?.slice(0, 300) ?? String(sample);
    super(`평가 실행기가 ${source} 응답을 읽지 못함 — ${path}: ${problem} (응답 앞부분: ${excerpt})`);
    this.name = "OpsEvalResponseShapeError";
  }
}

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function positiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

/** MCP 도구 결과(content[0].text JSON)를 푼다. isError 면 오류 봉투({code,message,details})를 돌려준다. */
export function parseToolResult(tool: string, result: unknown): { ok: true; payload: Rec } | { ok: false; error: Rec } {
  if (!isRec(result) || !Array.isArray(result.content)) {
    throw new OpsEvalResponseShapeError(tool, "content", "MCP 도구 결과에 content 목록이 없음", result);
  }
  const first = result.content[0];
  if (!isRec(first) || first.type !== "text" || typeof first.text !== "string") {
    throw new OpsEvalResponseShapeError(tool, "content[0].text", "첫 항목이 text 가 아님", result);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    throw new OpsEvalResponseShapeError(tool, "content[0].text", "JSON 이 아님", first.text);
  }
  if (!isRec(parsed)) throw new OpsEvalResponseShapeError(tool, "content[0].text", "JSON 객체가 아님", parsed);
  return result.isError === true ? { ok: false, error: parsed } : { ok: true, payload: parsed };
}

/**
 * 저장 성공 응답의 원본 노드 id. MCP 저장 도구 5종은 모두 id 칸에 싣는다
 * (store_memory 의 MCP 응답에서는 originNodeId 가 빠졌다). 정수인 칸이 없으면 멈춘다.
 */
export function readSavedNodeId(tool: string, payload: Rec): number {
  const v = payload.id;
  if (!positiveInt(v)) throw new OpsEvalResponseShapeError(tool, "id", "원본 노드 id(양의 정수)가 없음", payload);
  return v;
}

/** 저장 실패 봉투에서 code 를 읽는다. code 가 글자가 아니면 멈춘다. */
export function readToolErrorCode(tool: string, error: Rec): string {
  if (typeof error.code !== "string") throw new OpsEvalResponseShapeError(tool, "code", "오류 봉투에 code 가 없음", error);
  return error.code;
}

/** DUPLICATE 거절의 기존 노드 id. */
export function readDuplicateExistingId(tool: string, error: Rec): number {
  const details = error.details;
  if (!isRec(details) || !positiveInt(details.existingId)) {
    throw new OpsEvalResponseShapeError(tool, "details.existingId", "중복 거절에 기존 노드 id 가 없음", error);
  }
  return details.existingId;
}

/** DUPLICATE 거절의 닮은 정도(있으면). 숫자가 아니면 null. */
export function readDuplicateSimilarity(error: Rec): number | null {
  const details = error.details;
  return isRec(details) && typeof details.similarity === "number" ? details.similarity : null;
}

/** 펫 /ingest 글 저장 응답. 정상(ok:true, type:text) 이 아니면 멈춘다. */
export function readIngestOrigin(body: unknown): { originNodeId: number; cacheHit: boolean } {
  if (!isRec(body)) throw new OpsEvalResponseShapeError("/ingest", "본문", "JSON 객체가 아님", body);
  if (body.ok !== true) throw new OpsEvalResponseShapeError("/ingest", "ok", "ok:true 가 아님", body);
  if (!positiveInt(body.originNodeId)) throw new OpsEvalResponseShapeError("/ingest", "originNodeId", "원본 노드 id 가 없음", body);
  if (typeof body.cacheHit !== "boolean") throw new OpsEvalResponseShapeError("/ingest", "cacheHit", "true/false 가 아님", body);
  return { originNodeId: body.originNodeId, cacheHit: body.cacheHit };
}

/** 검색 결과 한 건에서 평가가 읽는 값. 점수 칸은 full 응답에만 있다. */
export interface SearchHit {
  id: number;
  vectorRawCosine: number | null;
  rerankerScore: number | null;
  /**
   * index 줄에 접힌 파생물 중 맞은 것(matchedVia[].id, 단계 E 설계 3.3). 칸이 없으면 빈 목록이다 —
   * full 응답과 파생물이 맞지 않은 index 줄. index 는 파생물을 원본 줄로 접으므로 "파생물로 맞음"은 이 칸으로 센다.
   */
  matchedViaIds: number[];
}

/** index 줄의 matchedVia 를 읽는다. 칸이 없으면 빈 목록, 있는데 모양이 다르면 멈춘다. */
function readMatchedViaIds(source: string, item: Rec, i: number): number[] {
  if (item.matchedVia === undefined) return [];
  if (!Array.isArray(item.matchedVia)) {
    throw new OpsEvalResponseShapeError(source, `results[${i}].matchedVia`, "목록이 아님", item);
  }
  return item.matchedVia.map((entry, j) => {
    if (!isRec(entry) || !positiveInt(entry.id)) {
      throw new OpsEvalResponseShapeError(source, `results[${i}].matchedVia[${j}].id`, "노드 id(양의 정수)가 없음", item);
    }
    return entry.id;
  });
}

/**
 * search_memory(index·full)·REST /search 응답의 결과 목록. results 가 목록이 아니거나 항목에 정수 id 가
 * 없으면 멈춘다. withComponents 면 full 응답이라 항목마다 components 객체가 있어야 한다(점수 분포 재료).
 */
export function readSearchHits(source: string, payload: unknown, withComponents: boolean): SearchHit[] {
  if (!isRec(payload) || !Array.isArray(payload.results)) {
    throw new OpsEvalResponseShapeError(source, "results", "결과 목록이 없음", payload);
  }
  return payload.results.map((item, i) => {
    if (!isRec(item) || !positiveInt(item.id)) {
      throw new OpsEvalResponseShapeError(source, `results[${i}].id`, "노드 id(양의 정수)가 없음", item);
    }
    const matchedViaIds = readMatchedViaIds(source, item, i);
    if (!withComponents) return { id: item.id, vectorRawCosine: null, rerankerScore: null, matchedViaIds };
    const components = item.components;
    if (!isRec(components)) {
      throw new OpsEvalResponseShapeError(source, `results[${i}].components`, "점수 구성 칸이 없음", item);
    }
    return {
      id: item.id,
      vectorRawCosine: typeof components.vectorRawCosine === "number" ? components.vectorRawCosine : null,
      rerankerScore: typeof components.rerankerScore === "number" ? components.rerankerScore : null,
      matchedViaIds,
    };
  });
}

/** recall_context 응답에 든 기억 id(memories[].id). */
export function readRecallIds(payload: Rec): number[] {
  if (!Array.isArray(payload.memories)) {
    throw new OpsEvalResponseShapeError("recall_context", "memories", "기억 목록이 없음", payload);
  }
  return payload.memories.map((m, i) => {
    if (!isRec(m) || !positiveInt(m.id)) {
      throw new OpsEvalResponseShapeError("recall_context", `memories[${i}].id`, "노드 id 가 없음", m);
    }
    return m.id;
  });
}

/** get_profile 응답의 facet 별 항목 id(facets.<facet>[].id). */
export function readProfileIds(payload: Rec): { facet: string; id: number }[] {
  if (!isRec(payload.facets)) {
    throw new OpsEvalResponseShapeError("get_profile", "facets", "facet 묶음 객체가 없음", payload);
  }
  const out: { facet: string; id: number }[] = [];
  for (const [facet, entries] of Object.entries(payload.facets)) {
    if (!Array.isArray(entries)) {
      throw new OpsEvalResponseShapeError("get_profile", `facets.${facet}`, "항목 목록이 아님", entries);
    }
    entries.forEach((e, i) => {
      if (!isRec(e) || !positiveInt(e.id)) {
        throw new OpsEvalResponseShapeError("get_profile", `facets.${facet}[${i}].id`, "노드 id 가 없음", e);
      }
      out.push({ facet, id: e.id });
    });
  }
  return out;
}
