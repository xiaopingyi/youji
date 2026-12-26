/**
 * 审批与授权租约仓储（Drizzle + SQLite，纯数据库操作）。
 *
 * 对齐后端：
 * - backend/src/ops_agent/repositories/runs.py::ensure_approval / decide_approval；
 * - backend/src/ops_agent/repositories/runs.py::list_leases / revoke_lease；
 * - backend/src/ops_agent/api_routers/runs.py::decide_approval 的 outcome 语义。
 *
 * 本模块只负责写库与读库：不脱敏、不追加事件、不驱动运行状态机。
 * 行数据按表结构原样返回（snake_case 列名经 Drizzle 映射为 camelCase 字段）。
 */
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, inArray, isNull, lte } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { approvals, capabilityLeases, runs } from '../schema'
import { sqliteNow } from './runs'

/** 与 Python 的 APPROVAL_TTL_MINUTES 一致。 */
export const APPROVAL_TTL_MINUTES = 30
/** 与 backend/src/core/leases.py 的 LEASE_DEFAULT_MINUTES 一致。 */
export const LEASE_DEFAULT_MINUTES = 30
/** 与 backend/src/core/leases.py 的 LEASE_MAX_MINUTES 一致。 */
export const LEASE_MAX_MINUTES = 60

export type ApprovalRow = typeof approvals.$inferSelect
export type CapabilityLeaseRow = typeof capabilityLeases.$inferSelect

export const APPROVAL_DECISIONS = ['approved', 'rejected'] as const

export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number]

/** 与 repo.decide_approval 的返回值一致。 */
export type ApprovalOutcome =
  'ok' | 'already_same' | 'conflict' | 'expired' | 'not_found' | 'lease_not_supported'

export interface CreateApprovalInput {
  runId: string
  callId: string
  toolName: string
  arguments?: Record<string, unknown>
  summary: string
  /** 缺省时从 runs 表读取；两侧都缺失会抛错（session_id 非空）。 */
  sessionId?: string | null
  leaseScope?: Record<string, unknown> | null
  /** 审批有效期，缺省 APPROVAL_TTL_MINUTES。 */
  ttlMinutes?: number
}

export interface DecideApprovalOptions {
  decision: string
  decidedBy: string
  /** 0 表示仅本次批准不建租约；缺省时按是否具备租约范围取 30 分钟。 */
  leaseMinutes?: number
  /** 覆盖审批行上的 lease_scope。 */
  leaseScope?: Record<string, unknown> | null
}

export interface DecideApprovalResult {
  outcome: ApprovalOutcome
  /** 决策后的审批行；not_found 时为 null。 */
  approval: ApprovalRow | null
  /** 本次新建的租约；未建租约为 null。 */
  lease: CapabilityLeaseRow | null
}

export interface ListLeaseOptions {
  /** 默认 true：只返回未撤销且未过期的租约（与 list_leases 一致）。 */
  activeOnly?: boolean
  /** 判定「未过期」的基准时间，缺省当前时间。 */
  now?: string | number | Date
}

export interface RevokeLeaseOptions {
  revokedBy?: string | null
}

const TIMEZONE_SUFFIX = /(?:[zZ]|[+-]\d{2}:?\d{2})$/

function formatSqliteTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

/** 把字符串 / 毫秒数 / Date 统一成 SQLite 的 `YYYY-MM-DD HH:MM:SS`（UTC）。 */
export function toSqliteTimestamp(value: string | number | Date): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new RangeError('时间戳无效')
    return formatSqliteTimestamp(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('时间戳无效')
    return formatSqliteTimestamp(new Date(value))
  }
  const raw = value.trim().replace(' ', 'T')
  if (!raw) throw new RangeError('时间戳无效')
  const candidate = TIMEZONE_SUFFIX.test(raw) ? raw : `${raw}Z`
  const parsed = new Date(candidate)
  if (Number.isNaN(parsed.getTime())) throw new RangeError(`无法解析时间戳：${value}`)
  return formatSqliteTimestamp(parsed)
}

function addMinutes(base: string, minutes: number): string {
  const ms = Date.parse(`${base.replace(' ', 'T')}Z`)
  return formatSqliteTimestamp(new Date(ms + minutes * 60_000))
}

function assertDecision(decision: string): ApprovalDecision {
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new TypeError('decision 必须是 approved 或 rejected')
  }
  return decision
}

/** 显式分钟必须在 0-60；缺省时按是否具备租约范围决定 30 或 0。 */
function resolveLeaseMinutes(explicit: number | undefined, hasLeaseScope: boolean): number {
  if (explicit === undefined) return hasLeaseScope ? LEASE_DEFAULT_MINUTES : 0
  if (!Number.isInteger(explicit) || explicit < 0 || explicit > LEASE_MAX_MINUTES) {
    throw new RangeError(`leaseMinutes 必须在 0-${LEASE_MAX_MINUTES} 之间`)
  }
  return explicit
}

function hasScopeContent(
  scope: Record<string, unknown> | null | undefined,
): scope is Record<string, unknown> {
  if (!scope || typeof scope !== 'object') return false
  return Object.keys(scope).length > 0
}

function getApprovalTx(tx: any, approvalId: string): ApprovalRow | null {
  return (
    (tx.select().from(approvals).where(eq(approvals.id, approvalId)).get() as
      ApprovalRow | undefined) ?? null
  )
}

/** 创建待审批记录：uuid、pending、expires_at = now + ttlMinutes。 */
export function createApproval(db: OpsDatabase, input: CreateApprovalInput): ApprovalRow {
  const ttlMinutes = input.ttlMinutes ?? APPROVAL_TTL_MINUTES
  if (!Number.isInteger(ttlMinutes) || ttlMinutes <= 0) {
    throw new RangeError('ttlMinutes 必须是正整数')
  }
  let sessionId = input.sessionId ?? null
  if (!sessionId) {
    const run = db
      .select({ sessionId: runs.sessionId })
      .from(runs)
      .where(eq(runs.id, input.runId))
      .get() as { sessionId: string } | undefined
    sessionId = run?.sessionId ?? null
  }
  if (!sessionId) {
    throw new TypeError(`审批需要 sessionId 或已存在的运行：${input.runId}`)
  }
  const id = randomUUID()
  const now = sqliteNow()
  const row: typeof approvals.$inferInsert = {
    id,
    runId: input.runId,
    sessionId,
    callId: input.callId,
    toolName: input.toolName,
    arguments: { ...(input.arguments ?? {}) },
    summary: input.summary,
    leaseScope: input.leaseScope ? { ...input.leaseScope } : null,
    status: 'pending',
    decidedBy: null,
    resultContent: null,
    expiresAt: addMinutes(now, ttlMinutes),
    decidedAt: null,
    executedAt: null,
    consumedAt: null,
  }
  db.insert(approvals).values(row).run()
  const created = getApproval(db, id)
  if (!created) throw new Error(`审批写入后无法读取：${id}`)
  return created
}

export function getApproval(db: OpsDatabase, approvalId: string): ApprovalRow | null {
  return (
    (db.select().from(approvals).where(eq(approvals.id, approvalId)).get() as
      ApprovalRow | undefined) ?? null
  )
}

/** 把已过期的审批重新打开为 pending，沿用原 call/参数，只延长有效期。 */
export function reopenApproval(
  db: OpsDatabase,
  approvalId: string,
  ttlMinutes: number = APPROVAL_TTL_MINUTES,
): ApprovalRow | null {
  const row = getApproval(db, approvalId)
  if (!row || row.status !== 'expired') return null
  if (!Number.isInteger(ttlMinutes) || ttlMinutes <= 0) {
    throw new RangeError('ttlMinutes 必须是正整数')
  }
  db.update(approvals)
    .set({
      status: 'pending',
      decidedBy: null,
      resultContent: null,
      expiresAt: addMinutes(sqliteNow(), ttlMinutes),
      decidedAt: null,
      executedAt: null,
      consumedAt: null,
    })
    .where(eq(approvals.id, approvalId))
    .run()
  return getApproval(db, approvalId)
}

/** 将单条审批标记为过期；用于决策时发现已超时的场景。 */
export function expireApproval(db: OpsDatabase, approvalId: string): void {
  db.update(approvals).set({ status: 'expired' }).where(eq(approvals.id, approvalId)).run()
}

export function listPendingApprovals(db: OpsDatabase): ApprovalRow[] {
  return db
    .select()
    .from(approvals)
    .where(eq(approvals.status, 'pending'))
    .all() as ApprovalRow[]
}

export function listApprovals(db: OpsDatabase, runId: string): ApprovalRow[] {
  return db
    .select()
    .from(approvals)
    .where(eq(approvals.runId, runId))
    .orderBy(asc(approvals.createdAt))
    .all() as ApprovalRow[]
}

/**
 * 审批决策（单事务）。
 *
 * outcome 顺序与 Python 一致：not_found → already_same → conflict → expired →
 * lease_not_supported → ok。批准时按需在同一事务内插入 capability_leases。
 */
export function decideApproval(
  db: OpsDatabase,
  approvalId: string,
  options: DecideApprovalOptions,
): DecideApprovalResult {
  const decision = assertDecision(options.decision)
  const decidedBy = options.decidedBy
  return db.transaction((tx: any) => {
    const row = getApprovalTx(tx, approvalId)
    if (!row) return { outcome: 'not_found', approval: null, lease: null }

    if (row.status === decision) {
      return { outcome: 'already_same', approval: row, lease: null }
    }
    if (row.status !== 'pending') {
      return { outcome: 'conflict', approval: row, lease: null }
    }

    const now = sqliteNow()
    if (row.expiresAt <= now) {
      tx.update(approvals).set({ status: 'expired' }).where(eq(approvals.id, row.id)).run()
      return { outcome: 'expired', approval: getApprovalTx(tx, row.id), lease: null }
    }

    const scope = options.leaseScope ?? row.leaseScope ?? null
    const minutes = resolveLeaseMinutes(options.leaseMinutes, hasScopeContent(scope))
    let lease: CapabilityLeaseRow | null = null

    if (decision === 'approved' && minutes > 0) {
      if (!hasScopeContent(scope)) {
        return { outcome: 'lease_not_supported', approval: row, lease: null }
      }
      const leaseId = randomUUID()
      const toolName = row.toolName.slice(0, 64)
      const label = String(scope.label ?? scope.tool ?? row.toolName).slice(0, 200)
      tx.insert(capabilityLeases)
        .values({
          id: leaseId,
          sessionId: row.sessionId,
          runId: row.runId,
          approvalId: row.id,
          toolName,
          source: String(scope.source ?? 'builtin').slice(0, 32),
          host: scope.host == null ? null : String(scope.host),
          resource: scope.resource == null ? null : String(scope.resource),
          scope: { ...scope },
          label,
          createdBy: decidedBy,
          expiresAt: addMinutes(now, minutes),
          revokedAt: null,
          revokedBy: null,
          lastUsedAt: null,
          useCount: 0,
        })
        .run()
      lease =
        (tx.select().from(capabilityLeases).where(eq(capabilityLeases.id, leaseId)).get() as
          CapabilityLeaseRow | undefined) ?? null
    }

    tx.update(approvals)
      .set({ status: decision, decidedBy, decidedAt: now })
      .where(eq(approvals.id, row.id))
      .run()

    return { outcome: 'ok', approval: getApprovalTx(tx, row.id), lease }
  }) as DecideApprovalResult
}

/** 把过期仍 pending 的审批置 expired，返回受影响行数。 */
export function expireStaleApprovals(
  db: OpsDatabase,
  now: string | number | Date = new Date(),
): number {
  const moment = toSqliteTimestamp(now)
  const result = db
    .update(approvals)
    .set({ status: 'expired' })
    .where(and(eq(approvals.status, 'pending'), lte(approvals.expiresAt, moment)))
    .run()
  return Number(result.changes ?? 0)
}

export function listLeases(
  db: OpsDatabase,
  sessionId: string,
  options: ListLeaseOptions = {},
): CapabilityLeaseRow[] {
  const activeOnly = options.activeOnly !== false
  const conditions = [eq(capabilityLeases.sessionId, sessionId)]
  if (activeOnly) {
    conditions.push(isNull(capabilityLeases.revokedAt))
    conditions.push(gt(capabilityLeases.expiresAt, toSqliteTimestamp(options.now ?? new Date())))
  }
  return db
    .select()
    .from(capabilityLeases)
    .where(and(...conditions))
    .orderBy(desc(capabilityLeases.createdAt))
    .all() as CapabilityLeaseRow[]
}

/** 跨会话列出仍有效的租约；设置页的“临时放行”只关心未撤销且未过期的。 */
export function listActiveLeases(
  db: OpsDatabase,
  now: string | number | Date = new Date(),
): CapabilityLeaseRow[] {
  return db
    .select()
    .from(capabilityLeases)
    .where(
      and(
        isNull(capabilityLeases.revokedAt),
        gt(capabilityLeases.expiresAt, toSqliteTimestamp(now)),
      ),
    )
    .orderBy(asc(capabilityLeases.expiresAt))
    .all() as CapabilityLeaseRow[]
}

/**
 * 撤销租约；会话不匹配或租约不存在返回 null。
 * 已撤销的租约重复撤销时原样返回（不刷新撤销时间）。
 */
export function revokeLease(
  db: OpsDatabase,
  sessionId: string,
  leaseId: string,
  options: RevokeLeaseOptions = {},
): CapabilityLeaseRow | null {
  return db.transaction((tx: any) => {
    const row = tx.select().from(capabilityLeases).where(eq(capabilityLeases.id, leaseId)).get() as
      CapabilityLeaseRow | undefined
    if (!row || row.sessionId !== sessionId) return null
    if (row.revokedAt === null) {
      tx.update(capabilityLeases)
        .set({ revokedAt: sqliteNow(), revokedBy: options.revokedBy ?? null })
        .where(eq(capabilityLeases.id, leaseId))
        .run()
    }
    return (
      (tx.select().from(capabilityLeases).where(eq(capabilityLeases.id, leaseId)).get() as
        CapabilityLeaseRow | undefined) ?? null
    )
  }) as CapabilityLeaseRow | null
}

/** 标记审批已实际执行；用于恢复执行后防止重复消费。 */
export function markApprovalExecuted(db: OpsDatabase, approvalId: string): ApprovalRow | null {
  const row = getApproval(db, approvalId)
  if (!row) return null
  const now = sqliteNow()
  db.update(approvals)
    .set({ status: 'executed', executedAt: now, consumedAt: now })
    .where(eq(approvals.id, approvalId))
    .run()
  return getApproval(db, approvalId)
}

/** 标记已拒绝的审批已被恢复流程回传给模型，保留 rejected 状态同时避免重复消费。 */
export function markApprovalConsumed(db: OpsDatabase, approvalId: string): ApprovalRow | null {
  const row = getApproval(db, approvalId)
  if (!row) return null
  const now = sqliteNow()
  db.update(approvals)
    .set({ consumedAt: now })
    .where(eq(approvals.id, approvalId))
    .run()
  return getApproval(db, approvalId)
}

/** 列出已批准、但运行仍停在 waiting_approval 的审批，供 Worker 恢复扫描。 */
export function listApprovedWaiting(db: OpsDatabase): ApprovalRow[] {
  return db
    .select()
    .from(approvals)
    .innerJoin(runs, eq(approvals.runId, runs.id))
    .where(and(eq(approvals.status, 'approved'), eq(runs.status, 'waiting_approval')))
    .all()
    .map((row: any) => row.approvals as ApprovalRow)
}

/** 列出已决策（批准或拒绝）且尚未被恢复消费、运行仍停在 waiting_approval 的审批。 */
export function listDecidedWaiting(db: OpsDatabase): ApprovalRow[] {
  return db
    .select()
    .from(approvals)
    .innerJoin(runs, eq(approvals.runId, runs.id))
    .where(
      and(
        inArray(approvals.status, ['approved', 'rejected']),
        isNull(approvals.consumedAt),
        eq(runs.status, 'waiting_approval'),
      ),
    )
    .all()
    .map((row: any) => row.approvals as ApprovalRow)
}
