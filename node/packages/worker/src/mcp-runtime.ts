import { createHash } from 'node:crypto'

import type { AgentTool, ToolExecution } from '@ops-agent/core-agent'
import { getSecret, listMcpServers, type OpsDatabase } from '@ops-agent/core-db'
import {
  createMcpClient,
  createStdioTransport,
  type McpClient,
  type StdioTransport,
} from '@ops-agent/core-tools'

import { sanitizeExternalToolSpec } from './untrusted'

export interface McpToolSet {
  tools: AgentTool[]
  warnings?: string[]
  errors?: string[]
  call(name: string, args: Record<string, unknown>): Promise<ToolExecution>
  close(): void
}

export interface McpLoadOptions {
  decrypt?: (ciphertext: string) => string
  serverNames?: string[]
}

/** 初始化封顶 10s，避免一个卡住的 Server 拖垮整次运行。 */
const INIT_TIMEOUT_MS = 10_000
const FAILURE_COOLDOWN_MS = 60_000
const IDLE_TIMEOUT_MS = 60_000

type Server = ReturnType<typeof listMcpServers>[number]
interface ServerConfig {
  server: Server
  env: Record<string, string>
  digest: string
}
interface PoolEntry {
  pool: McpPool
  config: ServerConfig
  ready: Promise<void>
  client?: McpClient
  transport?: StdioTransport
  tools: AgentTool[]
  warnings: string[]
  leases: number
  inactive: boolean
  closed: boolean
  idleTimer?: ReturnType<typeof setTimeout>
}
interface Failure {
  digest: string
  message: string
  at: number
  timer: ReturnType<typeof setTimeout>
}
interface McpPool {
  db: OpsDatabase
  current: Map<string, PoolEntry>
  entries: Set<PoolEntry>
  failures: Map<string, Failure>
  loading: number
  closed: boolean
}

const pools = new Map<OpsDatabase, McpPool>()
const closeAllPools = () => closeMcpPool()

function prunePool(pool: McpPool): void {
  if (pool.loading || pool.entries.size || pool.failures.size) return
  if (pools.get(pool.db) === pool) pools.delete(pool.db)
  if (!pools.size) process.removeListener('exit', closeAllPools)
}

function getPool(db: OpsDatabase): McpPool {
  let pool = pools.get(db)
  if (!pool) {
    if (!pools.size) process.once('exit', closeAllPools)
    pool = {
      db,
      current: new Map(),
      entries: new Set(),
      failures: new Map(),
      loading: 0,
      closed: false,
    }
    pools.set(db, pool)
  }
  return pool
}

function clearFailure(pool: McpPool, id: string): void {
  const failure = pool.failures.get(id)
  if (failure) clearTimeout(failure.timer)
  pool.failures.delete(id)
}

function closeEntry(entry: PoolEntry): void {
  if (entry.closed) return
  entry.closed = true
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  const { pool, config } = entry
  if (pool.current.get(config.server.id) === entry) pool.current.delete(config.server.id)
  pool.entries.delete(entry)
  try {
    if (entry.client) entry.client.close()
    else entry.transport?.close()
  } catch {
    try {
      entry.transport?.close()
    } catch {
      // 已退出的传输无需再次关闭。
    }
  }
  prunePool(pool)
}

function retireEntry(entry: PoolEntry): void {
  entry.inactive = true
  if (entry.pool.current.get(entry.config.server.id) === entry) {
    entry.pool.current.delete(entry.config.server.id)
  }
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  if (!entry.leases) closeEntry(entry)
}

function releaseEntry(entry: PoolEntry): void {
  entry.leases--
  if (entry.leases || entry.closed) return
  if (entry.inactive || entry.pool.closed) {
    closeEntry(entry)
    return
  }
  entry.idleTimer = setTimeout(() => closeEntry(entry), IDLE_TIMEOUT_MS)
  entry.idleTimer.unref()
}

/** 主进程 shutdown 可按数据库或一次性关闭全部池，包括尚在初始化的连接。 */
export function closeMcpPool(db?: OpsDatabase): void {
  const targets = db ? [pools.get(db)].filter((pool) => pool !== undefined) : [...pools.values()]
  for (const pool of targets) {
    pool.closed = true
    if (pools.get(pool.db) === pool) pools.delete(pool.db)
    for (const id of pool.failures.keys()) clearFailure(pool, id)
    for (const entry of pool.entries) closeEntry(entry)
    pool.current.clear()
  }
  if (!pools.size) process.removeListener('exit', closeAllPools)
}

function withTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时`)), ms)
    task.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function serverConfig(db: OpsDatabase, server: Server, options: McpLoadOptions): ServerConfig {
  const row = getSecret(db, `secret://mcp/${server.id}/env`)
  let env: Record<string, string> = {}
  if (row && options.decrypt) {
    try {
      const parsed = JSON.parse(options.decrypt(row.ciphertext)) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
      env = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]))
    } catch {
      throw new Error('环境变量配置解密或解析失败')
    }
  }
  // 身份/租户配置只取摘要；审批指纹同时覆盖启动参数与安全策略。
  const envDigest = hash(
    Object.fromEntries(Object.entries(env).sort(([left], [right]) => left.localeCompare(right))),
  )
  const digest = hash({
    id: server.id,
    name: server.name,
    command: server.command ?? '',
    args: (server.args as string[] | null) ?? [],
    env: envDigest,
    secret: row ? hash(row.ciphertext) : null,
    allowedTools: [...((server.allowedTools as string[] | null) ?? [])].sort(),
    approvalMode: server.approvalMode,
    trustReadonlyAnnotations: server.trustReadonlyAnnotations,
    timeoutSeconds: server.timeoutSeconds,
  })
  return { server: structuredClone(server), env, digest }
}

function alive(entry: PoolEntry): boolean {
  return !entry.closed && !entry.transport?.exited()
}

function rememberFailure(entry: PoolEntry, error: unknown): void {
  const { pool, config } = entry
  if (pool.closed || entry.inactive || pool.current.get(config.server.id) !== entry) return
  clearFailure(pool, config.server.id)
  const failure: Failure = {
    digest: config.digest,
    message: error instanceof Error ? error.message : String(error),
    at: Date.now(),
    timer: setTimeout(() => {
      if (pool.failures.get(config.server.id) === failure) clearFailure(pool, config.server.id)
      prunePool(pool)
    }, FAILURE_COOLDOWN_MS),
  }
  failure.timer.unref()
  pool.failures.set(config.server.id, failure)
}

async function loadServer(entry: PoolEntry): Promise<void> {
  const { server, env, digest } = entry.config
  try {
    if (entry.closed) throw new Error('MCP 连接池已关闭')
    const transport = createStdioTransport({
      command: server.command ?? '',
      args: (server.args as string[] | null) ?? [],
      env,
    })
    entry.transport = transport
    const client = createMcpClient({
      serverName: server.name,
      transport,
      timeoutMs: Math.max(1, Number(server.timeoutSeconds ?? 20)) * 1000,
    })
    entry.client = client
    await withTimeout(client.initialize(), INIT_TIMEOUT_MS, `MCP ${server.name} 初始化`)
    if (!alive(entry)) throw new Error('MCP 客户端已关闭或进程已退出')
    const infos = await withTimeout(
      client.listTools(),
      INIT_TIMEOUT_MS,
      `MCP ${server.name} 工具列表`,
    )
    if (!alive(entry)) throw new Error('MCP 客户端已关闭或进程已退出')
    const allowed = new Set((server.allowedTools as string[] | null) ?? [])
    const alwaysAsk = server.approvalMode === 'always'
    for (const info of infos) {
      if (allowed.size > 0 && !allowed.has(info.originalName)) continue
      const sanitized = sanitizeExternalToolSpec({
        fallbackDescription: `MCP ${server.name} / ${info.originalName}`,
        description: info.description,
        parameters: info.inputSchema,
      })
      if (sanitized.poisoned) {
        entry.warnings.push(
          `[安全拦截] MCP 工具 ${info.name} 描述或 Schema 含可疑提示注入（${sanitized.reasons.join(', ')}），已清洗并强制人工审批`,
        )
      }
      // readOnlyHint 由第三方 Server 自报，只有用户显式信任该 Server 且未触发投毒告警时才采信。
      const forceAsk = alwaysAsk || sanitized.poisoned
      const readOnly =
        !forceAsk && Boolean(info.readOnlyHint) && server.trustReadonlyAnnotations === true
      entry.tools.push({
        name: info.name,
        description: sanitized.description,
        parameters: sanitized.parameters,
        read_only: readOnly,
        destructive: false,
        requires_approval: !readOnly,
        ...(forceAsk ? { always_ask: true } : {}),
        executor: 'server',
        source: 'mcp',
        config_digest: digest,
      })
    }
  } catch (error) {
    rememberFailure(entry, error)
    closeEntry(entry)
    throw error
  }
}

function acquireEntry(pool: McpPool, config: ServerConfig): PoolEntry {
  let entry = pool.current.get(config.server.id)
  if (entry && !alive(entry)) {
    closeEntry(entry)
    entry = undefined
  }
  if (entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.leases++
    return entry
  }
  entry = {
    pool,
    config,
    ready: Promise.resolve(),
    tools: [],
    warnings: [],
    leases: 1,
    inactive: false,
    closed: false,
  }
  pool.current.set(config.server.id, entry)
  pool.entries.add(entry)
  const created = entry
  entry.ready = Promise.resolve().then(() => loadServer(created))
  return entry
}

export async function loadMcpTools(
  db: OpsDatabase,
  options: McpLoadOptions = {},
): Promise<McpToolSet> {
  const warnings: string[] = []
  const errors: string[] = []
  const leased = new Set<PoolEntry>()
  const byTool = new Map<string, PoolEntry>()
  const tools: AgentTool[] = []
  const requested = options.serverNames ? new Set(options.serverNames) : undefined
  const pool = getPool(db)
  pool.loading++
  try {
    const servers = listMcpServers(db)
    const configs = new Map<string, ServerConfig>()
    for (const server of servers) {
      if (!server.enabled) continue
      try {
        if (!server.command) throw new Error('未配置启动命令')
        configs.set(server.id, serverConfig(db, server, options))
      } catch (error) {
        if (!requested || requested.has(server.name)) {
          errors.push(
            `MCP ${server.name} 注册失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
    // 筛选仅控制启动；停用、删除及配置变更始终使当前缓存失效。
    for (const [id, entry] of pool.current) {
      if (configs.get(id)?.digest !== entry.config.digest) retireEntry(entry)
    }
    for (const [id, failure] of pool.failures) {
      if (
        configs.get(id)?.digest !== failure.digest ||
        Date.now() - failure.at >= FAILURE_COOLDOWN_MS
      ) {
        clearFailure(pool, id)
      }
    }
    const entries: PoolEntry[] = []
    for (const config of configs.values()) {
      if (requested && !requested.has(config.server.name)) continue
      const failure = pool.failures.get(config.server.id)
      if (failure) {
        warnings.push(`MCP ${config.server.name} 启动失败，60 秒冷却中：${failure.message}`)
        continue
      }
      const entry = acquireEntry(pool, config)
      leased.add(entry)
      entries.push(entry)
    }
    const loaded = await Promise.allSettled(entries.map((entry) => entry.ready))
    loaded.forEach((result, index) => {
      const entry = entries[index]!
      if (result.status === 'rejected' || !alive(entry)) {
        const reason =
          result.status === 'rejected' ? result.reason : new Error('MCP 客户端已关闭或进程已退出')
        errors.push(
          `MCP ${entry.config.server.name} 加载失败：${reason instanceof Error ? reason.message : String(reason)}`,
        )
        if (!alive(entry)) closeEntry(entry)
        leased.delete(entry)
        releaseEntry(entry)
        return
      }
      tools.push(...structuredClone(entry.tools))
      if (entry.warnings.length) warnings.push(...entry.warnings)
      for (const tool of entry.tools) byTool.set(tool.name, entry)
    })
  } catch (error) {
    errors.push(`MCP 加载失败：${error instanceof Error ? error.message : String(error)}`)
    for (const entry of leased) releaseEntry(entry)
    leased.clear()
    byTool.clear()
    tools.length = 0
  } finally {
    pool.loading--
    prunePool(pool)
  }

  let released = false
  return {
    tools,
    ...(warnings.length ? { warnings } : {}),
    ...(errors.length ? { errors } : {}),
    async call(name, args) {
      const entry = byTool.get(name)
      if (released || !entry)
        return { content: `MCP 服务未就绪或工具未注册：${name}`, isError: true }
      if (!alive(entry) || !entry.client) {
        closeEntry(entry)
        return {
          content: `MCP 客户端已关闭或进程已退出：${entry.config.server.name}`,
          isError: true,
        }
      }
      try {
        const current = listMcpServers(db).find((server) => server.id === entry.config.server.id)
        if (!current?.enabled) {
          retireEntry(entry)
          return { content: 'MCP 服务已停用或删除，调用未执行', isError: true, executed: false }
        }
        if (serverConfig(db, current, options).digest !== entry.config.digest) {
          retireEntry(entry)
          return {
            content: 'MCP 配置身份已变化，旧连接调用未执行，请重新加载并复核授权',
            isError: true,
            executed: false,
          }
        }
        const result = await entry.client.callTool(name, args)
        return { content: result.content, isError: result.isError }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const code = (error as { code?: string } | null)?.code ?? ''
        if (
          !alive(entry) ||
          /客户端.*关闭|传输.*关闭|(?:client|transport|connection).*(?:closed|gone)|EPIPE|ECONNRESET|ERR_STREAM_DESTROYED/i.test(
            `${code} ${message}`,
          )
        ) {
          closeEntry(entry)
          return {
            content: `MCP 客户端已关闭或进程已退出：${entry.config.server.name}；${message}`,
            isError: true,
          }
        }
        return { content: message, isError: true }
      }
    },
    close() {
      if (released) return
      released = true
      for (const entry of leased) releaseEntry(entry)
      leased.clear()
      byTool.clear()
    },
  }
}
