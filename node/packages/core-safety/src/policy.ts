import { posix } from 'node:path'
import safeRegex from 'safe-regex2'

import { isSensitivePath } from './readonly'

export type MatchStatus = 'match' | 'possible' | 'uncertain' | 'none'
export type PathMatch = 'within' | 'within_or_ancestor'

export const MAX_COMMAND_REGEX_LENGTH = 200
export const MAX_COMMAND_REGEX_COUNT = 5

/** 正则由用户在设置里填写；只接受长度和复杂度受限的模式，避免灾难性回溯。 */
export function compileCommandRegex(pattern: string): RegExp | null {
  const text = String(pattern ?? '').trim()
  if (!text || text.length > MAX_COMMAND_REGEX_LENGTH) return null
  if (!safeRegex(text)) return null
  try {
    return new RegExp(text)
  } catch {
    return null
  }
}

export interface PolicyRule {
  id: string
  name: string
  effect: 'allow' | 'ask' | 'deny' | string
  host_scope?: Record<string, unknown>
  matcher?: Record<string, unknown>
  reason: string
  tools?: string[]
  version?: number
  created_at?: unknown
}

export interface PolicySnapshot {
  revision?: number
  enforcement?: string
  strict?: boolean
  enabled?: boolean
  rules: PolicyRule[]
}

export interface CommandNodeLike {
  executable: string | null
  subcommand: string | null
  subcommand_state: 'known' | 'none' | 'unresolved'
  flags: ReadonlySet<string>
  paths: readonly string[]
  path_unresolved?: boolean
  redirects?: readonly string[]
  redirect_unresolved?: boolean
  opaque_reason?: string | null
  /** 用于 command_regex 的原始命令文本；由 command-decision 注入。 */
  raw_command?: string | null
}

export interface RuleMatch {
  rule: PolicyRule
  status: MatchStatus
  details: string[]
}

function fieldList(matcher: Record<string, unknown>, name: string): string[] {
  const value = matcher[name]
  return Array.isArray(value) ? value.map((item) => String(item)) : []
}

const MATCHER_KEYS = new Set([
  'executables',
  'subcommands',
  'flags_any',
  'flags_all',
  'path_prefixes',
  'redirect_prefixes',
  'command_regex',
  'services',
  'containers',
  'kinds',
  'namespaces',
  'names',
  'path_match',
])

/** 服务端保存前校验 matcher；正则只允许安全子集。 */
export function validatePolicyMatcher(matcher: Record<string, unknown>): string[] {
  const errors: string[] = []
  const keys = Object.keys(matcher).filter((key) => matcher[key] !== undefined)
  if (keys.length === 0) errors.push('至少填写一个匹配条件')
  for (const key of keys) {
    if (!MATCHER_KEYS.has(key)) errors.push(`不支持的匹配字段：${key}`)
  }
  const conditions = keys.filter((key) => key !== 'path_match')
  if (conditions.length === 0) errors.push('至少填写一个匹配条件')

  const regexes = fieldList(matcher, 'command_regex')
  if (regexes.length > MAX_COMMAND_REGEX_COUNT) {
    errors.push(`正则最多 ${MAX_COMMAND_REGEX_COUNT} 条`)
  }
  for (const pattern of regexes) {
    if (pattern.length > MAX_COMMAND_REGEX_LENGTH) {
      errors.push(`正则长度不能超过 ${MAX_COMMAND_REGEX_LENGTH}：${pattern.slice(0, 30)}…`)
    } else if (!compileCommandRegex(pattern)) {
      errors.push(`正则无效或复杂度过高：${pattern.slice(0, 60)}`)
    }
  }

  for (const key of ['path_prefixes', 'redirect_prefixes'] as const) {
    for (const prefix of fieldList(matcher, key)) {
      if (!prefix.startsWith('/')) errors.push(`${key} 必须是绝对路径：${prefix}`)
    }
  }
  const pathMatch = String(matcher.path_match ?? 'within')
  if (!['within', 'within_or_ancestor'].includes(pathMatch)) {
    errors.push(`path_match 非法：${pathMatch}`)
  }
  return errors
}

export function normalizeExecutable(value: string | null | undefined): string | null {
  const text = String(value ?? '').trim()
  if (!text) return null
  return text.split('/').pop() || null
}

export function normalizePath(value: string | null | undefined): string | null {
  const text = String(value ?? '').trim()
  if (!text.startsWith('/')) return null
  const normalized = posix.normalize(text)
  if (normalized.split('/').includes('..')) return null
  return normalized
}

export function pathRelation(target: string, prefix: string, mode: PathMatch = 'within'): boolean {
  const normalizedTarget = normalizePath(target)
  const normalizedPrefix = normalizePath(prefix)
  if (!normalizedTarget || !normalizedPrefix) return false
  if (
    normalizedTarget === normalizedPrefix ||
    normalizedTarget.startsWith(`${normalizedPrefix.replace(/\/$/, '')}/`)
  ) {
    return true
  }
  if (mode === 'within_or_ancestor') {
    return normalizedPrefix.startsWith(`${normalizedTarget.replace(/\/$/, '')}/`)
  }
  return false
}

function globFixedPrefix(pattern: string): string {
  const index = pattern.search(/[*?[{]/)
  return index === -1 ? pattern : pattern.slice(0, index)
}

export function globMayOverlap(
  pattern: string,
  prefix: string,
  mode: PathMatch = 'within',
): boolean {
  const fixed = globFixedPrefix(pattern).replace(/\/$/, '')
  if (!fixed) return true
  const trimmed = prefix.replace(/\/$/, '')
  if (fixed === trimmed || fixed.startsWith(`${trimmed}/`) || trimmed.startsWith(fixed)) {
    return true
  }
  if (mode === 'within_or_ancestor') {
    return trimmed.startsWith(`${fixed}/`) || fixed.startsWith(`${trimmed}/`)
  }
  return false
}

export function globToRegExp(pattern: string): RegExp {
  let source = '^'
  for (const char of pattern) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else if ('+()^$.{}|\\'.includes(char)) source += `\\${char}`
    else if (char === '[') source += '['
    else if (char === ']') source += ']'
    else source += char
  }
  return new RegExp(`${source}$`, 'i')
}

export function hostMatches(
  hostScope: Record<string, unknown> | null | undefined,
  host: string | null | undefined,
): boolean {
  const aliases = Array.isArray(hostScope?.aliases) ? hostScope.aliases.map(String) : []
  if (aliases.length === 0) return true
  if (!host) return false
  return aliases.some((alias) => globToRegExp(alias).test(host))
}

function matchPaths(
  paths: readonly string[],
  unresolved: boolean,
  prefixes: string[],
  mode: PathMatch,
): MatchStatus {
  if (prefixes.length === 0) return 'none'
  if (paths.length === 0 && !unresolved) return 'none'
  let matched = false
  let possible = false
  for (const path of paths) {
    for (const prefix of prefixes) {
      if (/[*?[{]/.test(path)) {
        if (globMayOverlap(path, prefix, mode)) possible = true
        continue
      }
      if (pathRelation(path, prefix, mode)) matched = true
    }
  }
  if (matched) return 'match'
  if (possible) return 'possible'
  if (unresolved) return 'uncertain'
  return 'none'
}

export function matchRule(rule: PolicyRule, node: CommandNodeLike): RuleMatch {
  const matcher = rule.matcher ?? {}
  const details: string[] = []

  const executables = fieldList(matcher, 'executables').map(
    (item) => normalizeExecutable(item) ?? item,
  )
  if (executables.length > 0) {
    if (node.executable === null)
      return { rule, status: 'uncertain', details: ['无法确定可执行文件'] }
    if (!executables.includes(node.executable)) return { rule, status: 'none', details: [] }
    details.push(`executable=${node.executable}`)
  }

  const subcommands = fieldList(matcher, 'subcommands')
  if (subcommands.length > 0) {
    if (node.subcommand_state === 'unresolved') {
      return { rule, status: 'uncertain', details: ['无法确定子命令'] }
    }
    if (!node.subcommand || !subcommands.includes(node.subcommand)) {
      return { rule, status: 'none', details: [] }
    }
    details.push(`subcommand=${node.subcommand}`)
  }

  const flagsAny = fieldList(matcher, 'flags_any')
  if (flagsAny.length > 0 && !flagsAny.some((flag) => node.flags.has(flag))) {
    return { rule, status: 'none', details: [] }
  }
  const flagsAll = fieldList(matcher, 'flags_all')
  if (flagsAll.length > 0 && !flagsAll.every((flag) => node.flags.has(flag))) {
    return { rule, status: 'none', details: [] }
  }

  const regexes = fieldList(matcher, 'command_regex')
  if (regexes.length > 0) {
    const raw = node.raw_command ?? ''
    if (!raw) return { rule, status: 'uncertain', details: ['缺少原始命令，无法执行正则匹配'] }
    let hit = false
    let invalid = false
    for (const pattern of regexes) {
      const regex = compileCommandRegex(pattern)
      if (!regex) {
        invalid = true
        continue
      }
      if (regex.test(raw)) {
        hit = true
        details.push(`regex=${pattern}`)
        break
      }
    }
    if (!hit) {
      return invalid
        ? { rule, status: 'uncertain', details: ['正则无效或复杂度过高'] }
        : { rule, status: 'none', details: [] }
    }
  }

  let status: MatchStatus = 'match'
  const mode = (
    String(matcher.path_match ?? 'within') === 'within_or_ancestor'
      ? 'within_or_ancestor'
      : 'within'
  ) as PathMatch

  const pathPrefixes = fieldList(matcher, 'path_prefixes')
  if (pathPrefixes.length > 0) {
    const pathStatus = matchPaths(node.paths, Boolean(node.path_unresolved), pathPrefixes, mode)
    if (pathStatus === 'none') return { rule, status: 'none', details: [] }
    if (pathStatus === 'possible' || pathStatus === 'uncertain') status = pathStatus
  }

  const redirectPrefixes = fieldList(matcher, 'redirect_prefixes')
  if (redirectPrefixes.length > 0) {
    const redirectStatus = matchPaths(
      node.redirects ?? [],
      Boolean(node.redirect_unresolved),
      redirectPrefixes,
      mode,
    )
    if (redirectStatus === 'none') return { rule, status: 'none', details: [] }
    if (redirectStatus === 'possible' || redirectStatus === 'uncertain') {
      if (status === 'match') status = redirectStatus
    }
  }

  if (status !== 'match') details.push('路径条件只能部分确认')
  return { rule, status, details }
}

export function matchRules(
  snapshot: PolicySnapshot,
  node: CommandNodeLike,
  options: { tool?: string } = {},
): RuleMatch[] {
  if (snapshot.enabled === false) return []
  const results: RuleMatch[] = []
  for (const rule of snapshot.rules) {
    if (options.tool) {
      const tools = rule.tools ?? ['run_command', 'run_shell']
      if (!tools.includes(options.tool)) continue
    }
    const result = matchRule(rule, node)
    if (result.status !== 'none') results.push(result)
  }
  return results
}

export function sensitivePaths(paths: readonly string[]): string[] {
  return paths.filter((path) => isSensitivePath(path))
}
