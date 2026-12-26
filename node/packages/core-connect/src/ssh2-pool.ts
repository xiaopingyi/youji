/**
 * SSH2 会话级连接复用池：
 * - 按 (host, port, user, identityFile, credentialDigest, jumpChain, hostKeyPolicy) 复用底层 ssh2.Client；
 * - 同一底层连接并发复用多条 exec channel（默认上限 8，低于 OpenSSH MaxSessions=10）；
 * - 并发首连 singleflight 合并，避免同目标瞬间建立多条重复握手（减少跳板机 / OTP 频控压力）；
 * - 底层连接断开/出错自动剔除；空闲连接按 TTL 自动回收（timer unref，不阻塞进程退出）；
 * - 超出最大连接数时按 LRU 淘汰最久未使用的空闲连接。
 */

import { createHash } from 'node:crypto'

import type { SessionLike, Ssh2Credentials, Ssh2JumpHop } from './ssh2'
import type { SshTarget } from './types'

export const DEFAULT_SSH2_POOL_IDLE_TTL_MS = 90_000
export const DEFAULT_SSH2_POOL_MAX_CONNECTIONS = 32
export const DEFAULT_SSH2_POOL_MAX_CHANNELS_PER_CONN = 8

export interface Ssh2ConnectionPoolOptions {
  /** 空闲连接回收时间（ms），默认 90s。 */
  idleTtlMs?: number
  /** 池内最大底层连接数，默认 32。 */
  maxConnections?: number
  /** 单条底层 SSH 连接最大并发 exec 通道数，默认 8。 */
  maxChannelsPerConnection?: number
  /** 自定义时钟（测试注入）。 */
  now?: () => number
}

export interface Ssh2PoolKeyInput {
  target: SshTarget
  credentials?: Ssh2Credentials
  hasKeyboardInteractive?: boolean
  jumpHops?: Ssh2JumpHop[]
}

export interface PooledSsh2Lease {
  readonly key: string
  readonly session: SessionLike
  /** 本次获取是否复用了池中已有连接（true 表示命中池，可用于判断陈旧连接重试）。 */
  readonly reused: boolean
  /** 归还通道租约；broken=true 会立即驱逐并销毁底层连接。 */
  release(options?: { broken?: boolean }): void
}

export interface Ssh2PoolStats {
  totalConnections: number
  idleConnections: number
  activeChannels: number
  connectingCount: number
  hits: number
  misses: number
  evictions: number
}

interface PoolEntry {
  id: number
  key: string
  session: SessionLike
  activeChannels: number
  lastUsedAt: number
  idleTimer: ReturnType<typeof setTimeout> | null
  closed: boolean
}

function digestSecret(value: string | Buffer | null | undefined): string {
  if (value == null || value === '') return ''
  const hash = createHash('sha256')
  if (Buffer.isBuffer(value)) hash.update(value)
  else hash.update(value, 'utf8')
  return hash.digest('hex').slice(0, 16)
}

function normalizeTargetKey(target: SshTarget) {
  return {
    host: target.host.trim(),
    port: target.port ?? 22,
    user: target.user?.trim() || 'root',
    identityFile: target.identityFile?.trim() || '',
    knownHostsFile: target.knownHostsFile?.trim() || '',
    strictHostKeyChecking: target.strictHostKeyChecking ?? 'accept-new',
    proxyJump: target.proxyJump?.trim() || '',
  }
}

function normalizeCredentialsKey(credentials?: Ssh2Credentials) {
  if (!credentials) return ''
  return [
    digestSecret(credentials.password),
    digestSecret(credentials.privateKey),
    digestSecret(credentials.passphrase),
  ].join(':')
}

/**
 * 为目标主机 + 凭据摘要 + 跳板链生成稳定、不含明文密钥的池键。
 */
export function buildSsh2PoolKey(input: Ssh2PoolKeyInput): string {
  const payload = {
    target: normalizeTargetKey(input.target),
    cred: normalizeCredentialsKey(input.credentials),
    kbd: Boolean(input.hasKeyboardInteractive),
    hops: (input.jumpHops ?? []).map((hop) => ({
      target: normalizeTargetKey(hop.target),
      cred: normalizeCredentialsKey(hop.credentials),
      kbd: Boolean(hop.keyboardInteractive),
    })),
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export class Ssh2ConnectionPool {
  private readonly idleTtlMs: number
  private readonly maxConnections: number
  private readonly maxChannelsPerConnection: number
  private readonly now: () => number

  private readonly entriesByKey = new Map<string, PoolEntry[]>()
  private readonly connecting = new Map<string, Promise<PoolEntry>>()
  private nextEntryId = 1
  private disposed = false

  private hits = 0
  private misses = 0
  private evictions = 0

  constructor(options: Ssh2ConnectionPoolOptions = {}) {
    this.idleTtlMs = Math.max(100, Math.floor(options.idleTtlMs ?? DEFAULT_SSH2_POOL_IDLE_TTL_MS))
    this.maxConnections = Math.max(
      1,
      Math.floor(options.maxConnections ?? DEFAULT_SSH2_POOL_MAX_CONNECTIONS),
    )
    this.maxChannelsPerConnection = Math.max(
      1,
      Math.floor(options.maxChannelsPerConnection ?? DEFAULT_SSH2_POOL_MAX_CHANNELS_PER_CONN),
    )
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * 获取指定键的 SSH 会话租约：
   * 1. 优先复用已有空闲/未满通道数的健康连接；
   * 2. 若同键正在首连握手，复用同一握手 Promise（singleflight）；
   * 3. 否则创建新连接并在容量紧张时淘汰最老的空闲连接。
   */
  async acquire(key: string, connect: () => Promise<SessionLike>): Promise<PooledSsh2Lease> {
    if (this.disposed) {
      throw new Error('SSH 连接池已关闭')
    }

    const existing = this.pickAvailableEntry(key)
    if (existing) {
      this.hits += 1
      return this.checkoutLease(existing, true)
    }

    // 同一 key 的首连合并：等待中的调用者在连接就绪后直接共享通道。
    const inflight = this.connecting.get(key)
    if (inflight) {
      const entry = await inflight
      if (!this.disposed && !entry.closed && entry.activeChannels < this.maxChannelsPerConnection) {
        this.hits += 1
        return this.checkoutLease(entry, true)
      }
      // 如果原连接已满或已失效，继续走新建分支。
    }

    this.misses += 1
    this.evictIdleIfNeeded()

    const connectPromise = (async (): Promise<PoolEntry> => {
      const session = await connect()
      const entry: PoolEntry = {
        id: this.nextEntryId++,
        key,
        session,
        activeChannels: 0,
        lastUsedAt: this.now(),
        idleTimer: null,
        closed: false,
      }
      if (this.disposed) {
        entry.closed = true
        safeDestroySession(session)
        throw new Error('SSH 连接池已关闭')
      }
      session.onClose?.(() => {
        this.evictEntry(entry, false)
      })
      const list = this.entriesByKey.get(key) ?? []
      list.push(entry)
      this.entriesByKey.set(key, list)
      return entry
    })()

    if (!this.connecting.has(key)) {
      this.connecting.set(key, connectPromise)
    }

    try {
      const entry = await connectPromise
      return this.checkoutLease(entry, false)
    } finally {
      if (this.connecting.get(key) === connectPromise) {
        this.connecting.delete(key)
      }
    }
  }

  /** 按键驱逐某个目标的全部连接（例如用户修改了主机凭据或强制重连）。 */
  evictKey(key: string): void {
    const list = this.entriesByKey.get(key)
    if (!list?.length) return
    for (const entry of [...list]) {
      this.evictEntry(entry, true)
    }
  }

  /** 关闭并清空池内全部连接。 */
  closeAll(dispose = false): void {
    if (dispose) this.disposed = true
    for (const list of [...this.entriesByKey.values()]) {
      for (const entry of [...list]) {
        this.evictEntry(entry, true)
      }
    }
    this.entriesByKey.clear()
  }

  stats(): Ssh2PoolStats {
    let totalConnections = 0
    let idleConnections = 0
    let activeChannels = 0
    for (const list of this.entriesByKey.values()) {
      for (const entry of list) {
        if (entry.closed) continue
        totalConnections += 1
        activeChannels += entry.activeChannels
        if (entry.activeChannels === 0) idleConnections += 1
      }
    }
    return {
      totalConnections,
      idleConnections,
      activeChannels,
      connectingCount: this.connecting.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    }
  }

  private pickAvailableEntry(key: string): PoolEntry | null {
    const list = this.entriesByKey.get(key)
    if (!list?.length) return null
    let best: PoolEntry | null = null
    for (const entry of list) {
      if (entry.closed) continue
      if (entry.activeChannels >= this.maxChannelsPerConnection) continue
      if (!best || entry.activeChannels < best.activeChannels) {
        best = entry
      }
    }
    return best
  }

  private checkoutLease(entry: PoolEntry, reused: boolean): PooledSsh2Lease {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    entry.activeChannels += 1
    entry.lastUsedAt = this.now()
    let released = false

    return {
      key: entry.key,
      session: entry.session,
      reused,
      release: (options?: { broken?: boolean }) => {
        if (released) return
        released = true
        entry.activeChannels = Math.max(0, entry.activeChannels - 1)
        entry.lastUsedAt = this.now()
        if (options?.broken || entry.closed || this.disposed) {
          this.evictEntry(entry, true)
          return
        }
        if (entry.activeChannels === 0) {
          this.armIdleTimer(entry)
        }
      },
    }
  }

  private armIdleTimer(entry: PoolEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => {
      if (entry.activeChannels === 0 && !entry.closed) {
        this.evictEntry(entry, true)
      }
    }, this.idleTtlMs)
    entry.idleTimer.unref?.()
  }

  private evictEntry(entry: PoolEntry, closeSession: boolean): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    const wasOpen = !entry.closed
    entry.closed = true

    const list = this.entriesByKey.get(entry.key)
    if (list) {
      const filtered = list.filter((item) => item.id !== entry.id)
      if (filtered.length > 0) this.entriesByKey.set(entry.key, filtered)
      else this.entriesByKey.delete(entry.key)
    }

    if (wasOpen) {
      this.evictions += 1
    }
    if (closeSession) {
      safeEndSession(entry.session)
    }
  }

  private evictIdleIfNeeded(): void {
    let total = 0
    const idle: PoolEntry[] = []
    for (const list of this.entriesByKey.values()) {
      for (const entry of list) {
        if (entry.closed) continue
        total += 1
        if (entry.activeChannels === 0) idle.push(entry)
      }
    }
    if (total < this.maxConnections || idle.length === 0) return
    idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    const toDrop = Math.max(1, total - this.maxConnections + 1)
    for (const victim of idle.slice(0, toDrop)) {
      this.evictEntry(victim, true)
    }
  }
}

function safeEndSession(session: SessionLike): void {
  try {
    session.end()
  } catch {
    safeDestroySession(session)
  }
}

function safeDestroySession(session: SessionLike): void {
  try {
    session.destroy?.()
  } catch {
    try {
      session.end()
    } catch {
      // 忽略已断开会话的二次关闭异常
    }
  }
}

/** 进程级默认 SSH2 连接池，供未显式传入隔离池的调用方复用。 */
export const defaultSsh2Pool = new Ssh2ConnectionPool()
