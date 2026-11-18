/**
 * 系统 ssh 参数拼装（纯函数，不启动进程、不建立网络连接）。
 *
 * 与 Python 侧 ops_agent.servers.ssh_argv / tssh_compat 的口径保持一致：
 * BatchMode 默认开启、跳板机直接用 -J、密钥路径原样传给 -i。
 * display 只用于界面/日志展示，实际执行请用 args 数组，避免二次解析。
 */

import type { SshCommand, SshTarget } from './types'

/** POSIX Shell 安全字符集，与 Python shlex.quote 的判定保持一致。 */
const SAFE_SHELL_VALUE = /^[A-Za-z0-9_@%+=:,./-]+$/

const DEFAULT_SSH_PORT = 22
const MIN_PORT = 1
const MAX_PORT = 65535
const DEFAULT_BATCH_MODE = true

const STRICT_HOST_KEY_VALUES = new Set(['yes', 'no', 'accept-new'])

/** 主机名里出现这些字符会破坏 user@host 目标串或触发 Shell 解释。 */
const UNSAFE_HOST_CHARS = /[\s'"`$;|&<>\\@]/

export interface ProxyJumpHop {
  user?: string
  host: string
  port?: number
}

/**
 * 单引号包裹并对内部单引号做 '\'' 转义。
 * 空串返回 ''（两个单引号），保证作为独立参数传递时不被 Shell 丢弃。
 */
export function shellQuote(value: string): string {
  if (value === '') {
    return "''"
  }
  if (SAFE_SHELL_VALUE.test(value)) {
    return value
  }
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** 目标地址，形如 user@host。 */
export function sshDestination(target: SshTarget): string {
  return target.user ? `${target.user}@${target.host}` : target.host
}

/**
 * 生成 ssh 选项参数（不含可执行文件名与远端命令）。
 * 端口 22 省略 -p，其余选项仅在显式配置时输出，保留 ssh 自身默认值。
 */
export function buildSshArgs(target: SshTarget): string[] {
  const args: string[] = []

  if (target.port != null && target.port !== DEFAULT_SSH_PORT) {
    args.push('-p', String(target.port))
  }
  if (target.identityFile) {
    args.push('-i', target.identityFile)
  }

  const batchMode = target.batchMode ?? DEFAULT_BATCH_MODE
  args.push('-o', `BatchMode=${batchMode ? 'yes' : 'no'}`)

  if (target.strictHostKeyChecking != null) {
    args.push('-o', `StrictHostKeyChecking=${target.strictHostKeyChecking}`)
  }
  if (target.knownHostsFile) {
    args.push('-o', `UserKnownHostsFile=${target.knownHostsFile}`)
  }
  if (target.connectTimeoutSeconds != null) {
    args.push('-o', `ConnectTimeout=${target.connectTimeoutSeconds}`)
  }
  if (target.proxyJump) {
    args.push('-J', target.proxyJump)
  }

  args.push(sshDestination(target))
  return args
}

/**
 * 生成可直接交给 spawn 的命令描述。
 * -tty 以 -tt 加在 ssh 之后（远端命令需分配 PTY）；display 不隐藏密钥路径。
 */
export function buildSshCommand(target: SshTarget, remoteCommand: string): SshCommand {
  const args = buildSshArgs(target)

  if (target.tty) {
    args.unshift('-tt')
  }
  if (remoteCommand !== '') {
    args.push(remoteCommand)
  }

  const display = ['ssh', ...args].map(shellQuote).join(' ')
  return { file: 'ssh', args, display }
}

function parsePort(raw: string, token: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`ProxyJump 端口不是数字：${token}`)
  }
  const port = Number(raw)
  if (port < MIN_PORT || port > MAX_PORT) {
    throw new Error(`ProxyJump 端口超出 1-65535：${token}`)
  }
  return port
}

function splitHostPort(value: string, token: string): { host: string; port?: number } {
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close < 0) {
      throw new Error(`ProxyJump 主机格式无效：${token}`)
    }
    const host = value.slice(1, close)
    const rest = value.slice(close + 1)
    if (!host) {
      throw new Error(`ProxyJump 主机为空：${token}`)
    }
    if (rest === '') {
      return { host }
    }
    if (!rest.startsWith(':')) {
      throw new Error(`ProxyJump 主机格式无效：${token}`)
    }
    return { host, port: parsePort(rest.slice(1), token) }
  }

  const colon = value.indexOf(':')
  // 无冒号，或出现多个冒号（裸 IPv6），整体视为主机名。
  if (colon < 0 || value.indexOf(':', colon + 1) >= 0) {
    return { host: value }
  }
  const host = value.slice(0, colon)
  if (!host) {
    throw new Error(`ProxyJump 主机为空：${token}`)
  }
  return { host, port: parsePort(value.slice(colon + 1), token) }
}

function parseProxyJumpHop(token: string): ProxyJumpHop {
  const at = token.lastIndexOf('@')
  const user = at >= 0 ? token.slice(0, at) : ''
  const destination = at >= 0 ? token.slice(at + 1) : token

  const { host, port } = splitHostPort(destination, token)
  const hop: ProxyJumpHop = { host }
  if (user) {
    hop.user = user
  }
  if (port != null) {
    hop.port = port
  }
  return hop
}

/**
 * 解析 ProxyJump 串，如 "ops@bastion:2222,10.0.0.5"。
 * 支持 [::1]:2222 形式的 IPv6；空白与空条目忽略。
 */
export function parseProxyJump(value: string | null | undefined): ProxyJumpHop[] {
  if (!value) {
    return []
  }
  const hops: ProxyJumpHop[] = []
  for (const raw of value.split(',')) {
    const token = raw.trim()
    if (token !== '') {
      hops.push(parseProxyJumpHop(token))
    }
  }
  return hops
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || value === '~' || value.startsWith('~/')
}

function validatePath(label: string, value: string, errors: string[]): void {
  if (value !== '' && !isAbsolutePath(value)) {
    errors.push(`${label} 必须是绝对路径（或以 ~ 开头）：${value}`)
  }
}

/** 返回空数组表示可执行；仅做本机可判定的静态校验。 */
export function validateTarget(target: SshTarget): string[] {
  const errors: string[] = []

  const host = target.host ?? ''
  if (host.trim() === '') {
    errors.push('host 不能为空')
  } else if (UNSAFE_HOST_CHARS.test(host)) {
    errors.push(`host 不能包含空白、@ 或 Shell 元字符：${host}`)
  }

  if (target.user != null && target.user !== '') {
    if (/[\s@]/.test(target.user)) {
      errors.push(`user 不能包含空白或 @：${target.user}`)
    }
  }

  if (target.port != null) {
    if (!Number.isInteger(target.port) || target.port < MIN_PORT || target.port > MAX_PORT) {
      errors.push(`port 必须是 ${MIN_PORT}-${MAX_PORT} 之间的整数：${target.port}`)
    }
  }

  if (target.connectTimeoutSeconds != null) {
    if (!Number.isInteger(target.connectTimeoutSeconds) || target.connectTimeoutSeconds <= 0) {
      errors.push(`connectTimeoutSeconds 必须是正整数：${target.connectTimeoutSeconds}`)
    }
  }

  if (
    target.strictHostKeyChecking != null &&
    !STRICT_HOST_KEY_VALUES.has(target.strictHostKeyChecking)
  ) {
    errors.push(`strictHostKeyChecking 取值无效：${target.strictHostKeyChecking}`)
  }

  if (target.identityFile != null) {
    validatePath('identityFile', target.identityFile, errors)
  }
  if (target.knownHostsFile != null) {
    validatePath('knownHostsFile', target.knownHostsFile, errors)
  }

  if (target.proxyJump) {
    try {
      parseProxyJump(target.proxyJump)
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  return errors
}
