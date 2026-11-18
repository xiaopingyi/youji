import { eq } from 'drizzle-orm'

import { runEvents, type OpsDatabase } from '@ops-agent/core-db'

/**
 * 命令策略观察数据（与 Python command_policy_observability 对齐）：
 * 只读 run_events.policy_decision，给出 allow/ask/deny、规则与命令 Top 榜。
 */
export function commandPolicyObservability(db: OpsDatabase, days: number) {
  const bounded = Math.max(1, Math.min(90, Math.trunc(days) || 7))
  const since = new Date(Date.now() - bounded * 86_400_000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  const rows = db
    .select()
    .from(runEvents)
    .where(eq(runEvents.kind, 'policy_decision'))
    .all()
    .filter((row) => String(row.createdAt ?? '') >= since)
    .slice(0, 5000)

  const totals = {
    decisions: 0,
    allow: 0,
    ask: 0,
    deny: 0,
    observed_hits: 0,
    observed_ask: 0,
    observed_deny: 0,
  }
  const byCode = new Map<string, number>()
  const byTool = new Map<string, number>()
  const byHost = new Map<string, number>()
  const byDay = new Map<
    string,
    { decisions: number; allow: number; ask: number; deny: number; observed: number }
  >()
  const topRules = new Map<
    string,
    { rule_id: string; rule_name: string; effect: string; count: number }
  >()
  const topCommands = new Map<string, number>()
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1)

  for (const row of rows) {
    const payload = (row.payload ?? {}) as Record<string, unknown>
    const decision = String(payload.decision ?? 'unknown')
    const code = String(payload.code ?? '')
    totals.decisions += 1
    if (decision === 'allow' || decision === 'ask' || decision === 'deny') totals[decision] += 1
    bump(byCode, code)
    bump(byTool, String(payload.tool ?? ''))
    bump(byHost, String(payload.host ?? ''))
    const observed = code === 'observe_user_rule' || 'observed_effect' in payload
    if (observed) {
      totals.observed_hits += 1
      const effect = String(payload.observed_effect ?? decision)
      if (effect === 'ask') totals.observed_ask += 1
      if (effect === 'deny') totals.observed_deny += 1
    }
    const day = String(row.createdAt ?? '').slice(0, 10)
    if (day) {
      const bucket = byDay.get(day) ?? { decisions: 0, allow: 0, ask: 0, deny: 0, observed: 0 }
      bucket.decisions += 1
      if (decision === 'allow' || decision === 'ask' || decision === 'deny') bucket[decision] += 1
      if (observed) bucket.observed += 1
      byDay.set(day, bucket)
    }
    for (const item of (payload.matched_rules as Array<Record<string, unknown>> | undefined) ??
      []) {
      const ruleId = String(item.rule_id ?? '')
      const ruleName = String(item.rule_name ?? '')
      const effect = String(item.effect ?? '')
      const key = `${ruleId}|${ruleName}|${effect}`
      const entry = topRules.get(key) ?? { rule_id: ruleId, rule_name: ruleName, effect, count: 0 }
      entry.count += 1
      topRules.set(key, entry)
    }
    const preview = String(payload.command_preview ?? '').trim()
    if (preview) bump(topCommands, preview.slice(0, 160))
  }

  const top = <T>(map: Map<string, number>, build: (key: string, count: number) => T, limit = 12) =>
    [...map.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, limit)
      .map(([key, count]) => build(key, count))

  return {
    days: bounded,
    truncated: rows.length >= 5000,
    ...totals,
    by_code: top(byCode, (code, count) => ({ code, count })),
    by_tool: top(
      byTool,
      (tool, count) => ({ tool: tool || '未知', count }),
      Number.MAX_SAFE_INTEGER,
    ),
    by_host: top(byHost, (host, count) => ({ host: host || '未知', count }), 8),
    by_day: [...byDay.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([date, values]) => ({ date, ...values })),
    top_rules: [...topRules.values()].sort((a, b) => b.count - a.count).slice(0, 8),
    top_commands: top(topCommands, (command, count) => ({ command, count }), 8),
  }
}
