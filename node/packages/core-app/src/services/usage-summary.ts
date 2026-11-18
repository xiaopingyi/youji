import { approvals, listSessions, listUsageRows, runs, type OpsDatabase } from '@ops-agent/core-db'

const ACTIVE = new Set(['queued', 'running', 'waiting_approval', 'waiting_client_tool'])

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1))
  return Math.round(sorted[index] ?? 0)
}

/** 用量汇总（与 Python usage_summary 字段对齐）。 */
export function usageSummary(
  db: OpsDatabase,
  options: { days?: number; sessionId?: string | null } = {},
) {
  const days = Math.max(1, Math.min(90, Math.trunc(Number(options.days ?? 7)) || 7))
  const since = new Date(Date.now() - days * 86_400_000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  const rows = (listUsageRows(db, options.sessionId ?? undefined) as any[]).filter(
    (row) => String(row.createdAt ?? '') >= since,
  )
  const runRows = (db.select().from(runs).all() as Array<Record<string, unknown>>).filter(
    (run) => String(run.createdAt ?? '') >= since,
  )
  const sessions = new Map(listSessions(db).map((session) => [session.id, session]))

  const totals = {
    calls: rows.length,
    prompt_tokens: rows.reduce((sum, row) => sum + Number(row.promptTokens ?? 0), 0),
    completion_tokens: rows.reduce((sum, row) => sum + Number(row.completionTokens ?? 0), 0),
    total_tokens: rows.reduce((sum, row) => sum + Number(row.totalTokens ?? 0), 0),
    avg_latency_ms:
      rows.length === 0
        ? 0
        : Math.round(
            (rows.reduce((sum, row) => sum + Number(row.latencyMs ?? 0), 0) / rows.length) * 10,
          ) / 10,
    p50_latency_ms: percentile(
      rows.map((row) => Number(row.latencyMs ?? 0)),
      0.5,
    ),
    p95_latency_ms: percentile(
      rows.map((row) => Number(row.latencyMs ?? 0)),
      0.95,
    ),
    cost_usd: Number(rows.reduce((sum, row) => sum + Number(row.costUsd ?? 0), 0).toFixed(6)),
    estimated_calls: rows.filter((row) => row.usageSource === 'estimated').length,
    provider_calls: rows.filter((row) => row.usageSource !== 'estimated').length,
  }

  const statusCount = new Map<string, number>()
  for (const run of runRows)
    statusCount.set(String(run.status), (statusCount.get(String(run.status)) ?? 0) + 1)
  const runStats = {
    total: runRows.length,
    succeeded: statusCount.get('succeeded') ?? 0,
    failed: statusCount.get('failed') ?? 0,
    cancelled: statusCount.get('cancelled') ?? 0,
    active: [...statusCount.entries()]
      .filter(([status]) => ACTIVE.has(status))
      .reduce((sum, [, count]) => sum + count, 0),
  }

  const errors = new Map<string, number>()
  for (const run of runRows) {
    const error = String(run.error ?? '')
      .trim()
      .slice(0, 200)
    if (run.status === 'failed' && error) errors.set(error, (errors.get(error) ?? 0) + 1)
  }

  const byModel = new Map<
    string,
    { model: string; calls: number; total_tokens: number; latency: number; cost_usd: number }
  >()
  for (const row of rows) {
    const entry = byModel.get(row.model) ?? {
      model: row.model,
      calls: 0,
      total_tokens: 0,
      latency: 0,
      cost_usd: 0,
    }
    entry.calls += 1
    entry.total_tokens += Number(row.totalTokens ?? 0)
    entry.latency += Number(row.latencyMs ?? 0)
    entry.cost_usd += Number(row.costUsd ?? 0)
    byModel.set(row.model, entry)
  }

  const bySession = new Map<
    string,
    {
      session_id: string
      title: string
      calls: number
      total_tokens: number
      cost_usd: number
      last_used_at: string | null
    }
  >()
  for (const row of rows) {
    const sessionId = String(row.sessionId ?? '')
    if (!sessionId) continue
    const entry = bySession.get(sessionId) ?? {
      session_id: sessionId,
      title: String(
        (sessions.get(sessionId) as { title?: string } | undefined)?.title ?? '未命名会话',
      ),
      calls: 0,
      total_tokens: 0,
      cost_usd: 0,
      last_used_at: null,
    }
    entry.calls += 1
    entry.total_tokens += Number(row.totalTokens ?? 0)
    entry.cost_usd += Number(row.costUsd ?? 0)
    entry.last_used_at = String(row.createdAt ?? '') || null
    bySession.set(sessionId, entry)
  }

  const dayUsage = new Map<
    string,
    {
      date: string
      calls: number
      total_tokens: number
      estimated_calls: number
      cost_usd: number
      runs: number
      failed_runs: number
    }
  >()
  const dayBucket = (date: string) => {
    const bucket = dayUsage.get(date) ?? {
      date,
      calls: 0,
      total_tokens: 0,
      estimated_calls: 0,
      cost_usd: 0,
      runs: 0,
      failed_runs: 0,
    }
    dayUsage.set(date, bucket)
    return bucket
  }
  for (const row of rows) {
    const bucket = dayBucket(String(row.createdAt ?? '').slice(0, 10))
    bucket.calls += 1
    bucket.total_tokens += Number(row.totalTokens ?? 0)
    if (row.usageSource === 'estimated') bucket.estimated_calls += 1
    bucket.cost_usd += Number(row.costUsd ?? 0)
  }
  for (const run of runRows) {
    const bucket = dayBucket(String(run.createdAt ?? '').slice(0, 10))
    bucket.runs += 1
    if (run.status === 'failed') bucket.failed_runs += 1
  }

  return {
    days,
    totals,
    run_stats: runStats,
    top_errors: [...errors.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 5)
      .map(([error, count]) => ({ error, count })),
    by_model: [...byModel.values()]
      .map((entry) => ({
        model: entry.model,
        calls: entry.calls,
        total_tokens: entry.total_tokens,
        avg_latency_ms: Math.round((entry.latency / Math.max(1, entry.calls)) * 10) / 10,
        cost_usd: Number(entry.cost_usd.toFixed(6)),
      }))
      .sort(
        (left, right) => right.cost_usd - left.cost_usd || right.total_tokens - left.total_tokens,
      )
      .slice(0, 6),
    by_session: [...bySession.values()]
      .sort(
        (left, right) => right.cost_usd - left.cost_usd || right.total_tokens - left.total_tokens,
      )
      .slice(0, 6),
    by_day: [...dayUsage.values()].sort((left, right) => left.date.localeCompare(right.date)),
  }
}

/** 用量告警：最近失败运行与超时未处理审批（与 Python usage_alerts 对齐）。 */
export function usageAlerts(db: OpsDatabase) {
  const failed = (db.select().from(runs).all() as Array<Record<string, unknown>>)
    .filter((run) => run.status === 'failed')
    .sort((left, right) =>
      String(right.finishedAt ?? '').localeCompare(String(left.finishedAt ?? '')),
    )
    .slice(0, 10)
  const pending = (db.select().from(approvals).all() as Array<Record<string, unknown>>).filter(
    (row) => row.status === 'pending',
  )
  const now = Date.now()
  const stale = pending.filter((row) => {
    const created = Date.parse(String(row.createdAt ?? '').replace(' ', 'T') + 'Z')
    return Number.isFinite(created) && now - created > 30 * 60_000
  })
  return {
    failed_runs: failed.map((run) => ({
      id: String(run.id ?? ''),
      session_id: String(run.sessionId ?? ''),
      question: String(run.question ?? ''),
      error: (run.error as string | null) ?? null,
      finished_at: (run.finishedAt as string | null) ?? null,
    })),
    stale_approvals: stale.map((row) => ({
      id: String(row.id ?? ''),
      run_id: String(row.runId ?? ''),
      summary: String(row.summary ?? row.reason ?? ''),
      created_at: row.createdAt ?? null,
    })),
  }
}
