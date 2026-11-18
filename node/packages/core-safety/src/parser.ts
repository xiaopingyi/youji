import { createHash } from 'node:crypto'

import { emptyNode, PARSER_VERSION, type CommandNode, type ParsedCommand } from './types'

const KNOWN_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  docker: new Set([
    'ps',
    'logs',
    'inspect',
    'exec',
    'stats',
    'images',
    'version',
    'port',
    'top',
    'rm',
    'run',
    'stop',
    'start',
    'restart',
    'compose',
    'cp',
    'build',
    'pull',
    'push',
  ]),
  kubectl: new Set(['get', 'describe', 'logs', 'delete', 'rollout', 'apply', 'exec']),
  systemctl: new Set([
    'status',
    'cat',
    'show',
    'is-active',
    'list-units',
    'list-unit-files',
    'restart',
    'stop',
    'start',
    'enable',
    'disable',
  ]),
  ip: new Set(['addr', 'address', 'route', 'link', 'neigh', 'rule']),
  git: new Set(['status', 'log', 'diff', 'show', 'branch', 'remote', 'rev-parse']),
  journalctl: new Set(['-u', '--unit', '-n', '--lines', '--since', '--until', '-p', '--priority']),
}

interface ScanResult {
  unsafe: { reason: string; kind: string } | null
  quoteError: string | null
}

function scan(command: string): ScanResult {
  let quote: string | null = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote === 'single') {
      if (char === "'") quote = null
      continue
    }
    if (quote === 'double') {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === '$') {
        return {
          unsafe: { reason: '双引号内变量展开，无法静态确认', kind: 'variable' },
          quoteError: null,
        }
      }
      if (char === '"') quote = null
      continue
    }
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === "'") {
      quote = 'single'
      continue
    }
    if (char === '"') {
      quote = 'double'
      continue
    }
    if (command.startsWith("$'", index)) {
      const end = command.indexOf("'", index + 2)
      if (end < 0) return { unsafe: null, quoteError: '引号未闭合' }
      index = end
      continue
    }
    if (command.startsWith('$((', index)) {
      const end = command.indexOf('))', index + 3)
      if (end < 0) return { unsafe: null, quoteError: '算术展开未闭合' }
      index = end + 1
      continue
    }
    if (command.startsWith('$(', index)) {
      return {
        unsafe: { reason: '命令替换 $(...)，无法静态确认', kind: 'substitution' },
        quoteError: null,
      }
    }
    if (char === '`') {
      return {
        unsafe: { reason: '反引号命令替换，无法静态确认', kind: 'substitution' },
        quoteError: null,
      }
    }
    if (char === '$') {
      return { unsafe: { reason: '变量展开，无法静态确认', kind: 'variable' }, quoteError: null }
    }
    if (char === '|') {
      return {
        unsafe: { reason: '管道或命令串联，无法静态确认', kind: 'pipeline' },
        quoteError: null,
      }
    }
    if (char === ';' || char === '&' || char === '\n') {
      return {
        unsafe: { reason: '命令串联或后台执行，无法静态确认', kind: 'chain' },
        quoteError: null,
      }
    }
    if (char === '>' || char === '<') {
      return { unsafe: { reason: '重定向，无法静态确认', kind: 'redirect' }, quoteError: null }
    }
    if (char === '(' || char === ')') {
      return {
        unsafe: { reason: '子 shell 或分组，无法静态确认', kind: 'group' },
        quoteError: null,
      }
    }
  }
  if (quote) return { unsafe: null, quoteError: '引号未闭合' }
  return { unsafe: null, quoteError: null }
}

function tokenize(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: string | null = null
  const push = () => {
    if (current) tokens.push(current)
    current = ''
  }
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote === 'single') {
      if (char === "'") quote = null
      else current += char
      continue
    }
    if (quote === 'double') {
      if (char === '\\') {
        index += 1
        current += command[index] ?? ''
        continue
      }
      if (char === '"') quote = null
      else current += char
      continue
    }
    if (char === "'") {
      quote = 'single'
      continue
    }
    if (char === '"') {
      quote = 'double'
      continue
    }
    if (char === '\\') {
      index += 1
      current += command[index] ?? ''
      continue
    }
    if (/\s/.test(char ?? '')) {
      push()
      continue
    }
    current += char
  }
  push()
  return tokens
}

function stripPrefixes(tokens: string[]): string[] {
  let index = 0
  let changed = true
  while (changed && index < tokens.length) {
    changed = false
    const token = tokens[index]
    if (token === 'sudo') {
      index += 1
      while (index < tokens.length && tokens[index]?.startsWith('-')) index += 1
      changed = true
    } else if (token === 'env' || token === 'command' || token === 'nohup') {
      index += 1
      changed = true
    } else if (token === 'time' || token === 'nice') {
      index += 1
      changed = true
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token ?? '')) {
      index += 1
      changed = true
    }
  }
  return tokens.slice(index)
}

function buildNode(raw: string, tokens: string[]): CommandNode {
  const argv = stripPrefixes(tokens)
  const executable = argv[0] ?? null
  const flags = new Set(argv.filter((token) => token.startsWith('-') && token.length > 1))
  const paths = argv.filter((token) => token.startsWith('/') || token.includes('/'))
  const pathUnresolved = argv.some((token) => token.startsWith('~') || token.includes('*'))

  let subcommand: string | null = null
  let subcommandState: CommandNode['subcommand_state'] = 'none'
  if (executable && KNOWN_SUBCOMMANDS[executable]) {
    const candidate = argv[1] && !argv[1].startsWith('-') ? argv[1] : null
    subcommand = candidate
    if (!candidate) subcommandState = 'none'
    else subcommandState = KNOWN_SUBCOMMANDS[executable].has(candidate) ? 'known' : 'unresolved'
  }

  return emptyNode(raw, {
    argv,
    executable,
    subcommand,
    subcommand_state: subcommandState,
    flags,
    paths,
    path_unresolved: pathUnresolved,
  })
}

export function parseCommand(command: string): ParsedCommand {
  const raw = String(command ?? '').trim()
  const base = {
    nodes: [] as CommandNode[],
    diagnostics: [] as string[],
    normalized: '',
    fingerprint: '',
    parser_version: PARSER_VERSION,
  }
  if (!raw) {
    return { ...base, status: 'invalid', diagnostics: ['空命令'] }
  }

  const scanned = scan(raw)
  if (scanned.quoteError) {
    return { ...base, status: 'invalid', diagnostics: [scanned.quoteError] }
  }
  if (scanned.unsafe) {
    return {
      ...base,
      status: 'unresolved',
      nodes: [
        emptyNode(raw, {
          kind: scanned.unsafe.kind,
          opaque_reason: scanned.unsafe.reason,
        }),
      ],
      diagnostics: [scanned.unsafe.reason],
    }
  }

  const tokens = tokenize(raw)
  if (tokens.length === 0) {
    return { ...base, status: 'invalid', diagnostics: ['没有可执行命令'] }
  }
  const node = buildNode(raw, tokens)
  const normalized = node.argv.join(' ')
  const fingerprint = createHash('sha256').update(normalized).digest('hex')
  return {
    ...base,
    status: 'parsed',
    nodes: [node],
    normalized,
    fingerprint,
  }
}
