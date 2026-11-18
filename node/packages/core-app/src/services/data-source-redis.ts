import { connect, type Socket } from 'node:net'

/** Redis 只读数据源：原生命令白名单 + 最小 RESP 客户端（无第三方依赖）。 */

export class RedisError extends Error {}

const ALLOWED = new Set([
  'PING',
  'INFO',
  'DBSIZE',
  'SCAN',
  'GET',
  'MGET',
  'STRLEN',
  'TYPE',
  'TTL',
  'PTTL',
  'EXISTS',
  'HGET',
  'HMGET',
  'HGETALL',
  'HKEYS',
  'HVALS',
  'HLEN',
  'HEXISTS',
  'LRANGE',
  'LLEN',
  'LINDEX',
  'SMEMBERS',
  'SCARD',
  'SISMEMBER',
  'ZRANGE',
  'ZREVRANGE',
  'ZCARD',
  'ZSCORE',
  'ZRANK',
  'XRANGE',
  'XREVRANGE',
  'XLEN',
  'MEMORY',
  'SLOWLOG',
  'CLIENT',
  'COMMAND',
  'TIME',
  'LASTSAVE',
  'ROLE',
])

const SUBCOMMANDS: Record<string, Set<string>> = {
  MEMORY: new Set(['USAGE', 'STATS', 'DOCTOR']),
  SLOWLOG: new Set(['GET', 'LEN']),
  CLIENT: new Set(['LIST', 'INFO']),
  COMMAND: new Set(['COUNT', 'INFO', 'DOCS']),
}

export const DEFAULT_REDIS_PORT = 6379

export function validateRedisCommand(statement: string): string[] {
  const value = String(statement ?? '').trim()
  if (!value) throw new RedisError('Redis 命令不能为空')
  if (value.includes('\n') || value.includes(';')) {
    throw new RedisError('一次只能执行一条 Redis 命令')
  }
  const parts = value.split(/\s+/)
  if (parts.length === 0 || parts.length > 12) throw new RedisError('Redis 命令格式不正确')
  const command = (parts[0] as string).toUpperCase()
  if (!ALLOWED.has(command)) {
    throw new RedisError(`Redis 命令 ${command} 不在只读白名单内`)
  }
  const allowedSub = SUBCOMMANDS[command]
  if (allowedSub) {
    const sub = (parts[1] ?? '').toUpperCase()
    if (!sub || !allowedSub.has(sub)) {
      throw new RedisError(`Redis ${command} 只允许 ${[...allowedSub].sort().join('/')}`)
    }
  }
  if (parts.some((part) => part.length > 500)) throw new RedisError('Redis 命令参数过长')
  return parts
}

export function encodeRedisCommand(parts: string[]): Buffer {
  const chunks: Buffer[] = [Buffer.from(`*${parts.length}\r\n`, 'utf8')]
  for (const part of parts) {
    const data = Buffer.from(part, 'utf8')
    chunks.push(Buffer.from(`$${data.length}\r\n`, 'utf8'), data, Buffer.from('\r\n'))
  }
  return Buffer.concat(chunks)
}

type RedisReply = string | number | null | RedisReply[] | Buffer

class ReplyReader {
  private buffer: Buffer = Buffer.alloc(0)
  private pending: {
    resolve: (value: RedisReply) => void
    reject: (error: Error) => void
  } | null = null

  push(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    this.tryResolve()
  }

  fail(error: Error): void {
    const pending = this.pending
    this.pending = null
    pending?.reject(error)
  }

  read(): Promise<RedisReply> {
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject }
      this.tryResolve()
    })
  }

  private tryResolve(): void {
    if (!this.pending) return
    let parsed: RedisReply | undefined
    try {
      parsed = this.parse()
    } catch (error) {
      const pending = this.pending
      this.pending = null
      pending.reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    if (parsed === undefined) return
    const pending = this.pending
    this.pending = null
    pending.resolve(parsed)
  }

  private parse(): RedisReply | undefined {
    if (this.buffer.length === 0) return undefined
    const prefix = String.fromCharCode(this.buffer[0] as number)
    if (prefix === '+') return this.line(1)
    if (prefix === '-') {
      const line = this.line(1)
      if (line === undefined) return undefined
      throw new RedisError(String(line))
    }
    if (prefix === ':') {
      const line = this.line(1)
      return line === undefined ? undefined : Number(line)
    }
    if (prefix === '$') {
      const header = this.line(1)
      if (header === undefined) return undefined
      const length = Number(header)
      if (length < 0) return null
      if (this.buffer.length < length + 2) return undefined
      const data = this.buffer.subarray(0, length).toString('utf8')
      this.buffer = this.buffer.subarray(length + 2)
      return data
    }
    if (prefix === '*') {
      const header = this.line(1)
      if (header === undefined) return undefined
      const count = Number(header)
      if (count < 0) return null
      const items: RedisReply[] = []
      for (let index = 0; index < count; index += 1) {
        const item = this.parse()
        if (item === undefined) return undefined
        items.push(item)
      }
      return items
    }
    throw new RedisError('Redis 返回了无法识别的响应')
  }

  private line(start: number): string | undefined {
    const index = this.buffer.indexOf('\r\n', start)
    if (index < 0) return undefined
    const value = this.buffer.subarray(start, index).toString('utf8')
    this.buffer = this.buffer.subarray(index + 2)
    return value
  }
}

export interface RedisQueryOptions {
  host: string
  port?: number
  username?: string | null
  password?: string | null
  database?: string | number | null
  parts: string[]
  timeoutMs?: number
}

export async function executeRedis(options: RedisQueryOptions): Promise<{
  columns: string[]
  rows: unknown[][]
  row_count: number
  truncated: boolean
  raw: RedisReply
}> {
  const port = options.port ?? DEFAULT_REDIS_PORT
  const timeoutMs = options.timeoutMs ?? 15_000
  const socket = await new Promise<Socket>((resolve, reject) => {
    const connection = connect({ host: options.host, port })
    const timer = setTimeout(() => {
      connection.destroy()
      reject(new RedisError('Redis 连接超时'))
    }, timeoutMs)
    connection.once('connect', () => {
      clearTimeout(timer)
      resolve(connection)
    })
    connection.once('error', (error) => {
      clearTimeout(timer)
      reject(new RedisError(`连接 Redis 失败：${error.message}`))
    })
  })

  const reader = new ReplyReader()
  socket.on('data', (chunk) => reader.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
  socket.on('error', (error) => reader.fail(new RedisError(`Redis 连接错误：${error.message}`)))
  const timer = setTimeout(() => {
    reader.fail(new RedisError('Redis 查询超时'))
    socket.destroy()
  }, timeoutMs)

  const command = async (parts: string[]): Promise<RedisReply> => {
    socket.write(encodeRedisCommand(parts))
    return reader.read()
  }

  try {
    if (options.password) {
      await command(
        options.username
          ? ['AUTH', options.username, options.password]
          : ['AUTH', options.password],
      )
    }
    const database = options.database
    if (
      database !== null &&
      database !== undefined &&
      database !== '' &&
      String(database) !== '0'
    ) {
      await command(['SELECT', String(database)])
    }
    const raw = await command(options.parts)
    const commandName = (options.parts[0] as string).toUpperCase()
    const { columns, rows } = redisRows(commandName, raw)
    return { columns, rows, row_count: rows.length, truncated: false, raw }
  } catch (error) {
    if (error instanceof RedisError) throw error
    throw new RedisError(error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
    socket.removeAllListeners()
    socket.destroy()
  }
}

export function redisRows(
  command: string,
  payload: RedisReply,
): { columns: string[]; rows: unknown[][] } {
  if (command === 'INFO' && typeof payload === 'string') {
    const rows: unknown[][] = []
    for (const line of payload.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || !line.includes(':')) continue
      const index = line.indexOf(':')
      rows.push([line.slice(0, index), line.slice(index + 1)])
    }
    return { columns: ['field', 'value'], rows }
  }
  if (command === 'SCAN' && Array.isArray(payload) && payload.length === 2) {
    const [cursor, keys] = payload
    const items = Array.isArray(keys) ? keys : []
    return { columns: ['cursor', 'key'], rows: items.map((key) => [cursor, key]) }
  }
  if (Array.isArray(payload)) {
    return { columns: ['index', 'value'], rows: payload.map((item, index) => [index, item]) }
  }
  return { columns: ['value'], rows: [[payload]] }
}

export function redisTestResult(
  startedAt: number,
  result: { columns: string[]; row_count: number },
): { ok: true; kind: 'redis'; latency_ms: number; columns: string[]; row_count: number } {
  return {
    ok: true,
    kind: 'redis',
    latency_ms: Date.now() - startedAt,
    columns: result.columns,
    row_count: result.row_count,
  }
}
