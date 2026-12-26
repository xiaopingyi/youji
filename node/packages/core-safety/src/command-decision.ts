import { createHash } from 'node:crypto'

import { parseCommand } from './parser'
import {
  hostMatches,
  matchRule,
  sensitivePaths,
  type CommandNodeLike,
  type MatchStatus,
  type PolicyRule,
  type PolicySnapshot,
  type RuleMatch,
} from './policy'
import { dangerousCommandReason, isSensitivePath } from './readonly'

export type CommandEffect = 'allow' | 'ask' | 'deny'

export interface CommandPolicyInput {
  command: string
  tool: string
  snapshot?: PolicySnapshot | null
  host?: string | null
  permissionMode?: string
  targetAddress?: string | null
}

export interface CommandPolicyResult {
  effect: CommandEffect
  code: string
  reason: string
  matchedRules: RuleMatch[]
  parserStatus: string
  fingerprint: string
  leaseEligible: boolean
  metadata: Record<string, unknown>
}

const SHELL_TOOLS = new Set(['run_command', 'run_shell', 'workspace_shell'])

function fingerprint(tool: string, host: string | null, normalized: string): string {
  return createHash('sha256')
    .update(`${tool}\u0000${host ?? ''}\u0000${normalized}`)
    .digest('hex')
}

function ruleTools(rule: PolicyRule): string[] {
  return rule.tools && rule.tools.length > 0 ? rule.tools : ['run_command', 'run_shell']
}

function hasPathRules(snapshot: PolicySnapshot, host: string | null): boolean {
  return snapshot.rules.some((rule) => {
    if (!hostMatches(rule.host_scope as Record<string, unknown> | undefined, host)) return false
    const matcher = rule.matcher ?? {}
    return (
      (Array.isArray(matcher.path_prefixes) && matcher.path_prefixes.length > 0) ||
      (Array.isArray(matcher.redirect_prefixes) && matcher.redirect_prefixes.length > 0)
    )
  })
}

function result(
  effect: CommandEffect,
  code: string,
  reason: string,
  options: {
    matched?: RuleMatch[]
    parserStatus: string
    fingerprint: string
    leaseEligible?: boolean
    metadata?: Record<string, unknown>
  },
): CommandPolicyResult {
  return {
    effect,
    code,
    reason,
    matchedRules: options.matched ?? [],
    parserStatus: options.parserStatus,
    fingerprint: options.fingerprint,
    leaseEligible: options.leaseEligible ?? false,
    metadata: options.metadata ?? {},
  }
}

/** Python `run_shell` 方言下直接判定为无效的结构。 */
function runShellInvalidReason(command: string): string | null {
  const text = command.trim()
  if (!text) return null
  if (text.startsWith('#')) return '注释不是可执行命令'
  if (/\[\[|\]\]/.test(text)) return 'bash 条件表达式无法静态确认'
  if (/\bdeclare\s+-[aA]/.test(text)) return 'bash 数组声明无法静态确认'
  if (/(^|[^$])\(\(/.test(text)) return 'bash 算术命令无法静态确认'
  if (/(^|[^<])<<(?!<)/.test(text)) return 'heredoc 无法静态确认'
  if (/\b[A-Za-z_][A-Za-z0-9_]*\s*=\s*\(/.test(text)) return 'bash 数组赋值无法静态确认'
  if (/\$\(/.test(text) && !/\$\([^)]*\)/.test(text)) return '命令替换未闭合'
  if (/^\s*if\b/.test(text) && !/\bfi\b/.test(text)) return 'if 语句未闭合'
  if (/^\s*(for|while)\b/.test(text) && !/\bdone\b/.test(text)) return '循环语句未闭合'
  if (/^\s*case\b/.test(text) && !/\besac\b/.test(text)) return 'case 语句未闭合'
  return null
}

/** Python `run_shell` 保守标记为 opaque 的结构。 */
function runShellOpaqueReason(command: string): string | null {
  const text = command.trim()
  if (/\b(nsenter|chroot|runuser)\b/.test(text) || /(^|\s)su\s/.test(text))
    return '切换命名空间或用户执行'
  if (/\b[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*\{/.test(text)) return 'shell 函数定义'
  if (/\b(eval|source)\b/.test(text) || /(^|\s)\.\s+\S/.test(text)) return '动态代码'
  if (/\b(python3?|perl|ruby)\s+(-c|-e)\b/.test(text)) return '解释器内联代码'
  if (/\bkubectl\s+exec\b/.test(text)) return '跨命名空间执行'
  if (/\b(ssh|scp|rsync|nsenter|chroot|su|runuser)\b/.test(text)) return '跨主机或命名空间'
  if (/\bbusybox\b/.test(text)) return 'busybox applet'
  if (/\bnohup\b[\s\S]*\b(python3?|java|node|perl|ruby)\b/.test(text)) return '后台解释器进程'
  return null
}

interface ShellSegment {
  command: string
  redirects: string[]
}

const SAFE_VAR_PRINT_BINS = new Set(['echo', 'printf'])

/** 仅允许对纯输出命令（echo/printf）在非 strict 模式下做变量占位重判；其余带变量命令必须保持 unresolved。 */
function sanitizeBenignPrintVariables(command: string, strict: boolean): string | null {
  if (strict) return null
  const first = command.trim().split(/\s+/)[0] ?? ''
  if (!SAFE_VAR_PRINT_BINS.has(first) || /`|\$\(/.test(command)) return null
  const sanitized = command
    .replace(/\$\{[^}]*\}/g, 'x')
    .replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, 'x')
    .replace(/\$[0-9@*#?$!-]/g, 'x')
  return sanitized !== command ? sanitized : null
}

/** 按 shell 控制符拆出可独立判定的命令段，引号内不拆。 */
function splitShellStructure(command: string): ShellSegment[] | null {
  if (/\$\(|`/.test(command)) return null
  const segments: ShellSegment[] = []
  let current = ''
  let redirect = ''
  let quote: '"' | "'" | null = null
  const flush = (): void => {
    let text = current
      .trim()
      .replace(/^[!{]+/, '')
      .trim()
    if (/^(do|then|else)\s+/.test(text)) text = text.replace(/^(do|then|else)\s+/, '')
    if (
      text &&
      !/^(done|fi|esac|else|elif|in)\b/.test(text) &&
      !/^(for|while|until|case)\b/.test(text)
    ) {
      const redirects = redirect.trim().split(/\s+/).filter(Boolean)
      segments.push({ command: text, redirects })
    }
    current = ''
    redirect = ''
  }
  let inParameter = false
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (inParameter) {
      current += char
      if (char === '}') inParameter = false
      continue
    }
    if (char === '{' && command[index - 1] === '$') {
      inParameter = true
      current += char
      continue
    }
    if (quote === "'") {
      current += char
      if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      current += char
      if (char === '\\') {
        current += command[index + 1] ?? ''
        index += 1
      } else if (char === '"') quote = null
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === '\\') {
      current += char + (command[index + 1] ?? '')
      index += 1
      continue
    }
    if (char === '&' && command[index + 1] === '&') {
      flush()
      index += 1
      continue
    }
    if (char === '|' && command[index + 1] === '|') {
      flush()
      index += 1
      continue
    }
    if (char === ';' && command[index + 1] === ';') {
      flush()
      index += 1
      continue
    }
    if (char === '|' || char === ';' || char === '&' || char === '\n') {
      flush()
      continue
    }
    if (char === '(' || char === ')' || char === '{' || char === '}') {
      flush()
      continue
    }
    if (char === '>' || char === '<') {
      let end = index + 1
      while (end < command.length && '><&'.includes(command[end] ?? '')) end += 1
      const rest = command.slice(end)
      const match = rest.match(/^\s*(\S+)/)
      if (match) {
        redirect = `${redirect} ${match[1] ?? ''}`.trim()
        index = end + match[0].length - 1
      } else {
        index = end - 1
      }
      continue
    }
    current += char
  }
  flush()
  return segments.length > 0 ? segments : null
}

export function decideCommandPolicy(input: CommandPolicyInput): CommandPolicyResult {
  const tool = input.tool
  if (!SHELL_TOOLS.has(tool)) {
    return result('allow', 'not_applicable', '非命令工具，交由工具策略处理', {
      parserStatus: 'parsed',
      fingerprint: '',
    })
  }

  const host = input.host ?? null
  const parsed = parseCommand(input.command)
  const fp = fingerprint(tool, host, parsed.normalized)
  const snapshot: PolicySnapshot = input.snapshot ?? { rules: [] }
  const parserStatus = parsed.status

  if (parsed.status === 'invalid' || parsed.nodes.length === 0) {
    return result('deny', 'policy_invalid', parsed.diagnostics[0] ?? '命令无法解析', {
      parserStatus,
      fingerprint: fp,
    })
  }

  const invalid = runShellInvalidReason(input.command)
  if (invalid) {
    return result('deny', 'policy_invalid', invalid, { parserStatus, fingerprint: fp })
  }

  if (tool === 'run_shell' && /[<>]\(/.test(input.command)) {
    const inner = [...input.command.matchAll(/[<>]\(([^()]*)\)/g)]
      .map((match) => (match[1] ?? '').trim())
      .filter(Boolean)
    if (inner.length > 0) {
      const innerDecisions = inner.map((command) => decideCommandPolicy({ ...input, command }))
      const denied = innerDecisions.find((decision) => decision.effect === 'deny')
      if (denied) return { ...denied, parserStatus, fingerprint: fp }
      const asked = innerDecisions.find((decision) => decision.effect === 'ask')
      if (asked) return { ...asked, parserStatus, fingerprint: fp }
      return decideCommandPolicy({
        ...input,
        command: input.command.replace(/[<>]\([^()]*\)/g, '/tmp/fifo'),
      })
    }
  }

  const dangerous = dangerousCommandReason(input.command)
  if (dangerous) {
    return result('deny', 'catastrophic_command', dangerous, {
      parserStatus,
      fingerprint: fp,
    })
  }

  const nodes = (parsed.nodes as CommandNodeLike[]).map((node) => ({
    ...node,
    raw_command: input.command,
  }))
  const sensitive = sensitivePaths(nodes.flatMap((node) => node.paths))
  if (sensitive.length > 0) {
    return result('ask', 'system_sensitive_read', `命令会读取敏感文件：${sensitive[0]}`, {
      parserStatus,
      fingerprint: fp,
    })
  }

  const baseOpaque =
    /\b(nsenter|chroot|runuser)\b|(^|\s)su\s|\b[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*\{/.test(
      input.command,
    )
      ? '切换命名空间、用户或执行函数体'
      : null
  const opaque = baseOpaque ?? (tool === 'run_shell' ? runShellOpaqueReason(input.command) : null)
  if (opaque) {
    return result('ask', 'policy_unresolved', `命令包含无法静态确认的结构：${opaque}`, {
      parserStatus,
      fingerprint: fp,
    })
  }

  if (parsed.status === 'unresolved') {
    const segments = splitShellStructure(input.command)
    const changed =
      segments !== null && (segments.length > 1 || segments[0]?.command !== input.command.trim())
    if (segments && changed) {
      const redirectTargets = segments.flatMap((segment) => segment.redirects)
      const sensitiveRedirect = redirectTargets.find((path) => isSensitivePath(path))
      if (sensitiveRedirect) {
        return result('ask', 'system_sensitive_read', `命令会写入敏感文件：${sensitiveRedirect}`, {
          parserStatus,
          fingerprint: fp,
        })
      }
      if (redirectTargets.length > 0 && snapshot.enabled !== false) {
        const redirectNode = {
          ...(nodes[0] ?? parsed.nodes[0]),
          raw_command: input.command,
          redirects: redirectTargets,
          redirect_unresolved: redirectTargets.some(
            (target) => target.startsWith('~') || target.includes('*') || target.includes('$'),
          ),
        } as CommandNodeLike
        for (const rule of snapshot.rules) {
          if (!hostMatches(rule.host_scope as Record<string, unknown> | undefined, host)) continue
          if (!ruleTools(rule).includes(tool)) continue
          const matchedRule = matchRule(rule, redirectNode)
          if (matchedRule.status === 'match' || matchedRule.status === 'possible') {
            if (rule.effect === 'deny') {
              return result(
                'deny',
                matchedRule.status === 'possible'
                  ? 'user_rule_denied_possible'
                  : 'user_rule_denied',
                `命中规则「${rule.name}」：${rule.reason}`,
                {
                  matched: [{ rule, status: matchedRule.status, details: [`effect=${rule.effect}`] }],
                  parserStatus,
                  fingerprint: fp,
                },
              )
            }
            if (rule.effect === 'ask') {
              return result(
                'ask',
                matchedRule.status === 'possible' ? 'user_rule_ask_possible' : 'user_rule_ask',
                `命中规则「${rule.name}」：${rule.reason}`,
                {
                  matched: [{ rule, status: matchedRule.status, details: [`effect=${rule.effect}`] }],
                  parserStatus,
                  fingerprint: fp,
                },
              )
            }
          }
        }
      }
      const decisions = segments.map((segment) =>
        decideCommandPolicy({ ...input, command: segment.command }),
      )
      const denied = decisions.find((decision) => decision.effect === 'deny')
      if (denied) return { ...denied, parserStatus, fingerprint: fp }
      const asked = decisions.find((decision) => decision.effect === 'ask')
      if (asked) return { ...asked, parserStatus, fingerprint: fp }
      return result('allow', 'policy_allowed', '未命中命令策略', {
        parserStatus,
        fingerprint: fp,
        leaseEligible: tool === 'run_command',
      })
    }
  }

  if (parsed.status === 'unresolved') {
    const sanitized = sanitizeBenignPrintVariables(input.command, snapshot.strict === true)
    if (sanitized) {
      return decideCommandPolicy({ ...input, command: sanitized })
    }
  }

  const hits = new Map<string, { rule: PolicyRule; status: MatchStatus }>()
  const uncertain = new Map<string, PolicyRule>()
  if (snapshot.enabled !== false) {
    for (const rule of snapshot.rules) {
      if (!hostMatches(rule.host_scope as Record<string, unknown> | undefined, host)) continue
      if (!ruleTools(rule).includes(tool)) continue
      let best: MatchStatus = 'none'
      for (const node of nodes) {
        const matched = matchRule(rule, node)
        if (matched.status === 'match') {
          best = 'match'
          break
        }
        if (matched.status === 'possible' && best === 'none') best = 'possible'
        else if (matched.status === 'uncertain' && best === 'none') best = 'uncertain'
      }
      if (best === 'match' || best === 'possible') hits.set(rule.id, { rule, status: best })
      else if (best === 'uncertain') uncertain.set(rule.id, rule)
    }
  }

  const denyHits = [...hits.values()].filter((item) => item.rule.effect === 'deny')
  const askHits = [...hits.values()].filter((item) => item.rule.effect === 'ask')
  const matched: RuleMatch[] = [...denyHits, ...askHits]
    .sort((left, right) =>
      `${String(left.rule.created_at ?? '')}\u0000${left.rule.id}`.localeCompare(
        `${String(right.rule.created_at ?? '')}\u0000${right.rule.id}`,
      ),
    )
    .map((item) => ({
      rule: item.rule,
      status: item.status,
      details: [`effect=${item.rule.effect}`],
    }))

  let decision: CommandPolicyResult
  if (denyHits.length > 0) {
    const { rule, status } = denyHits[0]!
    decision = result(
      'deny',
      status === 'possible' ? 'user_rule_denied_possible' : 'user_rule_denied',
      `命中规则「${rule.name}」：${rule.reason}`,
      { matched, parserStatus, fingerprint: fp },
    )
  } else if (askHits.length > 0) {
    const { rule, status } = askHits[0]!
    decision = result(
      'ask',
      status === 'possible' ? 'user_rule_ask_possible' : 'user_rule_ask',
      `命中规则「${rule.name}」：${rule.reason}`,
      { matched, parserStatus, fingerprint: fp },
    )
  } else {
    const opaque = nodes.filter((node) => (node as { opaque_reason?: string }).opaque_reason)
    const pathRules = hasPathRules(snapshot, host)
    const unresolvedRelevant =
      uncertain.size > 0 ||
      opaque.length > 0 ||
      parsed.status === 'unresolved' ||
      (pathRules && nodes.some((node) => node.path_unresolved || node.redirect_unresolved))

    if (unresolvedRelevant) {
      const reason =
        opaque.length > 0
          ? `命令包含无法静态确认的结构：${(opaque[0] as { opaque_reason?: string }).opaque_reason}`
          : '命令包含无法静态确认的路径或变量，需要人工确认'
      decision =
        snapshot.strict === true
          ? result('deny', 'policy_unresolved_strict', reason, {
              matched,
              parserStatus,
              fingerprint: fp,
            })
          : result('ask', 'policy_unresolved', reason, {
              matched,
              parserStatus,
              fingerprint: fp,
              metadata: { uncertain_rule_ids: [...uncertain.keys()] },
            })
    } else {
      decision = result('allow', 'policy_allowed', '未命中命令策略', {
        matched,
        parserStatus,
        fingerprint: fp,
        leaseEligible: tool === 'run_command',
      })
    }
  }

  if (
    (snapshot.enforcement ?? 'enforce') === 'observe' &&
    decision.effect !== 'allow' &&
    !decision.code.startsWith('system_') &&
    decision.code !== 'policy_invalid'
  ) {
    return {
      ...decision,
      effect: 'allow',
      code: 'observe_user_rule',
      reason: `观察模式：记录策略命中但不拦截（原决策 ${decision.effect}）`,
      leaseEligible: false,
      metadata: {
        ...decision.metadata,
        observed_effect: decision.effect,
        observed_code: decision.code,
        observed_reason: decision.reason,
      },
    }
  }

  return decision
}
