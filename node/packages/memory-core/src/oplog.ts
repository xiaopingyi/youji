import type { SqliteLike } from './db'
import { newId, nowIso, parseStringList } from './ids'
import { redactDeep } from './redaction'
import type { MemoryContext, OperationLogRow, OperationType } from './types'

export interface LogOperationInput {
  id?: string
  scopeId?: string | null
  memoryId?: string | null
  opType: OperationType
  opSource: string
  before?: unknown
  after?: unknown
  detail?: Record<string, unknown> | null
  crossRefs?: string[]
  now?: string
}

function stringify(value: unknown): string | null {
  if (value === undefined || value === null) return null
  try {
    return JSON.stringify(redactDeep(value))
  } catch {
    return null
  }
}

export function logOperation(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: LogOperationInput,
): string {
  const id = input.id ?? newId()
  sqlite
    .prepare(
      `INSERT INTO memory_operation_log
        (id, tenant_id, agent_id, scope_id, memory_id, op_type, op_source,
         before_snapshot, after_snapshot, op_detail, cross_refs, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.tenantId,
      ctx.agentId,
      input.scopeId ?? null,
      input.memoryId ?? null,
      input.opType,
      input.opSource,
      stringify(input.before),
      stringify(input.after),
      stringify(input.detail ?? null),
      input.crossRefs && input.crossRefs.length > 0 ? JSON.stringify(input.crossRefs) : null,
      input.now ?? nowIso(),
    )
  return id
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string' || !value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function listOperations(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: {
    scopeId?: string | null
    memoryId?: string | null
    opType?: OperationType
    limit?: number
    offset?: number
  } = {},
): OperationLogRow[] {
  const conditions: string[] = ['tenant_id = ?', 'agent_id = ?']
  const params: unknown[] = [ctx.tenantId, ctx.agentId]
  if (options.scopeId) {
    conditions.push('scope_id = ?')
    params.push(options.scopeId)
  }
  if (options.memoryId) {
    conditions.push('memory_id = ?')
    params.push(options.memoryId)
  }
  if (options.opType) {
    conditions.push('op_type = ?')
    params.push(options.opType)
  }
  const limit = Math.max(1, Math.min(Number(options.limit ?? 50), 500))
  const offset = Math.max(0, Number(options.offset ?? 0))
  const rows = sqlite
    .prepare(
      `SELECT * FROM memory_operation_log WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Array<Record<string, unknown>>
  return rows.map((row) => ({
    id: String(row.id),
    tenantId: String(row.tenant_id),
    agentId: String(row.agent_id),
    scopeId: row.scope_id == null ? null : String(row.scope_id),
    memoryId: row.memory_id == null ? null : String(row.memory_id),
    opType: String(row.op_type) as OperationType,
    opSource: String(row.op_source),
    beforeSnapshot: row.before_snapshot == null ? null : String(row.before_snapshot),
    afterSnapshot: row.after_snapshot == null ? null : String(row.after_snapshot),
    opDetail: parseJsonObject(row.op_detail),
    crossRefs: parseStringList(row.cross_refs, 50),
    createdAt: String(row.created_at),
  }))
}
