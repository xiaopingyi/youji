import { describe, expect, it } from 'vitest'

import {
  globMayOverlap,
  globToRegExp,
  hostMatches,
  matchRule,
  matchRules,
  normalizeExecutable,
  normalizePath,
  pathRelation,
  sensitivePaths,
  type CommandNodeLike,
  type PolicyRule,
} from '../src/policy'

const node = (overrides: Partial<CommandNodeLike> = {}): CommandNodeLike => ({
  executable: 'cat',
  subcommand: null,
  subcommand_state: 'none',
  flags: new Set(),
  paths: ['/var/log/app.log'],
  path_unresolved: false,
  ...overrides,
})

const rule = (
  matcher: Record<string, unknown>,
  overrides: Partial<PolicyRule> = {},
): PolicyRule => ({
  id: 'r1',
  name: 'rule',
  effect: 'deny',
  matcher,
  reason: 'reason',
  tools: ['run_command', 'run_shell'],
  ...overrides,
})

describe('path matching', () => {
  it('normalises executables and paths', () => {
    expect(normalizeExecutable('/usr/bin/rm')).toBe('rm')
    expect(normalizePath('/var/log/../log/app.log')).toBe('/var/log/app.log')
    expect(normalizePath('relative/path')).toBeNull()
    expect(normalizePath('/var/../etc/passwd')).toBe('/etc/passwd')
  })

  it('matches within and ancestor relations', () => {
    expect(pathRelation('/var/log/app.log', '/var/log')).toBe(true)
    expect(pathRelation('/var/log', '/var/log/app')).toBe(false)
    expect(pathRelation('/var/log', '/var/log/app', 'within_or_ancestor')).toBe(true)
    expect(pathRelation('/var/logs', '/var/log')).toBe(false)
  })

  it('detects possible glob overlap', () => {
    expect(globMayOverlap('/opt/ap*', '/opt/app')).toBe(true)
    expect(globMayOverlap('/opt/other/*', '/opt/app')).toBe(false)
    expect(globToRegExp('/var/log/*.log').test('/var/log/app.log')).toBe(true)
  })
})

describe('host scope', () => {
  it('matches wildcard aliases', () => {
    expect(hostMatches({}, 'web-1')).toBe(true)
    expect(hostMatches({ aliases: ['web-*'] }, 'web-1')).toBe(true)
    expect(hostMatches({ aliases: ['web-*'] }, 'db-1')).toBe(false)
    expect(hostMatches({ aliases: ['web-*'] }, null)).toBe(false)
  })
})

describe('rule matching', () => {
  it('matches by executable', () => {
    expect(matchRule(rule({ executables: ['cat'] }), node()).status).toBe('match')
    expect(matchRule(rule({ executables: ['grep'] }), node()).status).toBe('none')
  })

  it('returns uncertain when the executable is unknown', () => {
    expect(matchRule(rule({ executables: ['cat'] }), node({ executable: null })).status).toBe(
      'uncertain',
    )
  })

  it('matches and rejects subcommands', () => {
    expect(
      matchRule(
        rule({ subcommands: ['logs'] }),
        node({ executable: 'docker', subcommand: 'logs', subcommand_state: 'known' }),
      ).status,
    ).toBe('match')
    expect(
      matchRule(
        rule({ subcommands: ['logs'] }),
        node({ executable: 'docker', subcommand: 'ps', subcommand_state: 'known' }),
      ).status,
    ).toBe('none')
    expect(
      matchRule(
        rule({ subcommands: ['logs'] }),
        node({ executable: 'docker', subcommand: null, subcommand_state: 'unresolved' }),
      ).status,
    ).toBe('uncertain')
  })

  it('supports flags_any and flags_all', () => {
    const flags = new Set(['-r', '-f'])
    expect(matchRule(rule({ flags_any: ['-f'] }), node({ flags })).status).toBe('match')
    expect(matchRule(rule({ flags_any: ['-x'] }), node({ flags })).status).toBe('none')
    expect(matchRule(rule({ flags_all: ['-r', '-f'] }), node({ flags })).status).toBe('match')
    expect(matchRule(rule({ flags_all: ['-r', '-x'] }), node({ flags })).status).toBe('none')
  })

  it('matches path prefixes', () => {
    expect(matchRule(rule({ path_prefixes: ['/var/log'] }), node()).status).toBe('match')
    expect(matchRule(rule({ path_prefixes: ['/opt'] }), node()).status).toBe('none')
  })

  it('marks unknown paths as uncertain', () => {
    expect(
      matchRule(rule({ path_prefixes: ['/opt'] }), node({ paths: [], path_unresolved: true }))
        .status,
    ).toBe('uncertain')
  })

  it('marks glob paths as possible rather than a definite match', () => {
    expect(
      matchRule(rule({ path_prefixes: ['/var/log'] }), node({ paths: ['/var/log/*.log'] })).status,
    ).toBe('possible')
  })

  it('matches redirect prefixes', () => {
    expect(
      matchRule(rule({ redirect_prefixes: ['/tmp'] }), node({ redirects: ['/tmp/out.log'] }))
        .status,
    ).toBe('match')
  })

  it('chains all matcher fields', () => {
    const chained = rule({
      executables: ['docker'],
      subcommands: ['logs'],
      path_prefixes: ['/var/log'],
    })
    expect(
      matchRule(
        chained,
        node({ executable: 'docker', subcommand: 'logs', subcommand_state: 'known' }),
      ).status,
    ).toBe('match')
    expect(
      matchRule(
        chained,
        node({ executable: 'docker', subcommand: 'ps', subcommand_state: 'known' }),
      ).status,
    ).toBe('none')
  })
})

describe('snapshot matching', () => {
  const snapshot = {
    rules: [
      rule({ executables: ['cat'] }, { id: 'one' }),
      rule({ executables: ['grep'] }, { id: 'two' }),
      rule({ executables: ['cat'] }, { id: 'three', tools: ['run_shell'] }),
    ],
  }

  it('filters by tool', () => {
    const matches = matchRules(snapshot, node(), { tool: 'run_command' })
    expect(matches.map((item) => item.rule.id)).toEqual(['one'])
    expect(matchRules(snapshot, node(), { tool: 'run_shell' }).map((item) => item.rule.id)).toEqual(
      ['one', 'three'],
    )
  })

  it('drops non-matching rules', () => {
    expect(matchRules({ rules: [rule({ executables: ['grep'] })] }, node())).toHaveLength(0)
  })

  it('honours the snapshot enabled flag', () => {
    expect(
      matchRules({ enabled: false, rules: [rule({ executables: ['cat'] })] }, node()),
    ).toHaveLength(0)
  })

  it('finds sensitive paths', () => {
    expect(sensitivePaths(['/var/log/app.log', '/etc/shadow', '/root/.ssh/id_rsa'])).toEqual([
      '/etc/shadow',
      '/root/.ssh/id_rsa',
    ])
  })
})
