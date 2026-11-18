import {
  CONTENT_READERS,
  globMayHitSensitive,
  isSensitivePath,
  readonlyShellCommand,
  simpleCommandArgsReadonly,
} from './readonly'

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
  let started = false
  let quote: string | null = null
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!
    if (quote === "'") {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (quote === '"') {
      if (char === '\\' && '$`"\\\n'.includes(segment[index + 1] ?? '')) {
        current += segment[index + 1]
        index += 1
      } else if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '\\' && index + 1 < segment.length) {
      current += segment[index + 1]
      started = true
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started) {
        words.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (started) words.push(current)
  return words
}

/** 单引号之外的 $VAR / ${VAR} / $(...) 展开值无法静态确认。 */
function hasExpansion(segment: string): boolean {
  let quote: string | null = null
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!
    if (quote === "'") {
      if (char === "'") quote = null
      continue
    }
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === '"') quote = quote ? null : '"'
    else if (char === "'" && !quote) quote = "'"
    else if (char === '$' && /[A-Za-z_{(0-9@*#?!$-]/.test(segment[index + 1] ?? '')) return true
  }
  return false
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

// curl 中带参数的短选项：出现在组合短参里时，其后的字符都是参数值。
const CURL_SHORT_WITH_VALUE = new Set([...'AbcCdDeEFHKmoPQrtTuUwxXyYz'])
// 会写本地文件、上传数据、改变请求方法或读取配置的短选项。
const CURL_SHORT_WRITE = new Set([...'cdDFKoOQTX'])
const CURL_LONG_WRITE =
  /^--(?:output|output-dir|create-dirs|remote-name|remote-name-all|remote-header-name|data|form|upload-file|json|request|config|cookie-jar|dump-header|trace|trace-ascii|libcurl|stderr|quote|etag-save|hsts|alt-svc|variable|expand-)/

function curlValueSafe(flag: string, value: string | undefined): boolean {
  // -o /dev/null、-D - 只是丢弃或打印到标准输出。
  return (flag === 'o' || flag === 'D') && (value === '/dev/null' || (flag === 'D' && value === '-'))
}

function curlReadonly(args: string[]): boolean {
  const urls: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg.startsWith('@')) return false
    if (arg.startsWith('--')) {
      const name = arg.split('=')[0]!
      if (CURL_LONG_WRITE.test(name)) {
        const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[index + 1]
        if (name === '--output' && value === '/dev/null') {
          if (!arg.includes('=')) index += 1
          continue
        }
        return false
      }
      // --cookie 的值不含 = 时是从文件读取 Cookie 并发送。
      if (name === '--cookie') {
        const value = arg.includes('=') ? arg.slice(name.length + 1) : args[index + 1]
        if (!value?.includes('=')) return false
        if (!arg.includes('=')) index += 1
      }
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let position = 1; position < arg.length; position += 1) {
        const flag = arg[position]!
        if (!CURL_SHORT_WITH_VALUE.has(flag)) {
          if (CURL_SHORT_WRITE.has(flag)) return false
          continue
        }
        const attached = arg.slice(position + 1)
        const value = attached || args[index + 1]
        if (!attached) index += 1
        if (value?.startsWith('@')) return false
        if (flag === 'b' && !(value ?? '').includes('=')) return false
        if (CURL_SHORT_WRITE.has(flag) && !curlValueSafe(flag, value)) return false
        break
      }
      continue
    }
    if (/^https?:\/\//i.test(arg)) urls.push(arg)
  }
  return urls.length === 1
}

// 只读查询中仍会改动状态、读写服务器文件或阻塞的函数与子句。
const PSQL_SIDE_EFFECTS =
  /\b(?:pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_switch_wal|pg_promote|pg_create_\w+|pg_drop_\w+|pg_read_file|pg_read_binary_file|pg_ls_\w+|pg_stat_file|pg_file_\w+|pg_logical_\w+|pg_replication_\w+|pg_advisory\w*|pg_sleep\w*|lo_\w+|set_config|setval|nextval|dblink\w*|query_to_xml\w*|copy)\s*\(|\binto\b|\bfor\s+(?:update|share|no\s+key\s+update|key\s+share)\b/i

const PSQL_META = /^\\(?:l|dt|dv|dm|ds|d|du|dn|conninfo|encoding)\+?(?:\s+[\w.*"]+)?\s*$/i

function psqlStatementReadonly(sql: string): boolean {
  const text = sql.trim()
  if (!text) return false
  if (text.startsWith('\\')) return PSQL_META.test(text)
  if (text.includes('\\')) return false
  const statements = text
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean)
  return (
    statements.length > 0 &&
    statements.every(
      (statement) =>
        PSQL_READ_SQL.test(statement) &&
        !PSQL_WRITE_WORDS.test(statement) &&
        !PSQL_SIDE_EFFECTS.test(statement),
    )
  )
}

// 会读写本地文件或执行脚本的 psql 选项。
const PSQL_FILE_SHORT = new Set([...'foL'])
const PSQL_LONG_FILE = /^--(?:file|output|log-file)(?:=|$)/
// psql 中带参数的短选项。
const PSQL_SHORT_WITH_VALUE = new Set([...'cdfFhLopPRTUv'])

function psqlReadonly(args: string[]): boolean {
  const statements: string[] = []
  let list = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg.startsWith('--')) {
      if (PSQL_LONG_FILE.test(arg)) return false
      if (arg === '--list') list = true
      if (arg === '--command' || arg.startsWith('--command=')) {
        statements.push(arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (args[index + 1] ?? ''))
        if (!arg.includes('=')) index += 1
      }
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let position = 1; position < arg.length; position += 1) {
        const flag = arg[position]!
        if (PSQL_FILE_SHORT.has(flag)) return false
        if (flag === 'l') list = true
        if (!PSQL_SHORT_WITH_VALUE.has(flag)) continue
        const attached = arg.slice(position + 1)
        const value = attached || (args[index + 1] ?? '')
        if (!attached) index += 1
        if (flag === 'c') statements.push(value)
        break
      }
    }
  }
  if (statements.length === 0) return list
  return statements.every(psqlStatementReadonly)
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
  if (hasExpansion(clean)) return false
  const words = splitWords(clean)
  if (words.length === 0) return false
  const bin = basename(words[0]!)
  const args = words.slice(1)
  if (NEUTRAL_COMMANDS.has(bin)) return true
  if (SIMPLE_READONLY_BINS.has(bin)) return simpleCommandArgsReadonly(bin, args)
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

function wordCandidates(word: string): string[] {
  const candidates = [word]
  const assignment = word.indexOf('=')
  if (assignment > 0) candidates.push(word.slice(assignment + 1))
  if (word.startsWith('@')) candidates.push(word.slice(1))
  return candidates
}

function sensitiveReason(command: string): string | null {
  const tokens = new Set(command.split(/[\s'";|&]+/))
  // 按 Shell 规则去掉引号与转义后再判断，避免 .ss""h、id_rs\a 这类拼接绕过。
  for (const segment of splitSegments(command)) {
    const words = splitWords(stripPrivilege(segment))
    const reader = CONTENT_READERS.has(basename(words[0] ?? ''))
    for (const word of words) {
      for (const candidate of wordCandidates(word)) {
        tokens.add(candidate)
        if (reader && globMayHitSensitive(candidate)) return '通配符可能读取敏感文件'
      }
    }
  }
  for (const token of tokens) {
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
