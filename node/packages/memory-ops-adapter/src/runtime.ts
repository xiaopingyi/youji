import {
  type LongTermMemoryView,
  type MemoryContext,
  type MemoryCore,
  type MemoryStats,
  type ReflectInput,
  type ReflectResult,
  type RetrievalHit,
  type RetrieveInput,
  type RetrieveResult,
} from '@ops-agent/memory-core'

import {
  OPS_GLOBAL_SCOPE_KEY,
  ensureOpsGlobalScope,
  ensureOpsWorkspaceScope,
  opsScopeIds,
} from './scope-map'

export const RECALL_MARKER = '【相关记忆（自动召回）】'

export interface OpsMemoryRuntimeOptions {
  mirrorRoot?: string | null
}

export type OpsRetrieveInput = Omit<RetrieveInput, 'scopeIds'>

/** 运维 Agent 适配层：workspace → scope，保持旧 includeGlobal 行为。 */
export class OpsMemoryRuntime {
  private readonly workspaceScopes = new Map<string, string>()

  constructor(
    readonly core: MemoryCore,
    readonly ctx: MemoryContext,
    readonly options: OpsMemoryRuntimeOptions = {},
  ) {
    ensureOpsGlobalScope(core, ctx, options.mirrorRoot)
  }

  ensureWorkspace(workspaceId: string): string {
    const key = String(workspaceId ?? '').trim()
    const cached = this.workspaceScopes.get(key)
    if (cached) return cached
    const scope = ensureOpsWorkspaceScope(this.core, this.ctx, key, this.options.mirrorRoot)
    this.workspaceScopes.set(key, scope.id)
    return scope.id
  }

  scopeIds(workspaceId: string): string[] {
    this.ensureWorkspace(workspaceId)
    return opsScopeIds(this.core, this.ctx, workspaceId)
  }

  globalScopeId(): string {
    const resolved = this.core.resolveScope(this.ctx, 'AGENT', `agent:${this.ctx.agentId}`)
    if (resolved) return resolved.scope.id
    return ensureOpsGlobalScope(this.core, this.ctx, this.options.mirrorRoot).id
  }

  /** 写入目标 scope：'global' 指全局记忆，其余为工作区。 */
  scopeFor(workspaceId: string): string {
    return workspaceId === OPS_GLOBAL_SCOPE_KEY ? this.globalScopeId() : this.ensureWorkspace(workspaceId)
  }

  /** 可读范围：全局只读全局；工作区读本工作区 + 全局。 */
  readScopeIds(workspaceId: string, includeGlobal = true): string[] {
    if (workspaceId === OPS_GLOBAL_SCOPE_KEY) return [this.globalScopeId()]
    return includeGlobal ? this.scopeIds(workspaceId) : [this.ensureWorkspace(workspaceId)]
  }

  /** scope → 旧口径的 workspace_id（全局为 'global'）。 */
  workspaceIdOf(scopeId: string): string | null {
    if (scopeId === this.globalScopeId()) return OPS_GLOBAL_SCOPE_KEY
    const key = this.core.getScope(this.ctx, scopeId)?.scopeKey ?? ''
    return key.startsWith('workspace:') ? key.slice('workspace:'.length) : null
  }

  findByIdentity(
    workspaceId: string,
    identity: { environment?: string | null; entity: string; predicate: string },
  ): LongTermMemoryView | null {
    return this.core.findByIdentity(this.ctx, this.scopeFor(workspaceId), {
      environment: identity.environment ?? null,
      entity: identity.entity,
      predicate: identity.predicate,
      title: `${identity.entity} · ${identity.predicate}`,
    })
  }

  retrieve(workspaceId: string, input: OpsRetrieveInput): RetrieveResult {
    return this.core.retrieve(this.ctx, {
      ...input,
      scopeIds: this.scopeIds(workspaceId),
    })
  }

  /** 固定偏好 + 本次查询召回：会话概览始终带上用户偏好/行为约束。 */
  retrieveWithPreferences(workspaceId: string, input: OpsRetrieveInput): RetrieveResult {
    const main = this.retrieve(workspaceId, input)
    const preferences: RetrievalHit[] = []
    for (const category of ['user_info', 'behavior', 'communication_style']) {
      for (const view of this.listMemories(workspaceId, {
        status: 'active',
        category,
        limit: 2,
      })) {
        if (main.hits.some((hit) => hit.id === view.id)) continue
        preferences.push({
          id: view.id,
          kind: 'long_term',
          scopeId: view.scopeId,
          title: view.title,
          snippet: (view.content ?? '').replace(/\s+/g, ' ').slice(0, 300),
          score: 0,
          ftsScore: 0,
          vectorScore: 0,
          category: view.category,
          status: view.status,
          sourceLevel: view.sourceLevel,
          qualityScore: view.qualityScore,
          updatedAt: view.updatedAt,
          needsVerification: view.needsVerification,
          citation: `memory://long_term/${view.id}`,
        })
      }
    }
    if (preferences.length === 0) return main
    const limit = Math.max(1, Math.min(Number(input.limit ?? 5) + 2, 20))
    const hits = [...preferences, ...main.hits].slice(0, limit)
    return { ...main, hits }
  }

  reflect(workspaceId: string, input: Omit<ReflectInput, 'scopeId'>): ReflectResult {
    const result = this.core.reflect(this.ctx, {
      ...input,
      scopeId: this.ensureWorkspace(workspaceId),
    })
    return result
  }

  listMemories(
    workspaceId: string,
    options: {
      status?: 'active' | 'conflict' | 'forgotten' | 'all'
      category?: string | null
      query?: string | null
      limit?: number
      offset?: number
    } = {},
  ): LongTermMemoryView[] {
    return this.core.listMemories(this.ctx, {
      ...options,
      scopeIds: this.scopeIds(workspaceId),
    })
  }

  remember(workspaceId: string, input: Omit<Parameters<MemoryCore['remember']>[1], 'scopeId'>) {
    return this.core.remember(this.ctx, { ...input, scopeId: this.ensureWorkspace(workspaceId) })
  }

  forget(workspaceId: string, memoryId: string, reason?: string) {
    this.ensureWorkspace(workspaceId)
    return this.core.forget(this.ctx, memoryId, reason)
  }

  stats(): MemoryStats {
    return this.core.stats(this.ctx)
  }

  syncMirror(workspaceId: string) {
    return this.core.syncMirror(this.ctx, { scopeIds: [this.ensureWorkspace(workspaceId)] })
  }

  exportMirror(workspaceId: string, now?: string) {
    return this.core.exportMirror(this.ctx, this.ensureWorkspace(workspaceId), now ? { now } : {})
  }

  importMirror(workspaceId: string, options: { dryRun?: boolean } = {}) {
    return this.core.importMirror(this.ctx, {
      ...options,
      scopeIds: [this.ensureWorkspace(workspaceId)],
    })
  }
}

function kindLabel(hit: RetrievalHit): string {
  if (hit.kind === 'short_term') return '短期'
  return hit.category ? `长期｜${hit.category}` : '长期'
}

/** 生成注入 system 的“相关记忆”附件：带来源、时间、过期标与 citation。 */
export function formatRetrievalAttachment(
  result: RetrieveResult,
  maxChars = 3600,
): string | null {
  if (result.hits.length === 0) return null
  const lines: string[] = [
    RECALL_MARKER,
    '以下是自动召回的历史资料，可能过时；与当前工具结果冲突时以当前结果为准。',
  ]
  let used = lines.join('\n').length
  for (const hit of result.hits) {
    const date = hit.updatedAt.slice(0, 10)
    const flags = [
      date,
      hit.needsVerification ? '需核实' : '',
      hit.sourceLevel ? `来源=${hit.sourceLevel}` : '',
    ]
      .filter(Boolean)
      .join('，')
    const snippet = hit.snippet.replace(/\s+/g, ' ').slice(0, 420)
    const line = `- [${kindLabel(hit)}｜${hit.title}] ${snippet}（${flags}，${hit.citation}）`
    if (used + line.length > maxChars) break
    lines.push(line)
    used += line.length
  }
  return lines.length > 2 ? lines.join('\n') : null
}
