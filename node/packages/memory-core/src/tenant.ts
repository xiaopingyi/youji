import type { SqliteLike } from './db'
import { MemoryCoreError, validation } from './errors'
import { newId, nowIso, sha256 } from './ids'
import type { MemoryContext } from './types'

export interface TenantExport {
  tenant_id: string
  exported_at: string
  checksum: string
  scopes: Array<Record<string, unknown>>
  long_term: Array<Record<string, unknown>>
  revisions: Array<Record<string, unknown>>
  short_term: Array<Record<string, unknown>>
  evidence: Array<Record<string, unknown>>
  suppressions: Array<Record<string, unknown>>
  operations: Array<Record<string, unknown>>
  evaluations: Array<Record<string, unknown>>
  reviews: Array<Record<string, unknown>>
  mirror: Array<Record<string, unknown>>
  tasks: Array<Record<string, unknown>>
  outbox: Array<Record<string, unknown>>
}

function rows(sqlite: SqliteLike, sql: string, ...params: unknown[]): Array<Record<string, unknown>> {
  return sqlite.prepare(sql).all(...params) as Array<Record<string, unknown>>
}

/** 租户级导出：含所有 agent 的数据，不含明文密钥（库里本来不存）。 */
export function exportTenant(sqlite: SqliteLike, ctx: MemoryContext): TenantExport {
  const tenantId = ctx.tenantId
  const scopes = rows(sqlite, 'SELECT * FROM memory_scope WHERE tenant_id = ?', tenantId)
  const longTerm = rows(sqlite, 'SELECT * FROM long_term_memory WHERE tenant_id = ?', tenantId)
  const revisions = rows(
    sqlite,
    'SELECT * FROM long_term_memory_revision WHERE tenant_id = ?',
    tenantId,
  )
  const shortTerm = rows(sqlite, 'SELECT * FROM short_term_memory WHERE tenant_id = ?', tenantId)
  const suppressions = rows(sqlite, 'SELECT * FROM memory_suppression WHERE tenant_id = ?', tenantId)
  const operations = rows(sqlite, 'SELECT * FROM memory_operation_log WHERE tenant_id = ?', tenantId)
  const evaluations = rows(sqlite, 'SELECT * FROM memory_evaluation WHERE tenant_id = ?', tenantId)
  const reviews = rows(sqlite, 'SELECT * FROM memory_review_queue WHERE tenant_id = ?', tenantId)
  const mirror = rows(sqlite, 'SELECT * FROM memory_mirror_state WHERE tenant_id = ?', tenantId)
  const tasks = rows(sqlite, 'SELECT * FROM task_run WHERE tenant_id = ?', tenantId)
  const outbox = rows(sqlite, 'SELECT * FROM memory_outbox WHERE tenant_id = ?', tenantId)
  const payload = {
    tenant_id: tenantId,
    scopes,
    long_term: longTerm,
    revisions,
    short_term: shortTerm,
    evidence: revisions.map((revision) => ({
      revision_id: revision.id,
      evidence: revision.evidence_json ?? null,
    })),
    suppressions,
    operations,
    evaluations,
    reviews,
    mirror,
    tasks,
    outbox,
  }
  return {
    ...payload,
    exported_at: nowIso(),
    checksum: sha256(JSON.stringify(payload)),
  }
}

export interface TenantDeleteResult {
  tenant_id: string
  deleted_at: string
  counts: Record<string, number>
}

/**
 * 租户级删除：所有 agent 的记忆、镜像状态、日志、队列一并清理。
 * 必须显式传入确认的 tenant_id，且调用方具备 admin 权限。
 */
export function deleteTenantMemory(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: { confirmTenantId: string },
): TenantDeleteResult {
  if (!ctx.permissions?.admin) {
    throw new MemoryCoreError('forbidden', '租户删除需要 admin 权限')
  }
  if (options.confirmTenantId !== ctx.tenantId) {
    validation('confirmTenantId 与当前 tenant 不一致')
  }
  const tenantId = ctx.tenantId
  const scopeRows = rows(sqlite, 'SELECT id FROM memory_scope WHERE tenant_id = ?', tenantId)
  const scopeIds = scopeRows.map((row) => String(row.id))
  const longRows = rows(sqlite, 'SELECT id FROM long_term_memory WHERE tenant_id = ?', tenantId)
  const longIds = longRows.map((row) => String(row.id))
  const shortRows = rows(sqlite, 'SELECT id FROM short_term_memory WHERE tenant_id = ?', tenantId)
  const shortIds = shortRows.map((row) => String(row.id))
  const revisionRows = rows(
    sqlite,
    'SELECT id FROM long_term_memory_revision WHERE tenant_id = ?',
    tenantId,
  )
  const revisionIds = revisionRows.map((row) => String(row.id))
  const counts: Record<string, number> = {
    scopes: scopeIds.length,
    longTerm: longIds.length,
    shortTerm: shortIds.length,
    revisions: revisionIds.length,
  }
  const transaction = sqlite.transaction(() => {
    const placeholders = (items: string[]) => items.map(() => '?').join(',')
    if (longIds.length > 0) {
      sqlite
        .prepare(`DELETE FROM long_term_memory_fts WHERE memory_id IN (${placeholders(longIds)})`)
        .run(...longIds)
      sqlite
        .prepare(`DELETE FROM long_term_memory_vec WHERE memory_id IN (${placeholders(longIds)})`)
        .run(...longIds)
    }
    if (shortIds.length > 0) {
      sqlite
        .prepare(`DELETE FROM short_term_memory_fts WHERE memory_id IN (${placeholders(shortIds)})`)
        .run(...shortIds)
      sqlite
        .prepare(`DELETE FROM short_term_memory_vec WHERE memory_id IN (${placeholders(shortIds)})`)
        .run(...shortIds)
    }
    if (longIds.length > 0) {
      sqlite
        .prepare(
          `DELETE FROM memory_embedding_staging WHERE memory_id IN (${placeholders(longIds)})`,
        )
        .run(...longIds)
      sqlite
        .prepare(`DELETE FROM memory_acl WHERE resource_id IN (${placeholders(longIds)})`)
        .run(...longIds)
    }
    if (revisionIds.length > 0) {
      sqlite
        .prepare(
          `DELETE FROM memory_legacy_map WHERE new_id IN (${placeholders([...longIds, ...revisionIds])})`,
        )
        .run(...longIds, ...revisionIds)
    }
    if (scopeIds.length > 0) {
      sqlite
        .prepare(`DELETE FROM memory_acl WHERE resource_id IN (${placeholders(scopeIds)})`)
        .run(...scopeIds)
      sqlite
        .prepare(`DELETE FROM memory_scope_binding WHERE scope_id IN (${placeholders(scopeIds)})`)
        .run(...scopeIds)
    }
    const tables: Array<[string, string]> = [
      ['memory_review_queue', 'tenant_id'],
      ['memory_operation_log', 'tenant_id'],
      ['memory_evaluation', 'tenant_id'],
      ['memory_mirror_state', 'tenant_id'],
      ['memory_suppression', 'tenant_id'],
      ['long_term_memory_revision', 'tenant_id'],
      ['long_term_memory', 'tenant_id'],
      ['short_term_memory', 'tenant_id'],
      ['memory_anchor', 'tenant_id'],
      ['memory_scope', 'tenant_id'],
      ['task_run', 'tenant_id'],
      ['agent_trace', 'tenant_id'],
      ['topic_tree', 'tenant_id'],
      ['memory_network', 'tenant_id'],
      ['memory_outbox', 'tenant_id'],
      ['memory_tenant_quota', 'tenant_id'],
    ]
    for (const [table, column] of tables) {
      sqlite.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(tenantId)
    }
  })
  transaction()
  const deletedAt = nowIso()
  sqlite
    .prepare(
      `INSERT INTO memory_tenant_audit (id, tenant_id, agent_id, op, detail_json, created_at)
       VALUES (?, ?, ?, 'delete_tenant', ?, ?)`,
    )
    .run(newId(), tenantId, ctx.agentId, JSON.stringify(counts), deletedAt)
  return { tenant_id: tenantId, deleted_at: deletedAt, counts }
}

export function listTenantAudit(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  limit = 50,
): Array<Record<string, unknown>> {
  return rows(
    sqlite,
    'SELECT * FROM memory_tenant_audit WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?',
    ctx.tenantId,
    Math.max(1, Math.min(limit, 500)),
  )
}

export interface OrphanCleanupResult {
  longTermVectors: number
  shortTermVectors: number
  longTermFts: number
  shortTermFts: number
  mirrorStates: number
  revisions: number
  staging: number
}

/** 跨表最终一致：清理向量/FTS/镜像/孤儿 revision 与 staging。 */
export function cleanupOrphans(
  sqlite: SqliteLike,
  ctx: MemoryContext,
): OrphanCleanupResult {
  const tenantId = ctx.tenantId
  const result: OrphanCleanupResult = {
    longTermVectors: 0,
    shortTermVectors: 0,
    longTermFts: 0,
    shortTermFts: 0,
    mirrorStates: 0,
    revisions: 0,
    staging: 0,
  }
  const transaction = sqlite.transaction(() => {
    result.longTermVectors = Number(
      sqlite
        .prepare(
          `DELETE FROM long_term_memory_vec
           WHERE tenant_id = ? AND memory_id NOT IN (SELECT id FROM long_term_memory WHERE tenant_id = ?)`,
        )
        .run(tenantId, tenantId).changes ?? 0,
    )
    result.shortTermVectors = Number(
      sqlite
        .prepare(
          `DELETE FROM short_term_memory_vec
           WHERE tenant_id = ? AND memory_id NOT IN (SELECT id FROM short_term_memory WHERE tenant_id = ?)`,
        )
        .run(tenantId, tenantId).changes ?? 0,
    )
    result.longTermFts = Number(
      sqlite
        .prepare(
          `DELETE FROM long_term_memory_fts
           WHERE memory_id NOT IN (SELECT id FROM long_term_memory WHERE tenant_id = ?)`,
        )
        .run(tenantId).changes ?? 0,
    )
    result.shortTermFts = Number(
      sqlite
        .prepare(
          `DELETE FROM short_term_memory_fts
           WHERE memory_id NOT IN (SELECT id FROM short_term_memory WHERE tenant_id = ?)`,
        )
        .run(tenantId).changes ?? 0,
    )
    result.mirrorStates = Number(
      sqlite
        .prepare(
          `DELETE FROM memory_mirror_state
           WHERE tenant_id = ? AND memory_id NOT IN (SELECT id FROM long_term_memory WHERE tenant_id = ?)`,
        )
        .run(tenantId, tenantId).changes ?? 0,
    )
    result.revisions = Number(
      sqlite
        .prepare(
          `DELETE FROM long_term_memory_revision
           WHERE tenant_id = ? AND memory_id NOT IN (SELECT id FROM long_term_memory WHERE tenant_id = ?)`,
        )
        .run(tenantId, tenantId).changes ?? 0,
    )
    result.staging = Number(
      sqlite
        .prepare(
          `DELETE FROM memory_embedding_staging
           WHERE memory_id IS NOT NULL
             AND memory_id NOT IN (SELECT id FROM long_term_memory)`,
        )
        .run().changes ?? 0,
    )
  })
  transaction()
  return result
}
