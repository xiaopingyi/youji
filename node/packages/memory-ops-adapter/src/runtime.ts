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

  /** 迁移期兼容：新内核命中映射回旧 entry id，供旧接口/统计保持可见。 */
  legacyIdsFor(memoryIds: string[]): string[] {
    const out: string[] = []
    for (const id of memoryIds) {
      try {
        const legacyId = this.core.getMemory(this.ctx, id)?.legacyId
        if (legacyId) out.push(legacyId)
      } catch {
        // 忽略越权/不存在
      }
    }
    return out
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
