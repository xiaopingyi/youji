import type { LongTermMemoryView, ShortTermMemoryRow } from '@ops-agent/memory-core'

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
