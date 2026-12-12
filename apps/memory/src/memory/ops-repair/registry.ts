/**
 * memory/ops-repair/registry.ts — 항목 이름 → 정의(단계 I, 작업 I1). 목록 순서·이름은 items.ts 의 OPS_REPAIR_ITEMS 한 곳이고,
 * Record 형이라 목록에 이름을 더하면 여기 정의를 채우기 전에는 컴파일되지 않는다.
 */

import type { OpsRepairItemDef, OpsRepairItemName } from "./items.ts";
import { invalidMetadataItem, llmExtractStaleKeysItem, personCandidatesRefilterItem } from "./item-metadata.ts";
import { numericTagConceptsItem, originInputKindItem } from "./item-tags-kinds.ts";
import { derivedInheritItem } from "./item-derived.ts";
import { oldRulePlaceDateItem } from "./item-place-date.ts";
import { conflictJudgmentsPruneItem, disputedCleanupItem } from "./item-conflicts.ts";
import { reembedAllItem, trashedChunkRestoreItem, vectorIntegrityItem } from "./item-chunks-vectors.ts";
import {
  emptyProjectsItem,
  preferenceReviewItem,
  reportFragmentOnlyOriginsItem,
  reportStoredDuplicatesItem,
} from "./item-projects-reports.ts";

export const OPS_REPAIR_DEFS: Readonly<Record<OpsRepairItemName, OpsRepairItemDef>> = {
  invalid_metadata: invalidMetadataItem,
  numeric_tag_concepts: numericTagConceptsItem,
  origin_input_kind: originInputKindItem,
  derived_inherit: derivedInheritItem,
  llm_extract_stale_keys: llmExtractStaleKeysItem,
  person_candidates_refilter: personCandidatesRefilterItem,
  old_rule_place_date: oldRulePlaceDateItem,
  disputed_cleanup: disputedCleanupItem,
  trashed_chunk_restore: trashedChunkRestoreItem,
  vector_integrity: vectorIntegrityItem,
  reembed_all: reembedAllItem,
  conflict_judgments_prune: conflictJudgmentsPruneItem,
  preference_review: preferenceReviewItem,
  empty_projects: emptyProjectsItem,
  report_fragment_only_origins: reportFragmentOnlyOriginsItem,
  report_stored_duplicates: reportStoredDuplicatesItem,
};
