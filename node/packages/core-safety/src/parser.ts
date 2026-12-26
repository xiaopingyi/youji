import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Language, Parser, type Node as SyntaxNode } from 'web-tree-sitter'

import { emptyNode, PARSER_VERSION, type CommandNode, type ParsedCommand } from './types'

const MAX_COMMAND_BYTES = 8192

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

let bashParser: Parser | null = null
let initPromise: Promise<boolean> | null = null

function locateWasmFiles(wasmDir?: string): { runtime: string; bash: string } | null {
  const here = (() => {
    try {
      return dirname(fileURLToPath(import.meta.url))
    } catch {
      return process.cwd()
    }
  })()
  const candidates: Array<{ runtime: string; bash: string }> = []
  const explicitDir = wasmDir ?? process.env.OPS_AGENT_WASM_DIR
  if (explicitDir) {
    candidates.push({
      runtime: resolve(explicitDir, 'web-tree-sitter.wasm'),
      bash: resolve(explicitDir, 'tree-sitter-bash.wasm'),
    })
  }
  // 打包产物（dist/server.mjs 同级 dist/wasm/）
  candidates.push({
    runtime: resolve(here, 'wasm', 'web-tree-sitter.wasm'),
    bash: resolve(here, 'wasm', 'tree-sitter-bash.wasm'),
  })
  // Monorepo 开发与 Vitest（node/node_modules/）
  for (const base of [
    resolve(here, '..', '..', '..', 'node_modules'),
    resolve(here, '..', '..', '..', '..', 'node_modules'),
    resolve(process.cwd(), 'node_modules'),
    resolve(process.cwd(), 'node', 'node_modules'),
  ]) {
    candidates.push({
      runtime: resolve(base, 'web-tree-sitter', 'web-tree-sitter.wasm'),
      bash: resolve(base, 'tree-sitter-bash', 'tree-sitter-bash.wasm'),
    })
  }
  for (const pair of candidates) {
    if (existsSync(pair.runtime) && existsSync(pair.bash)) return pair
  }
  return null
}

/**
 * 初始化 web-tree-sitter + tree-sitter-bash.wasm 单例解析器。
 * 幂等、可安全重复调用；进程启动与测试 setup 时 await 一次后，parseCommand 即可同步走真实 Bash AST。
 */
export async function initBashParser(options: { wasmDir?: string } = {}): Promise<boolean> {
  if (bashParser) return true
  if (initPromise !== null) return initPromise
  initPromise = (async () => {
    const files = locateWasmFiles(options.wasmDir)
    if (!files) {
      initPromise = null
      return false
    }
    try {
      await Parser.init({
        locateFile: () => files.runtime,
      })
      const bashLanguage = await Language.load(files.bash)
      const parser = new Parser()
      parser.setLanguage(bashLanguage)
      bashParser = parser
      return true
    } catch {
      initPromise = null
      return false
    }
  })()
  return initPromise
}

export function isTreeSitterReady(): boolean {
  return bashParser !== null
}

// 模块加载时非阻塞预热（避免顶层 await 破坏 esbuild 打包产物格式判定）。
void initBashParser()

const DANGEROUS_ENV_VAR_NAMES = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_DEBUG',
  'LD_PROFILE',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'PATH',
  'BASH_ENV',
  'ENV',
  'IFS',
  'CDPATH',
  'PROMPT_COMMAND',
  'SHELLOPTS',
  'BASHOPTS',
  'ZDOTDIR',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'NODE_OPTIONS',
  'PERL5OPT',
  'PERL5LIB',
  'RUBYOPT',
  'RUBYLIB',
])

const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string'])
const SUDO_VALUE_FLAGS = new Set(['-u', '--user', '-g', '--group', '-p', '--prompt', '-C', '--close-from', '-h', '--host', '-r', '--role', '-t', '--type'])

function isDangerousEnvAssignment(text: string): boolean {
  const eq = text.indexOf('=')
  if (eq <= 0) return false
  const name = text.slice(0, eq)
  return DANGEROUS_ENV_VAR_NAMES.has(name)
}

function stripPrefixes(tokens: string[]): string[] {
  let index = 0
  let changed = true
  while (changed && index < tokens.length) {
    changed = false
    const token = tokens[index]
    if (token === 'sudo') {
      index += 1
      while (index < tokens.length && tokens[index]?.startsWith('-')) {
        const flag = tokens[index]!
        index += 1
        if (SUDO_VALUE_FLAGS.has(flag) && index < tokens.length) index += 1
      }
      changed = true
    } else if (token === 'env') {
      index += 1
      while (index < tokens.length) {
        const next = tokens[index]!
        if (next === '--') {
          index += 1
          break
        }
        if (ENV_VALUE_FLAGS.has(next)) {
          index += 2
          continue
        }
        if (next.startsWith('-')) {
          index += 1
          continue
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
          index += 1
          continue
        }
        break
      }
      changed = true
    } else if (token === 'command') {
      index += 1
      while (index < tokens.length && tokens[index]?.startsWith('-')) {
        const flag = tokens[index]!
        index += 1
        if (flag === '--') break
      }
      changed = true
    } else if (token === 'nohup' || token === 'time') {
      index += 1
      changed = true
    } else if (token === 'nice') {
      index += 1
      if (tokens[index] === '-n' && index + 1 < tokens.length) index += 2
      else if (tokens[index]?.startsWith('-')) index += 1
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

const PURE_ARITHMETIC_TYPES = new Set([
  'arithmetic_expansion',
  'binary_expression',
  'unary_expression',
  'parenthesized_expression',
  'ternary_expression',
  'number',
  'variable_name',
])

function isSafeArithmeticNode(node: SyntaxNode): boolean {
  const stack: SyntaxNode[] = [node]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (current.type === 'ERROR' || current.isMissing) return false
    if (current.isNamed && !PURE_ARITHMETIC_TYPES.has(current.type)) return false
    for (let i = 0; i < current.childCount; i += 1) {
      const child = current.child(i)
      if (child) stack.push(child)
    }
  }
  return true
}

function unescapeWord(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && i + 1 < text.length) {
      out += text[i + 1]
      i += 1
    } else {
      out += text[i]
    }
  }
  return out
}

function unescapeDoubleQuoted(text: string): string {
  const inner =
    text.startsWith('"') && text.endsWith('"') && text.length >= 2 ? text.slice(1, -1) : text
  let out = ''
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!
      if (next === '"' || next === '\\' || next === '$' || next === '`') {
        out += next
        i += 1
        continue
      }
    }
    out += inner[i]
  }
  return out
}

function extractTokenText(node: SyntaxNode): string {
  switch (node.type) {
    case 'raw_string':
      return node.text.startsWith("'") && node.text.endsWith("'") && node.text.length >= 2
        ? node.text.slice(1, -1)
        : node.text
    case 'string':
      return unescapeDoubleQuoted(node.text)
    case 'ansi_c_string':
      return node.text.startsWith("$'") && node.text.endsWith("'") && node.text.length >= 3
        ? node.text.slice(2, -1)
        : node.text
    case 'concatenation': {
      let combined = ''
      for (let i = 0; i < node.namedChildCount; i += 1) {
        const child = node.namedChild(i)
        if (child) combined += extractTokenText(child)
      }
      return combined
    }
    case 'command_name': {
      const first = node.namedChild(0)
      return first ? extractTokenText(first) : unescapeWord(node.text)
    }
    case 'word':
      return unescapeWord(node.text)
    default:
      return node.text
  }
}

function inspectTreeForUnsafe(root: SyntaxNode): {
  invalid: string | null
  unsafe: { reason: string; kind: string } | null
} {
  if (root.hasError) {
    return { invalid: '命令语法错误或引号未闭合', unsafe: null }
  }
  const stack: SyntaxNode[] = [root]
  let unsafe: { reason: string; kind: string } | null = null

  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'ERROR' || node.isMissing) {
      return { invalid: '命令语法错误或未闭合', unsafe: null }
    }
    if (!unsafe) {
      switch (node.type) {
        case 'command_substitution':
          unsafe = { reason: '命令替换 $(...)，无法静态确认', kind: 'substitution' }
          break
        case 'process_substitution':
          unsafe = { reason: '进程替换，无法静态确认', kind: 'substitution' }
          break
        case 'simple_expansion':
        case 'expansion':
          unsafe = { reason: '变量展开，无法静态确认', kind: 'variable' }
          break
        case 'brace_expansion':
        case 'brace_expression':
          unsafe = { reason: '花括号展开，无法静态确认', kind: 'brace' }
          break
        case 'concatenation': {
          // tree-sitter-bash 会把 /etc/{shadow,passwd} 拆成 concatenation 下的多个 word 子节点；
          // 仅拼接未加引号的 word 子节点检测花括号展开，避免误伤引号内 Go 模板。
          let unquoted = ''
          for (let i = 0; i < node.namedChildCount; i += 1) {
            const child = node.namedChild(i)
            if (child?.type === 'word') unquoted += child.text
          }
          if (/(?:^|[^\\])\{[^}]*(?:,|\.\.)[^}]*\}/.test(unquoted)) {
            unsafe = { reason: '花括号展开，无法静态确认', kind: 'brace' }
          }
          break
        }
        case 'word':
          if (/(?:^|[^\\])\{[^}]*(?:,|\.\.)[^}]*\}/.test(node.text)) {
            unsafe = { reason: '花括号展开，无法静态确认', kind: 'brace' }
          }
          break
        case 'variable_assignment':
          if (isDangerousEnvAssignment(node.text)) {
            unsafe = { reason: '危险环境变量赋值，无法静态确认', kind: 'env_override' }
          }
          break
        case 'arithmetic_expansion':
          if (!isSafeArithmeticNode(node)) {
            unsafe = { reason: '算术展开内包含动态求值，无法静态确认', kind: 'arithmetic' }
          }
          break
        case 'pipeline':
          unsafe = { reason: '管道或命令串联，无法静态确认', kind: 'pipeline' }
          break
        case 'list':
        case '&':
          unsafe = { reason: '命令串联或后台执行，无法静态确认', kind: 'chain' }
          break
        case 'file_redirect':
        case 'heredoc_redirect':
        case 'herestring_redirect':
        case 'redirected_statement':
          unsafe = { reason: '重定向，无法静态确认', kind: 'redirect' }
          break
        case 'subshell':
        case 'compound_statement':
        case 'function_definition':
        case 'if_statement':
        case 'for_statement':
        case 'c_style_for_statement':
        case 'while_statement':
        case 'case_statement':
        case 'test_command':
        case 'negated_command':
        case 'declaration_command':
          unsafe = { reason: '子 shell 或控制结构，无法静态确认', kind: 'group' }
          break
        default:
          break
      }
    }
    for (let i = node.childCount - 1; i >= 0; i -= 1) {
      const child = node.child(i)
      if (child) stack.push(child)
    }
  }
  return { invalid: null, unsafe }
}

function parseWithTreeSitter(
  parser: Parser,
  raw: string,
  base: Omit<ParsedCommand, 'status'>,
): ParsedCommand {
  if (raw.includes('\0')) {
    return { ...base, status: 'invalid', diagnostics: ['命令包含非法空字节'] }
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_COMMAND_BYTES) {
    return { ...base, status: 'invalid', diagnostics: [`命令超过 ${MAX_COMMAND_BYTES} 字节上限`] }
  }
  const tree = parser.parse(raw)
  if (!tree) {
    return { ...base, status: 'invalid', diagnostics: ['Bash 语法树解析失败'] }
  }
  try {
    const root = tree.rootNode
    const checked = inspectTreeForUnsafe(root)
    if (checked.invalid) {
      return { ...base, status: 'invalid', diagnostics: [checked.invalid] }
    }
    if (checked.unsafe) {
      return {
        ...base,
        status: 'unresolved',
        nodes: [
          emptyNode(raw, {
            kind: checked.unsafe.kind,
            opaque_reason: checked.unsafe.reason,
          }),
        ],
        diagnostics: [checked.unsafe.reason],
      }
    }

    const statements: SyntaxNode[] = []
    for (let i = 0; i < root.namedChildCount; i += 1) {
      const child = root.namedChild(i)
      if (!child || child.type === 'comment') continue
      statements.push(child)
    }
    if (statements.length === 0) {
      return { ...base, status: 'invalid', diagnostics: ['没有可执行命令'] }
    }
    if (statements.length > 1) {
      const reason = '多条命令串联，无法静态确认'
      return {
        ...base,
        status: 'unresolved',
        nodes: [emptyNode(raw, { kind: 'chain', opaque_reason: reason })],
        diagnostics: [reason],
      }
    }
    const stmt = statements[0]!
    if (stmt.type !== 'command') {
      const reason = `非简单命令节点（${stmt.type}），无法静态确认`
      return {
        ...base,
        status: 'unresolved',
        nodes: [emptyNode(raw, { kind: stmt.type, opaque_reason: reason })],
        diagnostics: [reason],
      }
    }

    const tokens: string[] = []
    for (let i = 0; i < stmt.namedChildCount; i += 1) {
      const child = stmt.namedChild(i)
      if (!child) continue
      if (child.type === 'variable_assignment') {
        tokens.push(child.text)
        continue
      }
      tokens.push(extractTokenText(child))
    }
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
  } finally {
    tree.delete()
  }
}

// ---------------------------------------------------------------------------
// 冷启动同步兜底扫描器（仅在 initBashParser() 尚未完成时使用，行为与 AST 保持 fail-closed 对齐）
// ---------------------------------------------------------------------------

interface ScanResult {
  unsafe: { reason: string; kind: string } | null
  quoteError: string | null
}

function scanFallback(command: string): ScanResult {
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
      let end = -1
      for (let cursor = index + 2; cursor < command.length; cursor += 1) {
        if (command[cursor] === '\\') {
          cursor += 1
          continue
        }
        if (command[cursor] === "'") {
          end = cursor
          break
        }
      }
      if (end < 0) return { unsafe: null, quoteError: '引号未闭合' }
      index = end
      continue
    }
    if (command.startsWith('$((', index)) {
      const end = command.indexOf('))', index + 3)
      if (end < 0) return { unsafe: null, quoteError: '算术展开未闭合' }
      const inner = command.slice(index + 3, end)
      if (!/^[0-9a-zA-Z_+\-*/%() \t&|^~<>!=?:,]*$/.test(inner)) {
        return {
          unsafe: { reason: '算术展开内包含动态求值或命令替换，无法静态确认', kind: 'arithmetic' },
          quoteError: null,
        }
      }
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

function tokenizeFallback(command: string): string[] {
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

  if (bashParser) {
    return parseWithTreeSitter(bashParser, raw, base)
  }

  const scanned = scanFallback(raw)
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

  const tokens = tokenizeFallback(raw)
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
