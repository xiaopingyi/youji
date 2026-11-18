import {
  decodeMemoryRevisionContent,
  listMemoryRevisions,
  listMemorySources,
  type MemoryEntryView,
  type OpsDatabase,
} from '@ops-agent/core-db'
import type { LongTermMemoryView, ShortTermMemoryRow } from '@ops-agent/memory-core'

/** HTTP / RPC 共用的记忆视图：兼容前端 MemoryInfo（content/revisions/sources）。 */
export function memoryEntryView(db: OpsDatabase, row: MemoryEntryView | any) {
  const revisions = listMemoryRevisions(db, row.id).map((revision) => ({
    id: revision.id,
    revision_no: revision.revisionNo,
    content: decodeMemoryRevisionContent(revision.content).value,
    origin: revision.origin,
    valid_from: revision.validFrom ?? null,
    valid_to: revision.validTo ?? null,
    embedding_status: revision.embeddingStatus,
  }))
  const current = revisions.find((revision) => revision.id === row.currentRevisionId) ?? null
  const sources =
    row.currentRevisionId === null || row.currentRevisionId === undefined
      ? []
      : listMemorySources(db, row.currentRevisionId).map((source) => ({
          source_type: source.sourceType,
          source_id: source.sourceId,
          source_session_id: source.sourceSessionId ?? null,
          source_time: source.sourceTime ?? null,
          readable: Boolean(source.readable),
        }))
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    kind: row.kind,
    title: row.title ?? null,
    entity: row.entity,
    predicate: row.predicate,
    environment_alias: row.environmentAlias ?? null,
    usage_scenario: row.usageScenarios ?? [],
    keywords: row.keywordList ?? [],
    source: row.source ?? null,
    last_used_at: row.lastUsedAt ?? null,
    status: row.status,
    content: row.value ?? current?.content ?? null,
    value: row.value ?? null,
    confidence: row.confidence ?? null,
    revision_id: row.currentRevisionId ?? null,
    revision_no: row.revisionNo ?? current?.revision_no ?? null,
    updated_at: row.updatedAt ?? null,
    revisions,
    sources,
  }
}


/** memory-core 长期记忆的 HTTP / RPC 共用视图。 */
export function coreMemoryView(view: LongTermMemoryView) {
  return {
    id: view.id,
    tenant_id: view.tenantId,
    agent_id: view.agentId,
    scope_id: view.scopeId,
    kind: view.kind,
    category: view.category,
    title: view.title,
    entity: view.entity,
    predicate: view.predicate,
    status: view.status,
    content: view.content,
    quality_score: view.qualityScore,
    timeliness: view.timeliness,
    timeliness_time: view.timelinessTime,
    needs_verification: view.needsVerification,
    retention_score: view.retentionScore,
    forget_count: view.forgetCount,
    usage_scenario: view.usageScenario,
    keywords: view.keywords,
    source: view.source,
    source_level: view.sourceLevel,
    revision_id: view.currentRevisionId,
    revision_no: view.revisionNo,
    updated_at: view.updatedAt,
    last_used_at: view.lastUsedAt,
    created_at: view.createdAt,
    revisions: view.revisions.map((revision) => ({
      id: revision.id,
      revision_no: revision.revisionNo,
      content: revision.content,
      content_hash: revision.contentHash,
      origin: revision.origin,
      source_level: revision.sourceLevel,
      embedding_status: revision.embeddingStatus,
      valid_from: revision.validFrom,
      valid_to: revision.validTo,
      evidence: revision.evidence,
    })),
    evidence: view.evidence,
    memory_core: true,
  }
}

/** memory-core 短期任务记忆视图。 */
export function shortTermMemoryView(row: ShortTermMemoryRow) {
  return {
    id: row.id,
    scope_id: row.scopeId,
    session_ref: row.sessionRef,
    run_ref: row.runRef,
    category: row.category,
    title: row.title,
    digest: row.digest,
    summary: row.summary,
    completeness: row.completeness,
    completeness_state: row.completenessState,
    keywords: row.keywords,
    transcript_ref: row.transcriptRef,
    transcript_start_ref: row.transcriptStartRef,
    transcript_end_ref: row.transcriptEndRef,
    event_start: row.eventStart,
    event_end: row.eventEnd,
    task_started_at: row.taskStartedAt,
    task_finished_at: row.taskFinishedAt,
    status: row.status,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}
