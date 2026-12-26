/**
 * 基于 ssh2 的进程内 SSH 执行（不依赖系统 ssh 二进制）。
 *
 * 口径与 Python 侧 paramiko 通道保持一致：
 * - readyTimeout / keepaliveInterval 缺省 20s / 10s，超时的 timeout 选项与之一致；
 * - 输出按字节上限截断，并收敛到 UTF-8 码点边界（与 exec.ts 同口径）；
 * - 超时先 close channel、再 destroy 连接，结果 timedOut=true；
 * - 连接或认证失败 code=-1，错误文本并入 stderr；
 * - 主机密钥校验（known_hosts）与 OTP 交互由上层模块负责，这里不做。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { Client } from 'ssh2'
import type { ClientChannel, ConnectConfig, ExecOptions } from 'ssh2'

import { evaluateHostKey } from './known-hosts'
import { buildSsh2PoolKey, type PooledSsh2Lease, type Ssh2ConnectionPool } from './ssh2-pool'
import type { SshTarget } from './types'

export const DEFAULT_SSH2_PORT = 22
export const DEFAULT_SSH2_READY_TIMEOUT_MS = 20_000
export const DEFAULT_SSH2_KEEPALIVE_INTERVAL_MS = 10_000
export const DEFAULT_SSH2_TIMEOUT_MS = 25_000
export const DEFAULT_SSH2_MAX_OUTPUT_BYTES = 12_000
export const DEFAULT_SSH2_USER = 'root'
export const DEFAULT_SSH2_TRY_KEYBOARD = false

/** 连接失败（拨号/握手/认证）的统一退出码，与 exec.ts 的 -1 对齐。 */
export const SSH2_CONNECT_ERROR_CODE = -1

/** keyboard-interactive 回调：按提示返回应答（OTP 动态码等）。 */
export type Ssh2KeyboardHandler = (prompts: string[]) => string[] | Promise<string[]>

export interface Ssh2JumpHop {
  target: SshTarget
  credentials: Ssh2Credentials
  configOptions?: BuildSsh2ConfigOptions
  keyboardInteractive?: Ssh2KeyboardHandler
}

export interface Ssh2Credentials {
  password?: string | null
  privateKey?: string | Buffer | null
  passphrase?: string | Buffer | null
}

export interface BuildSsh2ConfigOptions {
  /** 握手超时，同时用于 socket timeout，默认 20000ms。 */
  readyTimeoutMs?: number
  /** SSH 层 keepalive 间隔，0 关闭，默认 10000ms。 */
  keepaliveIntervalMs?: number
  /** 是否在密码/公钥失败后尝试 keyboard-interactive，默认 false。 */
  tryKeyboard?: boolean
}

/**
 * 目标 + 凭据 => ssh2 ConnectConfig。
 * 只输出显式提供的字段：没有密码就不出现 password，没有私钥就不出现 privateKey。
 */
export function buildSsh2Config(
  target: SshTarget,
  credentials: Ssh2Credentials = {},
  options: BuildSsh2ConfigOptions = {},
): ConnectConfig {
  const host = target.host?.trim() ?? ''
  if (host === '') {
    throw new Error('host 不能为空')
  }

  const port = target.port ?? DEFAULT_SSH2_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`port 必须是 1-65535 之间的整数：${port}`)
  }

  const readyTimeout = positiveInt(
    options.readyTimeoutMs ??
      (target.connectTimeoutSeconds != null ? target.connectTimeoutSeconds * 1000 : undefined),
    DEFAULT_SSH2_READY_TIMEOUT_MS,
  )
  const keepaliveInterval = nonNegativeInt(
    options.keepaliveIntervalMs,
    DEFAULT_SSH2_KEEPALIVE_INTERVAL_MS,
  )

  const config: ConnectConfig = {
    host,
    port,
    username: target.user && target.user !== '' ? target.user : DEFAULT_SSH2_USER,
    readyTimeout,
    // socket 层超时略高于握手超时，让 ssh2 自己的 readyTimeout 先给出可读错误。
    timeout: readyTimeout + 1_000,
    keepaliveInterval,
    tryKeyboard: options.tryKeyboard ?? DEFAULT_SSH2_TRY_KEYBOARD,
  }

  if (credentials.password != null && credentials.password !== '') {
    config.password = credentials.password
  }
  if (credentials.privateKey != null && credentials.privateKey !== '') {
    config.privateKey = credentials.privateKey
  }
  if (credentials.passphrase != null && credentials.passphrase !== '') {
    config.passphrase = credentials.passphrase
  }

  // 主机密钥校验：非显式关闭（strictHostKeyChecking === 'no'）时接入 known_hosts 校验，
  // 遇到指纹变化（mismatch）直接拒绝连接；首次连接按 TOFU 策略放行（strict === 'yes' 时拒绝）。
  if (target.strictHostKeyChecking !== 'no') {
    const strict = target.strictHostKeyChecking === 'yes'
    config.hostVerifier = (key: Buffer | string) => {
      if (!Buffer.isBuffer(key) || key.length < 4) return false
      const typeLen = key.readUInt32BE(0)
      if (typeLen <= 0 || 4 + typeLen > key.length) return false
      const keyType = key.subarray(4, 4 + typeLen).toString('ascii')
      const knownHostsPath = join(homedir(), '.ssh', 'known_hosts')
      let knownHosts = ''
      try {
        knownHosts = readFileSync(knownHostsPath, 'utf8')
      } catch {
        knownHosts = ''
      }
      const evaluation = evaluateHostKey({
        knownHosts,
        host,
        port,
        keyType,
        publicKeyBase64: key.toString('base64'),
        trustOnFirstUse: !strict,
      })
      return evaluation.accept
    }
  }

  return config
}

export interface Ssh2SessionOptions {
  env?: NodeJS.ProcessEnv
  pty?: boolean
}

export type Ssh2ExecCallback = (error: Error | undefined, channel: ClientChannel) => void

/** 执行命令的最小会话接口：exec + end（超时路径额外使用 destroy）。 */
export interface SessionLike {
  exec(command: string, callback: Ssh2ExecCallback): unknown
  exec(command: string, options: ExecOptions, callback: Ssh2ExecCallback): unknown
  end(): unknown
  destroy?(): unknown
  /** 底层连接断开或发生致命错误时的通知钩子（供连接池及时驱逐陈旧连接）。 */
  onClose?(listener: () => void): void
  /** 跳板链需要从已建连的客户端上开转发通道。 */
  forwardOut?(
    srcIP: string,
    srcPort: number,
    dstIP: string,
    dstPort: number,
  ): Promise<ClientChannel>
}

/**
 * 把 ssh2 Client 包装成 SessionLike。
 * ready 前调用 exec 会直接回调错误；ready 前 end 会清掉事件后关闭连接，避免残留监听。
 * clientFactory 仅供测试注入 fake，默认 `new Client()`。
 */
export function createSsh2SessionFactory(
  config: ConnectConfig,
  clientFactory: () => Client = () => new Client(),
  keyboardInteractive?: Ssh2KeyboardHandler,
): Promise<SessionLike> {
  return new Promise((resolve, reject) => {
    const client = clientFactory()
    let ready = false
    let closed = false

    const onKeyboard = (
      _name: string,
      _instructions: string,
      _language: string,
      prompts: Array<{ prompt: string; echo?: boolean }>,
      finish: (responses: string[]) => void,
    ): void => {
      Promise.resolve(keyboardInteractive?.(prompts.map((item) => item.prompt)) ?? [])
        .then((responses) => finish(responses))
        .catch(() => finish([]))
    }
    if (keyboardInteractive) {
      client.on('keyboard-interactive', onKeyboard)
    }

    const cleanup = (): void => {
      if (keyboardInteractive) client.removeListener('keyboard-interactive', onKeyboard)
      client.removeAllListeners('ready')
      client.removeAllListeners('error')
      client.removeAllListeners('end')
      client.removeAllListeners('close')
      client.removeAllListeners('timeout')
      // 关闭过程中的 socket/SSH 错误不再向外传播，避免未处理的 'error' 事件。
      client.on('error', () => {})
    }

    const closeListeners = new Set<() => void>()
    const notifyClosed = (): void => {
      if (closed) return
      closed = true
      ready = false
      for (const listener of [...closeListeners]) {
        try {
          listener()
        } catch {
          // 监听回调异常不影响底层清理
        }
      }
      closeListeners.clear()
    }

    const close = (): void => {
      if (closed) {
        return
      }
      notifyClosed()
      cleanup()
      try {
        client.end()
      } catch {
        // 连接已断开时 end 可能抛错，忽略。
      }
    }

    client.once('ready', () => {
      ready = true
      // ready 之后切换为连接保活监听：对端主动断开/重置时及时通知连接池驱逐，且不触发未处理 error。
      client.removeAllListeners('error')
      client.removeAllListeners('timeout')
      const onDisconnect = (): void => {
        notifyClosed()
        cleanup()
      }
      client.once('close', onDisconnect)
      client.once('end', onDisconnect)
      client.on('error', onDisconnect)

      resolve({
        exec(command: string, arg1?: unknown, arg2?: unknown): unknown {
          const callback = (arg2 ?? arg1) as Ssh2ExecCallback
          const options = arg2 ? (arg1 as ExecOptions) : undefined
          if (closed || !ready) {
            const error = new Error('SSH 会话已关闭')
            callback(error, undefined as unknown as ClientChannel)
            return
          }
          if (options) {
            return client.exec(command, options, callback)
          }
          return client.exec(command, callback)
        },
        end(): void {
          close()
        },
        destroy(): void {
          notifyClosed()
          cleanup()
          try {
            client.destroy()
          } catch {
            // 同上。
          }
        },
        onClose(listener: () => void): void {
          if (closed) {
            listener()
            return
          }
          closeListeners.add(listener)
        },
      })
    })

    client.once('error', (error: Error) => {
      cleanup()
      closed = true
      client.destroy()
      reject(error)
    })

    client.once('timeout', () => {
      cleanup()
      closed = true
      client.destroy()
      reject(new Error('SSH 连接超时'))
    })

    try {
      client.connect(keyboardInteractive ? { ...config, tryKeyboard: true } : config)
    } catch (error) {
      cleanup()
      closed = true
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

export interface ExecSsh2Options {
  target: SshTarget
  credentials: Ssh2Credentials
  command: string
  /** 整条命令（含连接）的上限，默认 25000ms。 */
  timeoutMs?: number
  /** stdout / stderr 各自的上限，默认 12000 字节。 */
  maxOutputBytes?: number
  /** 连接工厂，默认 createSsh2SessionFactory(buildSsh2Config(...))；测试可注入 fake。 */
  connect?: (config: ConnectConfig) => Promise<SessionLike>
  /** keyboard-interactive 应答（OTP 等）；提供时自动开启 tryKeyboard。 */
  keyboardInteractive?: Ssh2KeyboardHandler
  /** 透传给 buildSsh2Config。 */
  configOptions?: BuildSsh2ConfigOptions
  /** 是否分配 PTY（默认 false）。 */
  pty?: boolean
  /** 可选连接池：传入后复用底层 ssh2.Client 并在其上新开 exec channel。 */
  pool?: Ssh2ConnectionPool
  /** 可选自定义池键（带跳板链时应由上层传入含跳板信息的键）。 */
  poolKey?: string
}

export interface ExecSsh2Result {
  stdout: string
  stderr: string
  /** 远端退出码；超时或被 kill 为 null；连接失败为 -1。 */
  code: number | null
  timedOut: boolean
  truncated: boolean
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value)) {
    return fallback
  }
  return Math.max(1, Math.floor(value))
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value)) {
    return fallback
  }
  return Math.max(0, Math.floor(value))
}

function toBuffer(chunk: unknown): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 去掉末尾不完整的 UTF-8 多字节序列，仅在截断路径调用。 */
function trimIncompleteUtf8(bytes: Buffer): Buffer {
  let index = bytes.length - 1
  let continuations = 0
  while (index >= 0 && continuations < 3 && (bytes[index]! & 0xc0) === 0x80) {
    index -= 1
    continuations += 1
  }
  if (index < 0) {
    return bytes
  }

  const lead = bytes[index]!
  let expected = 0
  if ((lead & 0x80) === 0x00) expected = 1
  else if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else return bytes

  return bytes.length - index < expected ? bytes.subarray(0, index) : bytes
}

class ByteBudget {
  readonly #limit: number
  readonly #chunks: Buffer[] = []
  #size = 0
  truncated = false

  constructor(limit: number) {
    this.#limit = limit
  }

  get size(): number {
    return this.#size
  }

  push(chunk: Buffer): void {
    if (this.truncated || chunk.length === 0) {
      return
    }
    const remaining = this.#limit - this.#size
    if (chunk.length <= remaining) {
      this.#chunks.push(chunk)
      this.#size += chunk.length
      return
    }
    if (remaining > 0) {
      this.#chunks.push(chunk.subarray(0, remaining))
      this.#size += remaining
    }
    this.truncated = true
  }

  text(): string {
    const bytes = Buffer.concat(this.#chunks)
    return (this.truncated ? trimIncompleteUtf8(bytes) : bytes).toString('utf8')
  }
}

function safeClose(target: { close?: () => void; destroy?: () => void } | null | undefined): void {
  if (!target) {
    return
  }
  try {
    if (typeof target.close === 'function') {
      target.close()
    } else if (typeof target.destroy === 'function') {
      target.destroy()
    }
  } catch {
    // 已关闭或底层已断开时忽略。
  }
}

function safeEnd(session: SessionLike | null | undefined): void {
  if (!session) {
    return
  }
  try {
    session.end()
  } catch {
    // 同上。
  }
}

function safeDestroy(session: SessionLike | null | undefined): void {
  if (!session) {
    return
  }
  try {
    if (typeof session.destroy === 'function') {
      session.destroy()
    } else {
      session.end()
    }
  } catch {
    // 同上。
  }
}

function connectClient(
  client: Client,
  config: ConnectConfig,
  keyboardInteractive?: Ssh2KeyboardHandler,
  timeoutMs = DEFAULT_SSH2_READY_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      client.removeListener('ready', onReady)
      client.removeListener('error', onError)
      client.removeListener('timeout', onTimeout)
      if (keyboardInteractive) client.removeListener('keyboard-interactive', onKeyboard)
    }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      if (error) {
        client.on('error', () => {})
        client.destroy()
        reject(error)
      } else resolve()
    }
    const timer = setTimeout(() => finish(new Error('SSH 连接超时')), timeoutMs)
    const onReady = (): void => finish()
    const onError = (error: Error): void => finish(error)
    const onTimeout = (): void => finish(new Error('SSH 连接超时'))
    const onKeyboard = (
      _name: string,
      _instructions: string,
      _language: string,
      prompts: Array<{ prompt: string; echo?: boolean }>,
      done: (responses: string[]) => void,
    ): void => {
      Promise.resolve(keyboardInteractive?.(prompts.map((item) => item.prompt)) ?? [])
        .then((responses) => done(responses))
        .catch(() => done([]))
    }
    client.once('ready', onReady)
    client.once('error', onError)
    client.once('timeout', onTimeout)
    if (keyboardInteractive) client.on('keyboard-interactive', onKeyboard)
    try {
      client.connect(keyboardInteractive ? { ...config, tryKeyboard: true } : config)
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/**
 * 通过 ProxyJump 链建立目标会话：跳板逐级 forwardOut，目标客户端复用最后一个流。
 * 任一环节失败都会关闭已建立的连接；end/destroy 同时清理目标与全部跳板。
 */
export function createSsh2JumpConnect(
  hops: Ssh2JumpHop[],
  clientFactory: () => Client = () => new Client(),
  targetKeyboardInteractive?: Ssh2JumpHop['keyboardInteractive'],
): (config: ConnectConfig) => Promise<SessionLike> {
  if (hops.length === 0) throw new Error('跳板链不能为空')
  return async (targetConfig: ConnectConfig): Promise<SessionLike> => {
    const clients: Client[] = []
    const closeAll = (): void => {
      for (const client of clients.splice(0).reverse()) {
        try {
          client.end()
        } catch {
          // 已断开时忽略。
        }
      }
    }
    try {
      let stream: ClientChannel | null = null
      for (const [index, hop] of hops.entries()) {
        const config = buildSsh2Config(hop.target, hop.credentials, hop.configOptions)
        if (stream) config.sock = stream
        const client = clientFactory()
        clients.push(client)
        await connectClient(
          client,
          config,
          hop.keyboardInteractive,
          hop.configOptions?.readyTimeoutMs ?? DEFAULT_SSH2_READY_TIMEOUT_MS,
        )
        const next = hops[index + 1]?.target ?? {
          host: targetConfig.host as string,
          port: typeof targetConfig.port === 'number' ? targetConfig.port : DEFAULT_SSH2_PORT,
        }
        stream = await new Promise<ClientChannel>((resolve, reject) => {
          client.forwardOut(
            '127.0.0.1',
            0,
            next.host,
            next.port ?? DEFAULT_SSH2_PORT,
            (error, channel) => {
              if (error) reject(error)
              else resolve(channel)
            },
          )
        })
      }
      const target = clientFactory()
      clients.push(target)
      const targetStream = stream as ClientChannel
      await connectClient(
        target,
        { ...targetConfig, sock: targetStream },
        targetKeyboardInteractive,
        typeof targetConfig.readyTimeout === 'number' && targetConfig.readyTimeout > 0
          ? targetConfig.readyTimeout
          : DEFAULT_SSH2_READY_TIMEOUT_MS,
      )

      let jumpClosed = false
      const closeListeners = new Set<() => void>()
      const notifyJumpClosed = (): void => {
        if (jumpClosed) return
        jumpClosed = true
        for (const listener of [...closeListeners]) {
          try {
            listener()
          } catch {
            // 同上。
          }
        }
        closeListeners.clear()
      }
      // 跳板链中任一跳断开，整条转发链都不可再用，通知连接池驱逐并吞掉 post-ready error。
      for (const hopClient of clients) {
        hopClient.once('close', notifyJumpClosed)
        hopClient.once('end', notifyJumpClosed)
        hopClient.on('error', notifyJumpClosed)
      }

      const session: SessionLike = {
        exec(command: string, arg1?: unknown, arg2?: unknown): unknown {
          const callback = (arg2 ?? arg1) as Ssh2ExecCallback
          const options = arg2 ? (arg1 as ExecOptions) : undefined
          if (jumpClosed) {
            callback(new Error('SSH 跳板会话已关闭'), undefined as unknown as ClientChannel)
            return
          }
          return options ? target.exec(command, options, callback) : target.exec(command, callback)
        },
        end(): void {
          notifyJumpClosed()
          const index = clients.indexOf(target)
          if (index >= 0) clients.splice(index, 1)
          try {
            target.end()
          } finally {
            closeAll()
          }
        },
        destroy(): void {
          notifyJumpClosed()
          const index = clients.indexOf(target)
          if (index >= 0) clients.splice(index, 1)
          try {
            target.destroy()
          } finally {
            for (const client of clients.splice(0).reverse()) {
              try {
                client.destroy()
              } catch {
                // 同上。
              }
            }
          }
        },
        onClose(listener: () => void): void {
          if (jumpClosed) {
            listener()
            return
          }
          closeListeners.add(listener)
        },
        forwardOut(srcIP, srcPort, dstIP, dstPort) {
          return new Promise<ClientChannel>((resolve, reject) => {
            target.forwardOut(srcIP, srcPort, dstIP, dstPort, (error, channel) => {
              if (error) reject(error)
              else resolve(channel)
            })
          })
        },
      }
      return session
    } catch (error) {
      closeAll()
      throw error instanceof Error ? error : new Error(String(error))
    }
  }
}

/**
 * 执行远端命令：支持一次性连接或经由 Ssh2ConnectionPool 复用底层连接。
 * 永不 reject，错误全部折叠进结果里，便于上层统一记录。
 */
export function execSsh2(options: ExecSsh2Options): Promise<ExecSsh2Result> {
  const { target, credentials, command } = options
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_SSH2_TIMEOUT_MS)
  const maxOutputBytes = positiveInt(options.maxOutputBytes, DEFAULT_SSH2_MAX_OUTPUT_BYTES)

  let config: ConnectConfig
  try {
    config = buildSsh2Config(target, credentials, options.configOptions)
  } catch (error) {
    return Promise.resolve({
      stdout: '',
      stderr: errorMessage(error),
      code: SSH2_CONNECT_ERROR_CODE,
      timedOut: false,
      truncated: false,
    })
  }
  const connect =
    options.connect ??
    ((cfg: ConnectConfig) =>
      createSsh2SessionFactory(cfg, () => new Client(), options.keyboardInteractive))

  const pool = options.pool
  const poolKey =
    pool &&
    (options.poolKey ??
      buildSsh2PoolKey({
        target,
        credentials,
        hasKeyboardInteractive: Boolean(options.keyboardInteractive),
      }))

  const runAttempt = (allowStaleRetry: boolean): Promise<ExecSsh2Result> => {
    const stdout = new ByteBudget(maxOutputBytes)
    const stderr = new ByteBudget(maxOutputBytes)

    return new Promise((resolve) => {
      let settled = false
      let timedOut = false
      let transportBroken = false
      let session: SessionLike | null = null
      let lease: PooledSsh2Lease | null = null
      let channel: ClientChannel | null = null
      let remoteExitCode: number | null = null
      let timer: ReturnType<typeof setTimeout> | undefined

      const releaseSession = (): void => {
        if (lease) {
          const current = lease
          lease = null
          current.release({ broken: timedOut || transportBroken })
          return
        }
        if (timedOut) {
          safeDestroy(session)
        } else {
          safeEnd(session)
        }
      }

      const finish = (code: number | null): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        safeClose(channel)
        releaseSession()
        resolve({
          stdout: stdout.text(),
          stderr: stderr.text(),
          code,
          timedOut,
          truncated: stdout.truncated || stderr.truncated,
        })
      }

      const fail = (error: unknown, markBroken = true): void => {
        if (settled) {
          return
        }
        if (markBroken) transportBroken = true
        const message = errorMessage(error)
        stderr.push(Buffer.from(stderr.size > 0 ? `\n${message}` : message, 'utf8'))
        finish(SSH2_CONNECT_ERROR_CODE)
      }

      const retryStaleIfAllowed = (error: unknown): boolean => {
        if (!allowStaleRetry || !lease?.reused || settled) return false
        settled = true
        clearTimeout(timer)
        transportBroken = true
        releaseSession()
        // 仅在复用池中陈旧连接还没打开 channel 时静默重建一次（不重放已执行命令）
        void runAttempt(false).then(resolve)
        return true
      }

      timer = setTimeout(() => {
        if (settled) {
          return
        }
        timedOut = true
        remoteExitCode = null
        finish(null)
      }, timeoutMs)

      let acquiring: Promise<{ session: SessionLike; lease: PooledSsh2Lease | null }>
      try {
        acquiring =
          pool && poolKey
            ? pool.acquire(poolKey, () => Promise.resolve(connect(config))).then((acquired) => ({
                session: acquired.session,
                lease: acquired,
              }))
            : Promise.resolve(connect(config)).then((created) => ({
                session: created,
                lease: null,
              }))
      } catch (error) {
        fail(error)
        return
      }

      void acquiring.then(
        (acquired) => {
          if (settled) {
            if (acquired.lease) acquired.lease.release({ broken: timedOut })
            else safeEnd(acquired.session)
            return
          }
          session = acquired.session
          lease = acquired.lease
          try {
            acquired.session.exec(
              command,
              options.pty ? { pty: true } : {},
              (error: Error | undefined, created_: ClientChannel) => {
                if (error) {
                  if (retryStaleIfAllowed(error)) return
                  fail(error, true)
                  return
                }
                if (settled) {
                  safeClose(created_)
                  return
                }
                channel = created_
                channel.on('data', (chunk: Buffer) => stdout.push(toBuffer(chunk)))
                channel.stderr.on('data', (chunk: Buffer) => stderr.push(toBuffer(chunk)))
                channel.once('exit', (code: number | null) => {
                  remoteExitCode = typeof code === 'number' ? code : null
                })
                channel.once('close', () => finish(remoteExitCode))
                channel.once('error', (err: unknown) => fail(err, true))
              },
            )
          } catch (error) {
            if (retryStaleIfAllowed(error)) return
            fail(error, true)
          }
        },
        (error: unknown) => fail(error, true),
      )
    })
  }

  return runAttempt(Boolean(pool))
}
