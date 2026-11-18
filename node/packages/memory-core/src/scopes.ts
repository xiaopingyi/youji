import { hasPermission, type SqliteLike } from './db'
import { validation } from './errors'
import { newId, normalizeText, nowIso } from './ids'
import {
  SCOPE_VISIBILITIES,
  type AnchorType,
  type MemoryAclRow,
  type MemoryAnchorRow,
  type MemoryBindingRow,
  type MemoryContext,
  type MemoryScopeRow,
  type ScopeBindingInput,
  type ScopeVisibility,
} from './types'

export interface EnsureScopeInput {
  scopeKey: string
  visibility?: ScopeVisibility
  ownerUserId?: string
  scopeId?: string
}

const DEFAULT_QUOTA = {
  maxMemories: 100_000,
  maxMirrorBytes: 268_435_456,
  maxVectors: 100_000,
  reflectPerHour: 600,
}

function toScope(row: Record<string, unknown>): MemoryScopeRow {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    agentId: String(row.agent_id),
    ownerUserId: String(row.owner_user_id),
    scopeKey: String(row.scope_key),
    visibility: String(row.visibility) as ScopeVisibility,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function toAnchor(row: Record<string, unknown>): MemoryAnchorRow {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    type: String(row.type) as AnchorType,
    value: String(row.value),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function toBinding(row: Record<string, unknown>): MemoryBindingRow {
  return {
    tenantId: String(row.tenant_id),
    agentId: String(row.agent_id),
    anchorId: String(row.anchor_id),
    scopeId: String(row.scope_id),
    mirrorPath: row.mirror_path == null ? null : String(row.mirror_path),
    readEnabled: Number(row.read_enabled) === 1,
    writeEnabled: Number(row.write_enabled) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

export function ensureScope(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: EnsureScopeInput,
): MemoryScopeRow {
  const scopeKey = normalizeText(input.scopeKey)
  if (!scopeKey) validation('scopeKey 不能为空')
  const visibility = input.visibility ?? 'private'
  if (!SCOPE_VISIBILITIES.includes(visibility)) validation(`未知 visibility: ${visibility}`)
  const ownerUserId = input.ownerUserId ?? ctx.userId
  const now = nowIso()
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO memory_scope
        (id, tenant_id, agent_id, owner_user_id, scope_key, visibility, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(input.scopeId ?? newId(), ctx.tenantId, ctx.agentId, ownerUserId, scopeKey, visibility, now, now)
  const row = sqlite
    .prepare(
      `SELECT * FROM memory_scope
       WHERE tenant_id = ? AND agent_id = ? AND owner_user_id = ? AND scope_key = ?`,
    )
    .get(ctx.tenantId, ctx.agentId, ownerUserId, scopeKey) as Record<string, unknown> | undefined
  if (!row) throw new Error('scope 创建失败')
  return toScope(row)
}

export function getScope(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
): MemoryScopeRow | null {
  const row = sqlite
    .prepare(
      'SELECT * FROM memory_scope WHERE id = ? AND tenant_id = ? AND agent_id = ?',
    )
    .get(scopeId, ctx.tenantId, ctx.agentId) as Record<string, unknown> | undefined
  return row ? toScope(row) : null
}

export function listScopes(sqlite: SqliteLike, ctx: MemoryContext): MemoryScopeRow[] {
  const rows = sqlite
    .prepare(
      'SELECT * FROM memory_scope WHERE tenant_id = ? AND agent_id = ? ORDER BY scope_key',
    )
    .all(ctx.tenantId, ctx.agentId) as Array<Record<string, unknown>>
  return rows.map(toScope)
}

export function ensureAnchor(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  type: AnchorType,
  value: string,
): MemoryAnchorRow {
  const anchorValue = String(value ?? '').trim()
  if (!anchorValue) validation('anchor value 不能为空')
  const now = nowIso()
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO memory_anchor (id, tenant_id, type, value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(newId(), ctx.tenantId, type, anchorValue, now, now)
  const row = sqlite
    .prepare('SELECT * FROM memory_anchor WHERE tenant_id = ? AND type = ? AND value = ?')
    .get(ctx.tenantId, type, anchorValue) as Record<string, unknown> | undefined
  if (!row) throw new Error('anchor 创建失败')
  return toAnchor(row)
}

export function bindScope(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: ScopeBindingInput,
): MemoryBindingRow {
  const anchor = ensureAnchor(sqlite, ctx, input.anchorType, input.anchorValue)
  const now = nowIso()
  sqlite
    .prepare(
      `INSERT INTO memory_scope_binding
        (tenant_id, agent_id, anchor_id, scope_id, mirror_path, read_enabled, write_enabled,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, agent_id, anchor_id) DO UPDATE SET
         scope_id = excluded.scope_id,
         mirror_path = excluded.mirror_path,
         read_enabled = excluded.read_enabled,
         write_enabled = excluded.write_enabled,
         updated_at = excluded.updated_at`,
    )
    .run(
      ctx.tenantId,
      ctx.agentId,
      anchor.id,
      input.scopeId,
      input.mirrorPath ?? null,
      input.readEnabled === false ? 0 : 1,
      input.writeEnabled === false ? 0 : 1,
      now,
      now,
    )
  const row = sqlite
    .prepare(
      'SELECT * FROM memory_scope_binding WHERE tenant_id = ? AND agent_id = ? AND anchor_id = ?',
    )
    .get(ctx.tenantId, ctx.agentId, anchor.id) as Record<string, unknown>
  return toBinding(row)
}

export function resolveScopeByAnchor(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  type: AnchorType,
  value: string,
): { scope: MemoryScopeRow; binding: MemoryBindingRow } | null {
  const row = sqlite
    .prepare(
      `SELECT b.* FROM memory_scope_binding b
       JOIN memory_anchor a ON a.id = b.anchor_id
       WHERE b.tenant_id = ? AND b.agent_id = ? AND a.type = ? AND a.value = ?`,
    )
    .get(ctx.tenantId, ctx.agentId, type, String(value).trim()) as
    | Record<string, unknown>
    | undefined
  if (!row) return null
  const binding = toBinding(row)
  const scope = getScope(sqlite, ctx, binding.scopeId)
  return scope ? { scope, binding } : null
}

export interface BindingView extends MemoryBindingRow {
  anchorType: AnchorType
  anchorValue: string
  scopeKey: string
}

export function listBindings(sqlite: SqliteLike, ctx: MemoryContext): BindingView[] {
  const rows = sqlite
    .prepare(
      `SELECT b.*, a.type AS anchor_type, a.value AS anchor_value, s.scope_key AS scope_key
       FROM memory_scope_binding b
       JOIN memory_anchor a ON a.id = b.anchor_id
       LEFT JOIN memory_scope s ON s.id = b.scope_id
       WHERE b.tenant_id = ? AND b.agent_id = ?
       ORDER BY a.type, a.value`,
    )
    .all(ctx.tenantId, ctx.agentId) as Array<Record<string, unknown>>
  return rows.map((row) => ({
    ...toBinding(row),
    anchorType: String(row.anchor_type) as AnchorType,
    anchorValue: String(row.anchor_value),
    scopeKey: String(row.scope_key ?? ''),
  }))
}

export interface AclInput {
  resourceType?: 'scope' | 'memory' | 'mirror'
  resourceId: string
  subjectType: 'user' | 'team' | 'tenant' | 'agent'
  subjectId: string
  permission: 'read' | 'write' | 'admin'
}

export function grantAcl(sqlite: SqliteLike, ctx: MemoryContext, input: AclInput): MemoryAclRow {
  requireAdmin(ctx)
  const now = nowIso()
  const id = newId()
  const resourceType = input.resourceType ?? 'scope'
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO memory_acl
        (id, resource_type, resource_id, subject_type, subject_id, permission, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, resourceType, input.resourceId, input.subjectType, input.subjectId, input.permission, now)
  const row = sqlite
    .prepare(
      `SELECT * FROM memory_acl
       WHERE resource_type = ? AND resource_id = ? AND subject_type = ? AND subject_id = ?
         AND permission = ?`,
    )
    .get(resourceType, input.resourceId, input.subjectType, input.subjectId, input.permission) as
    | Record<string, unknown>
    | undefined
  if (!row) throw new Error('ACL 写入失败')
  return {
    id: String(row.id),
    resourceType: String(row.resource_type) as MemoryAclRow['resourceType'],
    resourceId: String(row.resource_id),
    subjectType: String(row.subject_type) as MemoryAclRow['subjectType'],
    subjectId: String(row.subject_id),
    permission: String(row.permission) as MemoryAclRow['permission'],
    createdAt: String(row.created_at),
  }
}

export function revokeAcl(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: Omit<AclInput, 'resourceType'> & { resourceType?: string },
): number {
  requireAdmin(ctx)
  const result = sqlite
    .prepare(
      `DELETE FROM memory_acl
       WHERE resource_type = ? AND resource_id = ? AND subject_type = ? AND subject_id = ?
         AND permission = ?`,
    )
    .run(
      input.resourceType ?? 'scope',
      input.resourceId,
      input.subjectType,
      input.subjectId,
      input.permission,
    )
  return Number(result.changes ?? 0)
}

export function listAcl(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  resourceId?: string,
): MemoryAclRow[] {
  const rows = sqlite
    .prepare(
      `SELECT * FROM memory_acl WHERE resource_id = ? OR ? IS NULL ORDER BY created_at`,
    )
    .all(resourceId ?? null, resourceId ?? null) as Array<Record<string, unknown>>
  return rows
    .filter((row) => {
      if (String(row.resource_type) !== 'scope') return true
      const scope = getScope(sqlite, ctx, String(row.resource_id))
      return scope !== null
    })
    .map((row) => ({
      id: String(row.id),
      resourceType: String(row.resource_type) as MemoryAclRow['resourceType'],
      resourceId: String(row.resource_id),
      subjectType: String(row.subject_type) as MemoryAclRow['subjectType'],
      subjectId: String(row.subject_id),
      permission: String(row.permission) as MemoryAclRow['permission'],
      createdAt: String(row.created_at),
    }))
}

function requireAdmin(ctx: MemoryContext): void {
  if (!hasPermission(ctx, 'write') && !hasPermission(ctx, 'admin')) {
    throw new Error('需要 write/admin 权限')
  }
}

function aclAllows(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
  permission: 'read' | 'write' | 'admin',
): boolean {
  const subjects: Array<[string, string]> = [
    ['user', ctx.userId],
    ['tenant', ctx.tenantId],
    ['agent', ctx.agentId],
    ...(ctx.teams ?? []).map((team): [string, string] => ['team', team]),
  ]
  const permissions = permission === 'admin' ? ['admin'] : permission === 'write' ? ['write', 'admin'] : ['read', 'write', 'admin']
  for (const [subjectType, subjectId] of subjects) {
    for (const allowed of permissions) {
      const row = sqlite
        .prepare(
          `SELECT 1 AS present FROM memory_acl
           WHERE resource_type = 'scope' AND resource_id = ? AND subject_type = ?
             AND subject_id = ? AND permission = ?`,
        )
        .get(scopeId, subjectType, subjectId, allowed) as { present?: number } | undefined
      if (row?.present) return true
    }
  }
  return false
}

/** 可见性 + ACL 判定。tenant/agent 不匹配直接拒绝。 */
export function canAccessScope(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scope: MemoryScopeRow,
  permission: 'read' | 'write' | 'admin' = 'read',
): boolean {
  if (scope.tenantId !== ctx.tenantId || scope.agentId !== ctx.agentId) return false
  if (hasPermission(ctx, 'admin')) return true
  if (scope.ownerUserId === ctx.userId) return true
  if (aclAllows(sqlite, ctx, scope.id, permission)) return true
  if (permission !== 'read') return false
  return scope.visibility === 'tenant' || scope.visibility === 'global'
}

export function assertScopeAccess(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
  permission: 'read' | 'write' | 'admin' = 'read',
): MemoryScopeRow {
  const scope = getScope(sqlite, ctx, scopeId)
  if (!scope) throw new Error('scope 不存在或不属于当前租户/Agent')
  if (!canAccessScope(sqlite, ctx, scope, permission)) {
    throw new Error('无权访问该 scope')
  }
  return scope
}

/** 召回时把调用方给的 scope 列表收敛为真正可读的 scope。 */
export function accessibleScopes(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeIds: string[],
): MemoryScopeRow[] {
  const requested = new Set(scopeIds.filter(Boolean))
  return listScopes(sqlite, ctx).filter((scope) => {
    if (requested.size > 0 && !requested.has(scope.id)) return false
    if (ctx.scopes && ctx.scopes.length > 0 && !ctx.scopes.includes(scope.id)) return false
    return canAccessScope(sqlite, ctx, scope, 'read')
  })
}

export interface TenantQuota {
  maxMemories: number
  maxMirrorBytes: number
  maxVectors: number
  reflectPerHour: number
}

export function getTenantQuota(sqlite: SqliteLike, tenantId: string): TenantQuota {
  const row = sqlite
    .prepare('SELECT * FROM memory_tenant_quota WHERE tenant_id = ?')
    .get(tenantId) as Record<string, unknown> | undefined
  if (!row) return DEFAULT_QUOTA
  return {
    maxMemories: Number(row.max_memories ?? DEFAULT_QUOTA.maxMemories),
    maxMirrorBytes: Number(row.max_mirror_bytes ?? DEFAULT_QUOTA.maxMirrorBytes),
    maxVectors: Number(row.max_vectors ?? DEFAULT_QUOTA.maxVectors),
    reflectPerHour: Number(row.reflect_per_hour ?? DEFAULT_QUOTA.reflectPerHour),
  }
}

export function setTenantQuota(
  sqlite: SqliteLike,
  tenantId: string,
  quota: Partial<TenantQuota>,
): TenantQuota {
  const current = getTenantQuota(sqlite, tenantId)
  const next = { ...current, ...quota }
  sqlite
    .prepare(
      `INSERT INTO memory_tenant_quota
        (tenant_id, max_memories, max_mirror_bytes, max_vectors, reflect_per_hour, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET
         max_memories = excluded.max_memories,
         max_mirror_bytes = excluded.max_mirror_bytes,
         max_vectors = excluded.max_vectors,
         reflect_per_hour = excluded.reflect_per_hour,
         updated_at = excluded.updated_at`,
    )
    .run(
      tenantId,
      next.maxMemories,
      next.maxMirrorBytes,
      next.maxVectors,
      next.reflectPerHour,
      nowIso(),
    )
  return next
}

export function countTenantMemories(sqlite: SqliteLike, tenantId: string): number {
  const row = sqlite
    .prepare(
      `SELECT (SELECT count(*) FROM long_term_memory WHERE tenant_id = ?) +
              (SELECT count(*) FROM short_term_memory WHERE tenant_id = ?) AS n`,
    )
    .get(tenantId, tenantId) as { n?: number } | undefined
  return Number(row?.n ?? 0)
}

export function assertMemoryQuota(sqlite: SqliteLike, ctx: MemoryContext): void {
  const quota = getTenantQuota(sqlite, ctx.tenantId)
  if (countTenantMemories(sqlite, ctx.tenantId) >= quota.maxMemories) {
    throw new Error(`租户记忆配额已满（${quota.maxMemories}）`)
  }
}
