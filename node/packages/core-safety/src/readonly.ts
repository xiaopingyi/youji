/**
 * 保守只读命令证明骨架（不引入 Shell parser）。
 *
 * 这里不是安全边界，只是「可确定只读」的白名单证明：任何解析不了、
 * 拿不准、可能写盘或提权的输入一律返回 false，由上层退回人工审批。
 */

const MAX_COMMAND_LENGTH = 4000

// 出现即视为复合命令/重定向/命令替换/变量展开，直接拒绝。
const FORBIDDEN_SHELL_CHARS = /[|;&<>`$()\\\n\r]/

/** 检测引号之外的花括号展开（如 /etc/{shadow,passwd}），不影响引号内 Go 模板（如 --format '{{.Name}}'）。 */
export function hasUnquotedBraces(text: string): boolean {
  let quote: '"' | "'" | null = null
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '{' || char === '}') return true
  }
  return false
}

const ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/

// 只允许明确无害的显示/区域环境变量前缀；禁止 LD_PRELOAD/PATH/BASH_ENV 等可劫持执行的变量。
const SAFE_READONLY_ENV_PREFIX =
  /^(?:LANG|LANGUAGE|LC_[A-Za-z0-9_]+|TZ|TERM|NO_COLOR|CLICOLOR|COLUMNS|LINES|PAGER|SYSTEMD_PAGER)=/

const SENSITIVE_EXACT_PATHS = new Set([
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
])

// 目录名命中即视为敏感（密钥、云凭据目录）。
const SENSITIVE_DIR_NAMES = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.ops-agent'])

const SENSITIVE_NAME_PATTERNS = [
  'kubeconfig*',
  'api-token',
  '.env',
  '.env.*',
  // 公开证书（cert.pem/fullchain.cer/*.crt）不算敏感；只有疑似私钥的命名才拦。
  '*key*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_rsa.*',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '*credential*',
  '*secret*',
  '.netrc',
  '.pgpass',
  '.my.cnf',
  '.npmrc',
  '.htpasswd',
].map(globToRegExp)

const SIMPLE_READONLY = new Set([
  'cat',
  'head',
  'tail',
  'ls',
  'stat',
  'du',
  'wc',
  'grep',
  'df',
  'free',
  'uptime',
  'ps',
  'ss',
  // 纯系统元信息查询（任何参数均只读、无写盘/修改能力）
  'uname',
  'arch',
  'id',
  'whoami',
  'groups',
  'pwd',
  'which',
  'nproc',
  'lscpu',
  'lsblk',
  'realpath',
  'readlink',
])

const FIND_WRITE_FLAGS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
])

const IP_READ_SUBCOMMANDS = new Set([
  'addr',
  'address',
  'a',
  'link',
  'l',
  'route',
  'r',
  'neigh',
  'neighbour',
  'n',
  'rule',
  'ru',
  'netns',
  'tunnel',
  'tun',
  'maddr',
  'maddress',
  'show',
  'list',
  'get',
])
const IP_WRITE_WORDS = new Set([
  'add',
  'del',
  'delete',
  'set',
  'change',
  'chg',
  'replace',
  'append',
  'prepend',
  'flush',
  'attach',
  'detach',
  'up',
  'down',
  'save',
  'restore',
  'exec',
  'new',
  'kill',
])

const SYSTEMCTL_READONLY = new Set([
  'status',
  'cat',
  'show',
  'is-active',
  'is-enabled',
  'is-failed',
])

const JOURNAL_FORBIDDEN_PREFIXES = [
  '--vacuum',
  '--rotate',
  '--flush',
  '--setup-keys',
  '--relinquish-var',
  '--sync',
  '--update-catalog',
]

const DOCKER_READONLY = new Set(['ps', 'logs', 'inspect', 'stats', 'version', 'port', 'top'])

const KUBECTL_READONLY = new Set(['get', 'describe', 'logs'])

const OCI_WRITE_WORDS = new Set([
  'action',
  'add',
  'attach',
  'bulk',
  'cancel',
  'change',
  'copy',
  'create',
  'delete',
  'detach',
  'disable',
  'enable',
  'import',
  'launch',
  'move',
  'remove',
  'restart',
  'resume',
  'start',
  'stop',
  'terminate',
  'update',
  'upgrade',
])
const OCI_READ_WORDS = new Set([
  'describe',
  'get',
  'inspect',
  'list',
  'list-availability-domains',
  'list-regions',
  'search',
  'show',
  'usage-api',
  'usage-summary',
  'request-summarized-usages',
])

const PRIVILEGE_BINARIES = new Set(['sudo', 'doas'])
const PRIVILEGE_FLAGS = new Set(['-H', '--set-home', '-E', '--preserve-env'])
const PRIVILEGE_OPTIONS_WITH_VALUE = new Set(['-u', '--user', '-g', '--group'])

const CRITICAL_ROOTS = new Set([
  '/',
  '/etc',
  '/var',
  '/usr',
  '/boot',
  '/home',
  '/root',
  '/opt',
  '/srv',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/dev',
  '/proc',
  '/sys',
])
const SYSTEM_ROOTS = [...CRITICAL_ROOTS].filter((root) => root !== '/')
const WILDCARD_TARGETS = new Set(['*', '/*', '.', '..', '~', '$home', '${home}'])

const SHELL_BINARIES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

function stripQuotes(value: string): string {
  return value.trim().replace(/^['"]+|['"]+$/g, '')
}

function basename(value: string): string {
  const parts = value.split('/')
  return parts[parts.length - 1] ?? value
}

function nonFlagArgs(args: string[]): string[] {
  return args.filter((arg) => !arg.startsWith('-'))
}

function tokenValueCandidates(token: string): string[] {
  const index = token.indexOf('=')
  return index > 0 ? [token, token.slice(index + 1)] : [token]
}

/** 引号感知的简易分词；引号不闭合返回 null（保守拒绝）。 */
function tokenize(text: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false

  for (const char of text) {
    if (quote) {
      if (char === quote) {
        quote = null
      } else {
        current += char
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === ' ' || char === '\t') {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (quote) {
    return null
  }
  if (started) {
    tokens.push(current)
  }
  return tokens
}

export function isSensitivePath(path: string): boolean {
  const value = stripQuotes(path)
  if (!value) {
    return false
  }
  const lowered = value.toLowerCase()
  if (
    SENSITIVE_EXACT_PATHS.has(lowered) ||
    lowered.startsWith('/etc/sudoers.d/') ||
    /^\/proc\/[^/]+\/(?:environ|root\/.+|fd\/.+)$/.test(lowered)
  ) {
    return true
  }
  const segments = lowered.replace(/\/+$/, '').split('/').filter(Boolean)
  if (segments.some((segment) => SENSITIVE_DIR_NAMES.has(segment))) {
    return true
  }
  const name = segments[segments.length - 1] ?? ''
  return name.length > 0 && SENSITIVE_NAME_PATTERNS.some((pattern) => pattern.test(name))
}

const GLOB_CHARS = /[*?[]/

const SENSITIVE_SAMPLE_NAMES = [
  'shadow',
  'gshadow',
  'sudoers',
  ...SENSITIVE_DIR_NAMES,
  '.env',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials',
  'secret',
  'server.pem',
  'server.key',
  'cert.p12',
  'cert.pfx',
  '.netrc',
  '.pgpass',
  '.my.cnf',
  '.npmrc',
  '.htpasswd',
  'kubeconfig',
  'api-token',
]

function globSegmentRegExp(segment: string): RegExp | null {
  let source = ''
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!
    if (char === '*') source += '[^/]*'
    else if (char === '?') source += '[^/]'
    else if (char === '[') {
      const end = segment.indexOf(']', index + 2)
      if (end < 0) return null
      const body = segment.slice(index + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')
      source += `[${body}]`
      index = end
    } else source += char.replace(/[.+^${}()|\\]/g, '\\$&')
  }
  try {
    return new RegExp(`^${source}$`, 'i')
  } catch {
    return null
  }
}

const SENSITIVE_PARENT_DIRS = new Set(['/', '/etc', '/etc/sudoers.d', '/root', '/home', '/proc'])

const SENSITIVE_DIR_SAMPLES = ['etc', 'sudoers.d', 'root', 'proc', ...SENSITIVE_DIR_NAMES]

/** 通配符路径是否可能展开到敏感文件；无法解析的通配符按可能命中处理。 */
export function globMayHitSensitive(path: string): boolean {
  const value = stripQuotes(path)
  if (!GLOB_CHARS.test(value)) return false
  const segments = value.split('/').filter(Boolean)
  const last = segments[segments.length - 1] ?? ''
  const parentSegments = segments.slice(0, -1)

  // 目录段出现通配符（如 /et?/shadow、/root/.s*h/id_rsa、/proc/*/environ）时，
  // 只要目录段可能匹配敏感目录或文件名本身疑似敏感，一律保守拦截。
  const hasDirGlob = parentSegments.some((segment) => GLOB_CHARS.test(segment))
  if (hasDirGlob) {
    for (const seg of parentSegments) {
      if (!GLOB_CHARS.test(seg)) continue
      const pattern = globSegmentRegExp(seg)
      if (!pattern || SENSITIVE_DIR_SAMPLES.some((dir) => pattern.test(dir))) {
        return true
      }
    }
    if (
      SENSITIVE_SAMPLE_NAMES.some((name) => name === last.toLowerCase()) ||
      last.toLowerCase() === 'environ' ||
      GLOB_CHARS.test(last)
    ) {
      return true
    }
  }

  if (!GLOB_CHARS.test(last)) return false
  // 隐藏文件通配（如 .*）必然命中 .env / .netrc / .ssh 等凭据文件。
  if (last === '.*') return true
  if (last === '*') {
    const parent = value.startsWith('/') ? `/${parentSegments.join('/')}` : parentSegments.join('/')
    const loweredParent = parent.toLowerCase()
    if (
      !loweredParent ||
      loweredParent === '~' ||
      loweredParent.startsWith('~/') ||
      loweredParent.startsWith('/proc') ||
      SENSITIVE_PARENT_DIRS.has(loweredParent)
    ) {
      return true
    }
    return false
  }
  const pattern = globSegmentRegExp(last)
  return (
    !pattern ||
    SENSITIVE_SAMPLE_NAMES.some((name) => pattern.test(name)) ||
    pattern.test('environ')
  )
}

/** 会把文件内容带进输出的命令；通配符可能展开到敏感文件时不能视为安全只读。 */
export const CONTENT_READERS = new Set([
  'cat',
  'head',
  'tail',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'tac',
  'nl',
  'strings',
  'base64',
  'xxd',
  'od',
  'less',
  'more',
])

function hasShortFlag(args: string[], letters: string): boolean {
  return args.some(
    (arg) =>
      arg.startsWith('-') &&
      !arg.startsWith('--') &&
      [...arg.slice(1)].some((char) => letters.includes(char)),
  )
}

/** 名义上只读的命令里，个别参数会执行程序或改写系统状态。 */
export function simpleCommandArgsReadonly(executable: string, args: string[]): boolean {
  if (CONTENT_READERS.has(executable) && args.some((arg) => globMayHitSensitive(arg))) {
    return false
  }
  if (executable === 'rg') {
    return !args.some((arg) => arg === '--pre' || arg.startsWith('--pre='))
  }
  if (executable === 'ss') {
    // -K 会关闭匹配的连接，-D 会把原始诊断写入文件。
    return (
      !hasShortFlag(args, 'KD') &&
      !args.some((arg) => /^--(?:kill|diag)(?:=|$)/.test(arg))
    )
  }
  return true
}

/**
 * 剥离安全的 env 前缀与只读显示类赋值前缀（LANG=C cmd、env -i LC_ALL=C cmd）。
 * 禁止危险环境变量（LD_PRELOAD/PATH 等）与切换目录（env -C/--chdir），未知选项一律拒绝。
 */
function stripEnvWrappers(tokens: string[], depth = 0): string[] | null {
  if (depth > 3) {
    return null
  }
  let index = 0
  while (index < tokens.length && ASSIGNMENT_PREFIX.test(tokens[index]!)) {
    if (!SAFE_READONLY_ENV_PREFIX.test(tokens[index]!)) {
      return null
    }
    index += 1
  }
  const argv = tokens.slice(index)
  if (argv.length === 0 || argv[0] !== 'env') {
    return argv
  }

  let cursor = 1
  while (cursor < argv.length) {
    const token = argv[cursor]!
    if (
      token === '-i' ||
      token === '--ignore-environment' ||
      token === '-0' ||
      token === '--null'
    ) {
      cursor += 1
      continue
    }
    if (token === '-u' || token === '--unset') {
      cursor += 2
      continue
    }
    if (token.startsWith('-')) {
      return null
    }
    if (ASSIGNMENT_PREFIX.test(token)) {
      if (!SAFE_READONLY_ENV_PREFIX.test(token)) {
        return null
      }
      cursor += 1
      continue
    }
    break
  }
  const inner = argv.slice(cursor)
  return inner.length > 0 ? stripEnvWrappers(inner, depth + 1) : null
}

/** 仅当 allowSudo 且显式 -n/--non-interactive 时剥离 sudo 前缀。 */
function stripSudoPrefix(argv: string[], allowSudo: boolean): string[] | null {
  const binary = argv[0]
  if (!binary || !PRIVILEGE_BINARIES.has(binary)) {
    return argv
  }
  if (!allowSudo) {
    return null
  }

  let cursor = 1
  let nonInteractive = false
  while (cursor < argv.length) {
    const token = argv[cursor]!
    if (token === '-n' || token === '--non-interactive') {
      nonInteractive = true
      cursor += 1
      continue
    }
    if (PRIVILEGE_FLAGS.has(token)) {
      cursor += 1
      continue
    }
    if (PRIVILEGE_OPTIONS_WITH_VALUE.has(token)) {
      cursor += 2
      continue
    }
    if (token.startsWith('-')) {
      return null
    }
    break
  }

  if (!nonInteractive) {
    return null
  }
  const inner = argv.slice(cursor)
  if (inner.length === 0) {
    return null
  }
  const innerBinary = inner[0]!
  if (PRIVILEGE_BINARIES.has(innerBinary)) {
    return null
  }
  return inner
}

function findIsReadonly(args: string[]): boolean {
  return !args.some((arg) => FIND_WRITE_FLAGS.has(arg))
}

function ipIsReadonly(args: string[]): boolean {
  const words = nonFlagArgs(args).map((word) => word.toLowerCase())
  if (words.length === 0) {
    return false
  }
  if (words.some((word) => IP_WRITE_WORDS.has(word))) {
    return false
  }
  return IP_READ_SUBCOMMANDS.has(words[0]!)
}

function systemctlIsReadonly(args: string[]): boolean {
  const words = nonFlagArgs(args).map((word) => word.toLowerCase())
  const verb = words[0]
  if (!verb) {
    return false
  }
  return verb.startsWith('list-') || SYSTEMCTL_READONLY.has(verb)
}

function journalctlIsReadonly(args: string[]): boolean {
  return !args.some((arg) => JOURNAL_FORBIDDEN_PREFIXES.some((prefix) => arg.startsWith(prefix)))
}

function dockerIsReadonly(args: string[]): boolean {
  const subcommand = args[0]
  if (!subcommand || subcommand.startsWith('-') || !DOCKER_READONLY.has(subcommand)) {
    return false
  }
  if (subcommand === 'stats' && !args.includes('--no-stream')) {
    return false
  }
  // 裸 `docker inspect <id>` 会完整输出 Config.Env（含数据库密码/API Key），
  // 只允许显式带 --format/-f 且不读取 Config.Env 的只读探查。
  if (subcommand === 'inspect') {
    const hasFormat = args.some(
      (arg) =>
        arg === '-f' ||
        arg === '--format' ||
        arg.startsWith('--format=') ||
        arg.startsWith('-f='),
    )
    if (!hasFormat) return false
    if (args.some((arg) => /\.?Config\.Env\b/i.test(arg))) return false
  }
  return true
}

function kubectlIsReadonly(args: string[]): boolean {
  const subcommand = args[0]
  if (!subcommand || subcommand.startsWith('-')) {
    return false
  }
  return KUBECTL_READONLY.has(subcommand)
}

function ociIsReadonly(args: string[]): boolean {
  if (args.some((arg) => arg === '--version' || arg === '--help' || arg === '-h' || arg === '-v')) {
    return true
  }
  const words = nonFlagArgs(args).map((word) => word.toLowerCase())
  if (words.some((word) => OCI_WRITE_WORDS.has(word))) {
    return false
  }
  return words.some((word) => OCI_READ_WORDS.has(word))
}

/**
 * 证明一条命令可直接执行且只读。任何拿不准的输入返回 false。
 */
export function readonlyShellCommand(
  command: string,
  options: { allowSudo?: boolean } = {},
): boolean {
  const text = (command ?? '').trim()
  if (!text || text.length > MAX_COMMAND_LENGTH) {
    return false
  }
  if (FORBIDDEN_SHELL_CHARS.test(text) || hasUnquotedBraces(text)) {
    return false
  }

  const tokens = tokenize(text)
  if (!tokens || tokens.length === 0) {
    return false
  }
  const envStripped = stripEnvWrappers(tokens)
  if (!envStripped || envStripped.length === 0) {
    return false
  }
  const sudoStripped = stripSudoPrefix(envStripped, options.allowSudo === true)
  if (!sudoStripped) {
    return false
  }
  const argv = stripEnvWrappers(sudoStripped)
  if (!argv || argv.length === 0) {
    return false
  }

  if (
    argv.some((token) =>
      tokenValueCandidates(token).some((candidate) => isSensitivePath(candidate)),
    )
  ) {
    return false
  }

  const executable = basename(argv[0]!)
  const args = argv.slice(1)

  if (SIMPLE_READONLY.has(executable)) {
    return simpleCommandArgsReadonly(executable, args)
  }
  if (executable === 'find') {
    return findIsReadonly(args)
  }
  if (executable === 'ip') {
    return ipIsReadonly(args)
  }
  if (executable === 'systemctl') {
    return systemctlIsReadonly(args)
  }
  if (executable === 'journalctl') {
    return journalctlIsReadonly(args)
  }
  if (executable === 'docker') {
    return dockerIsReadonly(args)
  }
  if (executable === 'kubectl') {
    return kubectlIsReadonly(args)
  }
  if (executable === 'oci') {
    return ociIsReadonly(args)
  }
  return false
}

function splitShellSegments(command: string): string[] {
  return command
    .split(/\|\||&&|[;|\n]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
}

function stripPrivilegePrefixes(tokens: string[]): string[] {
  const remaining = [...tokens]
  let changed = true
  while (changed && remaining.length > 0) {
    changed = false
    const head = remaining[0]!.toLowerCase()
    if (PRIVILEGE_BINARIES.has(head)) {
      remaining.shift()
      changed = true
      while (remaining.length > 0 && remaining[0]!.startsWith('-')) {
        const option = remaining.shift()!
        if (
          [
            '-u',
            '--user',
            '-g',
            '--group',
            '-p',
            '--prompt',
            '-C',
            '--close-from',
            '-h',
            '--host',
            '-r',
            '--role',
            '-t',
            '--type',
            '-U',
            '--other-user',
          ].includes(option) &&
          remaining.length > 0
        ) {
          remaining.shift()
        }
      }
      continue
    }
    if (head === 'env' || head === 'nohup' || head === 'time' || head === 'command') {
      remaining.shift()
      changed = true
      while (remaining.length > 0 && remaining[0]!.startsWith('-')) {
        const option = remaining.shift()!
        if (head === 'env' && (option === '-u' || option === '-C' || option === '--chdir') && remaining.length > 0) {
          remaining.shift()
        }
      }
      continue
    }
    if (head === 'nice') {
      remaining.shift()
      changed = true
      if (remaining.length > 0 && (remaining[0] === '-n' || remaining[0] === '--adjustment')) {
        remaining.shift()
        if (remaining.length > 0) remaining.shift()
      } else if (remaining.length > 0 && /^-\d+$/.test(remaining[0]!)) {
        remaining.shift()
      }
      continue
    }
    if (/^[a-z_][a-z0-9_]*=/i.test(remaining[0]!)) {
      remaining.shift()
      changed = true
    }
  }
  return remaining
}

function normalizeTargetPath(raw: string): string {
  let value = stripQuotes(raw).toLowerCase().replace(/\/{2,}/g, '/')
  while (value.endsWith('/.')) value = value.slice(0, -2) || '/'
  if (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1)
  return value
}

function isCriticalTarget(target: string): boolean {
  const value = normalizeTargetPath(target)
  if (CRITICAL_ROOTS.has(value) || WILDCARD_TARGETS.has(value)) {
    return true
  }
  if (value.startsWith('$home') || value.startsWith('${home}')) {
    return true
  }
  return SYSTEM_ROOTS.some((root) => value === `${root}/*` || value === `${root}/**`)
}

function hasRecursiveFlag(args: string[]): boolean {
  return args.some(
    (arg) =>
      arg === '-r' ||
      arg === '-R' ||
      arg === '--recursive' ||
      (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).toLowerCase().includes('r')),
  )
}

function hasForceFlag(args: string[]): boolean {
  return args.some(
    (arg) =>
      arg === '-f' ||
      arg === '--force' ||
      (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).toLowerCase().includes('f')),
  )
}

/**
 * 识别少量灾难性命令，返回中文原因；普通命令返回 null。
 * 仅作为安全带，不替代审批。
 */
export function dangerousCommandReason(command: string): string | null {
  const text = (command ?? '').trim()
  if (!text) {
    return null
  }
  const lowered = text.toLowerCase()
  if (/:\s*\(\s*\)\s*\{/.test(lowered)) {
    return 'fork bomb'
  }
  if (/(?:curl|wget)\b[^|]*\|\s*(?:ba|z|k)?sh\b/.test(lowered)) {
    return '远程脚本直接执行'
  }

  for (const segment of splitShellSegments(text)) {
    const rawTokens = tokenize(segment) ?? segment.split(/\s+/)
    const tokens = stripPrivilegePrefixes(rawTokens)
    if (tokens.length === 0) {
      continue
    }
    const binary = basename(tokens[0]!).toLowerCase()
    const args = tokens.slice(1)
    const positional = args.filter((item) => !item.startsWith('-'))

    if (binary === 'rm') {
      const wildcard = positional.some((target) =>
        WILDCARD_TARGETS.has(stripQuotes(target).toLowerCase()),
      )
      if (
        positional.some(isCriticalTarget) &&
        (hasRecursiveFlag(args) || hasForceFlag(args) || wildcard)
      ) {
        return '递归/强制删除关键路径或通配符'
      }
    }
    if (binary === 'find') {
      const root = positional[0] ?? ''
      if (args.includes('-delete')) {
        return 'find -delete 批量删除'
      }
      const execDelete =
        args.includes('-exec') &&
        args.some((item) => item.toLowerCase() === 'rm' || item.toLowerCase() === 'shred')
      if (root && execDelete && isCriticalTarget(root)) {
        return '在关键路径上批量删除'
      }
    }
    if (binary.startsWith('mkfs') || binary === 'wipefs') {
      return '格式化文件系统或擦除设备'
    }
    if (binary === 'dd' && args.some((arg) => arg.toLowerCase().startsWith('of=/dev/'))) {
      return '写入块设备'
    }
    if (
      binary === 'shutdown' ||
      binary === 'reboot' ||
      binary === 'poweroff' ||
      binary === 'halt'
    ) {
      return '关机或重启主机'
    }
    if (binary === 'init' && args.some((arg) => arg === '0' || arg === '6')) {
      return '切换运行级别/重启主机'
    }
    if (
      binary === 'systemctl' &&
      args.some((arg) =>
        ['reboot', 'poweroff', 'halt', 'kexec', 'rescue', 'emergency'].includes(arg),
      )
    ) {
      return '关机或重启主机'
    }
    if (
      (binary === 'chmod' || binary === 'chown') &&
      hasRecursiveFlag(args) &&
      positional.some(isCriticalTarget)
    ) {
      return '递归修改关键路径权限'
    }
    if (binary === 'mv' && positional.some(isCriticalTarget)) {
      return '移动关键路径'
    }
    if (binary === 'userdel' && positional.includes('root')) {
      return '删除 root 用户'
    }
    if (binary === 'kill' && args.includes('-1')) {
      return '终止所有进程'
    }
    if (binary === 'iptables' && args.some((arg) => arg === '-F' || arg === '--flush')) {
      return '清空防火墙规则'
    }
    if (binary === 'nft' && args.includes('flush') && args.includes('ruleset')) {
      return '清空防火墙规则'
    }
    if (binary === 'ufw' && args.includes('disable')) {
      return '关闭防火墙'
    }
    if (binary === 'docker' && args.includes('system') && args.includes('prune')) {
      return 'Docker 全局清理'
    }
    if (binary === 'docker' && args.includes('volume') && args.includes('rm')) {
      return '删除 Docker 卷'
    }
    if (SHELL_BINARIES.has(binary)) {
      const index = args.findIndex(
        (arg) =>
          arg === '-c' ||
          (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('c')),
      )
      if (index >= 0) {
        const nested = dangerousCommandReason(args.slice(index + 1).join(' '))
        if (nested) {
          return nested
        }
      }
    }
    if (binary === 'eval') {
      const nested = dangerousCommandReason(args.join(' '))
      if (nested) {
        return nested
      }
    }
  }
  return null
}
