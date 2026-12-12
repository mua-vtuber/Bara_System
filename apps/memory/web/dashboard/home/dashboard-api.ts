import { apiFetch } from "../api-fetch.ts";
import type {
  ArchiveItem,
  ArchivePage,
  CleanupProposal,
  CleanupProposalActionResult,
  CleanupProposalDetail,
  CleanupProposalUndoResult,
  CleanupRunAvailability,
  ConflictMergeApproveBody,
  CleanupRunView,
  DashboardStats,
  DismissConflictResult,
  DashboardSearchOptions,
  DateOccurrencesResponse,
  EntityRegisterRevertResult,
  GraphOverviewResponse,
  MemoriesResponse,
  MemoryDetailResponse,
  OpenConflictPage,
  PersonDetailResponse,
  ProjectDetailResponse,
  RecentAutoRegisterItem,
  SearchResponse,
} from "./types.ts";

/** 오류 응답에도 항목별 적용 결과와 처리 상태가 담길 수 있다. */
export class DashboardApiError extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown) {
    super(message);
    this.name = "DashboardApiError";
  }
}

async function jsonFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await apiFetch(path, init);
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    let errorBody: unknown;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      errorBody = body;
      const message = body.error ?? body.message;
      if (message) detail += ` — ${message}`;
    } catch {
      // keep status-only detail
    }
    throw new DashboardApiError(detail, res.status, errorBody);
  }
  return res.json() as Promise<T>;
}

export function getStats(): Promise<DashboardStats> {
  return jsonFetch<DashboardStats>("/stats");
}

export function getLatest(limit = 30): Promise<MemoriesResponse> {
  return jsonFetch<MemoriesResponse>(`/memories?recent=${limit}`);
}

export function getMemoryDetail(id: number): Promise<MemoryDetailResponse> {
  return jsonFetch<MemoryDetailResponse>(`/memories/${encodeURIComponent(String(id))}`);
}

export function searchMemories(
  query: string,
  options: DashboardSearchOptions = {},
): Promise<SearchResponse> {
  const body: Record<string, unknown> = {
    query,
    limit: options.limit ?? 24,
  };
  if (options.kind) body["kind"] = options.kind;
  if (options.subcategory) body["filter"] = { subcategory: options.subcategory };
  if (options.since) body["since"] = options.since;
  if (options.until) body["until"] = options.until;

  return jsonFetch<SearchResponse>("/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function getDateOccurrences(): Promise<DateOccurrencesResponse> {
  return jsonFetch<DateOccurrencesResponse>(
    "/api/date-occurrences?days=90&pastDays=30&limit=30",
  );
}

export function getGraphOverview(limit = 120): Promise<GraphOverviewResponse> {
  return jsonFetch<GraphOverviewResponse>(`/graph/overview?limit=${limit}`);
}

export async function listArchive(limit = 100): Promise<ArchiveItem[]> {
  const body = await jsonFetch<{ archive: ArchiveItem[] }>(`/archive?limit=${limit}`);
  return body.archive ?? [];
}

export function editMemory(id: number, content: string, expectedRevision: number, reason?: string): Promise<MemoryDetailResponse> {
  return jsonFetch<MemoryDetailResponse>("/memories/" + encodeURIComponent(String(id)), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, expectedRevision, reason, source: "dashboard", editor: "dashboard" }),
  });
}

export function listArchivePage(limit = 50, cursor?: string): Promise<ArchivePage> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor !== undefined) params.set("cursor", cursor);
  return jsonFetch<ArchivePage>("/archive?" + params.toString());
}

/**
 * POST /archive/:id/restore 응답 — restored 는 되살린 기억, warnings 는 되살린 뒤 충돌 재검사를 맡기지 못한 이유 같은
 * 경고 문장(없으면 빈 배열). 서버는 warnings 를 늘 보낸다(routes/archive.ts).
 */
export interface RestoreArchiveResponse {
  restored: { id: number };
  warnings: string[];
}

export async function restoreArchiveItem(id: number): Promise<RestoreArchiveResponse> {
  const body = await jsonFetch<RestoreArchiveResponse>(`/archive/${encodeURIComponent(String(id))}/restore`, {
    method: "POST",
  });
  if (!Array.isArray(body.warnings)) {
    throw new Error("복구 응답에 warnings 칸이 없습니다");
  }
  return body;
}

export async function listCleanupProposals(limit = 20, offset = 0): Promise<{
  proposals: CleanupProposal[];
  total: number;
}> {
  return jsonFetch<{ proposals: CleanupProposal[]; total: number }>(
    `/cleanup-proposals?status=pending&limit=${limit}&offset=${offset}`,
  );
}

/**
 * 적용된 충돌 정리·중복 합치기 제안(되돌릴 수 있는 목록, 판정 R98 F1cx). 서버가 최근 것부터 상한(limit)까지 돌려주고
 * total 은 자르기 전 개수다. 실패는 jsonFetch 가 오류로 던진다(빈 목록으로 바꾸지 않는다).
 */
export async function listAppliedCleanupProposals(): Promise<{ proposals: CleanupProposal[]; total: number; limit: number }> {
  const body = await jsonFetch<{ proposals: CleanupProposal[]; total: number; limit: number }>("/cleanup-proposals?status=applied");
  if (!Array.isArray(body.proposals) || typeof body.total !== "number") {
    throw new Error("적용된 제안 응답에 proposals·total 칸이 없습니다");
  }
  return body;
}

export function getPersonDetail(id: string): Promise<PersonDetailResponse> {
  return jsonFetch<PersonDetailResponse>(`/persons/${encodeURIComponent(id)}`);
}

export function getProjectDetail(id: string): Promise<ProjectDetailResponse> {
  return jsonFetch<ProjectDetailResponse>(`/projects/${encodeURIComponent(id)}`);
}

export function getCleanupProposal(id: string): Promise<CleanupProposalDetail> {
  return jsonFetch<CleanupProposalDetail>(`/cleanup-proposals/${encodeURIComponent(id)}`);
}

export function actOnEntityRegisterProposal(id: string, choices: Record<string, unknown>): Promise<CleanupProposalActionResult> {
  return jsonFetch<CleanupProposalActionResult>(`/cleanup-proposals/${encodeURIComponent(id)}/approve`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ choices }),
  });
}

export function actOnCleanupProposal(
  id: string,
  action: "approve" | "reject",
  itemKeys?: string[],
): Promise<CleanupProposalActionResult> {
  return jsonFetch<CleanupProposalActionResult>(
    `/cleanup-proposals/${encodeURIComponent(id)}/${action}`,
    {
      method: "POST",
      ...(action === "approve" && itemKeys !== undefined ? {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemKeys }),
      } : {}),
    },
  );
}

/**
 * 충돌 정리·중복 합치기 제안 승인(단계 F 설계 4.2). 본문은 { decision? }(충돌 정리) 또는 { swapSurvivor? }(중복 합치기).
 * 409 면 needs_revision 으로 닫힌 것이고 body 에 바뀐 번호(changedNodeIds)가 있다.
 */
export function approveConflictMergeProposal(id: string, body: ConflictMergeApproveBody): Promise<CleanupProposalActionResult> {
  return jsonFetch<CleanupProposalActionResult>(`/cleanup-proposals/${encodeURIComponent(id)}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 충돌 정리·중복 합치기 적용 되돌리기(단계 F 설계 4.3). 적용 뒤 바뀐 것이 있으면 409 { code: "CLEANUP_UNDO_STALE", changedNodeIds }. */
export function undoCleanupProposal(id: string): Promise<CleanupProposalUndoResult> {
  return jsonFetch<CleanupProposalUndoResult>(`/cleanup-proposals/${encodeURIComponent(id)}/undo`, { method: "POST" });
}

/** 기억(원문 + 추출 자식)을 휴지통으로 이동한다. 영구 삭제가 아니라 /archive 에서 복원 가능. */
export function trashMemory(
  id: number,
): Promise<{ trashed: number; cascadeTrashedIds: number[] }> {
  return jsonFetch<{ trashed: number; cascadeTrashedIds: number[] }>(
    `/memories/${encodeURIComponent(String(id))}/trash`,
    { method: "POST" },
  );
}

export interface ScheduleVisibilityResult {
  nodeId: number;
  hidden: boolean;
  action: "flagged" | "unflagged" | "reverted_schedule";
  revertedRecordId?: number;
  sourceMemoFlagged?: boolean;
}

/** 기억을 일정 목록에서 빼거나(hidden=true) 다시 넣는다. 글과 날짜는 그대로다. */
export function setScheduleVisibility(id: number, hidden: boolean): Promise<ScheduleVisibilityResult> {
  return jsonFetch<ScheduleVisibilityResult>(
    `/memories/${encodeURIComponent(String(id))}/schedule-visibility`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hidden }) },
  );
}

export function getCleanupRunAvailability(): Promise<CleanupRunAvailability> {
  return jsonFetch<CleanupRunAvailability>("/api/cleanup-runs/availability");
}

export function startCleanupRun(idempotencyKey: string): Promise<{ runId: string }> {
  return jsonFetch<{ runId: string }>("/api/cleanup-runs", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idempotencyKey }),
  });
}

export function getCleanupRun(runId: string): Promise<CleanupRunView> {
  return jsonFetch<CleanupRunView>(`/api/cleanup-runs/${encodeURIComponent(runId)}`);
}

/** limit 을 빼면 서버 상수(recentListDefaultLimit)가 목록 크기를 정한다. */
export function listEntityRegisterRecords(offset = 0): Promise<{ records: RecentAutoRegisterItem[]; total: number }> {
  return jsonFetch(`/api/entity-register/records?offset=${offset}`);
}

export function revertEntityRegisterRecord(id: number): Promise<{ reverted: number; result: EntityRegisterRevertResult }> {
  return jsonFetch(`/api/entity-register/records/${encodeURIComponent(String(id))}/revert`, { method: "POST" });
}

/** 서로 어긋나 보이는 열린 충돌 쌍을 쪽 단위로 읽는다. 쪽 크기를 빼면 서버 기본값이 정한다. */
export function listOpenConflicts(limit?: number, cursor?: string): Promise<OpenConflictPage> {
  const params = new URLSearchParams();
  if (limit !== undefined) params.set("limit", String(limit));
  if (cursor !== undefined) params.set("cursor", cursor);
  const query = params.toString();
  return jsonFetch<OpenConflictPage>(query === "" ? "/conflicts" : `/conflicts?${query}`);
}

/** 두 기억을 "충돌 아님"으로 기록한다. 글은 그대로 두고 후보에서만 뺀다. */
export function dismissConflict(aId: number, bId: number, reason?: string): Promise<DismissConflictResult> {
  return jsonFetch<DismissConflictResult>("/conflicts/dismiss", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ aId, bId, ...(reason !== undefined ? { reason } : {}) }),
  });
}

/** 옛 기억(id)을 이미 저장된 새 기억(replacementId)으로 대체한다. requestId 는 호출마다 새로 만든다. */
export function supersedeMemory(id: number, replacementId: number, expectedRevision: number): Promise<unknown> {
  return jsonFetch<unknown>(`/memories/${encodeURIComponent(String(id))}/supersede`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ replacementId, expectedRevision, requestId: crypto.randomUUID() }),
  });
}

/** 기억을 철회한다. 기록은 남고 기본 검색에서만 빠진다. */
export function retractMemory(id: number, expectedRevision: number): Promise<unknown> {
  return jsonFetch<unknown>(`/memories/${encodeURIComponent(String(id))}/retract`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedRevision, requestId: crypto.randomUUID() }),
  });
}
