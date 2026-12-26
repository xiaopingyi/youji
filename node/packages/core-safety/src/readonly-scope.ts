import {
  CONTENT_READERS,
  globMayHitSensitive,
  hasUnquotedBraces,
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
  'readlink',
  'findmnt',
  'lsblk',
  'blkid',
  'jq',
  'getent',
  'dig',
  'nslookup',
  'host',
  'hostname',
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

const DOCKER_COMPOSE_READ = new Set(['ps', 'logs', 'version', 'images', 'top'])

const PSQL_READ_SQL =
  /^(?:select|with|show|explain|values|table)\b|^\\(?:l|dt|dv|dm|ds|d|du|dn|conninfo|encoding)\b/i

const PSQL_WRITE_WORDS =
  /\b(?:insert|update|delete|create|drop|alter|grant|revoke|truncate|copy|vacuum|reindex|refresh|call|do|import|set|reset|cluster|comment|security)\b/i

const SENSITIVE_PATTERNS: Array<[RegExp, string]> = [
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
  if (sub === 'inspect') {
    const hasFormat = args.some(
      (arg) =>
        arg === '-f' ||
        arg === '--format' ||
        arg.startsWith('--format=') ||
        arg.startsWith('-f='),
    )
    if (!hasFormat) return false
    if (args.some((arg) => /\.?Config\.Env\b/i.test(arg))) return false
    return true
  }
  if (DOCKER_READ_SUBCOMMANDS.has(sub)) return true
  if (sub === 'image') return ['ls', 'inspect', 'history'].includes(args[1] ?? '')
  if (sub === 'volume' || sub === 'network') {
    return ['ls', 'inspect'].includes(args[1] ?? '')
  }
  if (sub === 'compose') {
    // docker compose config 默认会展开并打印 .env 明文密钥，除非显式 --no-interpolate，否则强制审批。
    if (args[1] === 'config') return args.includes('--no-interpolate')
    return DOCKER_COMPOSE_READ.has(args[1] ?? '')
  }
  if (sub === 'system') return ['df', 'info'].includes(args[1] ?? '')
  if (sub === 'exec') {
    const psqlIndex = args.findIndex((arg) => basename(arg) === 'psql')
    if (psqlIndex >= 0) return psqlReadonly(args.slice(psqlIndex + 1))
    // docker exec <容器> <只读命令>：容器内只读操作同样安全。
    const flagArgs = new Set(['-i', '-t', '-it', '-ti', '--interactive', '--tty'])
    let cursor = 1
    while (cursor < args.length && (args[cursor]!.startsWith('-') || flagArgs.has(args[cursor]!))) {
      cursor += 1
    }
    const inner = args.slice(cursor + 1)
    return inner.length > 0 && segmentReadonly(inner.map(shellQuoteWord).join(' '))
  }
  return false
}

/**
 * 去掉只影响错误处理的 shell 选项（set -e / -u / -o pipefail），它们不改变系统状态。
 * 只匹配纯选项形式，`set` 用于其它用途时保持原样由后续判定拒绝。
 */
function stripShellOptions(text: string): string {
  return text.replace(
    /(^|[;&|()\n]\s*)set\s+(?:-[eux]+\s*)*-(?:o\s+)?(?:pipefail|errexit|nounset|xtrace)\b\s*/g,
    '$1',
  ).replace(/(^|[;&|()\n]\s*)set\s+-[eux]+\s*/g, '$1')
}

/** 把只读的 $(...) 子命令替换为占位符；内部有写操作则整体放弃。 */
function expandSubstitutions(text: string, depth = 0): string | null {
  if (depth > 3) return null
  let out = ''
  let index = 0
  while (index < text.length) {
    const char = text[index]!
    if (char === '`') return null
    if (char === '$' && text[index + 1] === '(') {
      let level = 1
      let cursor = index + 2
      let quote: string | null = null
      while (cursor < text.length && level > 0) {
        const current = text[cursor]!
        if (quote) {
          if (current === quote) quote = null
        } else if (current === '"' || current === "'") {
          quote = current
        } else if (current === '(') {
          level += 1
        } else if (current === ')') {
          level -= 1
        }
        cursor += 1
      }
      if (level !== 0) return null
      const inner = analyzeShellReadonlyDepth(text.slice(index + 2, cursor - 1), depth + 1)
      if (!inner.readOnly || inner.sensitive) return null
      out += '__sub__'
      index = cursor
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** 简单 for 循环：把循环体展开成顺序命令，循环变量替换为字面量占位。 */
function expandForLoops(text: string): string | null {
  let failed = false
  const strip = (body: string, variable: string) =>
    String(body).replace(new RegExp(`\\$\\{?${variable}\\}?`, 'g'), 'x')
  // while read 循环：变量值来自前面的管道，逐个展开不可知，按一次占位校验循环体。
  let piped = text.replace(
    /while\s+[^;]*?read\s+(?:-[a-z]+\s+)*([A-Za-z_]\w*)[^;]*;\s*do\s+([\s\S]*?)\s*;?\s*done\b/g,
    (_match, variable: string, body: string) => strip(body, variable),
  )
  const expanded = piped.replace(
    /for\s+([A-Za-z_]\w*)\s+in\s+([^;]+?)\s*;\s*do\s+([\s\S]*?)\s*;?\s*done\b/g,
    (_match, variable: string, words: string, body: string) => {
      if (/\$\(|`|\$\{/.test(words)) {
        failed = true
        return ''
      }
      return strip(body, variable)
    },
  )
  return failed ? null : expanded
}

/** 先尝试子命令展开再展开循环；循环体内含 $f 时反过来先展开循环。 */
function expandForAnalysis(text: string, depth: number): { text: string } | { error: string } {
  const substituted = expandSubstitutions(text, depth)
  if (substituted !== null) {
    const looped = expandForLoops(substituted)
    return looped === null ? { error: '循环无法确认只读' } : { text: looped }
  }
  const looped = expandForLoops(text)
  if (looped === null) return { error: '循环无法确认只读' }
  const retried = expandSubstitutions(looped, depth)
  return retried === null ? { error: '子命令无法确认只读' } : { text: retried }
}

function crontabReadonly(args: string[]): boolean {
  const list = args.filter((arg) => !arg.startsWith('-'))
  if (list.some((arg) => !/^-?(?:-u|$)/.test(arg))) return false
  // 只有 -l（列出）是只读；-e/-r/-i 会修改或删除。
  return args.includes('-l')
}

function ufwReadonly(args: string[]): boolean {
  return args[0] === 'status'
}

function fail2banReadonly(args: string[]): boolean {
  if (args[0] === 'status') return true
  if (['--version', '-V'].includes(args[0] ?? '')) return true
  // get <jail> <parameter> 也是只读；set/start/stop/reload 会修改状态。
  return args[0] === 'get' && args.length >= 3
}

function commandReadonly(args: string[]): boolean {
  return ['-v', '-V'].includes(args[0] ?? '')
}

function sedScriptSafe(script: string): boolean {
  // GNU sed 的 e 命令（1e id / $e / s/.../.../e）、w/W 写文件与 r/R 读文件均不可视为只读。
  if (/(?:^|[;:\n\s0-9$,/!~])e(?:\s|$|;)/.test(script)) return false
  if (/\/[a-zA-Z0-9]*e[a-zA-Z0-9]*(?:\s|$|;)/.test(script)) return false
  if (/(?:^|[;:\n\s0-9$,/!~])[wWrR]\s+\S/.test(script)) return false
  if (/\/[a-zA-Z0-9]*w\s+\S/.test(script)) return false
  return true
}

function sedReadonly(args: string[]): boolean {
  const scripts: string[] = []
  let hasExplicitScript = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === '--') break
    if (arg === '--in-place' || arg.startsWith('--in-place=')) return false
    if (arg === '-f' || arg === '--file' || arg.startsWith('--file=')) return false
    if (arg === '-e' || arg === '--expression') {
      hasExplicitScript = true
      const next = args[index + 1]
      if (!next) return false
      scripts.push(next)
      index += 1
      continue
    }
    if (arg.startsWith('--expression=')) {
      hasExplicitScript = true
      scripts.push(arg.slice('--expression='.length))
      continue
    }
    if (arg.startsWith('-') && !arg.startsWith('--')) {
      const flags = arg.slice(1)
      if (flags.includes('i') || flags.includes('f')) return false
      const eIndex = flags.indexOf('e')
      if (eIndex >= 0) {
        hasExplicitScript = true
        const attached = flags.slice(eIndex + 1)
        const expr = attached || args[index + 1]
        if (!expr) return false
        scripts.push(expr)
        if (!attached) index += 1
      }
      continue
    }
    if (!hasExplicitScript && scripts.length === 0) {
      scripts.push(arg)
    }
  }
  if (scripts.length === 0) return false
  return scripts.every(sedScriptSafe)
}

function awkReadonly(args: string[]): boolean {
  if (args.some((arg) => arg.startsWith('-f'))) return false
  const program = args.find((arg) => !arg.startsWith('-') && arg !== '-')
  if (!program) return false
  // awk 可通过 system()/getline/close()/双引号管道或重定向执行外部程序；
  // NR>1 之类的比较运算不是重定向。
  if (/system\s*\(|getline|close\s*\(|\bENVIRON\b|"/.test(program)) return false
  return !/>>|>\s*["'/]|\|\s*"/.test(program)
}

function iptablesReadonly(args: string[]): boolean {
  const list = args.some((arg) => ['-L', '--list', '-S', '--list-rules'].includes(arg))
  if (!list) return false
  return !args.some(
    (arg) =>
      /^-(?:A|I|D|R|F|X|P|N|E|Z|W)$/.test(arg) ||
      /^--(?:append|insert|delete|replace|flush|policy|new-chain|delete-chain|zero)$/.test(arg),
  )
}

function nftReadonly(args: string[]): boolean {
  const first = args.find((arg) => !arg.startsWith('-'))
  return first === 'list'
}

function sshdReadonly(args: string[]): boolean {
  return args.some((arg) => ['-T', '-t', '-V'].includes(arg))
}

function hostnamectlReadonly(args: string[]): boolean {
  if (args.some((arg) => arg.startsWith('set-'))) return false
  const first = args.find((arg) => !arg.startsWith('-'))
  return first === undefined || first === 'status'
}

function timedatectlReadonly(args: string[]): boolean {
  if (args.some((arg) => arg.startsWith('set-'))) return false
  const first = args.find((arg) => !arg.startsWith('-'))
  return (
    first === undefined ||
    ['show', 'status', 'timesync-status', 'list-timezones'].includes(first)
  )
}

function opensslReadonly(args: string[]): boolean {
  const sub = args[0]
  if (sub !== 'x509' && sub !== 's_client' && sub !== 'version' && sub !== 'verify') return false
  // 任何写文件或生成密钥的参数都不能视为只读。
  if (args.some((arg) => /^-(?:out|keyout|CAcreateserial|CAserial|extfile|extensions)$/.test(arg))) {
    return false
  }
  return true
}

function segmentReadonly(segment: string): boolean {
  const clean = stripPrivilege(segment)
  if (!clean) return false
  // 单引号内的 > < 是程序文本（如 awk 的 NR>1），不是 Shell 重定向。
  const structure = clean.replace(/'[^']*'/g, "''")
  if (/[<>`]|\$\(/.test(structure)) return false
  if (hasExpansion(clean)) return false
  const words = splitWords(clean)
  if (words.length === 0) return false
  const bin = basename(words[0]!)
  const args = words.slice(1)
  if (bin === 'env' || bin === 'printenv') return false
  if (NEUTRAL_COMMANDS.has(bin)) return true
  if (SIMPLE_READONLY_BINS.has(bin)) return simpleCommandArgsReadonly(bin, args)
  if (readonlyShellCommand(clean, { allowSudo: true })) return true
  if (bin === 'docker') return dockerReadonly(args)
  if (bin === 'psql') return psqlReadonly(args)
  if (bin === 'curl') return curlReadonly(args)
  if (bin === 'netstat' || bin === 'vmstat' || bin === 'iostat') return true
  if (bin === 'crontab') return crontabReadonly(args)
  if (bin === 'ufw') return ufwReadonly(args)
  if (bin === 'fail2ban-client') return fail2banReadonly(args)
  if (bin === 'iptables' || bin === 'ip6tables') return iptablesReadonly(args)
  if (bin === 'command') return commandReadonly(args)
  if (['id', 'whoami', 'groups', 'uname', 'which'].includes(bin)) return true
  if (bin === 'awk') return awkReadonly(args)
  if (bin === 'sed') return sedReadonly(args)
  if (bin === 'nft') return nftReadonly(args)
  if (bin === 'sshd') return sshdReadonly(args)
  if (bin === 'hostnamectl') return hostnamectlReadonly(args)
  if (bin === 'timedatectl') return timedatectlReadonly(args)
  if (bin === 'openssl') return opensslReadonly(args)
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
      if (quote === '"' && char === '\\' && index + 1 < text.length) {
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
    const binary = basename(words[0] ?? '')
    if (binary === 'env' || binary === 'printenv') {
      return '读取环境变量可能暴露密钥'
    }
    const reader = CONTENT_READERS.has(binary)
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
    .replace(/\$\?/g, '0')
    .trim()
}

/** 把参数重新拼成可被 splitWords 还原的命令片断。 */
function shellQuoteWord(word: string): string {
  return /[\s'"]/.test(word) ? `'${word.replace(/'/g, `'\\''`)}'` : word
}

/**
 * 只读批处理脚本：Qoder 式的“一条命令拿回一类信息”。逐条白名单太碎，
 * 这里用写操作特征做拒绝式判定：只要没有写操作、提权、上传下载、解释器内联代码，
 * 就视为只读批处理。灾难级命令仍由命令策略单独拦截。
 */
const SCRIPT_WRITE_PATTERN =
  /\b(?:rm|mv|cp|tee|dd|truncate|shred|install|mkdir|rmdir|touch|chmod|chown|chgrp|ln|kill|pkill|killall|mount|umount|swapoff|useradd|usermod|userdel|groupadd|passwd|visudo|swapon(?!\s+--show))\b|\bsystemctl\b[^;&|\n]*\b(?:start|stop|restart|reload|try-restart|force-reload|enable|disable|mask|unmask|daemon-reload|set-|edit|link)\b|\bservice\s+\S+\s+(?:start|stop|restart|reload)\b|\bdocker\b[^;&|\n]*\b(?:rm|rmi|stop|start|restart|kill|run|create|update|cp|push)\b|\bdocker\b[^;&|\n]*\bcompose\b[^;&|\n]*\b(?:up|down|restart|pull|build|start|stop|rm|exec)\b|\b(?:podman|crictl)\b[^;&|\n]*\b(?:rm|rmi|rmp|stop|stopp|start|restart|kill|run|create|exec|pull)\b|\bkubectl\b[^;&|\n]*\b(?:apply|create|delete|scale|edit|patch|replace|drain|cordon|uncordon|taint|exec|cp|rollout\s+(?:restart|undo))\b|\bip\b[^;&|\n]*\b(?:add|del|delete|change|replace|set|flush|append|prepend)\b|\bgrub-editenv\b[^;&|\n]*\b(?:set|unset|create)\b|\biscsiadm\b[^;&|\n]*(?:--login|--logout|\s-[lu]\b|--op\s*(?:=| )?\s*(?:new|delete|update)\b)|\blxc\b[^;&|\n]*\b(?:launch|start|stop|restart|delete|exec|move|copy|push|pull|set|unset|add|remove)\b|\b(?:iptables|ip6tables)\b[^;&|]*\s-(?:A|I|D|R|F|X|P|N|E|Z|W)\b|\b(?:iptables|ip6tables)\b[^;&|]*--(?:append|insert|delete|replace|flush|policy|new-chain|delete-chain|zero)\b|\bufw\s+(?!status)\b|\bgit\s+(?:checkout|reset|clean|commit|push|pull|merge|rebase|add|stash)\b|\bnpm\s+(?:install|ci|run)\b|\bpip\s+install\b|\bapt(?:-get)?\s+(?:install|remove|purge|upgrade)\b|\byum\s+(?:install|remove|update)\b|\bdnf\s+(?:install|remove|update)\b|\bsed\b[^;&|\n]*(?:--in-place|\s-[a-zA-Z]*i\b|\bw\s+\S|\/e\b)|\b(?:psql|mysql|mariadb|mongo|mongosh|redis-cli|sqlite3|clickhouse-client)\b|\bfind\b[^\n]*\s(?:-delete|-exec|-execdir|-ok|-okdir|-fprint|-fprintf|-fprint0)\b/i

/** 只在命令位置出现才视为关机类操作，避免 `last reboot` 之类误判。 */
const SCRIPT_POWER_PATTERN = /(?:^|[\n;&|({]\s*)(?:reboot|shutdown|halt|poweroff)\b/
/** 会执行外部程序或遍历敏感目录的只读命令参数。 */
const SCRIPT_UNSAFE_ARGS_PATTERN = /\brg\b[^;&|]*--pre\b|\bcrontab\b[^;&|]*\s-(?:[a-z]*[eri][a-z]*)\b|\bss\b[^;&|]*\s-[a-z]*[KD]|\bss\b[^;&|]*--(?:kill|diag)\b|\bopenssl\b[^;&|]*\s-(?:out|keyout)\b|\bacme\.sh\b[^;&|]*\s--(?:issue|renew|revoke|install|install-cert|remove|uninstall|reloadcmd|deploy|registeraccount|cron)\b|\bsysctl\b[^;&|]*\s-w\b|\bsysctl\b[^;&|]*\S+=|\btailscale\b[^;&|]*\s(?:up|down|set|login|logout|serve|funnel|file|switch|refresh|bugreport)\b|\bfail2ban-client\s+(?:set|start|stop|restart|reload|ban|unban|add|del)\b|\bnft\b[^;&|]*\s(?:add|delete|flush|insert|replace|create|destroy|rename)\b|\bnft\b[^;&|]*\s-[fF]\b|\bhostnamectl\b[^;&|]*\sset-|\btimedatectl\b[^;&|]*\sset-|\bdpkg\b[^;&|]*\s-(?:i|r|P|--install|--remove|--purge|--configure|--unpack)\b|\brpm\b[^;&|]*\s-(?:i|U|F|e|--install|--upgrade|--erase)\b|\bsnap\b[^;&|]*\s(?:install|remove|refresh|revert|disable|enable)\b|\bawk\b[^;&|]*\s(?:-f|--file)\b|\bawk\b[^;&|]*\b(?:system|getline|close)\b|\bsudo\b[^;&|]*\s-(?:i|s|e)\b|\bsudo\b\s*--(?:login|shell|edit)\b|\bsudo\b[^;&|]*\s(?:su|bash|sh|zsh|dash|python3?|perl|ruby|node)\b|\bdmesg\b[^;&|]*\s(?:-[a-zA-Z]*[cCDEnw][a-zA-Z]*|--(?:clear|read-clear|console-(?:on|off|level)|follow))\b/

/** 允许出现在只读批处理里的命令；未知命令一律拒绝，避免借批处理绕过技能策略。 */
const BATCH_READONLY_BINS = new Set([
  'cat','head','tail','ls','stat','du','wc','grep','egrep','fgrep','rg','df','free','uptime','ps','ss',
  'netstat','vmstat','iostat','mpstat','readlink','realpath','findmnt','lsblk','blkid','lsof','jq',
  'getent','dig','nslookup','host','hostname','uname','date','who','last','whoami','id','groups','file',
  'sort','uniq','cut','tr','column','paste','comm','expr','seq','base64','md5sum','sha1sum','sha256sum',
  'find','which','type','xargs','dirname','basename','xxd','od','strings','tailscale','sysctl','hostname',
  'sed','awk','swapon','dpkg-query','dpkg','rpm','iscsiadm','lxc','grub-editenv','timedatectl','journalctl',
  'systemctl','service','docker','podman','kubectl','crictl','psql','openssl','curl','crontab','iptables',
  'ip6tables','ip','ufw','fail2ban-client','nft','sshd','hostnamectl','w','lscpu','lsb_release',
  'getconf','timeout','echo','printf','true','test','[','sleep','set','acme.sh','nproc','dmesg',
])

const SCRIPT_FORBIDDEN_PATTERN =
  /\bdoas\b|\b(?:bash|sh|zsh|dash)\s+-c\b|\b(?:python3?|perl|ruby|node)\s+-[ec]\b|\beval\b|\bsource\b|\b(?:wget|scp|rsync|sftp|nc|ncat|socat)\b|(?:^|[^=])>{1,2}(?!&)|docker\s+exec\b[^;&|]*\b(?:rm|mv|cp|dd|tee|bash|sh|python3?|node|perl)\b/

const XARGS_VALUE_FLAGS = new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-a', '-E', '-R', '-e', '-i', '-l'])
const TIMEOUT_VALUE_FLAGS = new Set(['-k', '-s', '--kill-after', '--signal'])

function extractWrappedBin(wrapper: 'xargs' | 'timeout', words: string[]): string {
  const valueFlags = wrapper === 'xargs' ? XARGS_VALUE_FLAGS : TIMEOUT_VALUE_FLAGS
  let index = 1
  while (index < words.length) {
    const word = words[index]!
    if (word === '--') {
      index += 1
      break
    }
    if (word.startsWith('-')) {
      if (valueFlags.has(word)) index += 2
      else index += 1
      continue
    }
    break
  }
  if (wrapper === 'timeout') {
    // 跳过时长参数（如 8、10s）
    if (index < words.length) index += 1
  }
  return basename(words[index] ?? '')
}

function readonlyBatchScript(text: string): { ok: boolean; reason: string } {
  if (!text.trim()) return { ok: false, reason: '空命令' }
  if (/<<</.test(text)) return { ok: false, reason: '包含输入重定向' }
  const prepared = expandForAnalysis(text, 0)
  if ('error' in prepared) return { ok: false, reason: prepared.error }
  const expanded = prepared.text
  // 单引号里的 $ 是程序自有占位（如 dpkg 格式串），不参与 shell 展开。
  if (
    /\$/.test(
      expanded
        .replace(/'[^']*'/g, "''")
        .replace(/\{\{[^}]*\}\}/g, '')
        .replace(/\\\$/g, ''),
    )
  ) {
    return { ok: false, reason: '包含未确定的变量展开' }
  }
  for (const segment of splitSegments(expanded)) {
    const words = splitWords(stripPrivilege(segment))
    const bin = basename(words[0] ?? '')
    if (!bin) continue
    // bare sshd 会启动守护进程；只有 -T/-t/-V 是只读查询。
    if (bin === 'sshd' && !words.slice(1).some((arg) => /^-(?:T|t|V)(?:$|=)/.test(arg))) {
      return { ok: false, reason: 'sshd 仅允许 -T/-t/-V 只读查询' }
    }
    if (bin === 'sed' && !sedReadonly(words.slice(1))) {
      return { ok: false, reason: 'sed 包含执行外部命令或写文件参数' }
    }
    if (bin === 'docker' && !dockerReadonly(words.slice(1))) {
      return { ok: false, reason: 'docker 命令可能包含写操作或暴露容器密钥' }
    }
    if (bin === 'xargs' || bin === 'timeout') {
      const inner = extractWrappedBin(bin, words)
      if (!inner || (!BATCH_READONLY_BINS.has(inner) && !NEUTRAL_COMMANDS.has(inner))) {
        return { ok: false, reason: `${bin} 需要执行只读命令` }
      }
      continue
    }
    if (!BATCH_READONLY_BINS.has(bin) && !NEUTRAL_COMMANDS.has(bin)) {
      return { ok: false, reason: `批处理包含未知命令：${bin}` }
    }
  }
  const writes = SCRIPT_WRITE_PATTERN.exec(text)
  if (writes) return { ok: false, reason: `包含写操作：${writes[0].trim().slice(0, 40)}` }
  if (SCRIPT_POWER_PATTERN.test(text)) return { ok: false, reason: '包含关机或重启操作' }
  if (SCRIPT_UNSAFE_ARGS_PATTERN.test(text)) {
    return { ok: false, reason: '包含会执行外部命令或修改计划任务的参数' }
  }
  if (SCRIPT_FORBIDDEN_PATTERN.test(text)) {
    return { ok: false, reason: '包含提权、内联解释器或网络传输' }
  }
  // curl 单独校验：只允许 GET/HEAD，且不能写文件或上传数据。
  for (const match of text.matchAll(/\bcurl\b([^|;&\n]*)/g)) {
    if (!curlReadonly(splitWords(match[1] ?? ''))) {
      return { ok: false, reason: 'curl 调用包含写入或上传参数' }
    }
  }
  return { ok: true, reason: '只读批处理命令' }
}

function analyzeShellReadonlyDepth(command: string, depth: number): ReadonlyAnalysis {
  const text = normalizeCommand(command ?? '')
  if (!text) return { readOnly: false, sensitive: false, reason: '空命令' }
  if (hasUnquotedBraces(text)) {
    return { readOnly: false, sensitive: false, reason: '包含花括号展开，无法静态确认' }
  }
  const sensitive = sensitiveReason(text)
  if (sensitive) return { readOnly: false, sensitive: true, reason: sensitive }
  const prepared = expandForAnalysis(stripShellOptions(text), depth)
  if ('error' in prepared) {
    return { readOnly: false, sensitive: false, reason: prepared.error }
  }
  const expanded = prepared.text
  const segments = splitSegments(expanded)
  if (segments.length === 0) return { readOnly: false, sensitive: false, reason: '空命令' }
  if (!segments.every((segment) => segmentReadonly(segment))) {
    // 逐段白名单不认识时，退回“无写操作特征”的批处理判定。
    const batch = readonlyBatchScript(text)
    return batch.ok
      ? { readOnly: true, sensitive: false, reason: batch.reason }
      : { readOnly: false, sensitive: false, reason: batch.reason }
  }
  return { readOnly: true, sensitive: false, reason: '只读命令' }
}

export function analyzeShellReadonly(command: string): ReadonlyAnalysis {
  return analyzeShellReadonlyDepth(command, 0)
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
