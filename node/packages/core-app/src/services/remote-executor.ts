import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { randomBytes, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, posix } from 'node:path'

import {
  buildSsh2PoolKey,
  createSsh2JumpConnect,
  execSsh2,
  execSshCommand,
  openSftpConnection,
  shellQuote,
  Ssh2ConnectionPool,
  totp,
  type Ssh2Credentials,
  type Ssh2JumpHop,
  type Ssh2KeyboardHandler,
} from '@ops-agent/core-connect'
import {
  getRun,
  getServerTarget,
  getSession,
  listBackups,
  listOtpCredentials,
  listServerTargets,
  type OpsDatabase,
  type ServerTargetRow,
} from '@ops-agent/core-db'
import { dangerousCommandReason } from '@ops-agent/core-safety'
import { createBuiltinTools, type BuiltinTool } from '@ops-agent/core-tools'

import { buildTsshConfig, findTssh } from './connect-session'
import { parseSshConfig, sshConfigPath } from './settings-misc'
import { createBackupService, type BackupService } from './backup-service'
import { agentOwnsAlias, runAgentCommand, uploadToAgent } from './agent-dispatch'
import { RemoteShellGone, runInRemoteShell, truncateOutput } from './remote-session'
import {
  RemoteFileError,
  RemoteUnsupportedError,
  createCommandBackend,
  createSftpBackend,
  ensureNotSensitive,
  type RemoteExec,
  type RemoteExecResult,
  type RemoteFileBackend,
} from './remote-files'

export interface RemoteToolContext {
  runId?: string | null
  approvalId?: string | null
  workspaceId?: string | null
}

export interface RemoteToolResult {
  ok: boolean
  content: string
}

export interface RemoteExecutorOptions {
  db: OpsDatabase
  encrypt(plaintext: string): string
  decrypt(payload: string): string
  /** 本地备份根目录；默认数据目录下的 ops_backups。 */
  localRoot?: string
  /** 测试注入：覆盖按服务器构建后端。 */
  backendFactory?: (server: ServerTargetRow) => Promise<RemoteFileBackend>
  /** 测试注入：覆盖按服务器（及可选跳板）构建一次性命令执行器。 */
  execFactory?: (server: ServerTargetRow, hops: ServerTargetRow[]) => RemoteExec
  /** 测试注入：覆盖 upload_to_server 的上传后端；默认复用 backendFactory/buildBackend。 */
  uploadBackendFactory?: (server: ServerTargetRow) => RemoteFileBackend
  /** 测试注入：覆盖 Agent 通道上传实现；默认使用 agent-dispatch 的 uploadToAgent。 */
  agentUpload?: typeof uploadToAgent
}

export interface RemoteToolExecutor {
  backupFor(host: string): Promise<BackupService>
  /** 服务器别名或 ID 解析为资产行。 */
  resolveServer(host: string): ServerTargetRow | null
  /** 在目标主机执行一次命令（监控采样等只读采集使用）；jumpHosts 为 ad-hoc 跳板链。 */
  exec(
    host: string,
    command: string,
    timeoutMs?: number,
    jumpHosts?: string[],
  ): Promise<RemoteExecResult>
  run(
    toolName: string,
    args: Record<string, unknown>,
    context?: RemoteToolContext,
  ): Promise<RemoteToolResult>
  close(): Promise<void>
}

function dataDir(): string {
  return process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = typeof args[key] === 'string' ? (args[key] as string).trim() : ''
  if (!value) throw new RemoteFileError(`${key} 不能为空`)
  return value
}

function optionalString(args: Record<string, unknown>, key: string): string | null {
  const value = args[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function json(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

/** upload_to_server 的单文件上限，超出直接拒绝，避免一次性读入内存。 */
export const UPLOAD_MAX_BYTES = 16 * 1024 * 1024
const UPLOAD_DEFAULT_TIMEOUT_SECONDS = 30
const UPLOAD_MIN_TIMEOUT_SECONDS = 5
const UPLOAD_MAX_TIMEOUT_SECONDS = 300

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 本地与远端共用敏感文件命名规则，错误消息点明是上传动作。 */
function assertNotSensitiveUpload(path: string): void {
  try {
    ensureNotSensitive(path)
  } catch {
    throw new RemoteFileError('敏感文件默认禁止上传')
  }
}

interface LocalUploadFile {
  data: Buffer
  sha256: string
}

/**
 * 读取待上传的本地文件：绝对路径、普通文件、非符号链接、非敏感命名、不超过上限。
 * 先 lstat 判类型，再用 realpath 读取，避免父目录符号链接把内容指到别处。
 */
function readLocalUploadFile(raw: string): LocalUploadFile {
  if (!raw) throw new RemoteFileError('local_path 不能为空')
  if (!isAbsolute(raw)) throw new RemoteFileError('local_path 必须是绝对路径')
  assertNotSensitiveUpload(raw)
  let info: Stats
  try {
    info = lstatSync(raw)
  } catch {
    throw new RemoteFileError(`本地文件不存在：${raw}`)
  }
  if (info.isSymbolicLink()) throw new RemoteFileError(`local_path 不能是符号链接：${raw}`)
  if (!info.isFile()) throw new RemoteFileError('local_path 必须是文件')
  if (info.size > UPLOAD_MAX_BYTES) {
    throw new RemoteFileError(`文件 ${info.size} 字节，超过上传上限 ${UPLOAD_MAX_BYTES} 字节`)
  }
  let resolved: string
  try {
    resolved = realpathSync(raw)
  } catch {
    throw new RemoteFileError(`本地文件不存在：${raw}`)
  }
  assertNotSensitiveUpload(resolved)
  const data = readFileSync(resolved)
  // 读取期间文件可能被追加，落盘前再按实际字节数兜一次。
  if (data.length > UPLOAD_MAX_BYTES) {
    throw new RemoteFileError(`文件 ${data.length} 字节，超过上传上限 ${UPLOAD_MAX_BYTES} 字节`)
  }
  return { data, sha256: sha256Hex(data) }
}

/**
 * 规范化远端目标路径：绝对路径、拒绝 `..` 段与敏感命名；
 * 服务器配置了写入根（server_targets.read_roots）时必须落在其中一个根内。
 * 与 Python `_remote_path` 以及现有 remote_file_write 的“无根则放行”一致。
 */
function normalizeUploadRemotePath(raw: string, roots: readonly string[]): string {
  if (!raw) throw new RemoteFileError('remote_path 不能为空')
  if (!raw.startsWith('/')) throw new RemoteFileError('远端路径必须是绝对路径')
  if (raw.split('/').includes('..')) throw new RemoteFileError('远端路径不合法')
  const normalized = posix.normalize(raw)
  if (normalized === '/' || normalized === '.') throw new RemoteFileError('远端路径不合法')
  assertNotSensitiveUpload(normalized)
  const configured = roots
    .filter((root): root is string => typeof root === 'string')
    .map((root) => root.trim())
    .filter((root) => root !== '')
  if (configured.length > 0) {
    const allowed = configured
      .filter((root) => root.startsWith('/'))
      .map((root) => posix.normalize(root).replace(/\/+$/, ''))
    if (allowed.length === 0) {
      throw new RemoteFileError('服务器写入根配置无效（必须是绝对路径），拒绝上传')
    }
    // 根为 '/' 时归一化成空串，等价于允许全部绝对路径。
    const inside = allowed.some(
      (base) => base === '' || normalized === base || normalized.startsWith(`${base}/`),
    )
    if (!inside) throw new RemoteFileError('远端路径不在允许写入的目录内')
  }
  return normalized
}

function uploadTimeoutSeconds(value: unknown): number {
  const parsed = Math.trunc(Number(value ?? UPLOAD_DEFAULT_TIMEOUT_SECONDS))
  if (!Number.isFinite(parsed) || parsed <= 0) return UPLOAD_DEFAULT_TIMEOUT_SECONDS
  return Math.max(UPLOAD_MIN_TIMEOUT_SECONDS, Math.min(parsed, UPLOAD_MAX_TIMEOUT_SECONDS))
}

/** 给传输阶段套一个上界；底层写入已按临时文件+改名落盘，超时不会留下半截目标文件。 */
async function withUploadTimeout<T>(work: Promise<T>, seconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new RemoteFileError(`上传超时（${seconds}s）`)), seconds * 1000)
    timer?.unref()
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 远端运维工具的 Node 执行器。
 *
 * 只负责“解析资产 -> 建立传输 -> 调用文件/备份服务”，审批与风险判定仍由
 * policy/gate 与审批记录负责；这里绝不绕过审批直接执行写操作。
 */
export function createRemoteToolExecutor(options: RemoteExecutorOptions): RemoteToolExecutor {
  const { db } = options
  const backends = new Map<string, RemoteFileBackend>()
  const execs = new Map<string, RemoteExec>()
  const backendFingerprints = new Map<string, string>()
  const serverPoolKeys = new Map<string, string>()
  const sshPool = new Ssh2ConnectionPool()

  const serverConfigFingerprint = (row: ServerTargetRow): string =>
    JSON.stringify([
      row.address,
      row.sshUser,
      row.sshPort,
      row.identityFile,
      row.authMethod,
      row.compatMode,
      row.jumpTargetId,
      row.passwordCiphertext,
      row.compatPasswordCiphertext,
      row.otpCredentialId,
      row.updatedAt,
    ])

  const resolveServer = (host: string): ServerTargetRow | null => {
    const byId = getServerTarget(db, host)
    if (byId) return byId
    return listServerTargets(db).find((row) => row.alias === host) ?? null
  }

  const isTsshCompat = (row: ServerTargetRow): boolean =>
    row.compatMode === 'tssh' || row.compatMode === 'native_tssh'

  const credentialsFor = (row: ServerTargetRow): Ssh2Credentials | null => {
    // tssh 兼容模式由命令通道的 tssh 会话接管，这里不构造 ssh2 凭据。
    if (isTsshCompat(row)) return null
    const authMethod = row.authMethod || 'agent'
    if (!row.address) {
      if (authMethod === 'agent') return null
      throw new RemoteUnsupportedError('服务器未配置地址，无法发起 SSH 连接')
    }
    const credentials: Ssh2Credentials = {}
    if (row.passwordCiphertext) {
      try {
        credentials.password = options.decrypt(row.passwordCiphertext)
      } catch {
        throw new RemoteUnsupportedError(
          `服务器 ${row.alias} 已保存的 SSH 密码解密失败（本地加密主密钥不匹配），请在「设置 → 服务器」中重新保存密码后再试`,
        )
      }
    }
    if (row.identityFile) {
      try {
        credentials.privateKey = readFileSync(row.identityFile)
      } catch {
        throw new RemoteUnsupportedError(`无法读取私钥文件：${row.identityFile}`)
      }
    }
    if (!credentials.password && !credentials.privateKey) {
      // agent 认证交给系统 ssh，其余认证方式没有可用凭据。
      if ((row.authMethod || 'agent') === 'agent') return null
      throw new RemoteUnsupportedError('缺少可用凭据（无密码密文且无私钥）')
    }
    return credentials
  }

  const otpHandler = (row: ServerTargetRow): Ssh2KeyboardHandler | undefined => {
    if (!row.otpCredentialId || !row.otpMode || row.otpMode === 'none') return undefined
    const credential = listOtpCredentials(db).find((item) => item.id === row.otpCredentialId)
    if (!credential) {
      throw new RemoteUnsupportedError('服务器启用了动态口令，但未找到对应的 OTP 凭据')
    }
    let secret: string
    try {
      secret = options.decrypt(credential.secretCiphertext)
    } catch {
      throw new RemoteUnsupportedError(
        `服务器 ${row.alias} 关联的动态口令（OTP）密钥解密失败（本地加密主密钥不匹配），请在设置中重新保存 OTP 凭据后再试`,
      )
    }
    return () => [
      totp(secret, {
        digits: credential.digits,
        period: credential.period,
        algorithm: (credential.algorithm as 'SHA1' | 'SHA256' | 'SHA512') ?? 'SHA1',
      }),
    ]
  }

  const jumpRows = (row: ServerTargetRow): ServerTargetRow[] => {
    const hops: ServerTargetRow[] = []
    let current: ServerTargetRow | null = row
    const seen = new Set<string>([row.id])
    while (current?.jumpTargetId) {
      if (seen.has(current.jumpTargetId)) throw new RemoteUnsupportedError('跳板链路存在循环引用')
      seen.add(current.jumpTargetId)
      const jump = getServerTarget(db, current.jumpTargetId)
      if (!jump) throw new RemoteUnsupportedError('跳板服务器不存在')
      if (!jump.address) throw new RemoteUnsupportedError('跳板服务器未配置地址')
      hops.unshift(jump)
      current = jump
    }
    return hops
  }

  /** 系统 ssh 可使用 SSH 配置别名；ssh2 必须解析出真实地址。 */
  const endpointHost = (row: ServerTargetRow): string =>
    row.address?.trim() || row.configAlias?.trim() || row.alias

  const sshHostAddress = (row: ServerTargetRow): string | null => {
    const alias = row.configAlias?.trim() || row.alias
    if (!alias) return null
    try {
      const host = parseSshConfig(readFileSync(sshConfigPath(), 'utf8')).find(
        (item) => item.alias === alias,
      )
      return host?.hostname?.trim() || null
    } catch {
      return null
    }
  }

  const addressOf = (row: ServerTargetRow): string | null =>
    row.address?.trim() || sshHostAddress(row)

  /** 跳板链优先走 ssh2 forwardOut；纯 agent 链路退回系统 ssh -J。 */
  /** 解析 run_command/run_shell 的 ad-hoc 跳板参数；空数组视为未指定。 */
  const adHocJumpRows = (row: ServerTargetRow, jumpHosts: unknown): ServerTargetRow[] | null => {
    if (jumpHosts === undefined || jumpHosts === null) return null
    if (!Array.isArray(jumpHosts) || jumpHosts.length > 4) {
      throw new RemoteFileError('jump_hosts 必须为最多 4 个字符串')
    }
    const aliases = jumpHosts.map((item) => (typeof item === 'string' ? item.trim() : ''))
    if (aliases.length === 0) return null
    if (aliases.some((alias) => !alias || alias.length > 200)) {
      throw new RemoteFileError('jump_hosts 每项必须为 1-200 字符')
    }
    if (new Set(aliases).size !== aliases.length) {
      throw new RemoteFileError('jump_hosts 不能重复')
    }
    const hops = aliases.map((alias) => {
      const hop = resolveServer(alias)
      if (!hop || !hop.enabled) throw new RemoteFileError(`跳板服务器不在授权列表：${alias}`)
      return hop
    })
    if (hops.some((hop) => hop.id === row.id)) {
      throw new RemoteUnsupportedError('ad-hoc 跳板不能包含目标自身')
    }
    return hops
  }

  const jumpHost = (rows: ServerTargetRow[]): string =>
    rows
      .map((hop) => {
        const port = hop.sshPort && hop.sshPort !== 22 ? `:${hop.sshPort}` : ''
        return `${hop.sshUser ? `${hop.sshUser}@` : ''}${endpointHost(hop)}${port}`
      })
      .join(',')

  /** 按目标 + 显式跳板链构造命令执行器；不写入默认链路缓存。 */
  const createExec = (row: ServerTargetRow, hops: ServerTargetRow[]): RemoteExec => {
    if (options.execFactory) return options.execFactory(row, hops)
    const credentials = credentialsFor(row)
    const target = {
      host: endpointHost(row),
      user: row.sshUser,
      port: row.sshPort,
      identityFile: row.identityFile,
    }
    if (hops.length > 0) {
      const hopCredentials = hops.map((hop) => credentialsFor(hop))
      const targetCredentials = credentials
      const needsSsh2 =
        Boolean(row.otpCredentialId && row.otpMode !== 'none') ||
        hops.some((hop) =>
          Boolean(
            hop.passwordCiphertext ||
              (hop.otpCredentialId && hop.otpMode && hop.otpMode !== 'none'),
          ),
        )
      if (needsSsh2) {
        if (!targetCredentials) {
          throw new RemoteUnsupportedError('跳板链路目标使用 agent 认证，无法与密码/OTP 跳板组合')
        }
        const jumpHops: Ssh2JumpHop[] = []
        for (const [index, hop] of hops.entries()) {
          const hopCredential = hopCredentials[index]
          if (!hopCredential) {
            throw new RemoteUnsupportedError(
              `跳板服务器 ${hop.alias} 使用 agent 认证，无法与密码/OTP 链路组合`,
            )
          }
          const hopAddress = addressOf(hop)
          if (!hopAddress) {
            throw new RemoteUnsupportedError(`跳板服务器 ${hop.alias} 未配置地址`)
          }
          const hopOtp = otpHandler(hop)
          jumpHops.push({
            target: {
              host: hopAddress,
              user: hop.sshUser,
              port: hop.sshPort,
              identityFile: hop.identityFile,
            },
            credentials: hopCredential,
            ...(hopOtp ? { keyboardInteractive: hopOtp } : {}),
          })
        }
        const keyboardInteractive = otpHandler(row)
        const connect = createSsh2JumpConnect(jumpHops, undefined, keyboardInteractive)
        const targetAddress = addressOf(row)
        if (!targetAddress) throw new RemoteUnsupportedError('目标服务器未配置地址')
        const resolvedTarget = { ...target, host: targetAddress }
        const poolKey = buildSsh2PoolKey({
          target: resolvedTarget,
          credentials: targetCredentials,
          hasKeyboardInteractive: Boolean(keyboardInteractive),
          jumpHops,
        })
        serverPoolKeys.set(row.id, poolKey)
        return async (command, timeoutMs = 30_000) => {
          const result = await execSsh2({
            target: resolvedTarget,
            credentials: targetCredentials,
            command,
            timeoutMs,
            maxOutputBytes: 400_000,
            connect,
            pool: sshPool,
            poolKey,
            ...(keyboardInteractive ? { keyboardInteractive } : {}),
          })
          return {
            stdout: result.stdout,
            stderr: result.stderr,
            code: result.code,
            timedOut: result.timedOut,
          }
        }
      }
      const proxyJump = jumpHost(hops)
      const jumpTarget = { ...target, proxyJump }
      return async (command, timeoutMs = 30_000) => {
        // 巡检/部署采集脚本输出可达数十 KB，系统 ssh 默认 12 KB 会静默截断后段。
        const result = await execSshCommand({
          target: jumpTarget,
          command,
          timeoutMs,
          maxOutputBytes: 1_000_000,
        })
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          code: result.code,
          timedOut: result.timedOut,
        }
      }
    }
    if (credentials) {
      const keyboardInteractive = otpHandler(row)
      const targetAddress = addressOf(row)
      if (!targetAddress) throw new RemoteUnsupportedError('目标服务器未配置地址')
      const resolvedTarget = { ...target, host: targetAddress }
      const poolKey = buildSsh2PoolKey({
        target: resolvedTarget,
        credentials,
        hasKeyboardInteractive: Boolean(keyboardInteractive),
      })
      serverPoolKeys.set(row.id, poolKey)
      return async (command, timeoutMs = 30_000) => {
        const result = await execSsh2({
          target: resolvedTarget,
          credentials,
          command,
          timeoutMs,
          maxOutputBytes: 400_000,
          pool: sshPool,
          poolKey,
          ...(keyboardInteractive ? { keyboardInteractive } : {}),
        })
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          code: result.code,
          timedOut: result.timedOut,
        }
      }
    }
    return async (command, timeoutMs = 30_000) => {
      const result = await execSshCommand({
        target,
        command,
        timeoutMs,
        maxOutputBytes: 1_000_000,
      })
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.code,
        timedOut: result.timedOut,
      }
    }
  }

  const buildBackend = async (
    row: ServerTargetRow,
    hopsOverride?: ServerTargetRow[],
  ): Promise<RemoteFileBackend> => {
    if (options.backendFactory) return options.backendFactory(row)
    const fp = serverConfigFingerprint(row)
    if (!hopsOverride) {
      const cached = backends.get(row.id)
      if (cached && backendFingerprints.get(row.id) === fp) return cached
      if (cached) {
        backends.delete(row.id)
        execs.delete(row.id)
        backendFingerprints.delete(row.id)
        const oldKey = serverPoolKeys.get(row.id)
        if (oldKey) {
          serverPoolKeys.delete(row.id)
          sshPool.evictKey(oldKey)
        }
        await cached.close?.().catch(() => undefined)
      }
    }
    const hops = hopsOverride ?? (row.jumpTargetId ? jumpRows(row) : [])
    const exec = createExec(row, hops)
    const credentials = credentialsFor(row)
    let backend: RemoteFileBackend
    if (hops.length > 0 || !credentials) {
      backend = createCommandBackend(exec)
    } else {
      const keyboardInteractive = otpHandler(row)
      const targetAddress = addressOf(row)
      if (!targetAddress) throw new RemoteUnsupportedError('目标服务器未配置地址')
      backend = createSftpBackend({
        open: () =>
          openSftpConnection({
            target: {
              host: targetAddress,
              user: row.sshUser,
              port: row.sshPort,
              identityFile: row.identityFile,
            },
            credentials,
            ...(keyboardInteractive ? { keyboardInteractive } : {}),
          }),
        exec,
      })
    }
    if (!hopsOverride) {
      execs.set(row.id, exec)
      backends.set(row.id, backend)
      backendFingerprints.set(row.id, fp)
    }
    return backend
  }

  const backendFor = async (host: string): Promise<RemoteFileBackend> => {
    const row = resolveServer(host)
    if (!row) throw new RemoteFileError(`服务器不在授权列表：${host}`)
    return buildBackend(row)
  }

  const workspaceFromRun = (runId: string | null): string | null => {
    if (!runId) return null
    const run = getRun(db, runId)
    if (!run) return null
    const session = getSession(db, run.sessionId)
    return session?.workspaceId ?? null
  }

  const backupForBackend = (backend: RemoteFileBackend): BackupService =>
    createBackupService({
      db,
      backendFactory: () => backend,
      localRoot: options.localRoot ?? join(dataDir(), 'ops_backups'),
      encrypt: options.encrypt,
      decrypt: options.decrypt,
    })

  const tsshShell = (row: ServerTargetRow) => {
    const executable = findTssh({ tsshPath: row.compatTsshPath ?? undefined })
    if (!executable) {
      throw new RemoteUnsupportedError(
        '未找到 tssh。请先安装 trzsz-ssh，或在服务器配置里填写 tssh 可执行文件路径',
      )
    }
    let configPath: string | null = null
    let argv: string[]
    if (row.compatMode === 'tssh') {
      const config = buildTsshConfig(db, { decrypt: options.decrypt }, row)
      const directory = join(dataDir(), 'tssh-sessions')
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      configPath = join(
        directory,
        `tssh-${row.id.slice(0, 8)}-${randomBytes(4).toString('hex')}.conf`,
      )
      writeFileSync(configPath, config.content, { mode: 0o600 })
      chmodSync(configPath, 0o600)
      argv = [executable, '-F', configPath, '--tcp', '-o', 'ConnectTimeout=15', config.alias]
    } else {
      argv = [executable, '--tcp', '-o', 'ConnectTimeout=15', row.configAlias || row.alias]
    }
    const spawnSpec =
      process.platform === 'darwin'
        ? { file: 'script', args: ['-q', '/dev/null', ...argv] }
        : {
            file: 'script',
            args: ['-q', '-c', argv.map((part) => shellQuote(part)).join(' '), '/dev/null'],
          }
    return {
      spawn: spawnSpec,
      login: { mode: row.compatMode === 'tssh' ? ('tssh' as const) : ('native_tssh' as const) },
      cleanup: () => {
        if (!configPath) return
        try {
          unlinkSync(configPath)
        } catch {
          // 文件可能已被清理
        }
      },
    }
  }

  const formatShellResult = (
    result: { output: string; code: number; timedOut: boolean },
    maxOutputChars: number,
    timeoutSeconds: number,
  ): RemoteToolResult => {
    const raw = result.output.trim()
    const truncated = raw ? truncateOutput(raw, maxOutputChars) : ''
    if (result.timedOut) {
      return {
        ok: false,
        content: `${truncated || '(无输出)'}\n（命令 ${timeoutSeconds}s 超时未结束，已终止；远端 shell 会话已重置）`,
      }
    }
    if (result.code !== 0) {
      throw new RemoteFileError(
        truncated.slice(0, 2000) || `命令失败（退出码 ${result.code}，无输出）`,
      )
    }
    return { ok: true, content: truncated || '(无输出)' }
  }

  const formatExecResult = (
    result: RemoteExecResult,
    maxOutputChars: number,
    timeoutSeconds: number,
  ): RemoteToolResult => {
    const raw = `${result.stdout}${result.stderr}`.trim()
    const truncated = raw ? truncateOutput(raw, maxOutputChars) : ''
    if (result.timedOut || result.code === -1) {
      return {
        ok: false,
        content: `${truncated || '(无输出)'}\n（命令 ${timeoutSeconds}s 超时未结束，已终止）`,
      }
    }
    if (result.code !== 0) {
      throw new RemoteFileError(
        truncated.slice(0, 2000) || `命令失败（退出码 ${result.code ?? 'unknown'}，无输出）`,
      )
    }
    return { ok: true, content: truncated || '(无输出)' }
  }

  /**
   * upload_to_server：本机文件 -> 服务器。
   *
   * 走 Agent 接管时把二进制转成 base64 交给上传任务（uploadToAgent 支持
   * contentBase64，落盘与 sha256 校验由被控端完成）；否则读取 Buffer 后原子写入，
   * 并用远端 sha256 复核。审批仍由调用方的 gate 负责，这里只做执行期边界校验。
   */
  const runUploadToServer = async (
    row: ServerTargetRow,
    args: Record<string, unknown>,
    context: RemoteToolContext,
  ): Promise<RemoteToolResult> => {
    const local = readLocalUploadFile(requireString(args, 'local_path'))
    const remotePath = normalizeUploadRemotePath(
      requireString(args, 'remote_path'),
      row.readRoots ?? [],
    )
    const timeoutSeconds = uploadTimeoutSeconds(args.timeout_seconds)

    if (agentOwnsAlias(db, row.alias)) {
      const upload = options.agentUpload ?? uploadToAgent
      try {
        await upload(db, row.alias, {
          remotePath,
          contentBase64: local.data.toString('base64'),
          mode: 0o644,
          isCancelled: () => {
            const run = context.runId ? getRun(db, context.runId) : null
            return Boolean(run?.cancelRequested)
          },
        })
      } catch (error) {
        throw new RemoteFileError(error instanceof Error ? error.message : String(error))
      }
      return {
        ok: true,
        content: json({
          remote_path: remotePath,
          size_bytes: local.data.length,
          sha256: local.sha256,
          transport: 'agent',
        }),
      }
    }

    const backend = options.uploadBackendFactory
      ? options.uploadBackendFactory(row)
      : await buildBackend(row)
    await withUploadTimeout(
      (async () => {
        await backend.writeBytesAtomic(remotePath, local.data, 0o644)
        const actual = await backend.sha256(remotePath)
        if (actual !== local.sha256) {
          throw new RemoteFileError('上传校验失败：远端 sha256 与本地不一致')
        }
      })(),
      timeoutSeconds,
    )
    return {
      ok: true,
      content: json({
        remote_path: remotePath,
        size_bytes: local.data.length,
        sha256: local.sha256,
        transport: 'sftp',
      }),
    }
  }

  let builtinRegistry: Record<string, BuiltinTool> | null = null
  const getBuiltinTool = (name: string): BuiltinTool | undefined => {
    if (!builtinRegistry) {
      builtinRegistry = createBuiltinTools({
        exec: async (targetHost, command, execOptions) => {
          const res = await execOnHost(
            targetHost,
            command,
            execOptions?.timeoutMs ?? 30_000,
            execOptions?.jumpHosts,
          )
          return { stdout: res.stdout, stderr: res.stderr, code: res.code ?? -1 }
        },
      })
    }
    return builtinRegistry[name]
  }

  const execOnHost = async (
    host: string,
    command: string,
    timeoutMs = 30_000,
    jumpHosts?: string[],
  ) => {
    const row = resolveServer(host)
    if (!row) throw new RemoteFileError(`服务器不在授权列表：${host}`)
    if (!row.enabled) throw new RemoteFileError(`服务器已停用：${host}`)
    if (jumpHosts !== undefined && jumpHosts.length > 0) {
      if (jumpHosts.length > 4) throw new RemoteUnsupportedError('ad-hoc 跳板最多 4 跳')
      const hops = jumpHosts.map((alias) => {
        const hop = resolveServer(alias)
        if (!hop || !hop.enabled) throw new RemoteFileError(`跳板服务器不在授权列表：${alias}`)
        return hop
      })
      if (new Set(hops.map((hop) => hop.id)).size !== hops.length) {
        throw new RemoteUnsupportedError('ad-hoc 跳板不能重复')
      }
      if (hops.some((hop) => hop.id === row.id)) {
        throw new RemoteUnsupportedError('ad-hoc 跳板不能包含目标自身')
      }
      return createExec(row, hops)(command, timeoutMs)
    }
    if (!execs.has(row.id)) await buildBackend(row)
    const exec = execs.get(row.id)
    if (!exec) throw new RemoteUnsupportedError('当前服务器没有可用的命令通道')
    return exec(command, timeoutMs)
  }

  const runTool = async (
    toolName: string,
    args: Record<string, unknown>,
    _context: RemoteToolContext = {},
  ): Promise<RemoteToolResult> => {
    const host = requireString(args, 'host')
    const workspaceId =
      optionalString(args, 'workspace_id') ??
      _context.workspaceId ??
      workspaceFromRun(_context.runId ?? null)
    const server = resolveServer(host)
    if (!server) throw new RemoteFileError(`服务器不在授权列表：${host}`)
    // 上传分支自己决定走 agent 还是 SFTP，避免纯 agent 链路被 SSH 后端构建拖累。
    if (toolName === 'upload_to_server') return runUploadToServer(server, args, _context)
    const serverId = server.id
    const backend = await buildBackend(server)
    const service = backupForBackend(backend)

    switch (toolName) {
      case 'run_command':
      case 'run_shell': {
        const command = requireString(args, 'command')
        const dangerous = dangerousCommandReason(command)
        if (dangerous) throw new RemoteFileError(`拒绝执行灾难级命令：${dangerous}`)
        const timeoutSeconds = Math.max(
          1,
          Math.min(Math.trunc(Number(args.timeout_seconds ?? 60)) || 60, 600),
        )
        const maxOutputChars = Math.max(
          256,
          Math.trunc(
            Number(args.max_output_chars ?? (toolName === 'run_shell' ? 120_000 : 60_000)),
          ) || 12_000,
        )
        const row = resolveServer(host)
        if (!row) throw new RemoteFileError(`服务器不在授权列表：${host}`)
        const runId = _context.runId ?? null
        const agentEndpoint = agentOwnsAlias(db, row.alias)
        const explicitHops = adHocJumpRows(row, args.jump_hosts)
        if (explicitHops) {
          if (agentEndpoint || isTsshCompat(row)) {
            throw new RemoteUnsupportedError('目标使用 Agent/tssh 通道，暂不支持 ad-hoc 跳板')
          }
          const exec = createExec(row, explicitHops)
          const result = await exec(command, timeoutSeconds * 1000)
          return formatExecResult(result, maxOutputChars, timeoutSeconds)
        }
        if (agentEndpoint) {
          try {
            const content = await runAgentCommand(db, row.alias, {
              command,
              timeoutSeconds,
              maxOutputChars,
              isCancelled: () => {
                const run = runId ? getRun(db, runId) : null
                return Boolean(run?.cancelRequested)
              },
            })
            return { ok: true, content }
          } catch (error) {
            throw new RemoteFileError(error instanceof Error ? error.message : String(error))
          }
        }
        if (isTsshCompat(row)) {
          if (!runId) throw new RemoteUnsupportedError('tssh 兼容通道需要运行上下文')
          const spec = tsshShell(row)
          try {
            const result = await runInRemoteShell({
              runId,
              host: row.alias,
              ...spec,
              command,
              timeoutMs: timeoutSeconds * 1000,
              isCancelled: () => {
                const run = getRun(db, runId)
                return Boolean(run?.cancelRequested)
              },
            })
            return formatShellResult(result, maxOutputChars, timeoutSeconds)
          } catch (error) {
            if (error instanceof RemoteShellGone) {
              throw new RemoteUnsupportedError(`tssh 会话建立失败：${error.message}`)
            }
            throw error
          }
        }
        const credentials = credentialsFor(row)
        const hops = row.jumpTargetId ? jumpRows(row) : []
        const otpEnabled = Boolean(row.otpCredentialId && row.otpMode !== 'none')
        const hopsNeedSecrets = hops.some(
          (hop) =>
            Boolean(hop.passwordCiphertext) ||
            (hop.otpCredentialId ? hop.otpMode !== 'none' : false),
        )
        // 纯 agent/密钥链路走常驻系统 ssh，命令之间保留 cwd 与环境变量。
        if (runId && !credentials?.password && !otpEnabled && !hopsNeedSecrets) {
          const proxyJump = jumpHost(hops)
          try {
            const result = await runInRemoteShell({
              runId,
              host: row.alias,
              target: {
                host: row.address ?? row.configAlias ?? row.alias,
                user: row.sshUser,
                port: row.sshPort,
                identityFile: row.identityFile,
                ...(proxyJump ? { proxyJump } : {}),
              },
              command,
              timeoutMs: timeoutSeconds * 1000,
              isCancelled: () => {
                const run = getRun(db, runId)
                return Boolean(run?.cancelRequested)
              },
            })
            return formatShellResult(result, maxOutputChars, timeoutSeconds)
          } catch (error) {
            if (!(error instanceof RemoteShellGone)) throw error
            // 常驻通道建不起来时退回一次性执行，让调用方拿到真实 SSH 错误。
          }
        }
        if (!execs.has(row.id)) {
          if (options.execFactory) {
            execs.set(row.id, createExec(row, hops))
          } else {
            await buildBackend(row)
          }
        }
        const exec = execs.get(row.id)
        if (!exec) throw new RemoteUnsupportedError('当前服务器没有可用的命令通道')
        const result = await exec(command, timeoutSeconds * 1000)
        return formatExecResult(result, maxOutputChars, timeoutSeconds)
      }
      case 'remote_file_stat': {
        const path = requireString(args, 'path')
        ensureNotSensitive(path)
        const stat = await service.stat(host, path)
        return {
          ok: true,
          content: json({
            path,
            size: stat.size,
            mode: stat.mode,
            mtime: stat.mtime,
            is_file: stat.isFile,
          }),
        }
      }
      case 'remote_file_read': {
        const path = requireString(args, 'path')
        const maxBytes = Number(args.max_bytes ?? 200_000)
        return {
          ok: true,
          content: await service.readText(
            host,
            path,
            Number.isFinite(maxBytes) ? maxBytes : 200_000,
          ),
        }
      }
      case 'remote_file_write': {
        if (!workspaceId) throw new RemoteFileError('缺少 workspace_id（当前会话未绑定项目）')
        if (agentOwnsAlias(db, server.alias)) {
          const path = requireString(args, 'path')
          ensureNotSensitive(path)
          const content = String(args.content ?? '')
          try {
            const message = await uploadToAgent(db, server.alias, {
              remotePath: path,
              content,
              mode: Number(args.mode ?? 0o644),
              isCancelled: () => {
                const run = _context.runId ? getRun(db, _context.runId) : null
                return Boolean(run?.cancelRequested)
              },
            })
            return { ok: true, content: json({ path, message }) }
          } catch (error) {
            throw new RemoteFileError(error instanceof Error ? error.message : String(error))
          }
        }
        const result = await service.writeText({
          workspaceId,
          serverId,
          path: requireString(args, 'path'),
          content: String(args.content ?? ''),
          runId: _context.runId ?? null,
        })
        return { ok: true, content: json(result) }
      }
      case 'remote_file_delete': {
        if (!workspaceId) throw new RemoteFileError('缺少 workspace_id（当前会话未绑定项目）')
        const result = await service.deleteFile({
          workspaceId,
          serverId,
          path: requireString(args, 'path'),
          runId: _context.runId ?? null,
        })
        return { ok: true, content: json(result) }
      }
      case 'file_backup_create': {
        if (!workspaceId) throw new RemoteFileError('缺少 workspace_id（当前会话未绑定项目）')
        const record = await service.backupFile({
          workspaceId,
          serverId,
          path: requireString(args, 'path'),
          operationId: _context.approvalId ?? null,
          runId: _context.runId ?? null,
        })
        return {
          ok: true,
          content: json({
            backup_id: record.id,
            version: record.version,
            kind: record.kind,
            destination: record.destination,
            backup_path: record.backupPath,
            sha256: record.sha256,
          }),
        }
      }
      case 'file_backup_list': {
        if (!workspaceId) throw new RemoteFileError('缺少 workspace_id（当前会话未绑定项目）')
        const path = requireString(args, 'path')
        return {
          ok: true,
          content: json(
            listBackups(db, { workspaceId, serverId, sourcePath: path }).map((item) => ({
              backup_id: item.id,
              version: item.version,
              kind: item.kind,
              destination: item.destination,
              backup_path: item.backupPath,
              size_bytes: item.sizeBytes,
              sha256: item.sha256,
              pinned: item.pinned,
              status: item.status,
              created_at: item.createdAt,
            })),
          ),
        }
      }
      case 'file_backup_diff': {
        if (!workspaceId) throw new RemoteFileError('缺少 workspace_id（当前会话未绑定项目）')
        return {
          ok: true,
          content: await service.diff({
            workspaceId,
            serverId,
            backupId: requireString(args, 'backup_id'),
          }),
        }
      }
      case 'file_backup_restore': {
        if (!workspaceId) throw new RemoteFileError('缺少 workspace_id（当前会话未绑定项目）')
        const result = await service.restore({
          workspaceId,
          serverId,
          backupId: requireString(args, 'backup_id'),
          runId: _context.runId ?? null,
        })
        return { ok: true, content: json(result) }
      }
      case 'file_backup_cleanup_plan': {
        if (!workspaceId) throw new RemoteFileError('缺少 workspace_id（当前会话未绑定项目）')
        return {
          ok: true,
          content: json(
            await service.cleanupPlan({
              workspaceId,
              serverId,
              sourcePath: requireString(args, 'path'),
            }),
          ),
        }
      }
      case 'file_backup_cleanup': {
        if (!workspaceId) throw new RemoteFileError('缺少 workspace_id（当前会话未绑定项目）')
        return {
          ok: true,
          content: json(
            await service.cleanup({
              workspaceId,
              serverId,
              sourcePath: requireString(args, 'path'),
            }),
          ),
        }
      }
      case 'file_backup_delete': {
        if (!workspaceId) throw new RemoteFileError('缺少 workspace_id（当前会话未绑定项目）')
        await service.deleteBackup({
          workspaceId,
          serverId,
          backupId: requireString(args, 'backup_id'),
        })
        return { ok: true, content: json({ deleted: true, backup_id: args.backup_id }) }
      }
      default: {
        const builtin = getBuiltinTool(toolName)
        if (builtin) {
          const output = await builtin.execute({ ...args, host: server.alias })
          return { ok: true, content: output }
        }
        throw new RemoteUnsupportedError(`Node 执行器尚未支持工具：${toolName}`)
      }
    }
  }

  return {
    async backupFor(host) {
      return backupForBackend(await backendFor(host))
    },
    resolveServer,
    exec: execOnHost,
    async run(toolName, args, context = {}) {
      try {
        return await runTool(toolName, args, context)
      } catch (error) {
        return {
          ok: false,
          content: error instanceof Error ? error.message : String(error),
        }
      }
    },
    async close() {
      sshPool.closeAll(true)
      serverPoolKeys.clear()
      for (const backend of backends.values()) {
        await backend.close()
      }
      backends.clear()
      execs.clear()
    },
  }
}
