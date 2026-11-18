import type { SqliteLike } from './db'
import { newId, nowIso } from './ids'
import type { MemoryContext, TaskRunRow, TaskStatus, TaskType } from './types'

function toTask(row: Record<string, unknown>): TaskRunRow {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    agentId: String(row.agent_id),
    taskType: String(row.task_type) as TaskType,
    taskId: String(row.task_id),
    scopeId: row.scope_id == null ? null : String(row.scope_id),
    lastRunAt: row.last_run_at == null ? null : String(row.last_run_at),
    leaseUntil: row.lease_until == null ? null : String(row.lease_until),
    status: String(row.status) as TaskStatus,
    attempts: Number(row.attempts ?? 0),
    error: row.error == null ? null : String(row.error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

export function enqueueTask(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: { taskType: TaskType; taskId: string; scopeId?: string | null; availableAt?: string },
): TaskRunRow {
  const now = nowIso()
  sqlite
    .prepare(
      `INSERT INTO task_run
        (id, tenant_id, agent_id, task_type, task_id, scope_id, last_run_at, lease_until, status,
         attempts, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', 0, NULL, ?, ?)
       ON CONFLICT (tenant_id, agent_id, task_type, task_id) DO NOTHING`,
    )
    .run(newId(), ctx.tenantId, ctx.agentId, input.taskType, input.taskId, input.scopeId ?? null, now, now)
  const row = sqlite
    .prepare(
      `SELECT * FROM task_run WHERE tenant_id = ? AND agent_id = ? AND task_type = ? AND task_id = ?`,
    )
    .get(ctx.tenantId, ctx.agentId, input.taskType, input.taskId) as Record<string, unknown>
  return toTask(row)
}

export function getTask(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  taskType: TaskType,
  taskId: string,
): TaskRunRow | null {
  const row = sqlite
    .prepare(
      'SELECT * FROM task_run WHERE tenant_id = ? AND agent_id = ? AND task_type = ? AND task_id = ?',
    )
    .get(ctx.tenantId, ctx.agentId, taskType, taskId) as Record<string, unknown> | undefined
  return row ? toTask(row) : null
}

function leaseOne(
  sqlite: SqliteLike,
  now: string,
  leaseUntil: string,
  filter: { taskType?: TaskType; tenantId?: string; agentId?: string },
): TaskRunRow | null {
  const conditions = ["status = 'pending'"]
  const params: unknown[] = []
  if (filter.taskType) {
    conditions.push('task_type = ?')
    params.push(filter.taskType)
  }
  if (filter.tenantId) {
    conditions.push('tenant_id = ?')
    params.push(filter.tenantId)
  }
  if (filter.agentId) {
    conditions.push('agent_id = ?')
    params.push(filter.agentId)
  }
  const row = sqlite
    .prepare(
      `SELECT * FROM task_run WHERE ${conditions.join(' AND ')}
       ORDER BY coalesce(last_run_at, '') ASC, created_at ASC LIMIT 1`,
    )
    .get(...params) as Record<string, unknown> | undefined
  if (!row) return null
  sqlite
    .prepare(
      `UPDATE task_run SET status = 'running', lease_until = ?, attempts = attempts + 1,
         updated_at = ? WHERE id = ?`,
    )
    .run(leaseUntil, now, String(row.id))
  return toTask({ ...row, status: 'running', lease_until: leaseUntil, attempts: Number(row.attempts) + 1 })
}

export function claimNextTask(
  sqlite: SqliteLike,
  options: {
    taskType?: TaskType
    tenantId?: string
    agentId?: string
    now?: string
    leaseSeconds?: number
  } = {},
): TaskRunRow | null {
  const now = options.now ?? nowIso()
  const leaseUntil = new Date(Date.parse(now.replace(' ', 'T') + 'Z') + (options.leaseSeconds ?? 120) * 1000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  return leaseOne(sqlite, now, leaseUntil, options)
}

/** 按租户公平领取：先每个租户一条，再进入第二轮。 */
export function claimTasksFair(
  sqlite: SqliteLike,
  count: number,
  options: { taskType?: TaskType; now?: string; leaseSeconds?: number } = {},
): TaskRunRow[] {
  const now = options.now ?? nowIso()
  const leaseUntil = new Date(Date.parse(now.replace(' ', 'T') + 'Z') + (options.leaseSeconds ?? 120) * 1000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  const tenants = sqlite
    .prepare("SELECT DISTINCT tenant_id FROM task_run WHERE status = 'pending' ORDER BY tenant_id")
    .all() as Array<{ tenant_id: string }>
  const claimed: TaskRunRow[] = []
  for (let round = 0; round < Math.max(1, count) && claimed.length < count; round += 1) {
    for (const tenant of tenants) {
      if (claimed.length >= count) break
      const task = leaseOne(sqlite, now, leaseUntil, {
        ...(options.taskType ? { taskType: options.taskType } : {}),
        tenantId: tenant.tenant_id,
      })
      if (task) claimed.push(task)
    }
    if (claimed.length === 0) break
  }
  return claimed
}

export function finishTask(sqlite: SqliteLike, id: string, now = nowIso()): void {
  sqlite
    .prepare(
      "UPDATE task_run SET status = 'done', lease_until = NULL, last_run_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(now, now, id)
}

export function skipTask(sqlite: SqliteLike, id: string, reason: string): void {
  const now = nowIso()
  sqlite
    .prepare(
      "UPDATE task_run SET status = 'skipped', lease_until = NULL, last_run_at = ?, error = ?, updated_at = ? WHERE id = ?",
    )
    .run(now, reason.slice(0, 300), now, id)
}

export function failTask(sqlite: SqliteLike, id: string, error: string): void {
  const row = sqlite.prepare('SELECT attempts FROM task_run WHERE id = ?').get(id) as
    | { attempts?: number }
    | undefined
  const attempts = Number(row?.attempts ?? 0)
  sqlite
    .prepare(
      'UPDATE task_run SET status = ?, lease_until = NULL, error = ?, updated_at = ? WHERE id = ?',
    )
    .run(attempts >= 3 ? 'failed' : 'pending', error.slice(0, 300), nowIso(), id)
}

export function resetStaleTasks(sqlite: SqliteLike, olderThanMinutes = 10): number {
  const cutoff = new Date(Date.now() - Math.max(1, olderThanMinutes) * 60_000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  const result = sqlite
    .prepare(
      "UPDATE task_run SET status = 'pending', lease_until = NULL, updated_at = ? WHERE status = 'running' AND lease_until <= ?",
    )
    .run(nowIso(), cutoff)
  return Number(result.changes ?? 0)
}

export function listTasks(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: { status?: TaskStatus | 'all'; limit?: number } = {},
): TaskRunRow[] {
  const conditions = ['tenant_id = ?', 'agent_id = ?']
  const params: unknown[] = [ctx.tenantId, ctx.agentId]
  if (options.status && options.status !== 'all') {
    conditions.push('status = ?')
    params.push(options.status)
  }
  const rows = sqlite
    .prepare(
      `SELECT * FROM task_run WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ?`,
    )
    .all(...params, Math.max(1, Math.min(Number(options.limit ?? 100), 500))) as Array<
    Record<string, unknown>
  >
  return rows.map(toTask)
}


/** 让已完成/失败的任务重新排队（用于缺失向量回填）。 */
export function requeueTask(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: { taskType: TaskType; taskId: string; scopeId?: string | null },
): void {
  const now = nowIso()
  sqlite
    .prepare(
      `INSERT INTO task_run
        (id, tenant_id, agent_id, task_type, task_id, scope_id, last_run_at, lease_until, status,
         attempts, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', 0, NULL, ?, ?)
       ON CONFLICT (tenant_id, agent_id, task_type, task_id) DO UPDATE SET
         status = 'pending', lease_until = NULL, error = NULL, updated_at = excluded.updated_at`,
    )
    .run(newId(), ctx.tenantId, ctx.agentId, input.taskType, input.taskId, input.scopeId ?? null, now, now)
}
