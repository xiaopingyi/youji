import {
  MemoryCoreError,
  normalizeTimeliness,
  type EvidenceRef,
  type LongTermMemoryView,
  type SourceLevel,
} from '@ops-agent/memory-core'
import type { OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'

import { getMemoryRuntime } from './memory-core'

/**
 * 项目记忆的唯一读写入口：数据只在 memory-core（memory.db）。
 * 对外保持旧 MemoryInfo 字段（workspace_id/environment_alias/value/sources…），
 * 前端与 RPC 不需要感知存储切换。旧 memory_entries 表只读保留，不再写入。
 */

export class ProjectMemoryError extends Error {
  constructor(
    readonly status: 404 | 409 | 422 | 503,
    message: string,
  ) {
    super(message)
    this.name = 'ProjectMemoryError'
  }
}

export function requireMemoryRuntime(): OpsMemoryRuntime {
  const runtime = getMemoryRuntime()
  if (!runtime) throw new ProjectMemoryError(503, '记忆内核未初始化（memory.db）')
  return runtime
}

const QUALITY_TO_CONFIDENCE = (quality: number): number =>
  Math.round(Math.max(0, Math.min(1, (quality - 1) / 4)) * 100) / 100

export function projectMemoryView(runtime: OpsMemoryRuntime, view: LongTermMemoryView) {
  return {
    id: view.id,
    workspace_id: runtime.workspaceIdOf(view.scopeId),
    kind: view.kind,
    category: view.category,
    title: view.title,
    entity: view.entity,
    predicate: view.predicate,
    environment_alias: view.environmentKey || null,
    usage_scenario: view.usageScenario,
    keywords: view.keywords,
    source: view.source,
    source_level: view.sourceLevel,
    last_used_at: view.lastUsedAt,
    status: view.status,
    content: view.content,
    value: view.content,
    confidence: QUALITY_TO_CONFIDENCE(view.qualityScore),
    quality_score: view.qualityScore,
    timeliness: view.timeliness,
    timeliness_time: view.timelinessTime,
    needs_verification: view.needsVerification || view.status === 'conflict',
    retention_score: view.retentionScore,
    revision_id: view.currentRevisionId,
    revision_no: view.revisionNo,
    updated_at: view.updatedAt,
    created_at: view.createdAt,
    revisions: view.revisions.map((revision) => ({
      id: revision.id,
      revision_no: revision.revisionNo,
      content: revision.content,
      origin: revision.origin,
      source_level: revision.sourceLevel,
      valid_from: revision.validFrom,
      valid_to: revision.validTo,
      embedding_status: revision.embeddingStatus,
    })),
    sources: view.evidence.map((item) => ({
      source_type: item.sourceType,
      source_id: item.sourceId,
      source_session_id: item.sourceSessionId ?? null,
      source_time: item.sourceTime ?? null,
      readable: item.readable !== false,
    })),
    memory_core_id: view.id,
    memory_core: true,
  }
}

export type ProjectMemoryView = ReturnType<typeof projectMemoryView>

const normalizeKey = (value: string | null | undefined): string =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')

export interface ListProjectMemoryOptions {
  includeArchived?: boolean
  includeGlobal?: boolean
  status?: string | null
  kind?: string | null
  environment?: string | null
  query?: string | null
}

export function listProjectMemories(
  runtime: OpsMemoryRuntime,
  workspaceId: string,
  options: ListProjectMemoryOptions = {},
) {
  const environment = normalizeKey(options.environment)
  const rows = runtime.core
    .listMemories(runtime.ctx, {
      scopeIds: runtime.readScopeIds(workspaceId, Boolean(options.includeGlobal)),
      status: 'all',
      ...(options.kind ? { kind: options.kind } : {}),
      ...(options.query ? { query: options.query } : {}),
      limit: 500,
    })
    .filter((row) => options.includeArchived || row.status !== 'forgotten')
    .filter((row) => !environment || normalizeKey(row.environmentKey) === environment)
  const statusCounts: Record<string, number> = { active: 0, conflict: 0, forgotten: 0 }
  for (const row of rows) statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1
  const items = options.status ? rows.filter((row) => row.status === options.status) : rows
  return {
    workspace_id: workspaceId,
    status_counts: statusCounts,
    items: items.map((row) => projectMemoryView(runtime, row)),
  }
}

export function searchProjectMemories(
  runtime: OpsMemoryRuntime,
  workspaceId: string,
  input: { query: string; limit?: number; embedding?: number[] | null },
) {
  const result = runtime.core.retrieve(runtime.ctx, {
    query: input.query,
    scopeIds: runtime.readScopeIds(workspaceId, true),
    limit: input.limit ?? 6,
    includeShortTerm: false,
    ...(input.embedding ? { embedding: input.embedding } : {}),
  })
  const hits: Array<ProjectMemoryView & { score: number; keyword_score: number; vector_score: number }> = []
  for (const hit of result.hits) {
    if (hit.kind !== 'long_term') continue
    const view = runtime.core.getMemory(runtime.ctx, hit.id)
    if (!view) continue
    hits.push({
      ...projectMemoryView(runtime, view),
      score: hit.score,
      keyword_score: hit.ftsScore,
      vector_score: hit.vectorScore,
    })
  }
  return hits
}

/** 读取并校验归属：只允许操作当前工作区（或全局）自己的记忆。 */
export function getOwnedMemory(
  runtime: OpsMemoryRuntime,
  workspaceId: string,
  memoryId: string,
  options: { allowGlobal?: boolean } = {},
): LongTermMemoryView {
  const view =
    runtime.core.getMemory(runtime.ctx, memoryId) ??
    runtime.core.getMemoryByLegacyId(runtime.ctx, memoryId)
  const allowed = options.allowGlobal
    ? runtime.readScopeIds(workspaceId, true)
    : [runtime.scopeFor(workspaceId)]
  if (!view || !allowed.includes(view.scopeId)) throw new ProjectMemoryError(404, '记忆不存在')
  return view
}

export interface ProjectMemoryInput {
  entity: string
  predicate: string
  value: string
  environment?: string | null
  kind?: string | null
  title?: string | null
  keywords?: string[] | null
  usageScenario?: string[] | null
  source?: string | null
  confidence?: number | null
  timeliness?: unknown
  embedding?: number[] | null
  embeddingModel?: string | null
  /** 默认是用户手动写入；Agent 写入应传 assistant_inferred。 */
  sourceLevel?: SourceLevel
  origin?: string
  evidence?: EvidenceRef[]
  opSource?: string
}

const requireText = (value: unknown, message: string): string => {
  const text = String(value ?? '').trim()
  if (!text) throw new ProjectMemoryError(422, message)
  return text
}

/** 新增或更新一条事实；同一身份已存在时由用户/系统决定替换还是并入冲突。 */
export function upsertProjectMemory(
  runtime: OpsMemoryRuntime,
  workspaceId: string,
  input: ProjectMemoryInput,
  options: { mustBeNew?: boolean; replaces?: boolean } = {},
): { view: LongTermMemoryView; action: 'add' | 'update' } {
  const entity = requireText(input.entity, 'entity 不能为空')
  const predicate = requireText(input.predicate, 'predicate 不能为空')
  const content = requireText(input.value, '记忆内容不能为空')
  const environment = input.environment?.trim() || null
  const sourceLevel = input.sourceLevel ?? 'user_confirmed'
  const origin = input.origin ?? 'manual'
  const existing = runtime.findByIdentity(workspaceId, { environment, entity, predicate })
  if (existing && options.mustBeNew) {
    throw new ProjectMemoryError(409, '同一服务器/对象/属性的记忆已存在，请编辑原记忆')
  }
  try {
    const view = runtime.core.remember(runtime.ctx, {
      scopeId: runtime.scopeFor(workspaceId),
      title: input.title?.trim() || `${entity} · ${predicate}`,
      content,
      category: input.kind === 'task_summary' ? 'task_summary' : 'domain_knowledge',
      kind: input.kind?.trim() || 'fact',
      entity,
      predicate,
      environment,
      keywords: input.keywords ?? [],
      usageScenario: input.usageScenario ?? [],
      source: input.source ?? (origin === 'manual' ? 'user' : origin),
      sourceLevel,
      origin,
      confidence: input.confidence ?? (sourceLevel === 'user_confirmed' ? 1 : 0.6),
      ...(input.timeliness ? { timeliness: normalizeTimeliness(input.timeliness) } : {}),
      evidence: input.evidence ?? [],
      ...(input.embedding ? { embedding: input.embedding, embeddingModel: input.embeddingModel ?? null } : {}),
      replacesPrevious: options.replaces ?? sourceLevel === 'user_confirmed',
      opSource: input.opSource ?? 'api',
    })
    return { view, action: existing ? 'update' : 'add' }
  } catch (error) {
    if (error instanceof MemoryCoreError && error.code === 'suppressed') {
      throw new ProjectMemoryError(409, error.message)
    }
    if (error instanceof MemoryCoreError && error.code === 'validation') {
      throw new ProjectMemoryError(422, error.message)
    }
    throw error
  }
}

export function reviseProjectMemory(
  runtime: OpsMemoryRuntime,
  workspaceId: string,
  memoryId: string,
  input: {
    value: string
    title?: string | null
    keywords?: string[] | null
    usageScenario?: string[] | null
    timeliness?: unknown
  },
): LongTermMemoryView {
  const current = getOwnedMemory(runtime, workspaceId, memoryId)
  const view = runtime.core.revise(runtime.ctx, current.id, {
    content: requireText(input.value, '记忆内容不能为空'),
    ...(input.title ? { title: input.title } : {}),
    ...(input.keywords ? { keywords: input.keywords } : {}),
    ...(input.usageScenario ? { usageScenario: input.usageScenario } : {}),
    ...(input.timeliness ? { timeliness: normalizeTimeliness(input.timeliness) } : {}),
    sourceLevel: 'user_confirmed',
    origin: 'manual',
  })
  if (!view) throw new ProjectMemoryError(404, '记忆不存在')
  return view
}

export function confirmProjectMemory(
  runtime: OpsMemoryRuntime,
  workspaceId: string,
  memoryId: string,
): LongTermMemoryView {
  const current = getOwnedMemory(runtime, workspaceId, memoryId)
  const view = runtime.core.confirm(runtime.ctx, current.id)
  if (!view) throw new ProjectMemoryError(404, '记忆不存在')
  return view
}

export function forgetProjectMemory(
  runtime: OpsMemoryRuntime,
  workspaceId: string,
  memoryId: string,
  reason?: string | null,
): LongTermMemoryView {
  const current = getOwnedMemory(runtime, workspaceId, memoryId)
  const view = runtime.core.forget(runtime.ctx, current.id, reason || 'user_forgot')
  if (!view) throw new ProjectMemoryError(404, '记忆不存在')
  return view
}

export function projectMemoryCounts(runtime: OpsMemoryRuntime, workspaceId: string) {
  return listProjectMemories(runtime, workspaceId, { includeArchived: true }).status_counts
}
