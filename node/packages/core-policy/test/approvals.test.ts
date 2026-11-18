import { describe, expect, it } from 'vitest'

import { LEASE_DEFAULT_MINUTES, LEASE_MAX_MINUTES } from '../src/leases'
import {
  APPROVAL_TTL_MINUTES,
  approvalDrift,
  approvalFingerprint,
  approvalStillValid,
  commandFingerprint,
  decideApprovalResult,
  expiryDecision,
  isApprovalExpired,
  leaseFromApproval,
  normalizeApprovalArguments,
  type ApprovalLike,
} from '../src/approvals'

const FUTURE = '2099-01-01T00:00:00Z'
const PAST = '2020-01-01T00:00:00Z'

const baseScope = (): Record<string, unknown> => ({
  tool: 'run_shell',
  source: 'builtin',
  host: 'web-1',
  resource: 'command-digest',
  kind: 'exact_command',
  label: 'web-1 · 本次运行内重复执行同一命令',
  digest: 'cfg-digest-1',
})

const baseApproval = (overrides: Partial<ApprovalLike> = {}): ApprovalLike => ({
  id: 'ap-1',
  run_id: 'run-1',
  session_id: 'sess-1',
  call_id: 'call-1',
  tool_name: 'run_shell',
  arguments: { command: 'df -h', host: 'web-1' },
  status: 'pending',
  policy_revision: 4,
  policy_parser_version: '1.0.0',
  expires_at: FUTURE,
  lease_scope: baseScope(),
  ...overrides,
})

/** 复查时的「当前」快照：只带绑定字段，不带状态与租约。 */
const currentOf = (approval: ApprovalLike): ApprovalLike => ({
  tool_name: approval.tool_name,
  host: 'web-1',
  arguments: approval.arguments,
  policy_revision: approval.policy_revision,
  policy_parser_version: approval.policy_parser_version,
  file_hash: approval.file_hash,
  command_fingerprint: approval.command_fingerprint,
  target_address: approval.target_address,
})

describe('approvalFingerprint', () => {
  it('对相同输入保持稳定且输出 64 位十六进制摘要', () => {
    const input = {
      tool: 'run_shell',
      host: 'web-1',
      arguments: { command: 'df -h', host: 'web-1' },
      policy_revision: 4,
      policy_parser_version: '1.0.0',
    }
    const first = approvalFingerprint(input)
    const second = approvalFingerprint({ ...input })

    expect(first).toBe(second)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(commandFingerprint(input.arguments)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('参数键顺序不影响指纹', () => {
    const left = approvalFingerprint({
      tool: 'run_shell',
      arguments: { command: 'df -h', host: 'web-1', extra: { b: 2, a: 1 } },
    })
    const right = approvalFingerprint({
      tool: 'run_shell',
      arguments: { extra: { a: 1, b: 2 }, host: 'web-1', command: 'df -h' },
    })

    expect(left).toBe(right)
    expect(normalizeApprovalArguments({ b: 2, a: 1 })).toBe('{"a":1,"b":2}')
  })

  it('规范化会去字符串首尾空白、丢弃 undefined 并递归排序', () => {
    const canonical = approvalFingerprint({
      tool: 'run_command',
      arguments: { command: 'df -h', nested: { a: [2, { c: 3, d: 4 }], b: 1 } },
    })
    const messy = approvalFingerprint({
      tool: ' run_command ',
      arguments: {
        nested: { b: 1, a: [2, { d: 4, c: 3 }] },
        command: '  df -h  ',
        empty: undefined,
      },
    })

    expect(messy).toBe(canonical)
    expect(approvalFingerprint({ tool: 'run_command', arguments: { command: 'df -i' } })).not.toBe(
      canonical,
    )
  })

  it('工具、主机、策略修订号或解析器版本任一变化都会改变指纹', () => {
    const base = {
      tool: 'run_shell',
      host: 'web-1',
      arguments: { command: 'df -h' },
      policy_revision: 4,
      policy_parser_version: '1.0.0',
    }
    const digest = approvalFingerprint(base)

    expect(approvalFingerprint({ ...base, tool: 'workspace_shell' })).not.toBe(digest)
    expect(approvalFingerprint({ ...base, host: 'web-2' })).not.toBe(digest)
    expect(approvalFingerprint({ ...base, policy_revision: 5 })).not.toBe(digest)
    expect(approvalFingerprint({ ...base, policy_parser_version: '2.0.0' })).not.toBe(digest)
    expect(approvalFingerprint({ ...base, file_hash: 'sha-1' })).not.toBe(digest)
  })

  it('命令指纹按 command/cmd/script 优先级取首个非空串', () => {
    const command = commandFingerprint({ command: 'df -h', cmd: 'ignored' })
    expect(command).not.toBeNull()
    expect(commandFingerprint({ command: '  df -h  ' })).toBe(command)
    expect(commandFingerprint({ cmd: 'df -h' })).toBe(command)
    expect(commandFingerprint({ script: 'df -h' })).toBe(command)
    expect(commandFingerprint({ host: 'web-1' })).toBeNull()
    expect(commandFingerprint(null)).toBeNull()
  })
})

describe('approvalStillValid', () => {
  it('绑定字段未变化时仍然有效', () => {
    const record = baseApproval()
    expect(approvalDrift(record, currentOf(record))).toEqual([])
    expect(approvalStillValid(record, currentOf(record))).toBe(true)
  })

  it('工具变化即失效', () => {
    const record = baseApproval()
    const current = { ...currentOf(record), tool_name: 'workspace_shell' }
    expect(approvalStillValid(record, current)).toBe(false)
    expect(approvalDrift(record, current)).toContain('tool')
  })

  it('主机变化即失效', () => {
    const record = baseApproval()
    const current = { ...currentOf(record), host: 'web-2' }
    expect(approvalStillValid(record, current)).toBe(false)
    expect(approvalDrift(record, current)).toContain('host')
  })

  it('参数变化即失效', () => {
    const record = baseApproval()
    const current = {
      ...currentOf(record),
      arguments: { command: 'df -i', host: 'web-1' },
    }
    expect(approvalStillValid(record, current)).toBe(false)
    expect(approvalDrift(record, current)).toContain('arguments')
  })

  it('策略修订号变化即失效', () => {
    const record = baseApproval()
    const current = { ...currentOf(record), policy_revision: 5 }
    expect(approvalStillValid(record, current)).toBe(false)
    expect(approvalDrift(record, current)).toContain('policy_revision')
  })

  it('解析器版本、文件哈希、存储的命令指纹变化即失效', () => {
    const record = baseApproval({ command_fingerprint: 'stored-fingerprint' })
    const drifted = { ...currentOf(record), command_fingerprint: 'new-fingerprint' }
    expect(approvalDrift(record, drifted)).toContain('command_fingerprint')

    const parserChanged = { ...currentOf(record), policy_parser_version: '2.0.0' }
    expect(approvalDrift(record, parserChanged)).toContain('parser_version')

    const fileChanged = { ...currentOf(record), file_hash: 'sha-other' }
    expect(approvalDrift(record, fileChanged)).toContain('file_hash')
    expect(approvalStillValid(record, fileChanged)).toBe(false)
  })

  it('记录缺失或缺少参数时按失效处理', () => {
    expect(approvalStillValid(null, baseApproval())).toBe(false)
    expect(approvalStillValid(baseApproval(), null)).toBe(false)
    expect(approvalDrift(null, null)).toEqual(['missing'])

    const record = baseApproval({ arguments: null })
    expect(approvalDrift(record, currentOf(baseApproval()))).toContain('arguments')
  })
})

describe('isApprovalExpired / expiryDecision', () => {
  it('按 expires_at <= now 判定过期，边界视为已过期', () => {
    expect(isApprovalExpired(baseApproval({ expires_at: PAST }))).toBe(true)
    expect(isApprovalExpired(baseApproval({ expires_at: FUTURE }))).toBe(false)
    expect(
      isApprovalExpired(
        baseApproval({ expires_at: '2026-01-01T00:00:00Z' }),
        '2026-01-01T00:00:00Z',
      ),
    ).toBe(true)
    expect(
      isApprovalExpired(
        baseApproval({ expires_at: '2026-01-01T00:00:00Z' }),
        '2025-12-31T23:59:59Z',
      ),
    ).toBe(false)
    expect(isApprovalExpired(null)).toBe(true)
    expect(isApprovalExpired(baseApproval({ expires_at: null }))).toBe(true)
  })

  it('过期即不可恢复执行，等待审批的运行收尾为 failed', () => {
    const decision = expiryDecision(baseApproval({ expires_at: PAST }), {
      run_status: 'waiting_approval',
    })
    expect(decision.expired).toBe(true)
    expect(decision.resumable).toBe(false)
    expect(decision.code).toBe('approval_expired')
    expect(decision.approval_status).toBe('expired')
    expect(decision.run_status).toBe('failed')
    expect(decision.reason).toBe('审批已过期，需要重新发起')
  })

  it('未过期时可恢复，且不触碰运行状态', () => {
    const decision = expiryDecision(baseApproval(), { run_status: 'waiting_approval' })
    expect(decision.expired).toBe(false)
    expect(decision.resumable).toBe(true)
    expect(decision.code).toBe('')
    expect(decision.approval_status).toBeNull()
    expect(decision.run_status).toBeNull()
  })
})

describe('decideApprovalResult', () => {
  it('批准返回 ok/proceed 与 approval_approved', () => {
    const result = decideApprovalResult({ approval: baseApproval(), decision: 'approved' })
    expect(result.outcome).toBe('ok')
    expect(result.effect).toBe('proceed')
    expect(result.code).toBe('approval_approved')
    expect(result.http_status).toBe(200)
    expect(result.status).toBe('approved')
    expect(result.approved).toBe(true)
    expect(result.lease_minutes).toBe(0)
  })

  it('拒绝返回 ok/blocked 与 approval_rejected', () => {
    const result = decideApprovalResult({ approval: baseApproval(), decision: 'rejected' })
    expect(result.outcome).toBe('ok')
    expect(result.effect).toBe('blocked')
    expect(result.code).toBe('approval_rejected')
    expect(result.status).toBe('rejected')
    expect(result.approved).toBe(false)
  })

  it('重复相同决策是幂等的，重复相反决策是冲突', () => {
    const approved = decideApprovalResult({
      approval: baseApproval({ status: 'approved' }),
      decision: 'approved',
    })
    expect(approved.outcome).toBe('already_same')
    expect(approved.code).toBe('approval_already_same')
    expect(approved.effect).toBe('proceed')
    expect(approved.http_status).toBe(200)

    const conflict = decideApprovalResult({
      approval: baseApproval({ status: 'approved' }),
      decision: 'rejected',
    })
    expect(conflict.outcome).toBe('conflict')
    expect(conflict.effect).toBe('conflict')
    expect(conflict.code).toBe('approval_conflict')
    expect(conflict.http_status).toBe(409)
    expect(conflict.status).toBe('approved')
    expect(conflict.approved).toBe(false)
  })

  it('并发占用的执行态或已过期态不能再决策', () => {
    const executing = decideApprovalResult({
      approval: baseApproval({ status: 'executing' }),
      decision: 'approved',
    })
    expect(executing.outcome).toBe('conflict')
    expect(executing.reason).toContain('executing')

    const expiredStatus = decideApprovalResult({
      approval: baseApproval({ status: 'expired' }),
      decision: 'rejected',
    })
    expect(expiredStatus.outcome).toBe('expired')
    expect(expiredStatus.effect).toBe('expired')
    expect(expiredStatus.code).toBe('approval_expired')
    expect(expiredStatus.http_status).toBe(409)
    expect(expiredStatus.status).toBe('expired')

    const pendingButStale = decideApprovalResult({
      approval: baseApproval({ expires_at: PAST }),
      decision: 'approved',
    })
    expect(pendingButStale.outcome).toBe('expired')
    expect(pendingButStale.approved).toBe(false)
  })

  it('未找到返回 404，缺少租约范围时拒绝批量授权', () => {
    const missing = decideApprovalResult({ approval: null, decision: 'approved' })
    expect(missing.outcome).toBe('not_found')
    expect(missing.effect).toBe('missing')
    expect(missing.code).toBe('approval_not_found')
    expect(missing.http_status).toBe(404)

    const noScope = decideApprovalResult({
      approval: baseApproval({ lease_scope: null }),
      decision: 'approved',
      lease_minutes: 30,
    })
    expect(noScope.outcome).toBe('lease_not_supported')
    expect(noScope.effect).toBe('blocked')
    expect(noScope.code).toBe('approval_lease_not_supported')
    expect(noScope.http_status).toBe(400)

    const once = decideApprovalResult({
      approval: baseApproval({ lease_scope: null }),
      decision: 'approved',
      lease_minutes: 0,
    })
    expect(once.outcome).toBe('ok')
    expect(once.effect).toBe('proceed')
  })

  it('拒绝非法决策与越界的租约分钟数', () => {
    expect(() => decideApprovalResult({ approval: baseApproval(), decision: 'maybe' })).toThrow(
      TypeError,
    )
    expect(() =>
      decideApprovalResult({ approval: baseApproval(), decision: 'approved', lease_minutes: -1 }),
    ).toThrow(RangeError)
    expect(() =>
      decideApprovalResult({
        approval: baseApproval(),
        decision: 'approved',
        lease_minutes: LEASE_MAX_MINUTES + 1,
      }),
    ).toThrow(RangeError)
  })
})

describe('leaseFromApproval', () => {
  it('批准后生成与 leases.py 对齐的租约草稿', () => {
    const lease = leaseFromApproval({
      approval: baseApproval(),
      decision: 'approved',
      decided_by: 'tester',
      minutes: 15,
      now: '2026-01-01T00:00:00Z',
    })

    expect(lease).not.toBeNull()
    expect(lease?.approval_id).toBe('ap-1')
    expect(lease?.run_id).toBe('run-1')
    expect(lease?.session_id).toBe('sess-1')
    expect(lease?.tool_name).toBe('run_shell')
    expect(lease?.source).toBe('builtin')
    expect(lease?.host).toBe('web-1')
    expect(lease?.resource).toBe('command-digest')
    expect(lease?.scope).toEqual({
      tool: 'run_shell',
      source: 'builtin',
      host: 'web-1',
      resource: 'command-digest',
      kind: 'exact_command',
      label: 'web-1 · 本次运行内重复执行同一命令',
      digest: 'cfg-digest-1',
    })
    expect(lease?.created_by).toBe('tester')
    expect(lease?.minutes).toBe(15)
    expect(lease?.created_at).toBe('2026-01-01T00:00:00.000Z')
    expect(lease?.expires_at).toBe('2026-01-01T00:15:00.000Z')
    expect(lease?.use_count).toBe(0)
  })

  it('缺省预算为 30 分钟且标签截断到 200 字', () => {
    const scope = { ...baseScope(), label: 'x'.repeat(300) }
    const lease = leaseFromApproval({
      approval: baseApproval({ lease_scope: scope }),
      decision: 'approved',
      decided_by: 'tester',
      now: '2026-01-01T00:00:00Z',
    })

    expect(LEASE_DEFAULT_MINUTES).toBe(30)
    expect(LEASE_MAX_MINUTES).toBe(60)
    expect(APPROVAL_TTL_MINUTES).toBe(30)
    expect(lease?.minutes).toBe(30)
    expect(lease?.expires_at).toBe('2026-01-01T00:30:00.000Z')
    expect(lease?.label).toHaveLength(200)
  })

  it('拒绝、零分钟、无租约范围时不创建租约', () => {
    expect(
      leaseFromApproval({ approval: baseApproval(), decision: 'rejected', decided_by: 'tester' }),
    ).toBeNull()
    expect(
      leaseFromApproval({
        approval: baseApproval(),
        decision: 'approved',
        decided_by: 'tester',
        minutes: 0,
      }),
    ).toBeNull()
    expect(
      leaseFromApproval({
        approval: baseApproval({ lease_scope: null }),
        decision: 'approved',
        decided_by: 'tester',
      }),
    ).toBeNull()
    expect(
      leaseFromApproval({ approval: null, decision: 'approved', decided_by: 'tester' }),
    ).toBeNull()
  })

  it('越界分钟数抛出 RangeError', () => {
    expect(() =>
      leaseFromApproval({
        approval: baseApproval(),
        decision: 'approved',
        decided_by: 'tester',
        minutes: LEASE_MAX_MINUTES + 1,
      }),
    ).toThrow(RangeError)
    expect(() =>
      leaseFromApproval({
        approval: baseApproval(),
        decision: 'approved',
        decided_by: 'tester',
        minutes: -5,
      }),
    ).toThrow(RangeError)
  })
})
