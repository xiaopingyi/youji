import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, isNotNull, lte } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import {
  notificationChannels,
  notificationDeliveries,
  notificationRoutes,
  scheduledTasks,
} from '../schema.generated'
import { sqliteNow } from './runs'

export type ScheduledTaskRow = typeof scheduledTasks.$inferSelect
export type NotificationChannelRow = typeof notificationChannels.$inferSelect
export type NotificationRouteRow = typeof notificationRoutes.$inferSelect
export type NotificationDeliveryRow = typeof notificationDeliveries.$inferSelect

export interface ScheduledTaskInput {
  name: string
  prompt: string
  cronExpression: string
  agentId?: string | null
  agentVersionId?: string | null
  workspaceId?: string | null
  projectAlias?: string | null
  notificationChannelIds?: string[] | null
  enabled?: boolean | null
  nextRunAt?: string | null
}

export function listScheduledTasks(
  db: OpsDatabase,
  filters: { workspaceId?: string } = {},
): ScheduledTaskRow[] {
  const base = db.select().from(scheduledTasks)
  const query = filters.workspaceId
    ? base.where(eq(scheduledTasks.workspaceId, filters.workspaceId))
    : base
  return query.orderBy(asc(scheduledTasks.name)).all() as ScheduledTaskRow[]
}

export function getScheduledTask(db: OpsDatabase, id: string): ScheduledTaskRow | null {
  return (
    (db.select().from(scheduledTasks).where(eq(scheduledTasks.id, id)).get() as
      ScheduledTaskRow | undefined) ?? null
  )
}

export function createScheduledTask(db: OpsDatabase, input: ScheduledTaskInput): ScheduledTaskRow {
  const id = randomUUID()
  db.insert(scheduledTasks)
    .values({
      id,
      name: input.name,
      prompt: input.prompt,
      cronExpression: input.cronExpression,
      agentId: input.agentId ?? null,
      agentVersionId: input.agentVersionId ?? null,
      workspaceId: input.workspaceId ?? null,
      projectAlias: input.projectAlias ?? null,
      notificationChannelIds: input.notificationChannelIds ?? [],
      enabled: input.enabled ?? true,
      nextRunAt: input.nextRunAt ?? null,
      updatedAt: sqliteNow(),
    })
    .run()
  return getScheduledTask(db, id) as ScheduledTaskRow
}

/** patch 允许维护任务配置与最近运行状态。 */
export type ScheduledTaskPatch = Partial<
  ScheduledTaskInput & {
    lastRunId: string | null
    lastRunAt: string | null
    lastStatus: string | null
    lastError: string | null
    lastFinishedAt: string | null
    nextRunAt: string | null
  }
>

export function updateScheduledTask(
  db: OpsDatabase,
  id: string,
  patch: ScheduledTaskPatch,
): ScheduledTaskRow | null {
  const existing = getScheduledTask(db, id)
  if (!existing) return null
  const values: Partial<ScheduledTaskRow> = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
    ...(patch.cronExpression !== undefined ? { cronExpression: patch.cronExpression } : {}),
    ...(patch.agentId !== undefined ? { agentId: patch.agentId } : {}),
    ...(patch.agentVersionId !== undefined ? { agentVersionId: patch.agentVersionId } : {}),
    ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
    ...(patch.projectAlias !== undefined ? { projectAlias: patch.projectAlias } : {}),
    ...(patch.notificationChannelIds !== undefined
      ? { notificationChannelIds: patch.notificationChannelIds ?? [] }
      : {}),
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    ...(patch.nextRunAt !== undefined ? { nextRunAt: patch.nextRunAt } : {}),
    ...(patch.lastRunId !== undefined ? { lastRunId: patch.lastRunId } : {}),
    ...(patch.lastRunAt !== undefined ? { lastRunAt: patch.lastRunAt } : {}),
    ...(patch.lastStatus !== undefined ? { lastStatus: patch.lastStatus } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    ...(patch.lastFinishedAt !== undefined ? { lastFinishedAt: patch.lastFinishedAt } : {}),
    updatedAt: sqliteNow(),
  }
  db.update(scheduledTasks).set(values).where(eq(scheduledTasks.id, id)).run()
  return getScheduledTask(db, id)
}

export function deleteScheduledTask(db: OpsDatabase, id: string): boolean {
  return db.delete(scheduledTasks).where(eq(scheduledTasks.id, id)).run().changes > 0
}

export function markScheduledRun(
  db: OpsDatabase,
  id: string,
  input: {
    runId?: string | null
    status: string
    error?: string | null
    finishedAt?: string | null
    nextRunAt?: string | null
  },
): ScheduledTaskRow | null {
  const existing = getScheduledTask(db, id)
  if (!existing) return null
  const now = sqliteNow()
  db.update(scheduledTasks)
    .set({
      ...(input.runId !== undefined ? { lastRunId: input.runId } : {}),
      lastStatus: input.status,
      lastError: input.error ?? null,
      lastRunAt: now,
      lastFinishedAt: input.finishedAt ?? now,
      ...(input.nextRunAt !== undefined ? { nextRunAt: input.nextRunAt } : {}),
      updatedAt: now,
    })
    .where(eq(scheduledTasks.id, id))
    .run()
  return getScheduledTask(db, id)
}

export interface NotificationChannelInput {
  name: string
  kind: string
  configCiphertext: string
  events?: string[] | null
  enabled?: boolean | null
}

export function listNotificationChannels(db: OpsDatabase): NotificationChannelRow[] {
  return db
    .select()
    .from(notificationChannels)
    .orderBy(asc(notificationChannels.name))
    .all() as NotificationChannelRow[]
}

export function getNotificationChannel(db: OpsDatabase, id: string): NotificationChannelRow | null {
  return (
    (db.select().from(notificationChannels).where(eq(notificationChannels.id, id)).get() as
      NotificationChannelRow | undefined) ?? null
  )
}

export function createNotificationChannel(
  db: OpsDatabase,
  input: NotificationChannelInput,
): NotificationChannelRow {
  const id = randomUUID()
  db.insert(notificationChannels)
    .values({
      id,
      name: input.name,
      kind: input.kind,
      configCiphertext: input.configCiphertext,
      events: input.events ?? [],
      enabled: input.enabled ?? true,
      updatedAt: sqliteNow(),
    })
    .run()
  return getNotificationChannel(db, id) as NotificationChannelRow
}

export function updateNotificationChannel(
  db: OpsDatabase,
  id: string,
  patch: Partial<NotificationChannelInput>,
): NotificationChannelRow | null {
  const existing = getNotificationChannel(db, id)
  if (!existing) return null
  const values: Partial<NotificationChannelRow> = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
    ...(patch.configCiphertext !== undefined ? { configCiphertext: patch.configCiphertext } : {}),
    ...(patch.events !== undefined ? { events: patch.events ?? [] } : {}),
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    updatedAt: sqliteNow(),
  }
  db.update(notificationChannels).set(values).where(eq(notificationChannels.id, id)).run()
  return getNotificationChannel(db, id)
}

export function deleteNotificationChannel(db: OpsDatabase, id: string): boolean {
  return db.delete(notificationChannels).where(eq(notificationChannels.id, id)).run().changes > 0
}

export interface NotificationRouteInput {
  name: string
  workspaceId?: string | null
  serverId?: string | null
  events?: string[] | null
  metricGlob?: string | null
  minSeverity?: string | null
  channelIds?: string[] | null
  enabled?: boolean | null
}

export function listNotificationRoutes(db: OpsDatabase): NotificationRouteRow[] {
  return db
    .select()
    .from(notificationRoutes)
    .orderBy(asc(notificationRoutes.name))
    .all() as NotificationRouteRow[]
}

export function createNotificationRoute(
  db: OpsDatabase,
  input: NotificationRouteInput,
): NotificationRouteRow {
  const id = randomUUID()
  db.insert(notificationRoutes)
    .values({
      id,
      name: input.name,
      workspaceId: input.workspaceId ?? null,
      serverId: input.serverId ?? null,
      events: input.events ?? [],
      metricGlob: input.metricGlob ?? null,
      minSeverity: input.minSeverity ?? 'warning',
      channelIds: input.channelIds ?? [],
      enabled: input.enabled ?? true,
      updatedAt: sqliteNow(),
    })
    .run()
  return db
    .select()
    .from(notificationRoutes)
    .where(eq(notificationRoutes.id, id))
    .get() as NotificationRouteRow
}

export function updateNotificationRoute(
  db: OpsDatabase,
  id: string,
  patch: Partial<NotificationRouteInput>,
): NotificationRouteRow | null {
  const existing = db
    .select()
    .from(notificationRoutes)
    .where(eq(notificationRoutes.id, id))
    .get() as NotificationRouteRow | undefined
  if (!existing) return null
  const values: Partial<NotificationRouteRow> = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.events !== undefined ? { events: patch.events ?? [] } : {}),
    ...(patch.metricGlob !== undefined ? { metricGlob: patch.metricGlob } : {}),
    ...(patch.minSeverity !== undefined ? { minSeverity: patch.minSeverity ?? 'warning' } : {}),
    ...(patch.channelIds !== undefined ? { channelIds: patch.channelIds ?? [] } : {}),
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    updatedAt: sqliteNow(),
  }
  db.update(notificationRoutes).set(values).where(eq(notificationRoutes.id, id)).run()
  return db
    .select()
    .from(notificationRoutes)
    .where(eq(notificationRoutes.id, id))
    .get() as NotificationRouteRow
}

export function deleteNotificationRoute(db: OpsDatabase, id: string): boolean {
  return db.delete(notificationRoutes).where(eq(notificationRoutes.id, id)).run().changes > 0
}

export interface DeliveryInput {
  channelId: string
  channelName: string
  kind: string
  event: string
  title: string
  content: string
  status?: string | null
  attempts?: number | null
  responseCode?: number | null
  error?: string | null
  nextRetryAt?: string | null
}

export function recordDelivery(db: OpsDatabase, input: DeliveryInput): NotificationDeliveryRow {
  const id = randomUUID()
  db.insert(notificationDeliveries)
    .values({
      id,
      channelId: input.channelId,
      channelName: input.channelName,
      kind: input.kind,
      event: input.event,
      title: input.title,
      content: input.content,
      status: input.status ?? 'pending',
      attempts: input.attempts ?? 0,
      responseCode: input.responseCode ?? null,
      error: input.error ?? null,
      nextRetryAt: input.nextRetryAt ?? null,
      updatedAt: sqliteNow(),
    })
    .run()
  return db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.id, id))
    .get() as NotificationDeliveryRow
}

export function listDeliveries(
  db: OpsDatabase,
  filters: { channelId?: string; status?: string; event?: string; limit?: number } = {},
): NotificationDeliveryRow[] {
  const conditions = []
  if (filters.channelId) conditions.push(eq(notificationDeliveries.channelId, filters.channelId))
  if (filters.status) conditions.push(eq(notificationDeliveries.status, filters.status))
  if (filters.event) conditions.push(eq(notificationDeliveries.event, filters.event))
  const base = db.select().from(notificationDeliveries)
  const query = conditions.length > 0 ? base.where(and(...conditions)) : base
  return query
    .orderBy(desc(notificationDeliveries.createdAt))
    .limit(Math.max(1, Math.min(filters.limit ?? 50, 500)))
    .all() as NotificationDeliveryRow[]
}

export interface DeliveryPatch {
  status?: string
  attempts?: number
  responseCode?: number | null
  error?: string | null
  nextRetryAt?: string | null
}

export function getDelivery(db: OpsDatabase, id: string): NotificationDeliveryRow | null {
  return (
    (db.select().from(notificationDeliveries).where(eq(notificationDeliveries.id, id)).get() as
      NotificationDeliveryRow | undefined) ?? null
  )
}

export function updateDelivery(
  db: OpsDatabase,
  id: string,
  patch: DeliveryPatch,
): NotificationDeliveryRow | null {
  if (!getDelivery(db, id)) return null
  db.update(notificationDeliveries)
    .set({
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
      ...(patch.responseCode !== undefined ? { responseCode: patch.responseCode } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
      ...(patch.nextRetryAt !== undefined ? { nextRetryAt: patch.nextRetryAt } : {}),
      updatedAt: sqliteNow(),
    })
    .where(eq(notificationDeliveries.id, id))
    .run()
  return getDelivery(db, id)
}

/** 到期待重试的失败投递（next_retry_at 已到且未超过最大尝试次数）。 */
export function listRetryableDeliveries(
  db: OpsDatabase,
  now: string,
  limit = 50,
): NotificationDeliveryRow[] {
  return db
    .select()
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.status, 'failed'),
        isNotNull(notificationDeliveries.nextRetryAt),
        lte(notificationDeliveries.nextRetryAt, now),
      ),
    )
    .orderBy(asc(notificationDeliveries.nextRetryAt))
    .limit(Math.max(1, Math.min(limit, 200)))
    .all() as NotificationDeliveryRow[]
}

export function retryDelivery(db: OpsDatabase, id: string): NotificationDeliveryRow | null {
  const row = db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.id, id))
    .get() as NotificationDeliveryRow | undefined
  if (!row) return null
  db.update(notificationDeliveries)
    .set({ status: 'pending', attempts: row.attempts + 1, updatedAt: sqliteNow() })
    .where(eq(notificationDeliveries.id, id))
    .run()
  return db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.id, id))
    .get() as NotificationDeliveryRow
}
