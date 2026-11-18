import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, sql, type SQL } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { backupReservations, backupRules, fileBackups, fileOperations } from '../schema.generated'
import { sqliteNow } from './runs'

export type BackupRuleRow = typeof backupRules.$inferSelect
export type FileBackupRow = typeof fileBackups.$inferSelect
export type BackupReservationRow = typeof backupReservations.$inferSelect
export type FileOperationRow = typeof fileOperations.$inferSelect

/** 与 Python 端 FileBackupRecord 默认值保持一致。 */
export const DEFAULT_BACKUP_STATUS = 'verified'
export const DEFAULT_BACKUP_KIND = 'auto'
export const DEFAULT_BACKUP_DESTINATION = 'local'
export const DEFAULT_RESERVATION_TTL_SECONDS = 300

export interface ListBackupRulesOptions {
  /** 默认返回启用与禁用规则；true 时只返回启用规则。 */
  enabledOnly?: boolean
  workspaceId?: string
}

export interface CreateBackupRuleInput {
  scope?: string
  workspaceId?: string | null
  serverId?: string | null
  pathGlob?: string | null
  kind?: string
  destination?: string
  namePattern: string
  maxSizeBytes?: number
  retentionVersions?: number
  retentionDays?: number
  priority?: number
  enabled?: boolean
  options?: Record<string, unknown>
}

export type UpdateBackupRuleInput = Partial<CreateBackupRuleInput>

export interface RecordBackupInput {
  workspaceId: string
  serverId: string
  sourcePath: string
  backupPath?: string
  kind?: string
  destination?: string
  sizeBytes: number
  sha256: string
  ruleId?: string | null
  /** 省略时按 server_id + source_path 自增。 */
  version?: number
  pinned?: boolean
  status?: string
  expiresAt?: string | null
  runId?: string | null
  operationId?: string | null
}

export interface ListBackupsOptions {
  workspaceId?: string
  /** host 与 Python 的 server_id 同义。 */
  host?: string
  serverId?: string
  sourcePath?: string
  limit?: number
}

export interface ReserveBackupInput {
  serverId: string
  path: string
  reservedBytes: number
  owner: string
  ttlSeconds?: number
}

export interface ListReservationsOptions {
  serverId?: string
  /** 只返回 expires_at 尚未过期的预留。 */
  activeOnly?: boolean
  limit?: number
}

export interface RecordFileOperationInput {
  workspaceId: string
  serverId: string
  path: string
  operation: string
  beforeHash?: string | null
  afterHash?: string | null
  backupId?: string | null
  approvalId?: string | null
  status?: string
  error?: string | null
}

export interface ListFileOperationsOptions {
  workspaceId?: string
  host?: string
  serverId?: string
  path?: string
  limit?: number
}

export interface CleanupPlanOptions {
  /** 每个 (workspace, server, source_path) 保留的最新版本数；省略则不按版本清理。 */
  keepVersions?: number
  /** 早于该天数的备份进入清理列表；省略或 <= 0 则不按时间清理。 */
  olderThanDays?: number
  workspaceId?: string
  serverId?: string
}

export type CleanupReason = 'versions' | 'age'

export interface CleanupPlanEntry {
  backup: FileBackupRow
  reason: CleanupReason
}

function toSqliteTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

function nonNegativeInteger(value: number, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(0, Math.trunc(value))
}

function limitValue(limit?: number): number {
  return limit === undefined ? 0 : nonNegativeInteger(limit)
}

// ---------- rules ----------

export function listBackupRules(
  db: OpsDatabase,
  options: ListBackupRulesOptions = {},
): BackupRuleRow[] {
  const conditions: SQL[] = []
  if (options.enabledOnly) conditions.push(eq(backupRules.enabled, true))
  if (options.workspaceId) conditions.push(eq(backupRules.workspaceId, options.workspaceId))

  const base = db.select().from(backupRules)
  const query = conditions.length ? base.where(and(...conditions)) : base
  return query
    .orderBy(asc(backupRules.priority), asc(backupRules.createdAt))
    .all() as BackupRuleRow[]
}

export function getBackupRule(db: OpsDatabase, ruleId: string): BackupRuleRow | null {
  return (
    (db.select().from(backupRules).where(eq(backupRules.id, ruleId)).get() as
      BackupRuleRow | undefined) ?? null
  )
}

export function createBackupRule(db: OpsDatabase, input: CreateBackupRuleInput): BackupRuleRow {
  const id = randomUUID()
  db.insert(backupRules)
    .values({
      id,
      scope: input.scope ?? 'global',
      workspaceId: input.workspaceId ?? null,
      serverId: input.serverId ?? null,
      pathGlob: input.pathGlob ?? null,
      kind: input.kind ?? DEFAULT_BACKUP_KIND,
      destination: input.destination ?? DEFAULT_BACKUP_DESTINATION,
      namePattern: input.namePattern,
      maxSizeBytes: nonNegativeInteger(input.maxSizeBytes ?? 0),
      retentionVersions: nonNegativeInteger(input.retentionVersions ?? 10),
      retentionDays: nonNegativeInteger(input.retentionDays ?? 30),
      priority: Math.trunc(input.priority ?? 100),
      enabled: input.enabled ?? true,
      options: input.options ?? {},
    })
    .run()
  return getBackupRule(db, id) as BackupRuleRow
}

export function updateBackupRule(
  db: OpsDatabase,
  ruleId: string,
  patch: UpdateBackupRuleInput,
): BackupRuleRow | null {
  if (!getBackupRule(db, ruleId)) return null

  const values: Partial<typeof backupRules.$inferInsert> = { updatedAt: sqliteNow() }
  if (patch.scope !== undefined) values.scope = patch.scope
  if (patch.workspaceId !== undefined) values.workspaceId = patch.workspaceId
  if (patch.serverId !== undefined) values.serverId = patch.serverId
  if (patch.pathGlob !== undefined) values.pathGlob = patch.pathGlob
  if (patch.kind !== undefined) values.kind = patch.kind
  if (patch.destination !== undefined) values.destination = patch.destination
  if (patch.namePattern !== undefined) values.namePattern = patch.namePattern
  if (patch.maxSizeBytes !== undefined) {
    values.maxSizeBytes = nonNegativeInteger(patch.maxSizeBytes)
  }
  if (patch.retentionVersions !== undefined) {
    values.retentionVersions = nonNegativeInteger(patch.retentionVersions)
  }
  if (patch.retentionDays !== undefined) {
    values.retentionDays = nonNegativeInteger(patch.retentionDays)
  }
  if (patch.priority !== undefined) values.priority = Math.trunc(patch.priority)
  if (patch.enabled !== undefined) values.enabled = patch.enabled
  if (patch.options !== undefined) values.options = patch.options

  db.update(backupRules).set(values).where(eq(backupRules.id, ruleId)).run()
  return getBackupRule(db, ruleId)
}

export function deleteBackupRule(db: OpsDatabase, ruleId: string): boolean {
  return db.delete(backupRules).where(eq(backupRules.id, ruleId)).run().changes > 0
}

// ---------- backups ----------

export function nextBackupVersion(db: OpsDatabase, serverId: string, sourcePath: string): number {
  const row = db
    .select({ value: sql<number>`coalesce(max(${fileBackups.version}), 0)` })
    .from(fileBackups)
    .where(and(eq(fileBackups.serverId, serverId), eq(fileBackups.sourcePath, sourcePath)))
    .get() as { value: number } | undefined
  return Number(row?.value ?? 0) + 1
}

export function recordBackup(db: OpsDatabase, input: RecordBackupInput): FileBackupRow {
  const version = input.version ?? nextBackupVersion(db, input.serverId, input.sourcePath)
  const id = randomUUID()
  db.insert(fileBackups)
    .values({
      id,
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      sourcePath: input.sourcePath,
      backupPath: input.backupPath ?? `${input.sourcePath}.v${version}`,
      kind: input.kind ?? DEFAULT_BACKUP_KIND,
      destination: input.destination ?? DEFAULT_BACKUP_DESTINATION,
      sizeBytes: nonNegativeInteger(input.sizeBytes),
      sha256: input.sha256,
      ruleId: input.ruleId ?? null,
      version,
      pinned: input.pinned ?? false,
      status: input.status ?? DEFAULT_BACKUP_STATUS,
      expiresAt: input.expiresAt ?? null,
      runId: input.runId ?? null,
      operationId: input.operationId ?? null,
    })
    .run()
  return getBackup(db, id) as FileBackupRow
}

export function getBackup(db: OpsDatabase, backupId: string): FileBackupRow | null {
  return (
    (db.select().from(fileBackups).where(eq(fileBackups.id, backupId)).get() as
      FileBackupRow | undefined) ?? null
  )
}

/** 已有备份的 (workspace, server, source) 去重列表，用于自动清理调度。 */
export function listBackupSources(
  db: OpsDatabase,
): Array<{ workspaceId: string; serverId: string; sourcePath: string }> {
  return db
    .selectDistinct({
      workspaceId: fileBackups.workspaceId,
      serverId: fileBackups.serverId,
      sourcePath: fileBackups.sourcePath,
    })
    .from(fileBackups)
    .all()
}

export function listBackups(db: OpsDatabase, options: ListBackupsOptions = {}): FileBackupRow[] {
  const conditions: SQL[] = []
  if (options.workspaceId) conditions.push(eq(fileBackups.workspaceId, options.workspaceId))
  const serverId = options.host ?? options.serverId
  if (serverId) conditions.push(eq(fileBackups.serverId, serverId))
  if (options.sourcePath) conditions.push(eq(fileBackups.sourcePath, options.sourcePath))

  const base = db.select().from(fileBackups)
  const filtered = conditions.length ? base.where(and(...conditions)) : base
  const ordered = filtered.orderBy(desc(fileBackups.createdAt), desc(fileBackups.version))
  const limit = limitValue(options.limit)
  const query = limit > 0 ? ordered.limit(limit) : ordered
  return query.all() as FileBackupRow[]
}

export function deleteBackup(db: OpsDatabase, backupId: string): boolean {
  return db.delete(fileBackups).where(eq(fileBackups.id, backupId)).run().changes > 0
}

/** 某台服务器已占用的备份字节数（与 Python backup_usage_bytes 同口径）。 */
export function backupUsageBytes(db: OpsDatabase, serverId: string): number {
  const row = db
    .select({ value: sql<number>`coalesce(sum(${fileBackups.sizeBytes}), 0)` })
    .from(fileBackups)
    .where(eq(fileBackups.serverId, serverId))
    .get() as { value: number } | undefined
  return Number(row?.value ?? 0)
}

/** 未过期预留占用的字节数。 */
export function activeReservedBytes(db: OpsDatabase, serverId: string): number {
  const row = db
    .select({ value: sql<number>`coalesce(sum(${backupReservations.reservedBytes}), 0)` })
    .from(backupReservations)
    .where(
      and(eq(backupReservations.serverId, serverId), gt(backupReservations.expiresAt, sqliteNow())),
    )
    .get() as { value: number } | undefined
  return Number(row?.value ?? 0)
}

// ---------- reservations ----------

export function reserveBackup(db: OpsDatabase, input: ReserveBackupInput): BackupReservationRow {
  const id = randomUUID()
  const ttl = Math.trunc(input.ttlSeconds ?? DEFAULT_RESERVATION_TTL_SECONDS)
  const expiresAt = toSqliteTimestamp(new Date(Date.now() + Math.max(0, ttl) * 1000))
  db.insert(backupReservations)
    .values({
      id,
      serverId: input.serverId,
      path: input.path,
      reservedBytes: nonNegativeInteger(input.reservedBytes),
      owner: input.owner,
      expiresAt,
    })
    .run()
  return getReservation(db, id) as BackupReservationRow
}

function getReservation(db: OpsDatabase, reservationId: string): BackupReservationRow | null {
  return (
    (db.select().from(backupReservations).where(eq(backupReservations.id, reservationId)).get() as
      BackupReservationRow | undefined) ?? null
  )
}

export function releaseReservation(db: OpsDatabase, reservationId: string): boolean {
  return (
    db.delete(backupReservations).where(eq(backupReservations.id, reservationId)).run().changes > 0
  )
}

export function listReservations(
  db: OpsDatabase,
  options: ListReservationsOptions = {},
): BackupReservationRow[] {
  const conditions: SQL[] = []
  if (options.serverId) conditions.push(eq(backupReservations.serverId, options.serverId))
  if (options.activeOnly) conditions.push(gt(backupReservations.expiresAt, sqliteNow()))

  const base = db.select().from(backupReservations)
  const filtered = conditions.length ? base.where(and(...conditions)) : base
  const ordered = filtered.orderBy(asc(backupReservations.expiresAt))
  const limit = limitValue(options.limit)
  const query = limit > 0 ? ordered.limit(limit) : ordered
  return query.all() as BackupReservationRow[]
}

// ---------- file operations ----------

export function recordFileOperation(
  db: OpsDatabase,
  input: RecordFileOperationInput,
): FileOperationRow {
  const id = randomUUID()
  db.insert(fileOperations)
    .values({
      id,
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      path: input.path,
      operation: input.operation,
      beforeHash: input.beforeHash ?? null,
      afterHash: input.afterHash ?? null,
      backupId: input.backupId ?? null,
      approvalId: input.approvalId ?? null,
      status: input.status ?? 'pending',
      error: input.error ?? null,
      finishedAt: input.status && input.status !== 'pending' ? sqliteNow() : null,
    })
    .run()
  return db.select().from(fileOperations).where(eq(fileOperations.id, id)).get() as FileOperationRow
}

export function finishFileOperation(
  db: OpsDatabase,
  operationId: string,
  patch: { status: string; afterHash?: string | null; error?: string | null },
): void {
  db.update(fileOperations)
    .set({
      status: patch.status,
      afterHash: patch.afterHash ?? null,
      error: patch.error ?? null,
      finishedAt: sqliteNow(),
    })
    .where(eq(fileOperations.id, operationId))
    .run()
}

export function listFileOperations(
  db: OpsDatabase,
  options: ListFileOperationsOptions = {},
): FileOperationRow[] {
  const conditions: SQL[] = []
  if (options.workspaceId) conditions.push(eq(fileOperations.workspaceId, options.workspaceId))
  const serverId = options.host ?? options.serverId
  if (serverId) conditions.push(eq(fileOperations.serverId, serverId))
  if (options.path) conditions.push(eq(fileOperations.path, options.path))

  const base = db.select().from(fileOperations)
  const filtered = conditions.length ? base.where(and(...conditions)) : base
  const ordered = filtered.orderBy(desc(fileOperations.createdAt), desc(fileOperations.id))
  const limit = limitValue(options.limit)
  const query = limit > 0 ? ordered.limit(limit) : ordered
  return query.all() as FileOperationRow[]
}

// ---------- cleanup ----------

/**
 * 计算待清理备份，不删除任何行。
 * 候选条件（并集）：超出 keepVersions 最新版本、早于 olderThanDays 天；pinned 与
 * status='deleted' 的备份永不进入候选。
 */
export function cleanupPlan(db: OpsDatabase, options: CleanupPlanOptions = {}): CleanupPlanEntry[] {
  const keepVersions =
    options.keepVersions === undefined ? null : nonNegativeInteger(options.keepVersions)
  const olderThanDays =
    options.olderThanDays === undefined ? null : nonNegativeInteger(options.olderThanDays)
  const ageEnabled = olderThanDays !== null && olderThanDays > 0
  if (keepVersions === null && !ageEnabled) return []

  const cutoff = ageEnabled
    ? toSqliteTimestamp(new Date(Date.now() - (olderThanDays as number) * 86_400_000))
    : null

  const conditions: SQL[] = []
  if (options.workspaceId) conditions.push(eq(fileBackups.workspaceId, options.workspaceId))
  if (options.serverId) conditions.push(eq(fileBackups.serverId, options.serverId))

  const base = db.select().from(fileBackups)
  const rows = (conditions.length ? base.where(and(...conditions)) : base).all() as FileBackupRow[]

  const groups = new Map<string, FileBackupRow[]>()
  for (const row of rows) {
    if (row.pinned || row.status === 'deleted') continue
    const key = `${row.workspaceId}\u0000${row.serverId}\u0000${row.sourcePath}`
    const bucket = groups.get(key)
    if (bucket) bucket.push(row)
    else groups.set(key, [row])
  }

  const entries: CleanupPlanEntry[] = []
  for (const bucket of groups.values()) {
    bucket.sort(
      (left, right) =>
        right.version - left.version || right.createdAt.localeCompare(left.createdAt),
    )
    bucket.forEach((backup, index) => {
      const overVersions = keepVersions !== null && index >= keepVersions
      const tooOld = cutoff !== null && backup.createdAt < cutoff
      if (!overVersions && !tooOld) return
      entries.push({ backup, reason: overVersions ? 'versions' : 'age' })
    })
  }

  entries.sort(
    (left, right) =>
      left.backup.workspaceId.localeCompare(right.backup.workspaceId) ||
      left.backup.serverId.localeCompare(right.backup.serverId) ||
      left.backup.sourcePath.localeCompare(right.backup.sourcePath) ||
      left.backup.version - right.backup.version,
  )
  return entries
}
