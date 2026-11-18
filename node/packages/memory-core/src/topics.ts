import type { SqliteLike } from './db'
import { nowIso, normalizeText, parseStringList } from './ids'
import { listLongTermMemories } from './long-term'
import { assertScopeAccess } from './scopes'
import type { MemoryContext } from './types'

export interface TopicNode {
  category: string
  title: string
  count: number
  memoryIds: string[]
  keywords: string[]
}

export interface TopicTree {
  version: number
  updatedAt: string
  nodes: TopicNode[]
}

export interface NetworkNode {
  id: string
  title: string
  category: string
}

export interface NetworkEdge {
  from: string
  to: string
  weight: number
  reason: string
}

export interface MemoryNetwork {
  version: number
  updatedAt: string
  nodes: NetworkNode[]
  edges: NetworkEdge[]
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

export function getTopicTree(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
): TopicTree | null {
  assertScopeAccess(sqlite, ctx, scopeId, 'read')
  const row = sqlite
    .prepare(
      'SELECT * FROM topic_tree WHERE tenant_id = ? AND agent_id = ? AND scope_id = ?',
    )
    .get(ctx.tenantId, ctx.agentId, scopeId) as Record<string, unknown> | undefined
  if (!row) return null
  const value = parseJson<{ nodes?: TopicNode[] }>(row.value_json, {})
  return {
    version: Number(row.version ?? 1),
    updatedAt: String(row.updated_at),
    nodes: Array.isArray(value.nodes) ? value.nodes : [],
  }
}

export function saveTopicTree(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
  tree: TopicTree,
): void {
  assertScopeAccess(sqlite, ctx, scopeId, 'write')
  sqlite
    .prepare(
      `INSERT INTO topic_tree (tenant_id, agent_id, scope_id, version, value_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, agent_id, scope_id) DO UPDATE SET
         version = excluded.version, value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    )
    .run(
      ctx.tenantId,
      ctx.agentId,
      scopeId,
      tree.version,
      JSON.stringify({ nodes: tree.nodes }),
      tree.updatedAt,
    )
}

export function getMemoryNetwork(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
): MemoryNetwork | null {
  assertScopeAccess(sqlite, ctx, scopeId, 'read')
  const row = sqlite
    .prepare(
      'SELECT * FROM memory_network WHERE tenant_id = ? AND agent_id = ? AND scope_id = ?',
    )
    .get(ctx.tenantId, ctx.agentId, scopeId) as Record<string, unknown> | undefined
  if (!row) return null
  const value = parseJson<{ nodes?: NetworkNode[]; edges?: NetworkEdge[] }>(row.value_json, {})
  return {
    version: Number(row.version ?? 1),
    updatedAt: String(row.updated_at),
    nodes: Array.isArray(value.nodes) ? value.nodes : [],
    edges: Array.isArray(value.edges) ? value.edges : [],
  }
}

export function saveMemoryNetwork(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
  network: MemoryNetwork,
): void {
  assertScopeAccess(sqlite, ctx, scopeId, 'write')
  sqlite
    .prepare(
      `INSERT INTO memory_network (tenant_id, agent_id, scope_id, version, value_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, agent_id, scope_id) DO UPDATE SET
         version = excluded.version, value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    )
    .run(
      ctx.tenantId,
      ctx.agentId,
      scopeId,
      network.version,
      JSON.stringify({ nodes: network.nodes, edges: network.edges }),
      network.updatedAt,
    )
}

/** P2 轻量版：按类目聚合主题树；共享关键词 ≥2 生成关系边。 */
export function rebuildTopics(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
): { topicTree: TopicTree; network: MemoryNetwork } {
  assertScopeAccess(sqlite, ctx, scopeId, 'write')
  const views = listLongTermMemories(sqlite, ctx, { scopeIds: [scopeId], status: 'active', limit: 500 })
  const groups = new Map<string, TopicNode>()
  for (const view of views) {
    const node = groups.get(view.category) ?? {
      category: view.category,
      title: view.category,
      count: 0,
      memoryIds: [],
      keywords: [],
    }
    node.count += 1
    node.memoryIds.push(view.id)
    node.keywords = [...new Set([...node.keywords, ...view.keywords])].slice(0, 12)
    groups.set(view.category, node)
  }
  const previousTree = getTopicTree(sqlite, ctx, scopeId)
  const topicTree: TopicTree = {
    version: (previousTree?.version ?? 0) + 1,
    updatedAt: nowIso(),
    nodes: [...groups.values()].sort((a, b) => b.count - a.count),
  }
  const edges: NetworkEdge[] = []
  for (let i = 0; i < views.length; i += 1) {
    for (let j = i + 1; j < views.length; j += 1) {
      const a = views[i]
      const b = views[j]
      if (!a || !b) continue
      const shared = a.keywords.filter((keyword) =>
        b.keywords.some((other) => normalizeText(other) === normalizeText(keyword)),
      )
      if (shared.length >= 2) {
        edges.push({
          from: a.id,
          to: b.id,
          weight: shared.length,
          reason: `共享关键词：${shared.slice(0, 4).join('、')}`,
        })
      }
    }
  }
  const previousNetwork = getMemoryNetwork(sqlite, ctx, scopeId)
  const network: MemoryNetwork = {
    version: (previousNetwork?.version ?? 0) + 1,
    updatedAt: nowIso(),
    nodes: views.map((view) => ({ id: view.id, title: view.title, category: view.category })),
    edges: edges.slice(0, 500),
  }
  saveTopicTree(sqlite, ctx, scopeId, topicTree)
  saveMemoryNetwork(sqlite, ctx, scopeId, network)
  return { topicTree, network }
}

export function parseTopicKeywords(value: unknown): string[] {
  return parseStringList(value)
}
