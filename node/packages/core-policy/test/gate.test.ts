import { describe, expect, it } from 'vitest'

import {
  approvalRiskFields,
  combineRiskLevel,
  evaluateToolCall,
  normalizeRiskLevel,
  policyRiskLevel,
  requiresApprovalFor,
  stricterMode,
  type GateHooks,
  type PolicyVerdict,
  type ToolLike,
} from '../src'

const baseTool = (overrides: Partial<ToolLike> = {}): ToolLike => ({
  name: 'check_disk_usage',
  source: 'builtin',
  read_only: true,
  ...overrides,
})

const policy = (
  effect: string,
  code: string,
  reason = code,
  metadata: Record<string, unknown> = {},
): PolicyVerdict => ({ effect, code, reason, metadata })

describe('gate ordering', () => {
  it('always allows meta tools, even unattended', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'search_tools' }),
      {},
      {
        permissionMode: 'full',
        unattended: true,
      },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('meta_tool')
  })

  it('fail-closes unsafe tools in unattended mode', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'custom_write', read_only: false, requires_approval: true }),
      {},
      { permissionMode: 'auto', unattended: true },
    )
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('unattended_unsafe_tool')
  })

  it('allows read-only tools in unattended mode', () => {
    const decision = evaluateToolCall(
      baseTool(),
      {},
      {
        permissionMode: 'auto',
        unattended: true,
      },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('auto_allowed')
  })

  it('converts an ask into an unattended denial and keeps the original decision', () => {
    const decision = evaluateToolCall(
      baseTool({ always_ask: true, always_ask_code: 'file_write' }),
      {},
      { permissionMode: 'auto', unattended: true },
    )
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('unattended_approval')
    expect(decision.metadata.original_effect).toBe('ask')
    expect(decision.metadata.original_code).toBe('file_write')
  })

  it('allows client tools without an approval record', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'client__echo', executor: 'client' }),
      {},
      { permissionMode: 'auto' },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('client_tool')
  })

  it('checks resource binding before the required mode', () => {
    const decision = evaluateToolCall(
      baseTool({
        required_mode: 'full',
        required_mode_code: 'needs_full',
        required_mode_reason: 'needs full',
      }),
      {},
      {
        permissionMode: 'auto',
        hooks: { validateBinding: () => ['host_not_allowed', '主机不在授权列表'] },
      },
    )
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('host_not_allowed')
  })

  it('enforces the required mode', () => {
    const decision = evaluateToolCall(
      baseTool({
        required_mode: 'full',
        required_mode_code: 'needs_full',
        required_mode_reason: '需要完全访问',
      }),
      {},
      { permissionMode: 'auto' },
    )
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('needs_full')
    expect(decision.reason).toBe('需要完全访问')
  })

  it('asks on boundary checks and fail-closes when unattended', () => {
    const tool = baseTool({
      name: 'workspace_write',
      boundary_check: () => ['path_outside_workspace', '路径越界'],
    })
    const decision = evaluateToolCall(tool, {}, { permissionMode: 'auto' })
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('path_outside_workspace')

    const unattended = evaluateToolCall(tool, {}, { permissionMode: 'auto', unattended: true })
    expect(unattended.effect).toBe('deny')
    expect(unattended.code).toBe('unattended_approval')
  })
})

describe('policy verdicts and leases', () => {
  it('never overrides a policy denial with a lease', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'run_shell', read_only: false }),
      {},
      {
        permissionMode: 'full',
        leaseId: 'lease-1',
        hooks: {
          decidePolicy: () => policy('deny', 'catastrophic_command', '灾难命令'),
        },
      },
    )
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('catastrophic_command')
  })

  it('turns an unresolved ask into an allow when readonly proof passes', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'run_command' }),
      {},
      {
        permissionMode: 'auto',
        hooks: {
          decidePolicy: () =>
            policy('ask', 'policy_unresolved', '无法静态确认', {
              policy: { code: 'policy_unresolved' },
            }),
          readonlyProof: () => true,
        },
      },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('readonly_proof')
  })

  it('turns an unresolved ask into an allow when a lease matches', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'run_command' }),
      {},
      {
        permissionMode: 'auto',
        leaseId: 'lease-1',
        hooks: {
          decidePolicy: () =>
            policy('ask', 'policy_unresolved', '无法静态确认', {
              policy: { code: 'policy_unresolved' },
            }),
        },
      },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('lease_active')
    expect(decision.metadata.lease_id).toBe('lease-1')
  })

  it('keeps asking when the policy has uncertain rules', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'run_command' }),
      {},
      {
        permissionMode: 'auto',
        leaseId: 'lease-1',
        hooks: {
          decidePolicy: () =>
            policy('ask', 'policy_unresolved', '无法静态确认', {
              policy: { code: 'policy_unresolved', uncertain_rule_ids: ['r1'] },
            }),
          readonlyProof: () => true,
        },
      },
    )
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('policy_unresolved')
  })

  it('keeps non-unresolved asks even with proof or lease', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'restart_service' }),
      {},
      {
        permissionMode: 'auto',
        leaseId: 'lease-1',
        hooks: {
          decidePolicy: () => policy('ask', 'sensitive_service', 'Redis 变更需确认'),
          readonlyProof: () => true,
        },
      },
    )
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('sensitive_service')
  })
})

describe('taint escalation', () => {
  it('re-asks capability-expanding calls after untrusted content', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'restart_service', read_only: false }),
      {},
      { permissionMode: 'full', tainted: true },
    )
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('tainted_context_escalation')
  })

  it('does not re-ask read-only calls', () => {
    const decision = evaluateToolCall(
      baseTool(),
      {},
      {
        permissionMode: 'full',
        tainted: true,
      },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('full_access')
  })

  it('does not re-ask command-level read-only shell calls', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'run_shell', read_only: false }),
      { command: 'df -h /' },
      {
        permissionMode: 'full',
        tainted: true,
        hooks: { readonlyShellCall: () => true },
      },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('full_access')
  })
})

describe('always_ask and policy-driven tools', () => {
  it('lets a lease cover always_ask tools', () => {
    const decision = evaluateToolCall(
      baseTool({ always_ask: true, always_ask_code: 'file_write', always_ask_reason: '写文件' }),
      {},
      { permissionMode: 'auto', leaseId: 'lease-1' },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('lease_active')
  })

  it('asks for always_ask tools without a lease', () => {
    const decision = evaluateToolCall(
      baseTool({ always_ask: true, always_ask_code: 'file_write', always_ask_reason: '写文件' }),
      {},
      { permissionMode: 'auto' },
    )
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('file_write')
  })

  it('allows read-only policy-driven tools in auto mode', () => {
    const decision = evaluateToolCall(
      baseTool({ policy_driven: true }),
      {},
      { permissionMode: 'auto', hooks: { decidePolicy: () => policy('allow', 'ok') } },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('ok')
  })

  it('honours always_ask mode for policy-driven tools', () => {
    const decision = evaluateToolCall(
      baseTool({ policy_driven: true }),
      {},
      { permissionMode: 'always_ask' },
    )
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('always_ask')
  })
})

describe('full access and untrusted sources', () => {
  it('still asks for untrusted writes under full access', () => {
    const decision = evaluateToolCall(
      baseTool({
        name: 'custom_write',
        source: 'custom_http',
        read_only: false,
        destructive: true,
      }),
      {},
      { permissionMode: 'full' },
    )
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('untrusted_full_access')
  })

  it('allows untrusted read-only tools under full access', () => {
    const decision = evaluateToolCall(
      baseTool({ name: 'custom_read', source: 'custom_http' }),
      {},
      { permissionMode: 'full' },
    )
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('full_access')
  })

  it('requires approval for requires_approval tools in auto mode', () => {
    const tool = baseTool({ requires_approval: true })
    expect(requiresApprovalFor(tool, 'auto', {})).toBe(true)
    expect(requiresApprovalFor(tool, 'auto', {}, { leaseId: 'lease-1' })).toBe(false)
  })

  it('asks conservatively for unknown modes', () => {
    const decision = evaluateToolCall(baseTool(), {}, { permissionMode: 'weird' })
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('unknown_mode')
  })
})

describe('risk and mode helpers', () => {
  it('maps policy effects to risk levels', () => {
    expect(policyRiskLevel({ effect: 'deny' })).toBe('critical')
    expect(policyRiskLevel({ effect: 'allow', dangerous: true })).toBe('high')
    expect(policyRiskLevel({ effect: 'allow' })).toBe('none')
    expect(policyRiskLevel({ effect: 'ask', code: 'policy_unresolved' })).toBe('high')
    expect(policyRiskLevel({ effect: 'ask' })).toBe('medium')
  })

  it('only lets AI raise the risk level', () => {
    expect(combineRiskLevel('medium', { status: 'ok', risk: 'high' })).toEqual([
      'high',
      'policy+ai',
    ])
    expect(combineRiskLevel('high', { status: 'ok', risk: 'low' })).toEqual(['high', 'policy'])
    expect(normalizeRiskLevel('very_dangerous')).toBe('critical')
    expect(approvalRiskFields({ effect: 'ask', code: 'tool_policy_ask' })).toMatchObject({
      risk_level: 'high',
      risk_source: 'policy',
    })
  })

  it('only makes modes stricter', () => {
    expect(stricterMode('auto', 'full')).toBe('auto')
    expect(stricterMode('auto', 'always_ask')).toBe('always_ask')
  })
})
