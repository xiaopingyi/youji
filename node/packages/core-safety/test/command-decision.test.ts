import { describe, expect, it } from 'vitest'

import { decideCommandPolicy } from '../src/command-decision'
import {
  compileCommandRegex,
  validatePolicyMatcher,
  type PolicyRule,
  type PolicySnapshot,
} from '../src/policy'

const rule = (overrides: Partial<PolicyRule> = {}): PolicyRule => ({
  id: 'r1',
  name: '规则一',
  effect: 'deny',
  reason: '不允许',
  matcher: { executables: ['cat'] },
  tools: ['run_command', 'run_shell'],
  ...overrides,
})

const snapshot = (
  rules: PolicyRule[],
  overrides: Partial<PolicySnapshot> = {},
): PolicySnapshot => ({
  rules,
  revision: 1,
  enforcement: 'enforce',
  strict: false,
  enabled: true,
  ...overrides,
})

const decide = (
  command: string,
  options: {
    tool?: string
    rules?: PolicyRule[]
    host?: string | null
    snapshotOverrides?: Partial<PolicySnapshot>
  } = {},
) =>
  decideCommandPolicy({
    command,
    tool: options.tool ?? 'run_command',
    host: options.host ?? 'web-1',
    snapshot: snapshot(options.rules ?? [], options.snapshotOverrides),
  })

describe('command_regex matcher', () => {
  it('matches the raw command and stays anchored to safe patterns', () => {
    const regexRule = rule({
      id: 'regex-1',
      name: 'curl -k',
      matcher: { command_regex: ['(^|\\s)curl\\b.*\\s-k(\\s|$)'] },
    })
    const hit = decide('curl -k https://example.com', { rules: [regexRule], tool: 'run_shell' })
    expect(hit.effect).toBe('deny')
    expect(hit.matchedRules[0]?.rule.id).toBe('regex-1')

    const miss = decide('curl https://example.com', { rules: [regexRule], tool: 'run_shell' })
    expect(miss.effect).toBe('allow')
  })

  it('rejects unsafe or overlong regular expressions', () => {
    expect(compileCommandRegex('(a+)+$')).toBeNull()
    expect(compileCommandRegex('a'.repeat(201))).toBeNull()
    expect(compileCommandRegex('(^|\\s)rm\\s+-rf')).not.toBeNull()
    expect(validatePolicyMatcher({ command_regex: ['(a+)+$'] })).not.toEqual([])
    expect(validatePolicyMatcher({ executables: ['rm'], path_prefixes: ['relative'] })).not.toEqual(
      [],
    )
  })
})

describe('command policy decisions', () => {
  it('allows a command that matches no rule', () => {
    const decision = decide('df -h /')
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('policy_allowed')
    expect(decision.leaseEligible).toBe(true)
  })

  it('denies a matching deny rule', () => {
    const decision = decide('cat /var/log/backup/app.log', {
      rules: [rule({ matcher: { path_prefixes: ['/var/log/backup'] } })],
    })
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('user_rule_denied')
    expect(decision.reason).toContain('规则一')
  })

  it('asks for a matching ask rule', () => {
    const decision = decide('cat /var/log/app.log', {
      rules: [rule({ effect: 'ask', reason: '需要确认' })],
    })
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('user_rule_ask')
  })

  it('lets deny win over ask', () => {
    const decision = decide('cat /var/log/app.log', {
      rules: [
        rule({ id: 'ask', effect: 'ask', reason: '确认' }),
        rule({ id: 'deny', effect: 'deny', reason: '禁止' }),
      ],
    })
    expect(decision.effect).toBe('deny')
    expect(decision.matchedRules).toHaveLength(2)
  })

  it('asks on sensitive file reads', () => {
    const decision = decide('cat /etc/shadow')
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('system_sensitive_read')
  })

  it('denies catastrophic commands', () => {
    const decision = decide('rm -rf /')
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('catastrophic_command')
  })

  it('denies invalid commands', () => {
    const decision = decide('')
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('policy_invalid')
  })

  it('allows pipelines and chains when every segment is safe', () => {
    for (const command of ['ls | grep x', 'a && b', 'echo ok > out.txt', '(ls)']) {
      const decision = decide(command)
      expect(decision.effect).toBe('allow')
      expect(decision.code).toBe('policy_allowed')
    }
  })

  it('asks when a chained segment is sensitive', () => {
    const decision = decide('ls | cat /etc/shadow')
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('system_sensitive_read')
  })

  it('asks on unresolved command structure', () => {
    const decision = decide('cat `hostname`')
    expect(decision.effect).toBe('ask')
    expect(decision.code).toBe('policy_unresolved')
  })

  it('denies unresolved commands in strict mode', () => {
    const decision = decide('cat `hostname`', { snapshotOverrides: { strict: true } })
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('policy_unresolved_strict')
  })

  it('applies run_shell opaque and dialect rules', () => {
    expect(decide("python3 -c 'print(1)'", { tool: 'run_shell' }).code).toBe('policy_unresolved')
    expect(decide('ssh web-2 "df -h"', { tool: 'run_shell' }).code).toBe('policy_unresolved')
    expect(decide('[[ -f /tmp/x ]]', { tool: 'run_shell' }).code).toBe('policy_invalid')
    expect(decide('cat <<EOF', { tool: 'run_shell' }).code).toBe('policy_invalid')
  })

  it('filters rules by tool', () => {
    const rules = [rule({ tools: ['run_shell'] })]
    expect(decide('cat /var/log/app.log', { rules }).effect).toBe('allow')
    expect(decide('cat /var/log/app.log', { rules, tool: 'run_shell' }).effect).toBe('deny')
  })

  it('filters rules by host scope', () => {
    const rules = [rule({ host_scope: { aliases: ['web-*'] } })]
    expect(decide('cat /var/log/app.log', { rules, host: 'web-1' }).effect).toBe('deny')
    expect(decide('cat /var/log/app.log', { rules, host: 'db-1' }).effect).toBe('allow')
  })

  it('marks glob rule matches as possible', () => {
    const decision = decide('cat /var/log/app.log', {
      rules: [rule({ matcher: { path_prefixes: ['/var/log'] }, effect: 'deny' })],
    })
    expect(decision.effect).toBe('deny')
    expect(decision.code).toBe('user_rule_denied')
  })

  it('keeps a stable fingerprint per tool and host', () => {
    const first = decide('df -h /')
    const second = decide('df -h /')
    expect(first.fingerprint).toBe(second.fingerprint)
    expect(decide('df -h /', { host: 'db-1' }).fingerprint).not.toBe(first.fingerprint)
    expect(decide('df -h /var').fingerprint).not.toBe(first.fingerprint)
  })

  it('downgrades user rule hits in observe mode', () => {
    const decision = decide('cat /var/log/app.log', {
      rules: [rule()],
      snapshotOverrides: { enforcement: 'observe' },
    })
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('observe_user_rule')
    expect(decision.metadata).toMatchObject({
      observed_effect: 'deny',
      observed_code: 'user_rule_denied',
    })
  })

  it('does not apply to non-command tools', () => {
    const decision = decide('df -h', { tool: 'restart_service' })
    expect(decision.effect).toBe('allow')
    expect(decision.code).toBe('not_applicable')
  })

  it('blocks arithmetic command substitution, ANSI-C quote escape desync, variable bypass, and normalized critical paths', () => {
    expect(decide('echo $(( $(rm -rf /) + 1 ))', { tool: 'run_shell' }).effect).not.toBe('allow')
    expect(decide('echo $((a[$(reboot)]))', { tool: 'run_shell' }).effect).not.toBe('allow')
    expect(decide("echo $'a\\'; rm -rf /'", { tool: 'run_shell' }).effect).toBe('deny')
    expect(decide('D=/; rm -rf $D', { tool: 'run_shell' }).effect).toBe('ask')
    expect(
      decide('D=/; rm -rf $D', { tool: 'run_shell', snapshotOverrides: { strict: true } }).effect,
    ).toBe('deny')
    expect(decide('env rm -rf /', { tool: 'run_shell' }).code).toBe('catastrophic_command')
    expect(decide('rm -rf //', { tool: 'run_shell' }).code).toBe('catastrophic_command')
    expect(decide('rm -rf /etc/', { tool: 'run_shell' }).code).toBe('catastrophic_command')
    expect(decide('rm -rf /var/.', { tool: 'run_shell' }).code).toBe('catastrophic_command')
    const redirectRule = rule({
      id: 'redir-etc',
      name: '禁止重定向到 /etc',
      effect: 'deny',
      matcher: { redirect_prefixes: ['/etc'] },
    })
    expect(
      decide('echo hacked > /etc/cron.d/pwn', { tool: 'run_shell', rules: [redirectRule] }).effect,
    ).toBe('deny')
  })
})
