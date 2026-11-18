import { Client as PgClient } from 'pg'
import mysql from 'mysql2/promise'

/** PostgreSQL / MySQL 只读数据源：命名参数绑定 + 只读事务 + 行数上限。 */

export type SqlKind = 'postgres' | 'mysql'

export interface SqlSourceConfig {
  kind: SqlKind
  host: string
  port?: number | null
  database?: string | null
  username?: string | null
  password?: string | null
}

export interface SqlQueryResult {
  columns: string[]
  rows: unknown[][]
  row_count: number
  truncated: boolean
  elapsed_ms: number
}

export class SqlSourceError extends Error {}

const DEFAULT_PORTS: Record<SqlKind, number> = { postgres: 5432, mysql: 3306 }

/**
 * 把 `:name` 参数改成驱动占位符（pg: $1，mysql: ?）。
 * 跳过单引号字符串、双引号标识符、`::` 类型转换和 PostgreSQL 的 `:=`。
 */
export function bindNamedParams(
  statement: string,
  params: Record<string, unknown>,
  dialect: SqlKind,
): { sql: string; values: unknown[] } {
  const values: unknown[] = []
  let output = ''
  let index = 0
  while (index < statement.length) {
    const char = statement[index] as string
    if (char === "'") {
      let end = index + 1
      while (end < statement.length) {
        if (statement[end] === "'" && statement[end + 1] === "'") {
          end += 2
          continue
        }
        if (statement[end] === "'") break
        end += 1
      }
      output += statement.slice(index, Math.min(end + 1, statement.length))
      index = end + 1
      continue
    }
    if (char === '"') {
      const end = statement.indexOf('"', index + 1)
      if (end < 0) {
        output += statement.slice(index)
        break
      }
      output += statement.slice(index, end + 1)
      index = end + 1
      continue
    }
    if (char === ':' && statement[index + 1] !== ':' && statement[index - 1] !== ':') {
      const match = /^:([A-Za-z_]\w{0,63})/.exec(statement.slice(index))
      if (match) {
        const name = match[1] as string
        if (!(name in params)) throw new SqlSourceError(`缺少查询参数：${name}`)
        values.push(params[name])
        output += dialect === 'postgres' ? `$${values.length}` : '?'
        index += match[0].length
        continue
      }
    }
    output += char
    index += 1
  }
  return { sql: output, values }
}

function cell(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return Number(value)
  if (value instanceof Date) return value.toISOString()
  if (Buffer.isBuffer(value)) return `<binary ${value.length} bytes>`
  if (Array.isArray(value)) return value.map(cell)
  if (value && typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function redact(message: string): string {
  return message
    .replace(/(password|passwd|pwd)\s*[=:]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/(\/\/[^/\s:]+):[^@\s]+@/g, '$1:[REDACTED]@')
}

function wrapError(error: unknown, kind: SqlKind): SqlSourceError {
  if (error instanceof SqlSourceError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new SqlSourceError(
    `${kind === 'postgres' ? 'PostgreSQL' : 'MySQL'} 查询失败：${redact(message).slice(0, 800)}`,
  )
}

export async function executePostgres(
  config: SqlSourceConfig,
  input: {
    statement: string
    params?: Record<string, unknown>
    maxRows: number
    timeoutMs: number
  },
): Promise<SqlQueryResult> {
  const started = Date.now()
  const client = new PgClient({
    host: config.host,
    port: config.port ?? DEFAULT_PORTS.postgres,
    database: config.database || 'postgres',
    user: config.username ?? undefined,
    password: config.password ?? undefined,
    connectionTimeoutMillis: input.timeoutMs,
  })
  try {
    await client.connect()
    await client.query('BEGIN TRANSACTION READ ONLY')
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1, input.timeoutMs)}`)
    const bound = bindNamedParams(input.statement, input.params ?? {}, 'postgres')
    const result = await client.query({ text: bound.sql, values: bound.values, rowMode: 'array' })
    if (!result.fields || result.fields.length === 0) {
      throw new SqlSourceError('该语句没有返回结果集')
    }
    const truncated = result.rows.length > input.maxRows
    const rows = result.rows.slice(0, input.maxRows).map((row) => row.map(cell))
    await client.query('ROLLBACK')
    return {
      columns: result.fields.map((field) => field.name),
      rows,
      row_count: rows.length,
      truncated,
      elapsed_ms: Date.now() - started,
    }
  } catch (error) {
    throw wrapError(error, 'postgres')
  } finally {
    await client.end().catch(() => undefined)
  }
}

export async function executeMysql(
  config: SqlSourceConfig,
  input: {
    statement: string
    params?: Record<string, unknown>
    maxRows: number
    timeoutMs: number
  },
): Promise<SqlQueryResult> {
  const started = Date.now()
  let connection: mysql.Connection | null = null
  try {
    connection = await mysql.createConnection({
      host: config.host,
      port: config.port ?? DEFAULT_PORTS.mysql,
      database: config.database || undefined,
      user: config.username ?? undefined,
      password: config.password ?? undefined,
      connectTimeout: input.timeoutMs,
    })
    await connection.query('SET SESSION TRANSACTION READ ONLY')
    await connection.query(`SET SESSION MAX_EXECUTION_TIME = ${Math.max(1, input.timeoutMs)}`)
    await connection.query('START TRANSACTION READ ONLY')
    const bound = bindNamedParams(input.statement, input.params ?? {}, 'mysql')
    const [rawRows, fields] = await connection.query({
      sql: bound.sql,
      values: bound.values,
      rowsAsArray: true,
    })
    if (!Array.isArray(fields) || fields.length === 0) {
      throw new SqlSourceError('该语句没有返回结果集')
    }
    const rows = (rawRows as unknown[][]).map((row) => row.map(cell))
    const truncated = rows.length > input.maxRows
    await connection.query('ROLLBACK')
    return {
      columns: fields.map((field) => field.name),
      rows: rows.slice(0, input.maxRows),
      row_count: Math.min(rows.length, input.maxRows),
      truncated,
      elapsed_ms: Date.now() - started,
    }
  } catch (error) {
    throw wrapError(error, 'mysql')
  } finally {
    await connection?.end().catch(() => undefined)
  }
}

export async function testSqlSource(
  config: SqlSourceConfig,
  timeoutMs = 10_000,
): Promise<SqlQueryResult> {
  if (config.kind === 'postgres') {
    return executePostgres(config, {
      statement: 'SELECT 1 AS ok',
      maxRows: 1,
      timeoutMs,
    })
  }
  return executeMysql(config, {
    statement: 'SELECT 1 AS ok',
    maxRows: 1,
    timeoutMs,
  })
}

export function sqlSourceDefaults(kind: SqlKind): { port: number; database: string | null } {
  return { port: DEFAULT_PORTS[kind], database: kind === 'postgres' ? 'postgres' : null }
}
