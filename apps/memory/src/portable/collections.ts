/** Frozen portable contracts. SQL columns map to domain fields; JSON TEXT remains verbatim text.
 *
 * 판마다 담는 모음·제외 표·번호 할당기(allocator) 목록은 이 파일 한 곳에 둔다(PORTABLE_FORMATS). 표나 칸을 바꾸는
 * 이행을 더하면 여기 판별 목록(모음·제외 칸 목록)을 함께 고친다 — 빠뜨리면 collections-lifecycle.test.ts 가 실제
 * 스키마에서 표 목록을 읽어 실패한다. 모음 칸이 바뀌어 글 형식 내용이 달라지면 형식 판을 올린다. */
import type { Database } from 'bun:sqlite';
import type { CollectionDescriptor, PortableFormatVersion, PortableRecord } from './format.ts';
import { assertPortableScalar } from './format.ts';
import { BASELINE_VERSION } from '../db/baseline-schema.ts';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations.ts';

/** 1판 모음(기준 스키마 47 부터 있는 표). 2판은 이 목록 뒤에 V2_ADDED_COLLECTIONS 를 더한다. */
export const COLLECTIONS: readonly CollectionDescriptor[] = Object.freeze([
  Object.freeze({ name: 'memories', table: 'knowledge_nodes',
    fields: Object.freeze({"id":"id","content":"body","memory_type":"memoryType","source_type":"sourceType","importance":"importance","confidence":"confidence","platform":"platform","author":"author","created_at":"createdAt","updated_at":"updatedAt","last_accessed_at":"lastAccessedAt","access_count":"accessCount","mention_count":"mentionCount","last_mentioned_at":"lastMentionedAt","metadata_json":"metadataJson","embedding_text":"embeddingText","polarity":"polarity","project_id":"projectId","event_at":"eventAt","event_until":"eventUntil","content_hash":"contentHash"}),
    types: Object.freeze({"id":{"type":"INTEGER","nullable":false},"body":{"type":"TEXT","nullable":false},"memoryType":{"type":"TEXT","nullable":false},"sourceType":{"type":"TEXT","nullable":false},"importance":{"type":"REAL","nullable":false},"confidence":{"type":"REAL","nullable":false},"platform":{"type":"TEXT","nullable":true},"author":{"type":"TEXT","nullable":true},"createdAt":{"type":"TEXT","nullable":false},"updatedAt":{"type":"TEXT","nullable":true},"lastAccessedAt":{"type":"TEXT","nullable":false},"accessCount":{"type":"INTEGER","nullable":false},"mentionCount":{"type":"INTEGER","nullable":false},"lastMentionedAt":{"type":"TEXT","nullable":true},"metadataJson":{"type":"TEXT","nullable":false},"embeddingText":{"type":"TEXT","nullable":true},"polarity":{"type":"TEXT","nullable":true},"projectId":{"type":"TEXT","nullable":true},"eventAt":{"type":"TEXT","nullable":true},"eventUntil":{"type":"TEXT","nullable":true},"contentHash":{"type":"TEXT","nullable":true}}),
    primaryKey: Object.freeze(["id"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'archivedMemories', table: 'knowledge_nodes_archive',
    fields: Object.freeze({"id":"id","content":"body","memory_type":"memoryType","source_type":"sourceType","importance":"importance","confidence":"confidence","platform":"platform","author":"author","created_at":"createdAt","updated_at":"updatedAt","last_accessed_at":"lastAccessedAt","access_count":"accessCount","mention_count":"mentionCount","last_mentioned_at":"lastMentionedAt","metadata_json":"metadataJson","embedding_text":"embeddingText","polarity":"polarity","project_id":"projectId","event_at":"eventAt","event_until":"eventUntil","content_hash":"contentHash","archived_at":"archivedAt"}),
    types: Object.freeze({"id":{"type":"INTEGER","nullable":false},"body":{"type":"TEXT","nullable":false},"memoryType":{"type":"TEXT","nullable":false},"sourceType":{"type":"TEXT","nullable":false},"importance":{"type":"REAL","nullable":false},"confidence":{"type":"REAL","nullable":false},"platform":{"type":"TEXT","nullable":false},"author":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false},"updatedAt":{"type":"TEXT","nullable":true},"lastAccessedAt":{"type":"TEXT","nullable":false},"accessCount":{"type":"INTEGER","nullable":false},"mentionCount":{"type":"INTEGER","nullable":false},"lastMentionedAt":{"type":"TEXT","nullable":true},"metadataJson":{"type":"TEXT","nullable":false},"embeddingText":{"type":"TEXT","nullable":true},"polarity":{"type":"TEXT","nullable":true},"projectId":{"type":"TEXT","nullable":true},"eventAt":{"type":"TEXT","nullable":true},"eventUntil":{"type":"TEXT","nullable":true},"contentHash":{"type":"TEXT","nullable":true},"archivedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["id"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'memoryEdges', table: 'knowledge_edges',
    fields: Object.freeze({"id":"id","source_id":"sourceId","target_id":"targetId","relation":"relation","provenance":"provenance","source_node_id":"sourceNodeId","weight":"weight","created_at":"createdAt"}),
    types: Object.freeze({"id":{"type":"INTEGER","nullable":false},"sourceId":{"type":"INTEGER","nullable":false},"targetId":{"type":"INTEGER","nullable":false},"relation":{"type":"TEXT","nullable":false},"provenance":{"type":"TEXT","nullable":false},"sourceNodeId":{"type":"INTEGER","nullable":true},"weight":{"type":"REAL","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["id"]),
    references: Object.freeze([{"field":"targetId","collection":"memories","targetField":"id"},{"field":"sourceId","collection":"memories","targetField":"id"}]) }),
  Object.freeze({ name: 'revisions', table: 'memory_revisions',
    fields: Object.freeze({"id":"id","old_node_id":"oldNodeId","new_node_id":"newNodeId","revision_type":"revisionType","reason":"reason","similarity_score":"similarityScore","old_content":"oldContent","new_content":"newContent","editor":"editor","edit_source":"editSource","created_at":"createdAt","source_message_id":"sourceMessageId","source_platform":"sourcePlatform"}),
    types: Object.freeze({"id":{"type":"INTEGER","nullable":false},"oldNodeId":{"type":"INTEGER","nullable":false},"newNodeId":{"type":"INTEGER","nullable":true},"revisionType":{"type":"TEXT","nullable":false},"reason":{"type":"TEXT","nullable":true},"similarityScore":{"type":"REAL","nullable":true},"oldContent":{"type":"TEXT","nullable":true},"newContent":{"type":"TEXT","nullable":true},"editor":{"type":"TEXT","nullable":true},"editSource":{"type":"TEXT","nullable":true},"createdAt":{"type":"TEXT","nullable":false},"sourceMessageId":{"type":"TEXT","nullable":true},"sourcePlatform":{"type":"TEXT","nullable":true}}),
    primaryKey: Object.freeze(["id"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'mutations', table: 'memory_mutations',
    fields: Object.freeze({"request_id":"requestId","node_id":"nodeId","actor":"actor","payload_hash":"payloadHash","result_json":"resultJson","created_at":"createdAt"}),
    types: Object.freeze({"requestId":{"type":"TEXT","nullable":false},"nodeId":{"type":"INTEGER","nullable":false},"actor":{"type":"TEXT","nullable":false},"payloadHash":{"type":"TEXT","nullable":false},"resultJson":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["requestId"]),
    references: Object.freeze([{"field":"nodeId","collection":"memories","targetField":"id"}]) }),
  Object.freeze({ name: 'memorySources', table: 'memory_node_sources',
    fields: Object.freeze({"node_id":"nodeId","source_key":"sourceKey","kind":"kind","platform":"platform","external_id":"externalId","detail_json":"detailJson","created_at":"createdAt"}),
    types: Object.freeze({"nodeId":{"type":"INTEGER","nullable":false},"sourceKey":{"type":"TEXT","nullable":false},"kind":{"type":"TEXT","nullable":false},"platform":{"type":"TEXT","nullable":true},"externalId":{"type":"TEXT","nullable":true},"detailJson":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["nodeId","sourceKey"]),
    references: Object.freeze([{"field":"nodeId","collection":"memories","targetField":"id"}]) }),
  Object.freeze({ name: 'archivedMemorySources', table: 'memory_node_sources_archive',
    fields: Object.freeze({"node_id":"nodeId","source_key":"sourceKey","kind":"kind","platform":"platform","external_id":"externalId","detail_json":"detailJson","created_at":"createdAt"}),
    types: Object.freeze({"nodeId":{"type":"INTEGER","nullable":false},"sourceKey":{"type":"TEXT","nullable":false},"kind":{"type":"TEXT","nullable":false},"platform":{"type":"TEXT","nullable":true},"externalId":{"type":"TEXT","nullable":true},"detailJson":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["nodeId","sourceKey"]),
    references: Object.freeze([{"field":"nodeId","collection":"archivedMemories","targetField":"id"}]) }),
  Object.freeze({ name: 'sourceEvents', table: 'memory_source_events',
    fields: Object.freeze({"event_key":"eventKey","node_id":"nodeId","evidence_json":"evidenceJson","created_at":"createdAt"}),
    types: Object.freeze({"eventKey":{"type":"TEXT","nullable":false},"nodeId":{"type":"INTEGER","nullable":false},"evidenceJson":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["eventKey"]),
    references: Object.freeze([{"field":"nodeId","collection":"memories","targetField":"id"}]) }),
  Object.freeze({ name: 'concepts', table: 'concept_nodes',
    fields: Object.freeze({"concept_id":"conceptId","name":"name","ko_name":"koName","ko_aliases":"koAliases","en_aliases":"enAliases","description":"description","embedding_text":"embeddingText","is_tag":"isTag","is_classification_key":"isClassificationKey","is_classification_value":"isClassificationValue","tag_usage_count":"tagUsageCount","classification_usage_count":"classificationUsageCount","search_blacklist":"searchBlacklist","created_at":"createdAt","updated_at":"updatedAt"}),
    types: Object.freeze({"conceptId":{"type":"TEXT","nullable":false},"name":{"type":"TEXT","nullable":false},"koName":{"type":"TEXT","nullable":true},"koAliases":{"type":"TEXT","nullable":true},"enAliases":{"type":"TEXT","nullable":true},"description":{"type":"TEXT","nullable":true},"embeddingText":{"type":"TEXT","nullable":true},"isTag":{"type":"INTEGER","nullable":false},"isClassificationKey":{"type":"INTEGER","nullable":false},"isClassificationValue":{"type":"INTEGER","nullable":false},"tagUsageCount":{"type":"INTEGER","nullable":false},"classificationUsageCount":{"type":"INTEGER","nullable":false},"searchBlacklist":{"type":"INTEGER","nullable":false},"createdAt":{"type":"TEXT","nullable":false},"updatedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["conceptId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'people', table: 'persons',
    fields: Object.freeze({"person_id":"personId","display_name":"displayName","aliases":"aliases","external_refs":"externalRefs","birthday":"birthday","address":"address","gender":"gender","attributes_json":"attributesJson","embedding_text":"embeddingText","created_at":"createdAt","updated_at":"updatedAt"}),
    types: Object.freeze({"personId":{"type":"TEXT","nullable":false},"displayName":{"type":"TEXT","nullable":false},"aliases":{"type":"TEXT","nullable":true},"externalRefs":{"type":"TEXT","nullable":true},"birthday":{"type":"TEXT","nullable":true},"address":{"type":"TEXT","nullable":true},"gender":{"type":"TEXT","nullable":true},"attributesJson":{"type":"TEXT","nullable":false},"embeddingText":{"type":"TEXT","nullable":true},"createdAt":{"type":"TEXT","nullable":false},"updatedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["personId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'entityTypes', table: 'entity_types',
    fields: Object.freeze({"type_name":"typeName","ko_name":"koName","id_prefix":"idPrefix","created_at":"createdAt"}),
    types: Object.freeze({"typeName":{"type":"TEXT","nullable":false},"koName":{"type":"TEXT","nullable":true},"idPrefix":{"type":"TEXT","nullable":true},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["typeName"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'entities', table: 'entities',
    fields: Object.freeze({"entity_id":"entityId","type_name":"typeName","name":"name","ko_name":"koName","medium":"medium","created_by":"createdBy","external_refs":"externalRefs","created_at":"createdAt","updated_at":"updatedAt"}),
    types: Object.freeze({"entityId":{"type":"TEXT","nullable":false},"typeName":{"type":"TEXT","nullable":false},"name":{"type":"TEXT","nullable":false},"koName":{"type":"TEXT","nullable":true},"medium":{"type":"TEXT","nullable":true},"createdBy":{"type":"TEXT","nullable":true},"externalRefs":{"type":"TEXT","nullable":true},"createdAt":{"type":"TEXT","nullable":false},"updatedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["entityId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'entityAttributes', table: 'entity_attributes',
    fields: Object.freeze({"entity_id":"entityId","attr_key":"attrKey","attr_value":"attrValue","is_column":"isColumn"}),
    types: Object.freeze({"entityId":{"type":"TEXT","nullable":false},"attrKey":{"type":"TEXT","nullable":false},"attrValue":{"type":"TEXT","nullable":false},"isColumn":{"type":"INTEGER","nullable":false}}),
    primaryKey: Object.freeze(["entityId","attrKey"]),
    references: Object.freeze([{"field":"entityId","collection":"entities","targetField":"entityId"}]) }),
  Object.freeze({ name: 'memoryConceptLinks', table: 'node_concept_edges',
    fields: Object.freeze({"node_id":"nodeId","concept_id":"conceptId","role":"role","provenance":"provenance","source_node_id":"sourceNodeId","created_at":"createdAt"}),
    types: Object.freeze({"nodeId":{"type":"INTEGER","nullable":false},"conceptId":{"type":"TEXT","nullable":false},"role":{"type":"TEXT","nullable":false},"provenance":{"type":"TEXT","nullable":false},"sourceNodeId":{"type":"INTEGER","nullable":true},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["nodeId","conceptId","role"]),
    references: Object.freeze([{"field":"conceptId","collection":"concepts","targetField":"conceptId"},{"field":"nodeId","collection":"memories","targetField":"id"}]) }),
  Object.freeze({ name: 'memoryPersonLinks', table: 'node_person_edges',
    fields: Object.freeze({"node_id":"nodeId","person_id":"personId","relation":"relation","provenance":"provenance","source_node_id":"sourceNodeId","created_at":"createdAt"}),
    types: Object.freeze({"nodeId":{"type":"INTEGER","nullable":false},"personId":{"type":"TEXT","nullable":false},"relation":{"type":"TEXT","nullable":false},"provenance":{"type":"TEXT","nullable":false},"sourceNodeId":{"type":"INTEGER","nullable":true},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["nodeId","personId","relation"]),
    references: Object.freeze([{"field":"personId","collection":"people","targetField":"personId"},{"field":"nodeId","collection":"memories","targetField":"id"}]) }),
  Object.freeze({ name: 'conceptLinks', table: 'concept_edges',
    fields: Object.freeze({"source_concept_id":"sourceConceptId","target_concept_id":"targetConceptId","relation":"relation","provenance":"provenance","source_node_id":"sourceNodeId","weight":"weight","created_at":"createdAt","updated_at":"updatedAt"}),
    types: Object.freeze({"sourceConceptId":{"type":"TEXT","nullable":false},"targetConceptId":{"type":"TEXT","nullable":false},"relation":{"type":"TEXT","nullable":false},"provenance":{"type":"TEXT","nullable":false},"sourceNodeId":{"type":"INTEGER","nullable":true},"weight":{"type":"REAL","nullable":false},"createdAt":{"type":"TEXT","nullable":false},"updatedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["sourceConceptId","targetConceptId","relation"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'entityConceptLinks', table: 'entity_concept_edges',
    fields: Object.freeze({"entity_id":"entityId","concept_id":"conceptId","role":"role","provenance":"provenance","source_node_id":"sourceNodeId","weight":"weight","created_at":"createdAt"}),
    types: Object.freeze({"entityId":{"type":"TEXT","nullable":false},"conceptId":{"type":"TEXT","nullable":false},"role":{"type":"TEXT","nullable":false},"provenance":{"type":"TEXT","nullable":false},"sourceNodeId":{"type":"INTEGER","nullable":true},"weight":{"type":"REAL","nullable":true},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["entityId","conceptId","role"]),
    references: Object.freeze([{"field":"conceptId","collection":"concepts","targetField":"conceptId"},{"field":"entityId","collection":"entities","targetField":"entityId"}]) }),
  Object.freeze({ name: 'entityRelations', table: 'entity_relation_edges',
    fields: Object.freeze({"source_type":"sourceType","source_id":"sourceId","target_type":"targetType","target_id":"targetId","relation":"relation","provenance":"provenance","source_node_id":"sourceNodeId","weight":"weight","created_at":"createdAt"}),
    types: Object.freeze({"sourceType":{"type":"TEXT","nullable":false},"sourceId":{"type":"TEXT","nullable":false},"targetType":{"type":"TEXT","nullable":false},"targetId":{"type":"TEXT","nullable":false},"relation":{"type":"TEXT","nullable":false},"provenance":{"type":"TEXT","nullable":false},"sourceNodeId":{"type":"INTEGER","nullable":true},"weight":{"type":"REAL","nullable":true},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["sourceType","sourceId","targetType","targetId","relation"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'hierarchy', table: 'hierarchy_edges',
    fields: Object.freeze({"source_type":"sourceType","source_id":"sourceId","target_type":"targetType","target_id":"targetId","relation":"relation","provenance":"provenance","source_node_id":"sourceNodeId","weight":"weight","created_at":"createdAt"}),
    types: Object.freeze({"sourceType":{"type":"TEXT","nullable":false},"sourceId":{"type":"TEXT","nullable":false},"targetType":{"type":"TEXT","nullable":false},"targetId":{"type":"TEXT","nullable":false},"relation":{"type":"TEXT","nullable":false},"provenance":{"type":"TEXT","nullable":false},"sourceNodeId":{"type":"INTEGER","nullable":true},"weight":{"type":"REAL","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["sourceType","sourceId","targetType","targetId","relation"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'projectVocabulary', table: 'project_vocabularies',
    fields: Object.freeze({"project_id":"projectId","term":"term","expanded_meaning":"expandedMeaning","added_at":"addedAt","added_by":"addedBy"}),
    types: Object.freeze({"projectId":{"type":"TEXT","nullable":false},"term":{"type":"TEXT","nullable":false},"expandedMeaning":{"type":"TEXT","nullable":false},"addedAt":{"type":"TEXT","nullable":false},"addedBy":{"type":"TEXT","nullable":true}}),
    primaryKey: Object.freeze(["projectId","term"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'synonyms', table: 'synonym_user_entries',
    fields: Object.freeze({"entry_id":"entryId","term":"term","synonym":"synonym","lang":"lang","created_at":"createdAt"}),
    types: Object.freeze({"entryId":{"type":"TEXT","nullable":false},"term":{"type":"TEXT","nullable":false},"synonym":{"type":"TEXT","nullable":false},"lang":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["entryId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'classificationVocabulary', table: 'classify_vocab_user_entries',
    fields: Object.freeze({"entry_id":"entryId","type_name":"typeName","slot":"slot","value":"value","created_at":"createdAt"}),
    types: Object.freeze({"entryId":{"type":"TEXT","nullable":false},"typeName":{"type":"TEXT","nullable":false},"slot":{"type":"TEXT","nullable":false},"value":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["entryId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'classificationOverrides', table: 'classify_vocab_overrides',
    fields: Object.freeze({"override_id":"overrideId","type_name":"typeName","slot":"slot","value":"value","kind":"kind","created_at":"createdAt"}),
    types: Object.freeze({"overrideId":{"type":"TEXT","nullable":false},"typeName":{"type":"TEXT","nullable":false},"slot":{"type":"TEXT","nullable":false},"value":{"type":"TEXT","nullable":false},"kind":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["overrideId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'relationNames', table: 'relation_name_user_entries',
    fields: Object.freeze({"entry_id":"entryId","relation_key":"relationKey","relation_name":"relationName","source_types":"sourceTypes","target_types":"targetTypes","default_target_type":"defaultTargetType","created_at":"createdAt"}),
    types: Object.freeze({"entryId":{"type":"TEXT","nullable":false},"relationKey":{"type":"TEXT","nullable":false},"relationName":{"type":"TEXT","nullable":false},"sourceTypes":{"type":"TEXT","nullable":false},"targetTypes":{"type":"TEXT","nullable":false},"defaultTargetType":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["entryId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'recognitionPatterns', table: 'regex_user_patterns',
    fields: Object.freeze({"pattern_id":"patternId","pattern_text":"patternText","score":"score","category":"category","polarity":"polarity","description":"description","lang":"lang","enabled":"enabled","match_count":"matchCount","created_at":"createdAt","updated_at":"updatedAt"}),
    types: Object.freeze({"patternId":{"type":"TEXT","nullable":false},"patternText":{"type":"TEXT","nullable":false},"score":{"type":"INTEGER","nullable":false},"category":{"type":"TEXT","nullable":false},"polarity":{"type":"TEXT","nullable":true},"description":{"type":"TEXT","nullable":true},"lang":{"type":"TEXT","nullable":false},"enabled":{"type":"INTEGER","nullable":false},"matchCount":{"type":"INTEGER","nullable":false},"createdAt":{"type":"TEXT","nullable":false},"updatedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["patternId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'recognitionBoosters', table: 'regex_user_boosters',
    fields: Object.freeze({"booster_id":"boosterId","word":"word","score":"score","description":"description","lang":"lang","enabled":"enabled","hit_count":"hitCount","created_at":"createdAt","updated_at":"updatedAt"}),
    types: Object.freeze({"boosterId":{"type":"TEXT","nullable":false},"word":{"type":"TEXT","nullable":false},"score":{"type":"INTEGER","nullable":false},"description":{"type":"TEXT","nullable":true},"lang":{"type":"TEXT","nullable":false},"enabled":{"type":"INTEGER","nullable":false},"hitCount":{"type":"INTEGER","nullable":false},"createdAt":{"type":"TEXT","nullable":false},"updatedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["boosterId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'assets', table: 'asset_files',
    fields: Object.freeze({"sha256":"sha256","asset_type":"assetType","asset_path":"assetPath","byte_size":"byteSize","mime_type":"mimeType","original_name":"originalName","first_imported_at":"firstImportedAt"}),
    types: Object.freeze({"sha256":{"type":"TEXT","nullable":false},"assetType":{"type":"TEXT","nullable":false},"assetPath":{"type":"TEXT","nullable":false},"byteSize":{"type":"INTEGER","nullable":false},"mimeType":{"type":"TEXT","nullable":true},"originalName":{"type":"TEXT","nullable":true},"firstImportedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["sha256"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'assetImports', table: 'asset_file_imports',
    fields: Object.freeze({"import_id":"importId","asset_sha256":"assetSha256","source":"source","source_ref":"sourceRef","original_name":"originalName","imported_at":"importedAt","author":"author","user_id":"userId"}),
    types: Object.freeze({"importId":{"type":"TEXT","nullable":false},"assetSha256":{"type":"TEXT","nullable":false},"source":{"type":"TEXT","nullable":false},"sourceRef":{"type":"TEXT","nullable":true},"originalName":{"type":"TEXT","nullable":true},"importedAt":{"type":"TEXT","nullable":false},"author":{"type":"TEXT","nullable":false},"userId":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["importId"]),
    references: Object.freeze([{"field":"assetSha256","collection":"assets","targetField":"sha256"}]) }),
  Object.freeze({ name: 'documents', table: 'documents',
    fields: Object.freeze({"document_id":"documentId","asset_sha256":"assetSha256","title":"title","document_type":"documentType","chunk_count":"chunkCount","has_summary":"hasSummary","has_extracted":"hasExtracted","source_metadata":"sourceMetadata","created_at":"createdAt","updated_at":"updatedAt"}),
    types: Object.freeze({"documentId":{"type":"TEXT","nullable":false},"assetSha256":{"type":"TEXT","nullable":false},"title":{"type":"TEXT","nullable":false},"documentType":{"type":"TEXT","nullable":false},"chunkCount":{"type":"INTEGER","nullable":false},"hasSummary":{"type":"INTEGER","nullable":false},"hasExtracted":{"type":"INTEGER","nullable":false},"sourceMetadata":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false},"updatedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["documentId"]),
    references: Object.freeze([{"field":"assetSha256","collection":"assets","targetField":"sha256"}]) }),
  Object.freeze({ name: 'documentOwners', table: 'document_record_owners',
    fields: Object.freeze({"document_id":"documentId","node_id":"nodeId","created_at":"createdAt"}),
    types: Object.freeze({"documentId":{"type":"TEXT","nullable":false},"nodeId":{"type":"INTEGER","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["documentId"]),
    references: Object.freeze([{"field":"documentId","collection":"documents","targetField":"documentId"}]) }),
  Object.freeze({ name: 'images', table: 'images',
    fields: Object.freeze({"asset_sha256":"assetSha256","thumb_sha256":"thumbSha256","width":"width","height":"height","mime":"mime","preserve_mode":"preserveMode","is_animated":"isAnimated","warnings_json":"warningsJson","has_caption_auto":"hasCaptionAuto","created_at":"createdAt"}),
    types: Object.freeze({"assetSha256":{"type":"TEXT","nullable":false},"thumbSha256":{"type":"TEXT","nullable":true},"width":{"type":"INTEGER","nullable":false},"height":{"type":"INTEGER","nullable":false},"mime":{"type":"TEXT","nullable":false},"preserveMode":{"type":"TEXT","nullable":false},"isAnimated":{"type":"INTEGER","nullable":false},"warningsJson":{"type":"TEXT","nullable":false},"hasCaptionAuto":{"type":"INTEGER","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["assetSha256"]),
    references: Object.freeze([{"field":"assetSha256","collection":"assets","targetField":"sha256"}]) }),
  Object.freeze({ name: 'chunkSummaries', table: 'chunk_summaries',
    fields: Object.freeze({"summary_id":"summaryId","parent_chunk_id":"parentChunkId","parent_document_id":"parentDocumentId","summary_text":"summaryText","generated_by":"generatedBy","generated_at":"generatedAt","has_embedding":"hasEmbedding"}),
    types: Object.freeze({"summaryId":{"type":"TEXT","nullable":false},"parentChunkId":{"type":"INTEGER","nullable":false},"parentDocumentId":{"type":"TEXT","nullable":false},"summaryText":{"type":"TEXT","nullable":false},"generatedBy":{"type":"TEXT","nullable":false},"generatedAt":{"type":"TEXT","nullable":false},"hasEmbedding":{"type":"INTEGER","nullable":false}}),
    primaryKey: Object.freeze(["summaryId"]),
    references: Object.freeze([{"field":"parentDocumentId","collection":"documents","targetField":"documentId"},{"field":"parentChunkId","collection":"memories","targetField":"id"}]) }),
  Object.freeze({ name: 'relationSummaries', table: 'relation_summaries',
    fields: Object.freeze({"summary_id":"summaryId","from_concept_id":"fromConceptId","to_concept_id":"toConceptId","relation_name":"relationName","summary_text":"summaryText","confidence":"confidence","generated_by":"generatedBy","generated_at":"generatedAt","has_embedding":"hasEmbedding","source_document_id":"sourceDocumentId"}),
    types: Object.freeze({"summaryId":{"type":"TEXT","nullable":false},"fromConceptId":{"type":"TEXT","nullable":false},"toConceptId":{"type":"TEXT","nullable":false},"relationName":{"type":"TEXT","nullable":false},"summaryText":{"type":"TEXT","nullable":false},"confidence":{"type":"REAL","nullable":false},"generatedBy":{"type":"TEXT","nullable":false},"generatedAt":{"type":"TEXT","nullable":false},"hasEmbedding":{"type":"INTEGER","nullable":false},"sourceDocumentId":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["summaryId"]),
    references: Object.freeze([{"field":"sourceDocumentId","collection":"documents","targetField":"documentId"}]) }),
  Object.freeze({ name: 'aliasSuggestions', table: 'concept_alias_suggestions',
    fields: Object.freeze({"suggestion_id":"suggestionId","new_concept_id":"newConceptId","candidate_concept_id":"candidateConceptId","cosine":"cosine","status":"status","created_at":"createdAt","resolved_at":"resolvedAt"}),
    types: Object.freeze({"suggestionId":{"type":"TEXT","nullable":false},"newConceptId":{"type":"TEXT","nullable":false},"candidateConceptId":{"type":"TEXT","nullable":false},"cosine":{"type":"REAL","nullable":false},"status":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false},"resolvedAt":{"type":"TEXT","nullable":true}}),
    primaryKey: Object.freeze(["suggestionId"]),
    references: Object.freeze([{"field":"candidateConceptId","collection":"concepts","targetField":"conceptId"},{"field":"newConceptId","collection":"concepts","targetField":"conceptId"}]) }),
  Object.freeze({ name: 'cleanupProposals', table: 'cleanup_proposals',
    fields: Object.freeze({"id":"id","kind":"kind","payload_json":"payloadJson","status":"status","created_at":"createdAt","resolved_at":"resolvedAt"}),
    types: Object.freeze({"id":{"type":"TEXT","nullable":false},"kind":{"type":"TEXT","nullable":false},"payloadJson":{"type":"TEXT","nullable":false},"status":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false},"resolvedAt":{"type":"TEXT","nullable":true}}),
    primaryKey: Object.freeze(["id"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'cleanupItems', table: 'cleanup_proposal_item_journal',
    fields: Object.freeze({"proposal_id":"proposalId","item_key":"itemKey","status":"status","detail":"detail","after_fingerprint":"afterFingerprint","applied_at":"appliedAt"}),
    types: Object.freeze({"proposalId":{"type":"TEXT","nullable":false},"itemKey":{"type":"TEXT","nullable":false},"status":{"type":"TEXT","nullable":false},"detail":{"type":"TEXT","nullable":true},"afterFingerprint":{"type":"TEXT","nullable":true},"appliedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["proposalId","itemKey"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'cleanupStages', table: 'cleanup_stage_results',
    fields: Object.freeze({"stage":"stage","target_key":"targetKey","status":"status","input_fingerprint":"inputFingerprint","stage_version":"stageVersion","attempt_count":"attemptCount","next_retry_at":"nextRetryAt","last_error":"lastError","updated_at":"updatedAt"}),
    types: Object.freeze({"stage":{"type":"TEXT","nullable":false},"targetKey":{"type":"TEXT","nullable":false},"status":{"type":"TEXT","nullable":false},"inputFingerprint":{"type":"TEXT","nullable":false},"stageVersion":{"type":"INTEGER","nullable":false},"attemptCount":{"type":"INTEGER","nullable":false},"nextRetryAt":{"type":"TEXT","nullable":true},"lastError":{"type":"TEXT","nullable":true},"updatedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["stage","targetKey"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'cleanupRuns', table: 'cleanup_runs',
    fields: Object.freeze({"run_id":"runId","trigger":"trigger","status":"status","started_at":"startedAt","finished_at":"finishedAt","options_json":"optionsJson","aggregates_json":"aggregatesJson","idempotency_key":"idempotencyKey"}),
    types: Object.freeze({"runId":{"type":"TEXT","nullable":false},"trigger":{"type":"TEXT","nullable":false},"status":{"type":"TEXT","nullable":false},"startedAt":{"type":"TEXT","nullable":false},"finishedAt":{"type":"TEXT","nullable":true},"optionsJson":{"type":"TEXT","nullable":false},"aggregatesJson":{"type":"TEXT","nullable":false},"idempotencyKey":{"type":"TEXT","nullable":true}}),
    primaryKey: Object.freeze(["runId"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'events', table: 'events',
    fields: Object.freeze({"id":"id","type":"type","payload_json":"payloadJson","created_at":"createdAt"}),
    types: Object.freeze({"id":{"type":"INTEGER","nullable":false},"type":{"type":"TEXT","nullable":false},"payloadJson":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["id"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'evolutionHistory', table: 'evolver_activity',
    fields: Object.freeze({"id":"id","ran_at":"ranAt","cluster_edges_added":"clusterEdgesAdded","nodes_archived":"nodesArchived","nodes_purged":"nodesPurged","soon_to_purge_count":"soonToPurgeCount"}),
    types: Object.freeze({"id":{"type":"INTEGER","nullable":false},"ranAt":{"type":"TEXT","nullable":false},"clusterEdgesAdded":{"type":"INTEGER","nullable":false},"nodesArchived":{"type":"INTEGER","nullable":false},"nodesPurged":{"type":"INTEGER","nullable":false},"soonToPurgeCount":{"type":"INTEGER","nullable":false}}),
    primaryKey: Object.freeze(["id"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'tagReflows', table: 'tag_reflow_log',
    fields: Object.freeze({"log_id":"logId","node_id":"nodeId","parent_concept_id":"parentConceptId","trigger_hierarchy":"triggerHierarchy","detached_at":"detachedAt"}),
    types: Object.freeze({"logId":{"type":"TEXT","nullable":false},"nodeId":{"type":"INTEGER","nullable":false},"parentConceptId":{"type":"TEXT","nullable":false},"triggerHierarchy":{"type":"TEXT","nullable":false},"detachedAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["logId"]),
    references: Object.freeze([]) }),
]);
/** 2판에서 더한 모음 — 항목 자동 등록 기록과 무시 기록(v48 이행이 만든 표). 복원은 원래 번호를 그대로 넣는다.
 * 참조 규칙(references)은 두지 않는다: source_node_id 에 외래 키가 없어 영구 삭제된 노드를 가리키는 기록이 남을 수 있고,
 * target_id 는 대상 종류(target_type)에 따라 노드 번호·항목 id·사람 id 를 글자로 담는다. 원래 번호를 그대로 옮기므로
 * 원본과 같은 뜻으로 남는다. */
const V2_ADDED_COLLECTIONS: readonly CollectionDescriptor[] = Object.freeze([
  Object.freeze({ name: 'entityRegisterRecords', table: 'entity_register_records',
    fields: Object.freeze({"id":"id","stage":"stage","run_id":"runId","proposal_id":"proposalId","source_node_id":"sourceNodeId","item_kind":"itemKind","target_type":"targetType","target_id":"targetId","name":"name","decided_by":"decidedBy","status":"status","detail_json":"detailJson","created_at":"createdAt","reverted_at":"revertedAt"}),
    types: Object.freeze({"id":{"type":"INTEGER","nullable":false},"stage":{"type":"TEXT","nullable":false},"runId":{"type":"TEXT","nullable":true},"proposalId":{"type":"TEXT","nullable":true},"sourceNodeId":{"type":"INTEGER","nullable":false},"itemKind":{"type":"TEXT","nullable":false},"targetType":{"type":"TEXT","nullable":false},"targetId":{"type":"TEXT","nullable":false},"name":{"type":"TEXT","nullable":false},"decidedBy":{"type":"TEXT","nullable":false},"status":{"type":"TEXT","nullable":false},"detailJson":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false},"revertedAt":{"type":"TEXT","nullable":true}}),
    primaryKey: Object.freeze(["id"]),
    references: Object.freeze([]) }),
  Object.freeze({ name: 'entityRegisterIgnores', table: 'entity_register_ignores',
    fields: Object.freeze({"source_node_id":"sourceNodeId","kind":"kind","name_key":"nameKey","reason":"reason","created_at":"createdAt"}),
    types: Object.freeze({"sourceNodeId":{"type":"INTEGER","nullable":false},"kind":{"type":"TEXT","nullable":false},"nameKey":{"type":"TEXT","nullable":false},"reason":{"type":"TEXT","nullable":false},"createdAt":{"type":"TEXT","nullable":false}}),
    primaryKey: Object.freeze(["sourceNodeId","kind","nameKey"]),
    references: Object.freeze([]) }),
]);
for (const descriptor of [...COLLECTIONS, ...V2_ADDED_COLLECTIONS]) {
  for (const spec of Object.values(descriptor.types)) Object.freeze(spec);
  for (const reference of descriptor.references) Object.freeze(reference);
}
/** 모음 표가 생긴 원본 스키마 버전. 적지 않은 모음은 기준 스키마(BASELINE_VERSION)부터 있다. 그보다 옛 원본에는 표가
 * 없으므로 내보내기는 그 모음을 빈 목록으로 쓴다(없는 표를 읽지 않는다). */
const COLLECTION_TABLE_SINCE: Readonly<Record<string, number>> = Object.freeze({ entityRegisterRecords: 48, entityRegisterIgnores: 48 });
function collectionTableExistsAt(descriptor: CollectionDescriptor, schemaVersion: number): boolean {
  return (COLLECTION_TABLE_SINCE[descriptor.name] ?? BASELINE_VERSION) <= schemaVersion;
}
/** 1판 번호 할당기: 모음 이름 → AUTOINCREMENT 표(sqlite_sequence 를 되돌릴 표). */
export const ALLOCATORS = Object.freeze({ memories: 'knowledge_nodes', memoryEdges: 'knowledge_edges', revisions: 'memory_revisions', events: 'events', evolutionHistory: 'evolver_activity' });
export const INDEX_TABLES = Object.freeze(['vec_nodes','concept_vec','person_vec','entities_vec','chunk_summary_vec','relation_summary_vec','concept_siglip_vec','image_vec','knowledge_nodes_fts','knowledge_nodes_trgm','concept_nodes_fts','concept_nodes_uni','persons_fts','persons_uni','entities_fts','entities_uni']);
/** 내보내기가 읽을 수 있는 원본 스키마 버전 — 기준(BASELINE_VERSION)부터 지금 프로그램의 CURRENT_SCHEMA_VERSION 까지.
 * 펫은 업데이트 직전에 새 프로그램으로 옛 DB 를 내보내므로 바로 이전 배포의 버전도 받아야 한다(아래 assertSourceSchema 주석).
 * 위 끝은 이행 목록에서 계산하므로 이행을 더해도 이 줄을 고치지 않는다. 새 표·칸은 assertSourceSchema 가 막는다. */
export const SUPPORTED_SOURCE_SCHEMA_VERSIONS: readonly number[] = Object.freeze(
  Array.from({ length: CURRENT_SCHEMA_VERSION - BASELINE_VERSION + 1 }, (_, offset) => BASELINE_VERSION + offset),
);

/** 글 형식이 담지 않는 표. since 는 그 표가 생긴 스키마 버전이다. */
export interface ExcludedTable { columns: readonly string[]; since: number; reason: string }

/** 지금 판(2판)이 담지 않는 표. */
export const EXCLUDED_TABLE_SPECS: Readonly<Record<string, ExcludedTable>> = Object.freeze({
  schema_version: { columns: Object.freeze(['version', 'applied_at']), since: 47, reason: 'Target schema version is created by the restorer' },
  memory_visibility_state: { columns: Object.freeze(['id', 'generation']), since: 47, reason: 'Target visibility generation is recomputed' },
  asset_folder_pairing: { columns: Object.freeze(['id', 'pairing_id', 'created_at']), since: 47, reason: 'Target asset folder receives a new pairing identity' },
  document_ocr_page_results: {
    columns: Object.freeze(['document_id', 'page_index', 'page_count', 'input_fingerprint', 'status', 'markdown', 'attempt_count', 'next_retry_at', 'last_error', 'input_tokens', 'output_tokens', 'updated_at']),
    since: 49, reason: 'Server OCR page work ledger is transient processing state, not part of the portable format',
  },
  document_ocr_daily_usage: {
    columns: Object.freeze(['day', 'page_calls']),
    since: 49, reason: 'Server OCR daily call counter is transient processing state, not part of the portable format',
  },
  backfill_attempts: {
    columns: Object.freeze(['kind', 'target_key', 'node_id', 'input_fingerprint', 'status', 'attempt_count', 'next_retry_at', 'last_error', 'last_attempt_at']),
    since: 50, reason: '백필 재시도 기록은 일시 처리 상태라 글 형식에 넣지 않는다',
  },
  mcp_tool_usage_daily: {
    columns: Object.freeze(['day', 'client', 'kind', 'name', 'outcome', 'calls', 'timed_calls', 'duration_ms_sum', 'duration_ms_max', 'result_measured_calls', 'result_rows_sum', 'empty_result_calls']),
    since: 52, reason: 'MCP 도구 호출 횟수는 운영 기록이지 기억이 아니라 글 형식에 넣지 않는다',
  },
  mcp_tool_error_daily: {
    columns: Object.freeze(['day', 'client', 'name', 'code', 'calls']),
    since: 54, reason: 'MCP 도구 오류 코드별 횟수는 운영 기록이지 기억이 아니라 글 형식에 넣지 않는다',
  },
  conflict_judgments: {
    columns: Object.freeze(['pair_key', 'judge_model', 'prompt_version', 'verdict', 'judged_at']),
    since: 53, reason: '다시 만들 수 있는 판정 결과 기록',
  },
});

/** 1판만 뺀 표 — 2판이 모음으로 담는다. 1판 묶음의 manifest 를 검사할 때 쓴다(옛 판 계약이라 바꾸지 않는다). */
const V1_ONLY_EXCLUDED_TABLE_SPECS: Readonly<Record<string, ExcludedTable>> = Object.freeze({
  entity_register_records: {
    columns: Object.freeze(['id', 'stage', 'run_id', 'proposal_id', 'source_node_id', 'item_kind', 'target_type', 'target_id', 'name', 'decided_by', 'status', 'detail_json', 'created_at', 'reverted_at']),
    since: 48, reason: 'Auto-registration undo records are not part of portable format v1',
  },
  entity_register_ignores: {
    columns: Object.freeze(['source_node_id', 'kind', 'name_key', 'reason', 'created_at']),
    since: 48, reason: 'Auto-registration ignore records are not part of portable format v1',
  },
});

/** 한 판의 계약: 담는 모음, 번호 할당기, 담지 않는 표, 그 판 묶음을 복원할 때 안내에 적는 줄. */
export interface PortableFormatSpec {
  version: PortableFormatVersion;
  collections: readonly CollectionDescriptor[];
  allocators: Readonly<Record<string, string>>;
  excluded: Readonly<Record<string, ExcludedTable>>;
  restoreNotices: readonly string[];
}

export const PORTABLE_FORMATS: Readonly<Record<PortableFormatVersion, PortableFormatSpec>> = Object.freeze({
  1: Object.freeze({
    version: 1, collections: COLLECTIONS, allocators: ALLOCATORS,
    excluded: Object.freeze({ ...EXCLUDED_TABLE_SPECS, ...V1_ONLY_EXCLUDED_TABLE_SPECS }),
    restoreNotices: Object.freeze([
      '1판 묶음에는 항목 자동 등록 기록(entity_register_records)과 무시 기록(entity_register_ignores)이 없어 두 표를 빈 채로 복원했다',
    ]),
  }),
  2: Object.freeze({
    version: 2, collections: Object.freeze([...COLLECTIONS, ...V2_ADDED_COLLECTIONS]),
    allocators: Object.freeze({ ...ALLOCATORS, entityRegisterRecords: 'entity_register_records' }),
    excluded: EXCLUDED_TABLE_SPECS,
    restoreNotices: Object.freeze([]),
  }),
});
/** 내보내기가 쓰는 판. 읽기는 PORTABLE_FORMATS 의 모든 판. */
export const CURRENT_PORTABLE_FORMAT: PortableFormatSpec = PORTABLE_FORMATS[2];

/** manifest 의 형식 판으로 계약을 고른다. 모르는 판(이 프로그램보다 새 판 포함)은 이름 붙은 오류로 거절한다. */
export function portableFormatOf(version: unknown): PortableFormatSpec {
  const spec = typeof version === 'number' ? PORTABLE_FORMATS[version as PortableFormatVersion] : undefined;
  if (!spec) throw new Error('Unsupported archive format/version');
  return spec;
}

export function excludedTablesFor(format: PortableFormatSpec, schemaVersion: number): Record<string, readonly string[]> {
  return Object.fromEntries(
    Object.entries(format.excluded).filter(([, spec]) => spec.since <= schemaVersion).map(([name, spec]) => [name, spec.columns]),
  );
}

export function exclusionEntriesFor(format: PortableFormatSpec, schemaVersion: number): Array<{ name: string; reason: string }> {
  return Object.entries(format.excluded).filter(([, spec]) => spec.since <= schemaVersion).map(([name, spec]) => ({ name, reason: spec.reason }));
}

/** 검색 색인 표인지: INDEX_TABLES 의 가상 표, 그 그림자 표(`<색인>_…`, PRAGMA table_list 의 type 'shadow'),
 * sqlite-vec 의 벡터 조각 표(`<벡터 색인>_vector_chunks00`, type 'table'). 색인은 복원 때 다시 계산한다. */
export function isPortableIndexTable(table: { name: string; type: string }): boolean {
  if (table.type === 'virtual') return INDEX_TABLES.includes(table.name);
  if (table.type === 'shadow') return INDEX_TABLES.some(n => table.name.startsWith(n + '_'));
  return INDEX_TABLES.slice(0, 8).some(n => table.name === n + '_vector_chunks00');
}

/** Fail closed on source tables and columns unknown to the current frozen mapping.
 *
 * 스키마를 바꿀 때 지킬 것: 바라 펫은 업데이트 직전에 *새* 프로그램의 내보내기로 *옛* DB 를 읽는다(apps/pet
 * `src/service/maintenance/upgrade.ts`, 마이그레이션 전). 그래서 새 스키마(v48+)를 도입해도 이 함수와 매핑은 바로
 * 이전 배포의 스키마를 계속 읽을 수 있어야 한다 — 이전 버전을 거절하면 모든 업데이트가 백업 단계에서 멈춘다. */
export function assertSourceSchema(db: Database): number {
  const version = db.query('SELECT MAX(version) AS version FROM schema_version').get() as {
    version: number;
  };
  const sourceVersion = Number(version.version);
  if (!SUPPORTED_SOURCE_SCHEMA_VERSIONS.includes(sourceVersion))
    throw new Error('Unsupported source schema version');
  const tables = db.query('PRAGMA table_list').all() as Array<{
    name: string;
    type: string;
    schema: string;
  }>;
  const format = CURRENT_PORTABLE_FORMAT;
  const ordinary = tables.filter(t => t.schema === 'main' && t.type === 'table' && !t.name.startsWith('sqlite_') && !isPortableIndexTable(t));
  const present = format.collections.filter(d => collectionTableExistsAt(d, sourceVersion));
  const expected = new Map<string, readonly string[]>([...present.map(d => [d.table, Object.keys(d.fields)] as const), ...Object.entries(excludedTablesFor(format, sourceVersion))]);
  for (const table of ordinary) {
    const columns = expected.get(table.name);
    if (!columns)
      throw new Error('Unclassified source table: ' + table.name);
    const statement=db.prepare('PRAGMA table_info("' + table.name + '")');
    let info:Array<{
      name: string;
      type: string;
      notnull: number | bigint;
      pk: number | bigint;
    }>;
    try{info=statement.all() as typeof info;}finally{statement.finalize();}
    const actual = info.map(c => c.name);
    const descriptor = present.find(d => d.table === table.name);
    if (descriptor && info.some(c => { const spec = descriptor.types[descriptor.fields[c.name]!]; return !spec || spec.type !== c.type || spec.nullable !== (!Number(c.notnull) && !Number(c.pk)); }))
      throw new Error('Unsupported source field shape: ' + table.name);
    if (actual.length !== columns.length || actual.some(c => !columns.includes(c)))
      throw new Error('Unsupported source columns: ' + table.name);
    expected.delete(table.name);
  }
  if (expected.size)
    throw new Error('Missing source tables: ' + [...expected.keys()].join(', '));
  const virtual = tables.filter(t => t.schema === 'main' && t.type === 'virtual');
  if (virtual.some(t => !INDEX_TABLES.includes(t.name)) || INDEX_TABLES.some(n => !virtual.some(t => t.name === n)))
    throw new Error('Unsupported source indexes');
  return sourceVersion;
}
/** Integer columns are read as decimal TEXT; source TEXT is decoded strictly from its bytes.
 * `schemaVersion` 은 읽는 DB 의 스키마 버전이다(assertSourceSchema 의 반환값). 그 버전에 아직 없던 표의 모음은 빈 목록이다. */
export function readPortableCollections(db: Database, format: PortableFormatSpec, schemaVersion: number): Record<string, PortableRecord[]> {
  const collections: Record<string, PortableRecord[]> = {};
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const descriptor of format.collections) {
    if (!collectionTableExistsAt(descriptor, schemaVersion)) {
      collections[descriptor.name] = [];
      continue;
    }
    const select = Object.entries(descriptor.fields).map(([column, field]) => {
      const type = descriptor.types[field]!.type;
      const expression = type === 'INTEGER' ? 'CAST("' + column + '" AS TEXT)' : type === 'TEXT' ? 'CAST("' + column + '" AS BLOB)' : '"' + column + '"';
      return expression + ' AS "' + column + '", typeof("' + column + '") AS "__storage_' + column + '"';
    }).join(',');
    // Forty-plus scans exceed Bun's cache; finalize before vec/FTS checks and strict close.
    const statement = db.prepare('SELECT ' + select + ' FROM "' + descriptor.table + '"');
    let rows:Array<Record<string,unknown>>;
    try { rows=statement.all() as Array<Record<string,unknown>>; } finally { statement.finalize(); }
    collections[descriptor.name] = rows.map(row => {
      const record: PortableRecord = {};
      for (const [column, field] of Object.entries(descriptor.fields)) {
        let value = row[column];
        const context = descriptor.name + '.' + field;
        if (value !== null) {
          const storageType = row['__storage_' + column];
          const declaredType = descriptor.types[field]!.type;
          if ((declaredType === 'TEXT' && storageType !== 'text') || (declaredType === 'INTEGER' && storageType !== 'integer') || (declaredType === 'REAL' && storageType !== 'real' && storageType !== 'integer')) {
            throw new Error('Invalid source storage type: ' + context);
          }
          try {
            if (descriptor.types[field]!.type === 'INTEGER') value = BigInt(value as string);
            if (descriptor.types[field]!.type === 'TEXT') value = decoder.decode(value as Uint8Array);
          } catch (error) {
            throw new Error('Invalid source scalar: ' + context, { cause: error });
          }
        }
        record[field] = assertPortableScalar(value, context);
      }
      return record;
    });
  }
  return collections;
}
