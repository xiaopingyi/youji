import { isSensitivePath, readonlyShellCommand } from './readonly'

/**
 * 只读命令放宽识别：
 * - 管道/分号/&& 串联时，每一段都必须是只读命令才整体放行；
 * - 覆盖常见诊断：docker ps/inspect/logs、docker compose ps/config、psql SELECT、curl GET 等；
 * - 命中敏感文件、密钥、环境变量或口令时单独标记 sensitive，强制走审批。
 */

export interface ReadonlyAnalysis {
  readOnly: boolean
  sensitive: boolean
  reason: string
}

const NEUTRAL_COMMANDS = new Set(['echo', 'printf', 'true', 'sleep', 'test', '['])

/** 纯读取命令：参数里出现引号包裹的 | 等字符不影响只读判断。 */
const SIMPLE_READONLY_BINS = new Set([
  'cat',
  'head',
  'tail',
  'ls',
  'stat',
  'du',
  'wc',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'df',
  'free',
  'uptime',
  'ps',
  'ss',
])

const DOCKER_READ_SUBCOMMANDS = new Set([
  'ps',
  'logs',
  'inspect',
  'stats',
  'version',
  'port',
  'top',
  'images',
  'info',
  'diff',
  'history',
])

const DOCKER_COMPOSE_READ = new Set(['ps', 'config', 'logs', 'version', 'images', 'top'])

const PSQL_READ_SQL =
  /^(?:select|with|show|explain|values|table)\b|^\\(?:l|dt|dv|dm|ds|d|du|dn|conninfo|encoding)\b/i

const PSQL_WRITE_WORDS =
  /\b(?:insert|update|delete|create|drop|alter|grant|revoke|truncate|copy|vacuum|reindex|refresh|call|do|import|set|reset|cluster|comment|security)\b/i

const SENSITIVE_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:printenv|env)\b(?:\s*$|\s*[|;])/, '读取环境变量可能暴露密钥'],
  [/\.Config\.Env\b|\bConfig\.Env\b/, 'docker inspect 会暴露容器环境变量'],
  [/\/proc\/[^/\s]+\/environ\b/, '读取进程环境变量'],
  [/\b(?:PGPASSWORD|PGPASS|MYSQL_PWD|REDISCLI_AUTH)\s*=/, '命令中包含数据库口令'],
  [/(?:password|passwd|token|secret|api[_-]?key)\s*=/i, '命令中包含凭据'],
  [/\/etc\/(?:shadow|gshadow|sudoers)/i, '读取系统凭据文件'],
]

const SENSITIVE_TOKEN =
  /(^|\/)(?:\.env(?:\.[\w.-]+)?|\.ssh|\.aws|\.gnupg|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|[^/]*(?:credential|secret)[^/]*|\.pgpass|\.netrc|kubeconfig)$/i

function basename(value: string): string {
  const clean = value.replace(/^['"]|['"]$/g, '')
  const parts = clean.split('/')
  return parts[parts.length - 1] ?? clean
}

function splitWords(segment: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: string | null = null
  for (const char of segment) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        words.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current) words.push(current)
  return words
}

function stripPrivilege(segment: string): string {
  let rest = segment.trim()
  while (/^sudo\b/.test(rest)) {
    rest = rest.replace(/^sudo\b/, '').trim()
    while (rest.startsWith('-')) {
      rest = rest.replace(/^-\S+\s*/, '').trim()
    }
  }
  return rest
}

function curlReadonly(args: string[]): boolean {
  const writeFlags = new Set([
    '-o',
    '-O',
    '--output',
    '--remote-name',
    '--remote-name-all',
    '-d',
    '--data',
    '--data-raw',
    '--data-binary',
    '--data-urlencode',
    '-F',
    '--form',
    '-T',
    '--upload-file',
    '--json',
    '-X',
    '--request',
  ])
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (!writeFlags.has(arg)) continue
    // 只允许把输出丢到 /dev/null。
    if (arg === '-o' && (args[index + 1] ?? '') === '/dev/null') continue
    return false
  }
  const urls = args.filter((arg) => /^https?:\/\//i.test(arg))
  return urls.length === 1
}

function psqlReadonly(args: string[]): boolean {
  if (args.includes('-f') || args.includes('--file') || args.includes('-o') || args.includes('--output')) {
    return false
  }
  if (args.includes('-l') || args.includes('--list')) return true
  let sql: string | null = null
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === '-c' || arg === '--command') {
      sql = args[index + 1] ?? ''
      break
    }
    // -Atc "SELECT ..." 这类组合短参
    if (/^-[A-Za-z]*c$/.test(arg)) {
      sql = args[index + 1] ?? ''
      break
    }
  }
  if (sql === null) return false
  const text = sql.trim()
  return PSQL_READ_SQL.test(text) && !PSQL_WRITE_WORDS.test(text)
}

function dockerReadonly(args: string[]): boolean {
  const sub = args[0]
  if (!sub) return false
  if (sub === 'stats') return args.includes('--no-stream')
  if (DOCKER_READ_SUBCOMMANDS.has(sub)) return true
  if (sub === 'image') return ['ls', 'inspect', 'history'].includes(args[1] ?? '')
  if (sub === 'volume' || sub === 'network') {
    return ['ls', 'inspect'].includes(args[1] ?? '')
  }
  if (sub === 'compose') return DOCKER_COMPOSE_READ.has(args[1] ?? '')
  if (sub === 'system') return ['df', 'info'].includes(args[1] ?? '')
  if (sub === 'exec') {
    const psqlIndex = args.findIndex((arg) => basename(arg) === 'psql')
    if (psqlIndex < 0) return false
    return psqlReadonly(args.slice(psqlIndex + 1))
  }
  return false
}

function segmentReadonly(segment: string): boolean {
  const clean = stripPrivilege(segment)
  if (!clean) return false
  if (/[<>`]|\$\(/.test(clean)) return false
  const words = splitWords(clean)
  if (words.length === 0) return false
  const bin = basename(words[0]!)
  const args = words.slice(1)
  if (NEUTRAL_COMMANDS.has(bin)) return true
  if (SIMPLE_READONLY_BINS.has(bin)) return true
  if (readonlyShellCommand(clean, { allowSudo: true })) return true
  if (bin === 'docker') return dockerReadonly(args)
  if (bin === 'psql') return psqlReadonly(args)
  if (bin === 'curl') return curlReadonly(args)
  if (bin === 'netstat' || bin === 'lsblk' || bin === 'vmstat' || bin === 'iostat') return true
  return false
}

/** 引号感知地按 |、||、&&、; 和换行切分顶层命令。 */
function splitSegments(text: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: string | null = null
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (quote) {
      if (char === '\\' && index + 1 < text.length) {
        current += char + text[index + 1]
        index += 1
        continue
      }
      if (char === quote) quote = null
      current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '|' || char === '&' || char === ';' || char === '\n') {
      segments.push(current)
      current = ''
      if ((char === '|' || char === '&') && text[index + 1] === char) index += 1
      continue
    }
    current += char
  }
  segments.push(current)
  return segments.map((segment) => segment.trim()).filter(Boolean)
}

function sensitiveReason(command: string): string | null {
  for (const token of command.split(/[\s'";|&]+/)) {
    if (!token) continue
    if (isSensitivePath(token) || SENSITIVE_TOKEN.test(token)) {
      return '访问敏感文件、密钥或凭据'
    }
  }
  for (const [pattern, reason] of SENSITIVE_PATTERNS) {
    if (pattern.test(command)) return reason
  }
  return null
}

/** 把命令归一成可分析的文本：忽略写入 /dev/null 的重定向与 2>&1。 */
function normalizeCommand(command: string): string {
  return command
    .replace(/\d?>>?\s*\/dev\/null\b/g, '')
    .replace(/2>&1/g, '')
    .trim()
}

export function analyzeShellReadonly(command: string): ReadonlyAnalysis {
  const text = normalizeCommand(command ?? '')
  if (!text) return { readOnly: false, sensitive: false, reason: '空命令' }
  const sensitive = sensitiveReason(text)
  if (sensitive) return { readOnly: false, sensitive: true, reason: sensitive }
  const segments = splitSegments(text)
  if (segments.length === 0) return { readOnly: false, sensitive: false, reason: '空命令' }
  if (!segments.every((segment) => segmentReadonly(segment))) {
    return { readOnly: false, sensitive: false, reason: '包含非只读命令' }
  }
  return { readOnly: true, sensitive: false, reason: '只读命令' }
}

/** 计划里所有命令都是只读且不含敏感内容时，无需人工审批。 */
export function planAllReadonly(commands: readonly string[]): ReadonlyAnalysis {
  for (const command of commands) {
    const analysis = analyzeShellReadonly(command)
    if (analysis.sensitive) return analysis
  }
  const results = commands.map((command) => analyzeShellReadonly(command))
  if (results.length > 0 && results.every((item) => item.readOnly)) {
    return { readOnly: true, sensitive: false, reason: '计划全部为只读命令' }
  }
  return { readOnly: false, sensitive: false, reason: '计划包含写操作' }
}
