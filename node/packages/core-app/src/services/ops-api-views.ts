import { findingInstances } from '@ops-agent/core-db'

import checkCategories from '../../../../../contracts/check-categories.json'

import type { CheckCoverageResult } from './ops-projects'

type FindingRow = typeof findingInstances.$inferSelect

/** 巡检相关接口的对外视图：前端统一读下划线字段。 */

const CATEGORY_TITLES = checkCategories as Record<string, string>

export function findingView(row: FindingRow) {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    server_id: row.serverId,
    rule_id: row.ruleId,
    fingerprint: row.fingerprint,
    title: row.title,
    category: row.category,
    category_title: CATEGORY_TITLES[row.category] ?? row.category,
    severity: row.severity,
    status: row.status,
    first_seen_at: row.firstSeenAt,
    last_seen_at: row.lastSeenAt,
    last_checked_at: row.lastCheckedAt,
    resolved_at: row.resolvedAt,
    details: row.details ?? {},
    check_result_id: row.checkResultId,
  }
}

export type FindingView = ReturnType<typeof findingView>

export function checkCoverageView(
  result: CheckCoverageResult,
  findings: Array<{ status: string }> = [],
) {
  const counts = { open: 0, acknowledged: 0, investigating: 0 }
  for (const row of findings) {
    if (row.status in counts) counts[row.status as keyof typeof counts] += 1
  }
  return {
    workspace_id: result.workspaceId,
    servers: [],
    rules: result.rules.map((rule) => ({
      rule_id: rule.ruleId,
      rule_name: rule.ruleName,
      category: rule.category,
      category_title: CATEGORY_TITLES[rule.category] ?? rule.category,
      severity: rule.severity,
      servers_checked: rule.serversChecked,
      pass: rule.pass,
      fail: rule.fail,
      error: rule.error,
      skipped: rule.skipped,
    })),
    last_checked_at: result.lastCheckedAt,
    summary: {
      servers: result.summary.servers,
      rules: result.summary.rules,
      enabled_rules: result.summary.rules,
      results: result.summary.results,
      findings: {
        ...counts,
        active: counts.open + counts.acknowledged + counts.investigating,
        total: result.summary.findings,
      },
    },
  }
}

export function metricSampleView(row: {
  metric: string
  dimensions: unknown
  value: number
  unit: string | null
  observedAt: string
}) {
  return {
    metric: row.metric,
    dimensions: (row.dimensions ?? {}) as Record<string, unknown>,
    value: row.value,
    unit: row.unit,
    observed_at: row.observedAt,
  }
}
