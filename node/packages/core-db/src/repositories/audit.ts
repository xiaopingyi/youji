/**
 * 审计日志仓储：append-only 写入、查询、计数与 CSV 导出。
 *
 * 对齐后端：
 * - backend/src/ops_agent/repositories/audit.py::record_audit / list_audit_logs / get_audit_log；
 * - backend/src/core/audit.py::make_audit_record（uuid、occurred_at/recorded_at、上下文默认值、列宽截断）；
 * - backend/src/ops_agent/api_routers/audit.py 的 CSV 导出列顺序。
 *
 * 本模块只负责写库与读库：不脱敏、不算命令指纹、不写哈希链，
 * 摘要与 metadata 的脱敏由上层在调用前完成。
 */
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { and, desc, eq, sql, type SQL } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { auditLogs } from '../schema.generated'
import { toSqliteTimestamp } from './approvals'

export type AuditLogRow = typeof auditLogs.$inferSelect

export interface AppendAuditInput {
  category: string
  action: string
  outcome: string
  summary: string
  /** 默认 info。 */
  severity?: string
  /** 默认 local。 */
  actorType?: string
  /** 缺省取 OPS_AGENT_ACTOR_ID，再回退 local-user。 */
  actorId?: string | null
  /** 缺省取 OPS_AGENT_DEVICE_ID，再回退主机名。 */
  deviceId?: string | null
  sessionId?: string | null
  runId?: string | null
  resourceType?: string | null
  resourceId?: string | null
  /** 缺省生成新的 uuid。 */
  requestId?: string | null
  /** 默认 api。 */
  source?: string
  changes?: Record<string, unknown> | null
  metadata?: Record<string, unknown> | null
  errorCode?: string | null
  /** 事件发生时间；缺省为当前时间。 */
  occurredAt?: string | number | Date | null
}

export interface AuditFilters {
  category?: string | null
  sessionId?: string | null
  outcome?: string | null
}

export interface ListAuditOptions extends AuditFilters {
  /** 省略时返回全部匹配行；显式给出时钳制在 1-10000。 */
  limit?: number
  /** 省略时按 0 处理。 */
  offset?: number
}

/** CSV 导出列顺序，与 Python 侧 audit 导出保持一致。 */
export const AUDIT_CSV_COLUMNS = [
  'id',
  'occurred_at',
  'actor',
  'device',
  'category',
  'action',
  'outcome',
  'severity',
  'resource_type',
  'resource_id',
  'session_id',
  'run_id',
  'summary',
  'metadata',
] as const

export const DEFAULT_AUDIT_SEVERITY = 'info'
export const DEFAULT_AUDIT_ACTOR_TYPE = 'local'
export const DEFAULT_AUDIT_ACTOR_ID = 'local-user'
export const DEFAULT_AUDIT_DEVICE_ID = 'local-device'
export const DEFAULT_AUDIT_SOURCE = 'api'
export const MAX_AUDIT_EXPORT_ROWS = 10_000

const SUMMARY_MAX_LENGTH = 2000

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

/** 审计 actor 默认值：环境变量优先，空串回退 local-user（同 core/audit.py）。 */
export function auditActorId(): string {
  const configured = (process.env.OPS_AGENT_ACTOR_ID ?? '').trim()
  return configured || DEFAULT_AUDIT_ACTOR_ID
}

/** 审计设备默认值：环境变量优先，再回退主机名（同 core/audit.py）。 */
export function auditDeviceId(): string {
  const configured = (process.env.OPS_AGENT_DEVICE_ID ?? '').trim()
  if (configured) return configured
  try {
    return hostname() || DEFAULT_AUDIT_DEVICE_ID
  } catch {
    return DEFAULT_AUDIT_DEVICE_ID
  }
}

function buildAuditWhere(filters: AuditFilters): SQL | undefined {
  const conditions: SQL[] = []
  if (filters.category) conditions.push(eq(auditLogs.category, filters.category))
  if (filters.sessionId) conditions.push(eq(auditLogs.sessionId, filters.sessionId))
  if (filters.outcome) conditions.push(eq(auditLogs.outcome, filters.outcome))
  if (conditions.length === 0) return undefined
  return and(...conditions)
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) throw new RangeError('limit 必须是有限数字')
  return Math.min(MAX_AUDIT_EXPORT_ROWS, Math.max(1, Math.trunc(limit)))
}

function normalizeOffset(offset: number): number {
  if (!Number.isFinite(offset)) throw new RangeError('offset 必须是有限数字')
  return Math.max(0, Math.trunc(offset))
}

/**
 * 追加一条审计记录并返回落库后的行。
 *
 * - id 为 uuid，occurred_at 可由调用方指定（缺省当前时间），recorded_at 始终为当前时间；
 * - changes/metadata 原样以 JSON 存储，不做脱敏；
 * - 列宽按 schema 截断（category 24、action 64、summary 2000 等），与 Python 一致。
 */
export function appendAudit(db: OpsDatabase, input: AppendAuditInput): AuditLogRow {
  const now = new Date()
  const id = randomUUID()
  const occurredAt =
    input.occurredAt === undefined || input.occurredAt === null
      ? toSqliteTimestamp(now)
      : toSqliteTimestamp(input.occurredAt)
  const actorId = clip(input.actorId || auditActorId(), 128)
  const deviceId = clip(input.deviceId || auditDeviceId(), 128)
  const resourceType = input.resourceType ? clip(input.resourceType, 32) : null
  const resourceId = input.resourceId ? clip(String(input.resourceId), 128) : null

  db.insert(auditLogs)
    .values({
      id,
      occurredAt,
      recordedAt: toSqliteTimestamp(now),
      actorType: input.actorType ?? DEFAULT_AUDIT_ACTOR_TYPE,
      actorId,
      deviceId,
      category: clip(input.category, 24),
      action: clip(input.action, 64),
      outcome: clip(input.outcome, 24),
      severity: clip(input.severity ?? DEFAULT_AUDIT_SEVERITY, 16),
      sessionId: input.sessionId ?? null,
      runId: input.runId ?? null,
      resourceType,
      resourceId,
      requestId: input.requestId || randomUUID(),
      source: clip(input.source ?? DEFAULT_AUDIT_SOURCE, 16),
      summary: clip(input.summary ?? '', SUMMARY_MAX_LENGTH),
      changesJson: { ...(input.changes ?? {}) },
      metadataJson: { ...(input.metadata ?? {}) },
      errorCode: input.errorCode ? clip(input.errorCode, 64) : null,
    })
    .run()

  const created = getAudit(db, id)
  if (!created) throw new Error(`审计记录写入后无法读取：${id}`)
  return created
}

export function getAudit(db: OpsDatabase, auditId: string): AuditLogRow | null {
  const row = db.select().from(auditLogs).where(eq(auditLogs.id, auditId)).get() as
    AuditLogRow | undefined
  return row ?? null
}

/** 按 occurred_at 倒序列出审计记录（同一时刻按 id 倒序，保证分页稳定）。 */
export function listAudit(db: OpsDatabase, options: ListAuditOptions = {}): AuditLogRow[] {
  let query = db
    .select()
    .from(auditLogs)
    .where(buildAuditWhere(options))
    .orderBy(desc(auditLogs.occurredAt), desc(auditLogs.id))
    .$dynamic()

  if (options.limit !== undefined) query = query.limit(clampLimit(options.limit))
  const offset = normalizeOffset(options.offset ?? 0)
  if (offset > 0) query = query.offset(offset)

  return query.all() as AuditLogRow[]
}

export function countAudit(db: OpsDatabase, filters: AuditFilters = {}): number {
  const row = db
    .select({ value: sql<number>`count(*)` })
    .from(auditLogs)
    .where(buildAuditWhere(filters))
    .get() as { value: number | null } | undefined
  return Number(row?.value ?? 0)
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const text = String(value)
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

/**
 * 渲染 CSV：固定列顺序，逗号/引号/换行按 RFC 4180 转义，末尾带换行。
 *
 * metadata 序列化为 JSON 字符串；空结果仍输出表头。
 */
export function toCsv(rows: readonly AuditLogRow[]): string {
  const lines: string[] = [AUDIT_CSV_COLUMNS.join(',')]
  for (const row of rows) {
    const cells = [
      row.id,
      row.occurredAt,
      row.actorId,
      row.deviceId,
      row.category,
      row.action,
      row.outcome,
      row.severity,
      row.resourceType,
      row.resourceId,
      row.sessionId,
      row.runId,
      row.summary,
      JSON.stringify(row.metadataJson ?? {}),
    ]
    lines.push(cells.map(csvCell).join(','))
  }
  return `${lines.join('\n')}\n`
}
