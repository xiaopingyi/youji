import type { SqliteLike } from './db'
import { nowIso } from './ids'
import type { MemoryContext } from './types'

export interface OutboxEventInput {
  eventKey: string
  topic: string
  payload: Record<string, unknown>
  availableAt?: string
}

export interface OutboxEventRow {
  id: number
  eventKey: string
  tenantId: string
  agentId: string
  topic: string
  payload: Record<string, unknown>
  state: 'pending' | 'processing' | 'done' | 'failed'
  attempts: number
  availableAt: string
  error: string | null
}

/** 业务 → 记忆事件：event_key 唯一，重复 emit 幂等。 */
export function emitOutboxEvent(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: OutboxEventInput,
): boolean {
  const now = nowIso()
  const result = sqlite
    .prepare(
      `INSERT OR IGNORE INTO memory_outbox
        (event_key, tenant_id, agent_id, topic, payload_json, state, attempts, available_at,
         error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)`,
    )
    .run(
      input.eventKey,
      ctx.tenantId,
      ctx.agentId,
      input.topic,
      JSON.stringify(input.payload),
      input.availableAt ?? now,
      now,
      now,
    )
  return Number(result.changes ?? 0) > 0
}

function toEvent(row: Record<string, unknown>): OutboxEventRow {
  let payload: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(String(row.payload_json ?? '{}')) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>
    }
  } catch {
    payload = {}
  }
  return {
    id: Number(row.id),
    eventKey: String(row.event_key),
    tenantId: String(row.tenant_id),
    agentId: String(row.agent_id),
    topic: String(row.topic),
    payload,
    state: String(row.state) as OutboxEventRow['state'],
    attempts: Number(row.attempts ?? 0),
    availableAt: String(row.available_at),
    error: row.error == null ? null : String(row.error),
  }
}

export function pullOutboxEvents(sqlite: SqliteLike, limit = 20, now = nowIso()): OutboxEventRow[] {
  const rows = sqlite
    .prepare(
      `SELECT * FROM memory_outbox WHERE state = 'pending' AND available_at <= ?
       ORDER BY id LIMIT ?`,
    )
    .all(now, Math.max(1, limit)) as Array<Record<string, unknown>>
  const claim = sqlite.prepare(
    "UPDATE memory_outbox SET state = 'processing', attempts = attempts + 1, updated_at = ? WHERE id = ?",
  )
  for (const row of rows) claim.run(now, Number(row.id))
  return rows.map((row) => toEvent({ ...row, state: 'processing', attempts: Number(row.attempts) + 1 }))
}

export function ackOutboxEvent(sqlite: SqliteLike, id: number): void {
  sqlite.prepare("UPDATE memory_outbox SET state = 'done', updated_at = ? WHERE id = ?").run(nowIso(), id)
}

export function failOutboxEvent(
  sqlite: SqliteLike,
  id: number,
  error: string,
  retryDelaySeconds = 60,
): void {
  const row = sqlite.prepare('SELECT attempts FROM memory_outbox WHERE id = ?').get(id) as
    | { attempts?: number }
    | undefined
  const attempts = Number(row?.attempts ?? 0)
  const state = attempts >= 5 ? 'failed' : 'pending'
  const availableAt = new Date(Date.now() + Math.max(5, retryDelaySeconds) * 1000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  sqlite
    .prepare('UPDATE memory_outbox SET state = ?, error = ?, available_at = ?, updated_at = ? WHERE id = ?')
    .run(state, error.slice(0, 300), availableAt, nowIso(), id)
}

/** 进程重启后把卡住的 processing 事件放回队列。 */
export function resetStaleOutbox(sqlite: SqliteLike, olderThanMinutes = 10): number {
  const cutoff = new Date(Date.now() - Math.max(1, olderThanMinutes) * 60_000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  const result = sqlite
    .prepare(
      "UPDATE memory_outbox SET state = 'pending', updated_at = ? WHERE state = 'processing' AND updated_at <= ?",
    )
    .run(nowIso(), cutoff)
  return Number(result.changes ?? 0)
}

export function countPendingOutbox(sqlite: SqliteLike, ctx?: MemoryContext): number {
  const row = ctx
    ? (sqlite
        .prepare(
          "SELECT count(*) AS n FROM memory_outbox WHERE state IN ('pending','processing') AND tenant_id = ? AND agent_id = ?",
        )
        .get(ctx.tenantId, ctx.agentId) as { n?: number } | undefined)
    : (sqlite
        .prepare("SELECT count(*) AS n FROM memory_outbox WHERE state IN ('pending','processing')")
        .get() as { n?: number } | undefined)
  return Number(row?.n ?? 0)
}
