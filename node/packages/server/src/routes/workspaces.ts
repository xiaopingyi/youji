import type { OpsDatabase } from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import type { FastifyInstance } from 'fastify'
import {
  appState,
  archiveWorkspace,
  confirmMemoryEntry,
  createMemoryEntry,
  createWorkspace,
  findMemoryEntry,
  forgetMemoryEntry,
  getMemoryEntry,
  getWorkspace,
  listMemoryEntries,
  listServerTargets,
  listSessions,
  listWorkspaces,
  memoryJobs,
  restoreWorkspace,
  reviseMemoryEntry,
  searchMemoryEntries,
  updateMemoryMetadata,
  updateWorkspace,
  workspaces,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'
import { join } from 'node:path'

import {
  browseWorkspaceDirectory,
  coreMemoryView,
  getMemoryRuntime,
  memoryEntryView,
  shortTermMemoryView,
  embedTexts,
  planMemoryIntent,
  resolveEmbeddingConfig,
  workspaceMemoryStatus,
  workspaceView,
} from '@ops-agent/core-app'
import { normalizeTimeliness } from '@ops-agent/memory-core'

import { decryptSecret } from '../secret-box'
import { HttpError, iso } from '../views'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

function memoryView(db: OpsDatabase, row: any) {
  return memoryEntryView(db, row)
}

type MemoryRuntime = NonNullable<ReturnType<typeof getMemoryRuntime>>

function requireMemoryRuntime(): MemoryRuntime {
  const runtime = getMemoryRuntime()
  if (!runtime) throw new HttpError(503, '记忆内核未初始化（memory.db）')
  return runtime
}

/** global 使用 AGENT scope；普通工作区使用 workspace scope。 */
function coreScopeId(runtime: MemoryRuntime, workspaceId: string): string {
  if (workspaceId === 'global') {
    const resolved = runtime.core.resolveScope(
      runtime.ctx,
      'AGENT',
      `agent:${runtime.ctx.agentId}`,
    )
    if (!resolved) throw new HttpError(503, '全局记忆 scope 未初始化')
    return resolved.scope.id
  }
  return runtime.ensureWorkspace(workspaceId)
}

function coreScopeIds(runtime: MemoryRuntime, workspaceId: string): string[] {
  if (workspaceId === 'global') return [coreScopeId(runtime, workspaceId)]
  return runtime.scopeIds(workspaceId)
}

/** 旧接口返回旧字段，同时附加新内核的质量/来源/时效字段（迁移期双读）。 */
function augmentLegacy(view: Record<string, unknown>): Record<string, unknown> {
  const runtime = getMemoryRuntime()
  if (!runtime) return view
  try {
    const core = runtime.core.getMemoryByLegacyId(runtime.ctx, String(view.id))
    if (!core) return view
    return {
      ...view,
      memory_core_id: core.id,
      category: core.category,
      quality_score: core.qualityScore,
      timeliness_time: core.timelinessTime,
      retention_score: core.retentionScore,
      source_level: core.sourceLevel,
      timeliness: core.timeliness,
      needs_verification: core.needsVerification,
    }
  } catch {
    return view
  }
}

function syncCoreFromLegacy(
  workspaceId: string,
  entry: {
    id: string
    kind: string
    title?: string | null
    entity: string
    predicate: string
    environmentAlias?: string | null
    usageScenarios?: string[]
    keywordList?: string[]
    source?: string | null
    confidence?: number | null
    value?: string | null
  },
  action: 'create' | 'revise' | 'confirm' | 'forget',
  options: {
    content?: string
    embedding?: number[]
    embeddingModelKey?: string | null
    timeliness?: ReturnType<typeof normalizeTimeliness>
  } = {},
): void {
  const runtime = getMemoryRuntime()
  if (!runtime) return
  try {
    const existing = runtime.core.getMemoryByLegacyId(runtime.ctx, entry.id)
    if (action === 'forget') {
      if (existing) runtime.core.forget(runtime.ctx, existing.id, 'user_forgot')
      return
    }
    if (action === 'confirm') {
      if (existing) runtime.core.confirm(runtime.ctx, existing.id)
      return
    }
    if (existing) {
      if (action === 'revise') {
        runtime.core.revise(runtime.ctx, existing.id, {
          content: options.content ?? entry.value ?? '',
          title: entry.title ?? undefined,
          sourceLevel: 'user_confirmed',
          origin: 'manual',
          ...(options.timeliness ? { timeliness: options.timeliness } : {}),
          ...(options.embedding
            ? { embedding: options.embedding, embeddingModel: options.embeddingModelKey ?? null }
            : {}),
        })
      }
      return
    }
    runtime.core.remember(runtime.ctx, {
      scopeId: coreScopeId(runtime, workspaceId),
      title: entry.title?.trim() || `${entry.entity} · ${entry.predicate}`,
      content: options.content ?? entry.value ?? '',
      category: entry.kind === 'task_summary' ? 'task_summary' : 'domain_knowledge',
      kind: entry.kind,
      entity: entry.entity,
      predicate: entry.predicate,
      environment: entry.environmentAlias ?? null,
      keywords: entry.keywordList ?? [],
      usageScenario: entry.usageScenarios ?? [],
      source: entry.source ?? 'manual',
      sourceLevel: 'user_confirmed',
      confidence: entry.confidence ?? 1,
      ...(options.timeliness ? { timeliness: options.timeliness } : {}),
      legacyId: entry.id,
      opSource: 'api',
      evidence: [{ sourceType: 'manual', sourceId: `manual:${entry.id}`, readable: true }],
      ...(options.embedding
        ? { embedding: options.embedding, embeddingModel: options.embeddingModelKey ?? null }
        : {}),
    })
  } catch (error) {
    console.warn('[memory-core] 旧接口双写失败', error)
  }
}

function countSessions(db: OpsDatabase, workspaceId: string): number {
  return listSessions(db).filter((session) => session.workspaceId === workspaceId).length
}

export function registerWorkspacesRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/workspaces', async (request: any) => {
    const includeArchived = request.query?.include_archived === 'true'
    const sessions = listSessions(db)
    const counts = new Map<string, number>()
    for (const session of sessions) {
      const key = session.workspaceId ?? ''
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return listWorkspaces(db, { includeArchived }).map((row) =>
      workspaceView(row, counts.get(row.id) ?? 0),
    )
  })

  app.post('/api/workspaces', async (request: any, reply: any) => {
    const body = bodyOf(request)
    try {
      const workspace = createWorkspace(db, {
        name: required(body, 'name'),
        ...(body.description !== undefined
          ? { description: body.description as string | null }
          : {}),
        ...(body.folders !== undefined ? { folders: body.folders as string[] } : {}),
        ...(body.instructions !== undefined
          ? { instructions: body.instructions as string | null }
          : {}),
        ...(body.icon !== undefined ? { icon: body.icon as string | null } : {}),
        ...(body.color !== undefined ? { color: body.color as string | null } : {}),
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
        ...(body.index_enabled !== undefined ? { indexEnabled: Boolean(body.index_enabled) } : {}),
      })
      reply.code(201)
      return workspaceView(workspace, 0)
    } catch (error) {
      throw new HttpError(422, error instanceof Error ? error.message : String(error))
    }
  })

  app.put('/api/workspaces/:workspaceId', async (request: any) => {
    const body = bodyOf(request)
    try {
      const workspace = updateWorkspace(db, String(request.params.workspaceId), {
        ...(body.name !== undefined ? { name: String(body.name) } : {}),
        ...(body.description !== undefined
          ? { description: body.description as string | null }
          : {}),
        ...(body.folders !== undefined ? { folders: body.folders as string[] } : {}),
        ...(body.instructions !== undefined
          ? { instructions: body.instructions as string | null }
          : {}),
        ...(body.icon !== undefined ? { icon: body.icon as string | null } : {}),
        ...(body.color !== undefined ? { color: body.color as string | null } : {}),
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
        ...(body.index_enabled !== undefined ? { indexEnabled: Boolean(body.index_enabled) } : {}),
      })
      if (!workspace) throw new HttpError(404, '工作区不存在')
      return workspaceView(workspace, countSessions(db, workspace.id))
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(422, error instanceof Error ? error.message : String(error))
    }
  })

  app.delete('/api/workspaces/:workspaceId', async (request: any) => {
    const id = String(request.params.workspaceId)
    const workspace = archiveWorkspace(db, id)
    if (!workspace) throw new HttpError(404, '工作区不存在')
    return {
      id,
      archived: true,
      deleted: false,
      workspace: workspaceView(workspace, countSessions(db, id)),
    }
  })

  app.post('/api/workspaces/:workspaceId/restore', async (request: any) => {
    const workspace = restoreWorkspace(db, String(request.params.workspaceId))
    if (!workspace) throw new HttpError(404, '工作区不存在')
    return workspaceView(workspace)
  })

  app.post('/api/workspaces/reorder', async (request: any) => {
    const ids = Array.isArray(bodyOf(request).ids) ? (bodyOf(request).ids as string[]) : []
    if (ids.length === 0) throw new HttpError(422, 'ids 不能为空')
    db.transaction((tx: any) => {
      ids.forEach((id, index) => {
        tx.update(workspaces).set({ sortOrder: index }).where(eq(workspaces.id, id)).run()
      })
    })
    return { ids }
  })

  app.get('/api/workspaces/browse', async (request: any) => {
    const requested = typeof request.query?.path === 'string' ? request.query.path : undefined
    try {
      return browseWorkspaceDirectory({ path: requested })
    } catch (error) {
      if (error instanceof RpcError) {
        throw new HttpError(error.code === 'permission_denied' ? 403 : 400, error.message)
      }
      throw error
    }
  })

  /* 自然语言记忆操作：模型判断范围/服务器/主题；删除先预演，确认后按 id 执行。 */
  app.post('/api/memory/intent', async (request: any) => {
    const body = bodyOf(request)
    const scopeId = String(body.scope_id ?? 'global').trim() || 'global'
    const workspace = scopeId === 'global' ? null : getWorkspace(db, scopeId)
    if (scopeId !== 'global' && !workspace) throw new HttpError(404, '工作区不存在')

    if (body.confirm === true) {
      const targetIds = Array.isArray(body.target_ids)
        ? body.target_ids.map((item: unknown) => String(item)).filter(Boolean)
        : []
      if (targetIds.length === 0) throw new HttpError(422, '没有要删除的记忆')
      const applied: string[] = []
      for (const id of targetIds) {
        const entry = getMemoryEntry(db, id)
        if (!entry || entry.workspaceId !== scopeId) continue
        const forgotten = forgetMemoryEntry(db, id, { workspaceId: scopeId })
        if (!forgotten) continue
        syncCoreFromLegacy(scopeId, forgotten, 'forget')
        applied.push(id)
      }
      return {
        status: 'applied',
        action: 'delete',
        applied,
        summary: applied.length > 0 ? `已忘掉 ${applied.length} 条记忆` : '没有匹配的记忆被删除',
      }
    }

    const text = required(body, 'text')
    const candidates = listMemoryEntries(db, { workspaceId: scopeId })
      .filter((entry) => entry.status !== 'forgotten')
      .slice(0, 80)
      .map((entry) => ({
        id: entry.id,
        environment: entry.environmentAlias ?? null,
        entity: entry.entity,
        predicate: entry.predicate,
        content: entry.value ?? '',
        status: entry.status,
      }))
    const aliases = listServerTargets(db)
      .map((target) => target.alias)
      .filter(Boolean)

    let plan
    try {
      plan = await planMemoryIntent(
        db,
        { decrypt: decryptSecret },
        {
          scopeId,
          scopeLabel: scopeId === 'global' ? '全局记忆' : workspace?.name || scopeId,
          text,
          aliases,
          candidates,
        },
      )
    } catch (error) {
      throw new HttpError(503, error instanceof Error ? error.message : String(error))
    }

    if (plan.action === 'clarify') {
      return {
        status: 'clarify',
        question: plan.question || plan.reason || '请补充要处理的服务器或具体事实',
      }
    }

    if (plan.action === 'delete') {
      const targets = candidates.filter((item) => plan.target_ids.includes(item.id))
      if (targets.length === 0) {
        return { status: 'clarify', question: '没有找到明确要删除的记忆，请说明服务器或具体事实' }
      }
      return {
        status: 'preview',
        action: 'delete',
        reason: plan.reason,
        targets,
      }
    }

    const entity = plan.entity?.trim()
    const predicate = plan.predicate?.trim()
    const content = plan.content?.trim()
    if (!entity || !predicate || !content) {
      throw new HttpError(422, '模型未能确定记忆的对象、属性或内容')
    }
    if (scopeId === 'global' && plan.scope !== 'global') {
      return {
        status: 'clarify',
        question: '当前在全局记忆；要写入项目记忆，请先在页头选择工作区',
      }
    }
    const targetScope = plan.scope === 'global' ? 'global' : scopeId
    if (targetScope !== 'global' && !getWorkspace(db, targetScope)) {
      throw new HttpError(422, '模型选择了不存在的工作区')
    }
    let environment = plan.environment?.trim() || null
    if (environment && aliases.length > 0 && !aliases.includes(environment)) {
      const matched = aliases.find(
        (alias) => alias.toLowerCase() === environment?.toLowerCase(),
      )
      environment = matched ?? environment
    }

    let embedding: number[] | undefined
    let embeddingModelKey: string | null = null
    const config = resolveEmbeddingConfig(db)
    if (config) {
      try {
        const [vector] = await embedTexts(config, [content])
        embedding = vector
        embeddingModelKey = `${config.baseUrl}|${config.model}`
      } catch {
        embedding = undefined
      }
    }

    const existing = findMemoryEntry(db, {
      workspaceId: targetScope,
      entity,
      predicate,
      ...(environment ? { environmentAlias: environment } : {}),
    })
    let entry
    let action: 'add' | 'update'
    if (existing && existing.status !== 'forgotten') {
      entry = reviseMemoryEntry(db, existing.id, content, null, {
        origin: 'manual',
        ...(embedding ? { embedding, embeddingModelKey } : {}),
      })
      action = 'update'
    } else {
      entry = createMemoryEntry(db, {
        workspaceId: targetScope,
        entity,
        predicate,
        value: content,
        confidence: 1,
        kind: 'fact',
        source: 'user',
        environmentAlias: environment,
        ...(embedding ? { embedding, embeddingModelKey } : {}),
      })
      action = 'add'
    }
    if (!entry) throw new HttpError(500, '记忆写入失败')
    syncCoreFromLegacy(targetScope, entry, action === 'update' ? 'revise' : 'create', {
      content,
      ...(embedding ? { embedding, embeddingModelKey } : {}),
    })
    const scopeLabel =
      targetScope === 'global'
        ? '全局记忆'
        : `项目记忆 · ${getWorkspace(db, targetScope)?.name || targetScope}`
    return {
      status: 'applied',
      action,
      scope: targetScope === 'global' ? 'global' : 'project',
      target: {
        id: entry.id,
        environment,
        entity,
        predicate,
        content,
      },
      summary: `已${action === 'update' ? '更新' : '写入'}${scopeLabel} → ${entity} · ${predicate}`,
    }
  })

  app.get('/api/workspaces/:workspaceId/memories', async (request: any) => {
    const id = String(request.params.workspaceId)
    if (id !== 'global' && !getWorkspace(db, id)) throw new HttpError(404, '工作区不存在')
    const includeArchived = request.query?.include_archived === 'true'
    const status = String(request.query?.status ?? '').trim()
    const kind = String(request.query?.kind ?? '').trim() || null
    const environment = String(request.query?.environment ?? '').trim() || null
    const query = String(request.query?.query ?? '').trim() || null
    const includeGlobal = request.query?.include_global === 'true'
    const rows = listMemoryEntries(db, {
      workspaceId: id,
      includeArchived,
      ...(kind ? { kind } : {}),
      ...(environment ? { environmentAlias: environment } : {}),
      ...(query ? { query } : {}),
      ...(includeGlobal ? { includeGlobal: true } : {}),
    })
    const statusCounts: Record<string, number> = {
      active: 0,
      conflict: 0,
      forgotten: 0,
    }
    for (const row of rows) {
      statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1
    }
    const items = status ? rows.filter((row) => row.status === status) : rows
    return {
      workspace_id: id,
      status_counts: statusCounts,
      items: items.map((item) => augmentLegacy(memoryView(db, item))),
    }
  })

  app.get('/api/workspaces/:workspaceId/memories/search', async (request: any) => {
    const id = String(request.params.workspaceId)
    if (id !== 'global' && !getWorkspace(db, id)) throw new HttpError(404, '工作区不存在')
    const query = String(request.query?.query ?? '').trim()
    if (!query) return { hits: [] }
    const limit = Math.max(1, Math.min(Number(request.query?.limit ?? 6), 20))
    let embedding: number[] | null = null
    const config = resolveEmbeddingConfig(db)
    if (config) {
      try {
        const [vector] = await embedTexts(config, [query])
        embedding = vector ?? null
      } catch {
        embedding = null
      }
    }
    return {
      hits: searchMemoryEntries(db, {
        workspaceId: id,
        query,
        limit,
        includeGlobal: true,
        ...(embedding ? { embedding } : {}),
      }).map((hit) =>
        augmentLegacy({
          ...memoryView(db, hit),
          score: hit.score,
          keyword_score: hit.keywordScore,
          vector_score: hit.vectorScore,
        }),
      ),
    }
  })

  app.post('/api/workspaces/:workspaceId/memories', async (request: any, reply: any) => {
    const id = String(request.params.workspaceId)
    if (id !== 'global' && !getWorkspace(db, id)) throw new HttpError(404, '工作区不存在')
    const body = bodyOf(request)
    try {
      const value = required(body, 'value')
      let embedding: number[] | undefined
      let embeddingModelKey: string | null = null
      const config = resolveEmbeddingConfig(db)
      if (config) {
        try {
          const [vector] = await embedTexts(config, [value])
          embedding = vector
          embeddingModelKey = `${config.baseUrl}|${config.model}`
        } catch {
          embedding = undefined
        }
      }
      const entry = createMemoryEntry(db, {
        workspaceId: id,
        entity: required(body, 'entity'),
        predicate: required(body, 'predicate'),
        value,
        confidence: Number(body.confidence ?? 1),
        ...(embedding ? { embedding, embeddingModelKey } : {}),
        ...(body.environment_alias !== undefined
          ? { environmentAlias: body.environment_alias as string | null }
          : {}),
        ...(body.kind !== undefined ? { kind: body.kind as string | null } : {}),
        ...(body.title !== undefined ? { title: body.title as string | null } : {}),
        ...(body.usage_scenario !== undefined
          ? { usageScenario: body.usage_scenario as string[] | null }
          : {}),
        ...(body.keywords !== undefined ? { keywords: body.keywords as string[] | null } : {}),
        ...(body.source !== undefined ? { source: body.source as string | null } : {}),
      })
      syncCoreFromLegacy(id, entry, 'create', {
        content: value,
        ...(body.timeliness ? { timeliness: normalizeTimeliness(body.timeliness) } : {}),
        ...(embedding ? { embedding, embeddingModelKey } : {}),
      })
      reply.code(201)
      return augmentLegacy(memoryView(db, entry))
    } catch (error) {
      throw new HttpError(422, error instanceof Error ? error.message : String(error))
    }
  })

  app.put('/api/workspaces/:workspaceId/memories/:memoryId', async (request: any) => {
    const workspaceId = String(request.params.workspaceId)
    const memoryId = String(request.params.memoryId)
    const body = bodyOf(request)
    const existing = getMemoryEntry(db, memoryId)
    if (!existing) throw new HttpError(404, '记忆不存在')
    if (workspaceId !== 'global' && existing.workspaceId !== workspaceId) {
      throw new HttpError(404, '记忆不存在')
    }
    const value = required(body, 'value')
    const entry = reviseMemoryEntry(db, memoryId, value, null, { origin: 'manual' })
    if (!entry) throw new HttpError(404, '记忆不存在')
    const updated = updateMemoryMetadata(db, memoryId, {
      ...(body.title !== undefined ? { title: body.title as string | null } : {}),
      ...(body.usage_scenario !== undefined
        ? { usageScenario: body.usage_scenario as string[] | null }
        : {}),
      ...(body.keywords !== undefined ? { keywords: body.keywords as string[] | null } : {}),
      ...(body.source !== undefined ? { source: body.source as string | null } : {}),
    })
    syncCoreFromLegacy(workspaceId, updated ?? entry, 'revise', {
      content: value,
      ...(body.timeliness ? { timeliness: normalizeTimeliness(body.timeliness) } : {}),
    })
    return augmentLegacy(memoryView(db, updated ?? entry))
  })

  app.post('/api/workspaces/:workspaceId/memories/:memoryId/confirm', async (request: any) => {
    const workspaceId = String(request.params.workspaceId)
    const entry = confirmMemoryEntry(db, String(request.params.memoryId), { workspaceId })
    if (!entry) throw new HttpError(404, '记忆不存在')
    syncCoreFromLegacy(workspaceId, entry, 'confirm')
    return augmentLegacy(memoryView(db, entry))
  })

  app.post('/api/workspaces/:workspaceId/memories/:memoryId/forget', async (request: any) => {
    const workspaceId = String(request.params.workspaceId)
    const reason = bodyOf(request).reason
    const entry = forgetMemoryEntry(db, String(request.params.memoryId), {
      workspaceId,
      ...(reason !== undefined ? { reason: reason as string | null } : {}),
    })
    if (!entry) throw new HttpError(404, '记忆不存在')
    syncCoreFromLegacy(workspaceId, entry, 'forget')
    return augmentLegacy(memoryView(db, entry))
  })

  app.get('/api/workspaces/:workspaceId/memory-status', async (request: any) => {
    const id = String(request.params.workspaceId)
    const status = workspaceMemoryStatus(db, id)
    if (!status) throw new HttpError(404, '工作区不存在')
    return status
  })

  // ---------------------------------------------------------------------------
  // Memory Core（独立 memory.db）：短期/长期、操作日志、评估、镜像、人工队列
  // ---------------------------------------------------------------------------
  const ensureMemoryWorkspace = (workspaceId: string): void => {
    if (workspaceId !== 'global' && !getWorkspace(db, workspaceId)) {
      throw new HttpError(404, '工作区不存在')
    }
  }

  app.get('/api/workspaces/:workspaceId/memories/long-term', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const status = String(request.query?.status ?? 'active') as
      | 'active'
      | 'conflict'
      | 'forgotten'
      | 'all'
    const items = runtime.core.listMemories(runtime.ctx, {
      scopeIds: coreScopeIds(runtime, id),
      status,
      category: String(request.query?.category ?? '').trim() || null,
      kind: String(request.query?.kind ?? '').trim() || null,
      query: String(request.query?.query ?? '').trim() || null,
      limit: Math.max(1, Math.min(Number(request.query?.limit ?? 100), 500)),
      offset: Math.max(0, Number(request.query?.offset ?? 0)),
      sort: (String(request.query?.sort ?? '').trim() || undefined) as
        | 'updated'
        | 'created'
        | 'quality'
        | 'last_used'
        | undefined,
    })
    return { workspace_id: id, items: items.map(coreMemoryView) }
  })

  app.get('/api/workspaces/:workspaceId/memories/short-term', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const items = runtime.core.listShortTerm(runtime.ctx, {
      scopeId: coreScopeId(runtime, id),
      query: String(request.query?.query ?? '').trim() || null,
      limit: Math.max(1, Math.min(Number(request.query?.limit ?? 50), 200)),
      offset: Math.max(0, Number(request.query?.offset ?? 0)),
    })
    return { workspace_id: id, items: items.map(shortTermMemoryView) }
  })

  app.get('/api/workspaces/:workspaceId/memories/short-term/:shortTermId', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const row = runtime.core.getShortTerm(runtime.ctx, String(request.params.shortTermId))
    if (!row) throw new HttpError(404, '短期记忆不存在')
    return shortTermMemoryView(row)
  })

  app.post(
    '/api/workspaces/:workspaceId/memories/short-term/:shortTermId/forget',
    async (request: any) => {
      const id = String(request.params.workspaceId)
      ensureMemoryWorkspace(id)
      const runtime = requireMemoryRuntime()
      const row = runtime.core.forgetShortTerm(
        runtime.ctx,
        String(request.params.shortTermId),
        String(bodyOf(request).reason ?? 'user_forgot'),
      )
      if (!row) throw new HttpError(404, '短期记忆不存在')
      return shortTermMemoryView(row)
    },
  )

  app.get('/api/workspaces/:workspaceId/memories/operations', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const rows = runtime.core.listOperations(runtime.ctx, {
      scopeId: coreScopeId(runtime, id),
      memoryId: String(request.query?.memory_id ?? '').trim() || null,
      opType: (String(request.query?.op_type ?? '').trim() || undefined) as any,
      limit: Math.max(1, Math.min(Number(request.query?.limit ?? 50), 500)),
      offset: Math.max(0, Number(request.query?.offset ?? 0)),
    })
    return {
      items: rows.map((row) => ({
        id: row.id,
        scope_id: row.scopeId,
        memory_id: row.memoryId,
        op_type: row.opType,
        op_source: row.opSource,
        before_snapshot: row.beforeSnapshot,
        after_snapshot: row.afterSnapshot,
        op_detail: row.opDetail,
        cross_refs: row.crossRefs,
        created_at: row.createdAt,
      })),
    }
  })

  app.get('/api/workspaces/:workspaceId/memories/evaluations', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const rows = runtime.core.listEvaluations(runtime.ctx, {
      memoryId: String(request.query?.memory_id ?? '').trim() || null,
      limit: Math.max(1, Math.min(Number(request.query?.limit ?? 50), 500)),
    })
    return {
      items: rows.map((row) => ({
        id: String(row.id),
        memory_id: String(row.memory_id),
        agent_trace_id: row.agent_trace_id ?? null,
        relevance: row.relevance ?? null,
        adherence: row.adherence ?? null,
        quality: row.quality ?? null,
        reason: row.reason ?? null,
        created_at: String(row.created_at),
      })),
    }
  })

  app.get('/api/workspaces/:workspaceId/memories/mirror', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    return {
      workspace_id: id,
      status: runtime.core.mirrorStatus(runtime.ctx),
      items: runtime.core.listMirrorStates(runtime.ctx, 200).map((state) => ({
        memory_id: state.memoryId,
        path: state.path,
        file_hash: state.fileHash,
        db_hash: state.dbHash,
        last_synced_at: state.lastSyncedAt,
        direction: state.direction,
        conflict_state: state.conflictState,
      })),
    }
  })

  app.post('/api/workspaces/:workspaceId/memories/mirror/sync', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    return runtime.core.syncMirror(runtime.ctx, { scopeIds: coreScopeIds(runtime, id) })
  })

  app.post('/api/workspaces/:workspaceId/memories/mirror/import', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    return runtime.core.importMirror(runtime.ctx, {
      scopeIds: coreScopeIds(runtime, id),
      dryRun: bodyOf(request).dry_run === true,
      allowCreate: bodyOf(request).allow_create !== false,
    })
  })

  app.post('/api/workspaces/:workspaceId/memories/:memoryId/mirror/resolve', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const choose = bodyOf(request).choose === 'md' ? 'md' : 'db'
    const result = runtime.core.resolveMirrorConflict(
      runtime.ctx,
      String(request.params.memoryId),
      choose,
    )
    return {
      resolved: result.resolved,
      memory: result.view ? coreMemoryView(result.view) : null,
    }
  })

  app.get('/api/workspaces/:workspaceId/memories/reviews', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const rows = runtime.core.listReviews(runtime.ctx, {
      status: (String(request.query?.status ?? 'open') as any) ?? 'open',
      ...(String(request.query?.kind ?? '').trim()
        ? { kind: String(request.query?.kind) as any }
        : {}),
      limit: Math.max(1, Math.min(Number(request.query?.limit ?? 100), 500)),
    })
    return {
      items: rows.map((row) => ({
        id: row.id,
        scope_id: row.scopeId,
        kind: row.kind,
        payload: row.payload,
        status: row.status,
        resolution: row.resolution,
        created_at: row.createdAt,
        updated_at: row.updatedAt,
      })),
    }
  })

  app.post('/api/workspaces/:workspaceId/memories/reviews/:reviewId/resolve', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const body = bodyOf(request)
    const row = runtime.core.resolveReview(
      runtime.ctx,
      String(request.params.reviewId),
      (body.resolution ?? {}) as Record<string, unknown>,
      body.status === 'ignored' ? 'ignored' : 'resolved',
    )
    if (!row) throw new HttpError(404, '待处理项不存在')
    return row
  })

  app.get('/api/workspaces/:workspaceId/memories/stats', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    return {
      workspace_id: id,
      stats: runtime.core.stats(runtime.ctx),
      coverage: runtime.core.coverage(runtime.ctx),
      quota: runtime.core.getQuota(runtime.ctx.tenantId),
    }
  })

  app.post('/api/workspaces/:workspaceId/memories/:memoryId/evaluate', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const body = bodyOf(request)
    const memoryId =
      runtime.core.getMemoryByLegacyId(runtime.ctx, String(request.params.memoryId))?.id ??
      String(request.params.memoryId)
    const result = runtime.core.evaluate(runtime.ctx, {
      memoryId,
      relevance: body.relevance === undefined ? null : Number(body.relevance),
      adherence: body.adherence === undefined ? null : Number(body.adherence),
      quality: body.quality === undefined ? null : Number(body.quality),
      reason: body.reason === undefined ? null : String(body.reason),
    })
    return result
  })

  app.get('/api/memory/tenant/quota', async () => {
    const runtime = requireMemoryRuntime()
    return { tenant_id: runtime.ctx.tenantId, quota: runtime.core.getQuota(runtime.ctx.tenantId) }
  })

  app.post('/api/memory/tenant/quota', async (request: any) => {
    const runtime = requireMemoryRuntime()
    if (!runtime.ctx.permissions?.admin) throw new HttpError(403, '修改配额需要 admin 权限')
    const body = bodyOf(request)
    const quota = runtime.core.setQuota(runtime.ctx.tenantId, {
      ...(body.max_memories !== undefined ? { maxMemories: Number(body.max_memories) } : {}),
      ...(body.max_mirror_bytes !== undefined
        ? { maxMirrorBytes: Number(body.max_mirror_bytes) }
        : {}),
      ...(body.max_vectors !== undefined ? { maxVectors: Number(body.max_vectors) } : {}),
      ...(body.reflect_per_hour !== undefined
        ? { reflectPerHour: Number(body.reflect_per_hour) }
        : {}),
    })
    return { tenant_id: runtime.ctx.tenantId, quota }
  })

  app.get('/api/memory/tenant/export', async () => {
    const runtime = requireMemoryRuntime()
    return runtime.core.exportTenant(runtime.ctx)
  })

  app.get('/api/memory/tenant/audit', async (request: any) => {
    const runtime = requireMemoryRuntime()
    return {
      items: runtime.core
        .listTenantAudit(runtime.ctx, Number(request.query?.limit ?? 50))
        .map((row) => ({
          id: String(row.id),
          op: String(row.op),
          detail: row.detail_json ? JSON.parse(String(row.detail_json)) : null,
          created_at: String(row.created_at),
        })),
    }
  })

  app.post('/api/memory/tenant/delete', async (request: any) => {
    const runtime = requireMemoryRuntime()
    try {
      return runtime.core.deleteTenant(runtime.ctx, String(bodyOf(request).confirm_tenant_id ?? ''))
    } catch (error) {
      const code = (error as { code?: string }).code
      const status = code === 'forbidden' ? 403 : code === 'validation' ? 422 : 500
      throw new HttpError(status, error instanceof Error ? error.message : String(error))
    }
  })

  app.post('/api/memory/maintenance/orphans', async () => {
    const runtime = requireMemoryRuntime()
    return runtime.core.cleanupOrphans(runtime.ctx)
  })

  app.get('/api/workspaces/:workspaceId/memories/:memoryId/core', async (request: any) => {
    const id = String(request.params.workspaceId)
    ensureMemoryWorkspace(id)
    const runtime = requireMemoryRuntime()
    const memoryId = String(request.params.memoryId)
    const view =
      runtime.core.getMemoryByLegacyId(runtime.ctx, memoryId) ??
      runtime.core.getMemory(runtime.ctx, memoryId)
    if (!view) throw new HttpError(404, '记忆不存在')
    return coreMemoryView(view)
  })
}
