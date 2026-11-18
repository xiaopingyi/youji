import { randomUUID } from 'node:crypto'
import {
  createApproval,
  createChange,
  createRun,
  createSession,
  finishRun,
  getApproval,
  getBackup,
  getChange,
  getDataSource,
  getWorkspace,
  listChangeSteps,
  listRuns,
  listSessions,
  markApprovalExecuted,
  monitorSources,
  projectResources,
  queryExecutions,
  recordQueryExecution,
  sqliteNow,
  updateChange,
  updateChangeStep,
  updateDataSource,
  type OpsDatabase,
  type QueryExecutionRow,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import Database from 'better-sqlite3'
import { and, asc, eq, gte } from 'drizzle-orm'

import type { RemoteToolExecutor } from './remote-executor'
import { RedisError, executeRedis, validateRedisCommand } from './data-source-redis'
import { executeMysql, executePostgres, testSqlSource, type SqlKind } from './data-source-sql'

/**
 * 变更批量/回滚、数据源只读查询与指标、监控源探测、手动运维动作。
 * 语义对齐 backend/src/ops_agent/api_routers/ops.py；能真实落库/真实只读执行的照做，
 * 依赖远端工具执行链路的动作显式 unavailable，绝不伪造执行结果。
 */
const MANUAL = new Set([
  'file_backup_create',
  'file_backup_restore',
  'file_backup_delete',
  'file_backup_cleanup',
])
const LEAD = new Set(['select', 'with', 'show', 'explain', 'describe', 'values'])
const WRITE = [
  'insert',
  'update',
  'delete',
  'drop',
  'alter',
  'create',
  'attach',
  'detach',
  'pragma',
  'vacuum',
  'replace',
  'reindex',
]
const s = (p: any, k: string) =>
  typeof p?.[k] === 'string' ? p[k].trim() : p?.[k] == null ? '' : String(p[k]).trim()
const need = (v: string, m: string) => {
  if (!v) throw new RpcError('invalid_argument', m)
  return v
}
const obj = (p: any, k: string) =>
  p?.[k] && typeof p[k] === 'object' && !Array.isArray(p[k]) ? { ...p[k] } : {}
const stamp = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
const iso = (v: string | null) => (v ? new Date(`${v.replace(' ', 'T')}Z`).toISOString() : null)
const pct = (v: number[], r: number) => {
  if (!v.length) return null
  const o = [...v].sort((a, b) => a - b),
    i = (o.length - 1) * r,
    lo = Math.floor(i),
    hi = Math.min(lo + 1, o.length - 1)
  return Math.round((o[lo] ?? 0) + ((o[hi] ?? 0) - (o[lo] ?? 0)) * (i - lo))
}
const sum = (rows: QueryExecutionRow[]) => {
  const e = rows.map((r) => r.elapsedMs),
    ok = rows.filter((r) => r.status === 'succeeded').length
  return {
    total: rows.length,
    succeeded: ok,
    failed: rows.length - ok,
    success_rate: rows.length ? Math.round((ok / rows.length) * 1e4) / 1e4 : null,
    avg_elapsed_ms: rows.length ? Math.round(e.reduce((a, b) => a + b, 0) / rows.length) : null,
    p50_elapsed_ms: pct(e, 0.5),
    p95_elapsed_ms: pct(e, 0.95),
    max_elapsed_ms: e.length ? Math.max(...e) : null,
    slow_count: e.filter((v) => v >= 1000).length,
    truncated_count: rows.filter((r) => r.truncated).length,
    rows_returned: rows.reduce((a, r) => a + r.rowCount, 0),
  }
}
const params = (raw: unknown) => {
  const out: Record<string, string | number | boolean | null> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const e = Object.entries(raw as Record<string, unknown>)
  if (e.length > 64) throw new RpcError('invalid_argument', '参数不能超过 64 个')
  for (const [k, v] of e) {
    if (!/^[A-Za-z_]\w{0,63}$/.test(k)) throw new RpcError('invalid_argument', `参数名不合法：${k}`)
    if (v !== null && !['string', 'number', 'boolean'].includes(typeof v))
      throw new RpcError('invalid_argument', `参数 ${k} 只能是字符串、数字、布尔或空值`)
    out[k] = v as never
  }
  return out
}

function readOnly(value: string) {
  if (value.length > 8000) throw new RpcError('invalid_argument', '查询语句不能超过 8000 字符')
  const bare = value.replace(/'(?:[^']|'')*'/g, "''")
  if (!LEAD.has((/^\s*([a-zA-Z]+)/.exec(bare)?.[1] ?? '').toLowerCase()))
    throw new RpcError(
      'invalid_argument',
      '只允许 SELECT/WITH/SHOW/EXPLAIN/DESCRIBE/VALUES 只读查询',
    )
  const i = bare.indexOf(';')
  if (i >= 0 && bare.slice(i + 1).trim())
    throw new RpcError('invalid_argument', '一次只能执行一条语句')
  for (const k of WRITE)
    if (new RegExp(`\\b${k}\\b`, 'i').test(bare))
      throw new RpcError('invalid_argument', `只读查询不允许使用 ${k.toUpperCase()}`)
  return value
}

/** SQLite 只读执行：只读连接 + query_only + 行数上限 + 截止时间。 */
function sqlite(
  endpoint: string,
  sql: string,
  bind: Record<string, unknown>,
  maxRows: number,
  timeout: number,
) {
  if (!endpoint.startsWith('/'))
    throw new RpcError('invalid_argument', 'SQLite 数据源必须使用绝对路径')
  const conn = new Database(endpoint, {
    readonly: true,
    fileMustExist: true,
    timeout: timeout * 1000,
  })
  try {
    conn.pragma('query_only = ON')
    const stmt = conn.prepare(sql).raw(true)
    if (!stmt.reader) throw new RpcError('invalid_argument', '该语句没有返回结果集')
    const deadline = Date.now() + timeout * 1000,
      rows: unknown[][] = []
    let truncated = false
    for (const row of Object.keys(bind).length ? stmt.iterate(bind as never) : stmt.iterate()) {
      if (rows.length >= maxRows) {
        truncated = true
        break
      }
      if (Date.now() > deadline) throw new RpcError('unavailable', `查询超过 ${timeout} 秒，已中止`)
      rows.push(
        (row as unknown[]).map((c) =>
          typeof c === 'bigint' ? Number(c) : Buffer.isBuffer(c) ? c.toString('base64') : c,
        ),
      )
    }
    return { columns: stmt.columns().map((c) => c.name), rows, row_count: rows.length, truncated }
  } finally {
    conn.close()
  }
}

/** 执行并落 query_executions（成功/失败都记录），同步数据源状态。 */
function query(
  db: OpsDatabase,
  src: any,
  sql: string,
  maxRows: number,
  timeout: number,
  bind: Record<string, unknown>,
) {
  const started = Date.now()
  try {
    const r = sqlite(src.endpoint, sql, bind, maxRows, timeout),
      ms = Date.now() - started
    const ex = recordQueryExecution(db, {
      dataSourceId: src.id,
      workspaceId: src.workspaceId,
      kind: src.kind,
      statement: sql.slice(0, 8000),
      status: 'succeeded',
      rowCount: r.row_count,
      elapsedMs: ms,
      truncated: r.truncated,
    })
    updateDataSource(db, src.id, { lastStatus: 'ok', lastError: null })
    return { execution_id: ex.id, ...r, elapsed_ms: ms }
  } catch (error) {
    const msg = (error instanceof Error ? error.message : String(error)).slice(0, 800)
    recordQueryExecution(db, {
      dataSourceId: src.id,
      workspaceId: src.workspaceId,
      kind: src.kind,
      statement: sql.slice(0, 8000),
      status: 'failed',
      rowCount: 0,
      elapsedMs: Date.now() - started,
      error: msg,
    })
    updateDataSource(db, src.id, { lastStatus: 'error', lastError: msg })
    throw error instanceof RpcError ? error : new RpcError('invalid_argument', msg)
  }
}

/** 对齐 build_source_metrics：按小时/天分桶的汇总、趋势与 Top 语句。 */
function metrics(db: OpsDatabase, id: string, hours: number) {
  const src = getDataSource(db, id)
  if (!src) throw new RpcError('not_found', '数据源不存在')
  const h = Math.max(1, Math.min(Math.trunc(hours) || 24, 720)),
    now = Date.now(),
    since = now - h * 3600000,
    bucket = h <= 48 ? 3600 : 86400
  const rows = db
    .select()
    .from(queryExecutions)
    .where(and(eq(queryExecutions.dataSourceId, id), gte(queryExecutions.createdAt, stamp(since))))
    .orderBy(asc(queryExecutions.createdAt))
    .all() as QueryExecutionRow[]
  const byBucket = new Map<number, QueryExecutionRow[]>(),
    byStatement = new Map<string, QueryExecutionRow[]>()
  for (const r of rows) {
    const k = Math.floor(Date.parse(`${r.createdAt.replace(' ', 'T')}Z`) / 1000 / bucket) * bucket
    byBucket.set(k, [...(byBucket.get(k) ?? []), r])
    byStatement.set(r.statement, [...(byStatement.get(r.statement) ?? []), r])
  }
  const failed = rows.filter((r) => r.status !== 'succeeded'),
    ok = rows.filter((r) => r.status === 'succeeded')
  const brief = (m: ReturnType<typeof sum>) => ({
    total: m.total,
    succeeded: m.succeeded,
    failed: m.failed,
    avg_elapsed_ms: m.avg_elapsed_ms,
    p95_elapsed_ms: m.p95_elapsed_ms,
    rows_returned: m.rows_returned,
  })
  return {
    data_source_id: src.id,
    workspace_id: src.workspaceId,
    kind: src.kind,
    hours: h,
    bucket_seconds: bucket,
    window_start: new Date(since).toISOString(),
    window_end: new Date(now).toISOString(),
    summary: sum(rows),
    trend: [...byBucket.keys()]
      .sort((a, b) => a - b)
      .map((k) => ({
        bucket_start: new Date(k * 1000).toISOString(),
        ...brief(sum(byBucket.get(k) ?? [])),
      })),
    top_statements: [...byStatement.entries()]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([st, it]) => ({
        statement: st.slice(0, 500),
        count: it.length,
        failed: it.filter((r) => r.status !== 'succeeded').length,
        avg_elapsed_ms: sum(it).avg_elapsed_ms,
        p95_elapsed_ms: sum(it).p95_elapsed_ms,
      })),
    last_success_at: iso(ok.at(-1)?.createdAt ?? null),
    last_error_at: iso(failed.at(-1)?.createdAt ?? null),
    last_error: failed.at(-1)?.error ?? null,
    slow_threshold_ms: 1000,
  }
}

const changeView = (db: OpsDatabase, row: any) => ({
  id: row.id,
  workspace_id: row.workspaceId,
  title: row.title,
  summary: row.summary,
  source: row.source,
  status: row.status,
  risk_level: row.riskLevel,
  impact: row.impact,
  correlation_id: row.correlationId,
  created_by: row.createdBy,
  error: row.error,
  started_at: row.startedAt,
  finished_at: row.finishedAt,
  created_at: row.createdAt,
  updated_at: row.updatedAt,
  steps: listChangeSteps(db, row.id).map((st) => ({
    id: st.id,
    change_id: st.changeId,
    sequence: st.sequence,
    kind: st.kind,
    tool_name: st.toolName,
    arguments: st.arguments ?? {},
    summary: st.summary,
    host: st.host,
    status: st.status,
    read_only: st.readOnly,
  })),
})
const approvalView = (row: any) => ({
  id: row.id,
  run_id: row.runId,
  call_id: row.callId,
  tool_name: row.toolName,
  arguments: row.arguments ?? {},
  summary: row.summary,
  status: row.status,
  created_at: row.createdAt,
  expires_at: row.expiresAt,
  decided_at: row.decidedAt,
  executed_at: row.executedAt,
})

/** 对齐 ensure_manual_anchor：隐藏会话 + 已完成锚点运行。 */
function anchor(db: OpsDatabase) {
  const session =
    listSessions(db).find((x) => x.title === '__ops_manual_actions__') ??
    createSession(db, {
      title: '__ops_manual_actions__',
      permissionMode: 'always_ask',
      shareMemory: false,
    })
  const found = listRuns(db, session.id).find((x) => x.question === '__ops_manual_action_anchor__')
  const run =
    found ??
    createRun(db, {
      sessionId: session.id,
      question: '__ops_manual_action_anchor__',
      recordUserMessage: false,
    })
  if (!['succeeded', 'failed', 'cancelled'].includes(run.status))
    finishRun(db, run.id, { status: 'succeeded', answer: 'manual-action-anchor' })
  return { sessionId: session.id, runId: run.id }
}

export function createRpcBatchFServices(
  db: OpsDatabase,
  executor?: RemoteToolExecutor,
  deps?: { decrypt: (ciphertext: string) => string },
): Record<string, Record<string, (payload: any) => unknown>> {
  const serverInScope = (workspaceId: string, serverId: string): boolean =>
    db
      .select()
      .from(projectResources)
      .where(
        and(
          eq(projectResources.workspaceId, workspaceId),
          eq(projectResources.resourceType, 'server'),
          eq(projectResources.resourceId, serverId),
          eq(projectResources.enabled, true),
        ),
      )
      .all().length > 0

  return {
    'ops.changes.batch': {
      create(p) {
        const ws = need(s(p, 'workspace_id'), '缺少 workspace_id')
        if (!getWorkspace(db, ws)) throw new RpcError('not_found', '项目不存在')
        const tool = need(s(p, 'tool_name'), '缺少 tool_name'),
          title = need(s(p, 'title'), '变更标题不能为空')
        const servers = [
          ...new Set<string>(
            (Array.isArray(p?.servers) ? p.servers : [])
              .map((v: unknown) => String(v ?? '').trim())
              .filter((v: string) => v.length > 0),
          ),
        ]
        if (!servers.length) throw new RpcError('invalid_argument', '批量变更至少需要一台服务器')
        const summary = s(p, 'summary'),
          verify = s(p, 'verify_tool_name'),
          rb = s(p, 'rollback_tool_name')
        const steps = servers.flatMap((host) => [
          {
            kind: 'forward',
            toolName: tool,
            arguments: { ...obj(p, 'arguments'), host },
            summary: `${host}：${summary || tool}`,
          },
          ...(verify
            ? [
                {
                  kind: 'verify',
                  toolName: verify,
                  arguments: { ...obj(p, 'verify_arguments'), host },
                  summary: `${host}：核验 ${verify}`,
                  readOnly: true,
                },
              ]
            : []),
          ...(rb
            ? [
                {
                  kind: 'rollback',
                  toolName: rb,
                  arguments: { ...obj(p, 'rollback_arguments'), host },
                  summary: `${host}：回滚 ${rb}`,
                },
              ]
            : []),
        ])
        if (steps.length > 20) throw new RpcError('invalid_argument', '变更步骤不能超过 20 个')
        const row = createChange(db, {
          workspaceId: ws,
          title,
          summary: summary || null,
          source: s(p, 'source') || 'manual',
          impact: s(p, 'impact') || null,
          riskLevel: 'medium',
          steps: steps as never,
        })
        return {
          ...changeView(db, row),
          executed: false,
          execution_note: 'Node 侧执行链路未迁移：仅写入批量变更计划与步骤，未执行任何远端命令',
        }
      },
    },
    'ops.changes.rollback': {
      async execute(p) {
        const change = getChange(db, need(s(p, 'change_id'), '缺少 change_id'))
        if (!change) throw new RpcError('not_found', '变更不存在')
        if (change.status !== 'awaiting_rollback_approval')
          throw new RpcError('conflict', `当前状态不允许执行回滚：${change.status}`)
        const steps = listChangeSteps(db, change.id).filter((st) => st.kind === 'rollback')
        if (steps.length === 0) throw new RpcError('invalid_argument', '该变更没有回滚步骤')
        if (!executor)
          throw new RpcError(
            'unavailable',
            '回滚步骤需要远端工具执行链路，当前进程未启用执行器；未执行回滚',
          )

        for (const step of steps) {
          if (!step.approvalId) continue
          const approval = getApproval(db, step.approvalId)
          if (!approval || approval.status === 'rejected' || approval.status === 'expired') {
            const failed = updateChange(db, change.id, {
              status: 'failed',
              error: '回滚审批被拒绝或已过期',
              finishedAt: sqliteNow(),
            })
            return changeView(db, failed)
          }
        }

        updateChange(db, change.id, { status: 'rolling_back', error: null })
        let unknown = false
        for (const step of steps) {
          if (step.approvalId) {
            const approval = getApproval(db, step.approvalId)
            if (approval?.status === 'executed') continue
          }
          updateChangeStep(db, step.id, { status: 'running', startedAt: sqliteNow() })
          const result = await executor.run(
            step.toolName,
            (step.arguments ?? {}) as Record<string, unknown>,
            { approvalId: step.approvalId ?? null },
          )
          updateChangeStep(db, step.id, {
            status: result.ok ? 'succeeded' : 'failed',
            resultContent: result.content.slice(0, 4000),
            error: result.ok ? null : result.content.slice(0, 2000),
            finishedAt: sqliteNow(),
          })
          if (result.ok) {
            if (step.approvalId) markApprovalExecuted(db, step.approvalId)
          } else {
            if (result.content.includes('未知') || result.content.includes('超时')) unknown = true
            const failed = updateChange(db, change.id, {
              status: unknown ? 'executing_unknown' : 'failed',
              error: '回滚步骤执行失败',
              finishedAt: sqliteNow(),
            })
            return changeView(db, failed)
          }
        }
        const done = updateChange(db, change.id, {
          status: 'rollback_verified',
          error: null,
          finishedAt: sqliteNow(),
        })
        return changeView(db, done)
      },
    },
    'ops.data-sources.metrics': {
      list(p) {
        return metrics(db, need(s(p, 'source_id'), '缺少 source_id'), Number(p?.hours ?? 24))
      },
    },
    'ops.data-sources.query': {
      async create(p) {
        const src = getDataSource(db, need(s(p, 'source_id'), '缺少 source_id'))
        if (!src) throw new RpcError('not_found', '数据源不存在')
        if (!src.enabled) throw new RpcError('conflict', '数据源已停用')
        const timeout = Math.max(1, Math.min(Math.trunc(Number(p?.timeout_seconds)) || 15, 60))
        if (src.kind === 'redis') {
          const statement = need(s(p, 'statement'), 'Redis 命令不能为空')
          let parts: string[]
          try {
            parts = validateRedisCommand(statement)
          } catch (error) {
            throw new RpcError(
              'invalid_argument',
              error instanceof RedisError ? error.message : String(error),
            )
          }
          const started = Date.now()
          try {
            const result = await executeRedis({
              host: src.endpoint,
              port: src.port ?? undefined,
              username: src.username,
              password: src.passwordCiphertext
                ? (deps?.decrypt(src.passwordCiphertext) ?? null)
                : null,
              database: src.database,
              parts,
              timeoutMs: timeout * 1000,
            })
            const elapsed = Date.now() - started
            const ex = recordQueryExecution(db, {
              dataSourceId: src.id,
              workspaceId: src.workspaceId,
              kind: src.kind,
              statement: statement.slice(0, 8000),
              status: 'succeeded',
              rowCount: result.row_count,
              elapsedMs: elapsed,
              truncated: result.truncated,
            })
            updateDataSource(db, src.id, { lastStatus: 'ok', lastError: null })
            return {
              execution_id: ex.id,
              columns: result.columns,
              rows: result.rows,
              row_count: result.row_count,
              truncated: result.truncated,
              elapsed_ms: elapsed,
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            recordQueryExecution(db, {
              dataSourceId: src.id,
              workspaceId: src.workspaceId,
              kind: src.kind,
              statement: statement.slice(0, 8000),
              status: 'failed',
              rowCount: 0,
              elapsedMs: Date.now() - started,
              error: message.slice(0, 800),
            })
            updateDataSource(db, src.id, { lastStatus: 'error', lastError: message.slice(0, 800) })
            throw new RpcError('unavailable', message.slice(0, 800))
          }
        }
        const maxRows = Math.max(1, Math.min(Math.trunc(Number(p?.max_rows)) || 200, 1000))
        if (src.kind === 'postgres' || src.kind === 'mysql') {
          const statement = readOnly(need(s(p, 'statement'), '查询语句不能为空'))
          const started = Date.now()
          const config = {
            kind: src.kind as SqlKind,
            host: src.endpoint,
            port: src.port,
            database: src.database,
            username: src.username,
            password: src.passwordCiphertext
              ? (deps?.decrypt(src.passwordCiphertext) ?? null)
              : null,
          }
          try {
            const result =
              src.kind === 'postgres'
                ? await executePostgres(config, {
                    statement,
                    params: params(p?.params),
                    maxRows,
                    timeoutMs: timeout * 1000,
                  })
                : await executeMysql(config, {
                    statement,
                    params: params(p?.params),
                    maxRows,
                    timeoutMs: timeout * 1000,
                  })
            const ex = recordQueryExecution(db, {
              dataSourceId: src.id,
              workspaceId: src.workspaceId,
              kind: src.kind,
              statement: statement.slice(0, 8000),
              status: 'succeeded',
              rowCount: result.row_count,
              elapsedMs: result.elapsed_ms,
              truncated: result.truncated,
            })
            updateDataSource(db, src.id, { lastStatus: 'ok', lastError: null })
            return {
              execution_id: ex.id,
              columns: result.columns,
              rows: result.rows,
              row_count: result.row_count,
              truncated: result.truncated,
              elapsed_ms: result.elapsed_ms,
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            recordQueryExecution(db, {
              dataSourceId: src.id,
              workspaceId: src.workspaceId,
              kind: src.kind,
              statement: statement.slice(0, 8000),
              status: 'failed',
              rowCount: 0,
              elapsedMs: Date.now() - started,
              error: message.slice(0, 800),
            })
            updateDataSource(db, src.id, { lastStatus: 'error', lastError: message.slice(0, 800) })
            throw new RpcError('unavailable', message.slice(0, 800))
          }
        }
        const statement = readOnly(need(s(p, 'statement'), '查询语句不能为空'))
        if (src.kind !== 'sqlite')
          throw new RpcError(
            'unavailable',
            `${src.kind} 数据源的只读查询驱动尚未迁移到 Node，未执行查询`,
          )
        return query(db, src, statement, maxRows, timeout, params(p?.params))
      },
    },
    'ops.data-sources': {
      async test(p) {
        const src = getDataSource(db, need(s(p, 'source_id'), '缺少 source_id'))
        if (!src) throw new RpcError('not_found', '数据源不存在')
        if (!src.enabled) throw new RpcError('conflict', '数据源已停用')
        if (src.kind === 'redis') {
          const started = Date.now()
          try {
            const result = await executeRedis({
              host: src.endpoint,
              port: src.port ?? undefined,
              username: src.username,
              password: src.passwordCiphertext
                ? (deps?.decrypt(src.passwordCiphertext) ?? null)
                : null,
              database: src.database,
              parts: ['PING'],
              timeoutMs: 10_000,
            })
            updateDataSource(db, src.id, { lastStatus: 'ok', lastError: null })
            return {
              ok: true,
              kind: src.kind,
              latency_ms: Date.now() - started,
              columns: result.columns,
              row_count: result.row_count,
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            updateDataSource(db, src.id, { lastStatus: 'error', lastError: message.slice(0, 800) })
            throw new RpcError('unavailable', message.slice(0, 800))
          }
        }
        if (src.kind === 'postgres' || src.kind === 'mysql') {
          const started = Date.now()
          try {
            const result = await testSqlSource({
              kind: src.kind as SqlKind,
              host: src.endpoint,
              port: src.port,
              database: src.database,
              username: src.username,
              password: src.passwordCiphertext
                ? (deps?.decrypt(src.passwordCiphertext) ?? null)
                : null,
            })
            updateDataSource(db, src.id, { lastStatus: 'ok', lastError: null })
            return {
              ok: true,
              kind: src.kind,
              latency_ms: Date.now() - started,
              columns: result.columns,
              row_count: result.row_count,
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            updateDataSource(db, src.id, { lastStatus: 'error', lastError: message.slice(0, 800) })
            throw new RpcError('unavailable', message.slice(0, 800))
          }
        }
        if (src.kind !== 'sqlite')
          throw new RpcError(
            'unavailable',
            `${src.kind} 数据源的连通性探测驱动尚未迁移到 Node，未发起连接`,
          )
        const started = Date.now()
        try {
          const r = sqlite(src.endpoint, 'SELECT 1 AS ok', {}, 1, 10)
          updateDataSource(db, src.id, { lastStatus: 'ok', lastError: null })
          return {
            ok: true,
            kind: src.kind,
            latency_ms: Date.now() - started,
            columns: r.columns,
            row_count: r.row_count,
          }
        } catch (error) {
          const msg = (error instanceof Error ? error.message : String(error)).slice(0, 800)
          updateDataSource(db, src.id, { lastStatus: 'error', lastError: msg })
          throw new RpcError('unavailable', `SQLite 连接失败：${msg}`)
        }
      },
    },
    'ops.monitor-sources.sync': {
      create(p) {
        const id = need(s(p, 'source_id'), '缺少 source_id')
        if (!db.select().from(monitorSources).where(eq(monitorSources.id, id)).get())
          throw new RpcError('not_found', '监控源不存在')
        throw new RpcError(
          'unavailable',
          'Prometheus/Zabbix 采集、指标落库与告警判定链路尚未迁移到 Node，未执行同步',
        )
      },
    },
    'ops.monitor-sources': {
      test(p) {
        const id = need(s(p, 'source_id'), '缺少 source_id')
        if (!db.select().from(monitorSources).where(eq(monitorSources.id, id)).get())
          throw new RpcError('not_found', '监控源不存在')
        throw new RpcError(
          'unavailable',
          '监控源探测（prometheus_instant / zabbix_item_rows）尚未迁移到 Node，未发起请求',
        )
      },
    },
    'ops.actions': {
      async create(p) {
        const ws = need(s(p, 'workspace_id'), '缺少 workspace_id')
        if (!getWorkspace(db, ws)) throw new RpcError('not_found', '项目不存在')
        const serverId = need(s(p, 'server_id'), '缺少 server_id')
        if (!serverInScope(ws, serverId))
          throw new RpcError('invalid_argument', '服务器不在项目范围')
        const action = need(s(p, 'action'), '缺少 action')
        let tool = '',
          args: Record<string, unknown> = {},
          summary = ''
        if (action === 'backup') {
          const path = need(s(p, 'path'), '创建备份需要远程文件路径')
          tool = 'file_backup_create'
          args = { host: serverId, path, workspace_id: ws }
          summary = `创建备份 ${serverId}:${path}`
        } else if (action === 'restore' || action === 'delete') {
          const backup = getBackup(db, need(s(p, 'backup_id'), '缺少 backup_id'))
          if (!backup || backup.workspaceId !== ws || backup.serverId !== serverId)
            throw new RpcError('not_found', '备份不存在或不属于该项目')
          if (action === 'restore' && backup.status !== 'verified')
            throw new RpcError('invalid_argument', `备份状态不可恢复：${backup.status}`)
          if (action === 'delete' && backup.pinned)
            throw new RpcError('invalid_argument', '备份已 pin，不能删除')
          tool = action === 'restore' ? 'file_backup_restore' : 'file_backup_delete'
          args = { host: serverId, backup_id: backup.id, workspace_id: ws }
          summary = `${action === 'restore' ? '恢复' : '删除'} ${serverId}:${backup.sourcePath} 的备份 v${backup.version}`
        } else if (action === 'cleanup') {
          const path = need(s(p, 'path'), '清理需要远程文件路径')
          if (!executor)
            throw new RpcError('unavailable', '备份清理需要远端执行链路，当前进程未启用执行器')
          const plan = await (
            await executor.backupFor(serverId)
          ).cleanupPlan({
            workspaceId: ws,
            serverId,
            sourcePath: path,
          })
          if (plan.length === 0) throw new RpcError('invalid_argument', '当前没有可清理的备份版本')
          tool = 'file_backup_cleanup'
          args = { host: serverId, path, workspace_id: ws }
          const versions = plan.map((item) => `v${item.version}`).join('、')
          summary = `清理 ${serverId}:${path} 的 ${plan.length} 个备份版本（${versions}）`
        } else throw new RpcError('invalid_argument', `未知的运维动作：${action}`)
        const at = anchor(db)
        const approval = createApproval(db, {
          runId: at.runId,
          sessionId: at.sessionId,
          callId: randomUUID(),
          toolName: tool,
          arguments: args,
          summary,
        })
        return { approval: approvalView(approval), tool, arguments: args, summary }
      },
      async execute(p) {
        const approval = getApproval(db, need(s(p, 'approval_id'), '缺少 approval_id'))
        if (!approval) throw new RpcError('not_found', '审批不存在')
        if (!MANUAL.has(approval.toolName))
          throw new RpcError('invalid_argument', '该审批不是运维备份操作')
        if (approval.status === 'pending') throw new RpcError('conflict', '操作尚未确认')
        if (approval.status === 'rejected') throw new RpcError('conflict', '操作已被拒绝')
        if (approval.status === 'expired')
          throw new RpcError('conflict', '审批已过期，需要重新审批')
        if (approval.status === 'executed') {
          return {
            ok: true,
            content: '操作已完成（重复请求返回历史结果）',
            approval: approvalView(approval),
          }
        }
        if (approval.status !== 'approved')
          throw new RpcError('conflict', `审批状态不允许执行：${approval.status}`)
        if (!executor)
          throw new RpcError('unavailable', '执行备份动作需要远端执行链路，当前进程未启用执行器')

        const args = (approval.arguments ?? {}) as Record<string, unknown>
        const workspaceId = String(args.workspace_id ?? '')
        const serverId = String(args.host ?? '')
        if (!getWorkspace(db, workspaceId)) throw new RpcError('not_found', '项目不存在')
        if (!serverInScope(workspaceId, serverId))
          throw new RpcError('permission_denied', '服务器不在项目范围')

        const result = await executor.run(approval.toolName, args, {
          approvalId: approval.id,
        })
        if (result.ok) markApprovalExecuted(db, approval.id)
        return {
          ok: result.ok,
          content: result.content,
          approval: approvalView(getApproval(db, approval.id) ?? approval),
        }
      },
    },
  }
}
