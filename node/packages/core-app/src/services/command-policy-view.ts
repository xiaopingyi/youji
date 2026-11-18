import { PARSER_VERSION, type CommandPolicyResult } from '@ops-agent/core-safety'

/** 对齐 Python PolicyDecision.as_event()：REST 与 RPC 的命令策略测试共用。 */
export function commandPolicyEventView(
  result: CommandPolicyResult,
  options: {
    tool: string
    host: string | null
    enforcement: string
    revision: number
    parserVersion?: string
  },
): Record<string, unknown> {
  const matched = result.matchedRules.filter((item) => item.status !== 'none')
  return {
    tool: options.tool,
    host: options.host,
    target_address: options.host,
    decision: result.effect,
    code: result.code,
    reason: result.reason,
    rule_ids: matched.map((item) => String(item.rule.id)),
    matched_rules: matched.map((item) => ({
      rule_id: String(item.rule.id),
      rule_name: String(item.rule.name ?? ''),
      rule_version: Number(item.rule.version ?? 0),
      effect: String(item.rule.effect ?? ''),
      reason: String(item.rule.reason ?? ''),
      confidence: item.status,
      source: 'user',
    })),
    parser_status: result.parserStatus,
    parser_version: options.parserVersion ?? PARSER_VERSION,
    fingerprint: result.fingerprint,
    policy_revision: options.revision,
    enforcement: options.enforcement,
    lease_eligible: result.leaseEligible,
    command_preview: String((result.metadata as Record<string, unknown>).command_preview ?? ''),
    ...result.metadata,
  }
}
