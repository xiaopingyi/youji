/**
 * 会话与消息仓储：只做数据库读写，返回 Drizzle 行原样。
 *
 * 对齐 backend/src/ops_agent/repositories/sessions.py 的会话/消息部分：
 * - 列表排序：pinned desc, coalesce(last_run_at, created_at) desc；
 * - 创建：uuid、默认标题、goal_max_rounds 1..100；
 * - 更新：patch 语义，未提供字段保持原值；
 * - 删除：先删 capability_leases（无外键），再删 session（messages 级联）。
 *
 * 返回数据库行原样（Drizzle 的 camelCase 属性）；HTTP 视图的 snake_case 映射由上层负责。
 */
import { randomUUID } from 'node:crypto'
import { and, desc, eq, isNotNull, notInArray, sql } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { capabilityLeases, messages, modelProviders, providerModels, sessions } from '../schema'

export const DEFAULT_SESSION_TITLE = '新的运维会话'
export const DEFAULT_GOAL_MAX_ROUNDS = 10
export const MIN_GOAL_MAX_ROUNDS = 1
export const MAX_GOAL_MAX_ROUNDS = 100

export type SessionRow = typeof sessions.$inferSelect
export type MessageRow = typeof messages.$inferSelect

export interface ListSessionsOptions {
  workspaceId?: string | null
}

export interface CreateSessionInput {
  title?: string | null
  modelProviderId?: string | null
  modelEntryId?: string | null
  workspaceId?: string | null
  projectAlias?: string | null
  projectAliases?: string[] | null
  skillItemIds?: string[] | null
  mcpServerIds?: string[] | null
  permissionMode?: string | null
  planApproval?: boolean | null
  goalMode?: boolean | null
  goalMaxRounds?: number | null
  shareMemory?: boolean | null
}

/** patch 语义：键存在才更新；null 用于清空可空列。 */
export interface UpdateSessionPatch {
  title?: string | null
  modelProviderId?: string | null
  modelEntryId?: string | null
  workspaceId?: string | null
  projectAlias?: string | null
  projectAliases?: string[] | null
  skillItemIds?: string[] | null
  mcpServerIds?: string[] | null
  permissionMode?: string | null
  planApproval?: boolean | null
  goalMode?: boolean | null
  goalMaxRounds?: number | null
  shareMemory?: boolean | null
  pinned?: boolean | null
  unread?: boolean | null
  lastRunStatus?: string | null
  lastRunAt?: string | null
}

/**
 * 与 Python `max(1, min(int(value or 10), 100))` 对齐：
 * null/0/非数字回落到默认 10，其余夹在 1..100。
 */
export function clampGoalMaxRounds(value: number | null | undefined): number {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric === 0) {
    return DEFAULT_GOAL_MAX_ROUNDS
  }
  return Math.min(MAX_GOAL_MAX_ROUNDS, Math.max(MIN_GOAL_MAX_ROUNDS, Math.trunc(numeric)))
}

export function listSessions(db: OpsDatabase, options: ListSessionsOptions = {}): SessionRow[] {
  const activity = sql`coalesce(${sessions.lastRunAt}, ${sessions.createdAt})`
  const workspaceId = options.workspaceId
  return db
    .select()
    .from(sessions)
    .where(workspaceId != null ? eq(sessions.workspaceId, workspaceId) : undefined)
    .orderBy(desc(sessions.pinned), desc(activity), desc(sessions.createdAt))
    .all()
}

export function createSession(db: OpsDatabase, input: CreateSessionInput = {}): SessionRow {
  const id = randomUUID()
  db.insert(sessions)
    .values({
      id,
      title: input.title || DEFAULT_SESSION_TITLE,
      modelProviderId: input.modelProviderId ?? null,
      modelEntryId: input.modelEntryId ?? null,
      workspaceId: input.workspaceId ?? null,
      projectAlias: input.projectAlias ?? null,
      projectAliases: input.projectAliases ?? [],
      skillItemIds: input.skillItemIds ?? [],
      mcpServerIds: input.mcpServerIds ?? null,
      permissionMode: input.permissionMode || 'auto',
      planApproval: Boolean(input.planApproval),
      goalMode: Boolean(input.goalMode),
      goalMaxRounds: clampGoalMaxRounds(input.goalMaxRounds),
      shareMemory: input.shareMemory ?? true,
      pinned: false,
      unread: false,
      lastRunStatus: null,
      lastRunAt: null,
    })
    .run()

  const row = getSession(db, id)
  if (row === null) {
    throw new Error('session insert did not produce a row')
  }
  return row
}

export function getSession(db: OpsDatabase, sessionId: string): SessionRow | null {
  const row = db.select().from(sessions).where(eq(sessions.id, sessionId)).get()
  return row ?? null
}

export function updateSession(
  db: OpsDatabase,
  sessionId: string,
  patch: UpdateSessionPatch,
): SessionRow | null {
  const existing = getSession(db, sessionId)
  if (existing === null) {
    return null
  }

  const updates: Partial<typeof sessions.$inferInsert> = {}
  if (patch.title !== undefined) updates.title = patch.title
  if (patch.modelProviderId !== undefined) updates.modelProviderId = patch.modelProviderId ?? null
  if (patch.modelEntryId !== undefined) updates.modelEntryId = patch.modelEntryId ?? null
  if (patch.workspaceId !== undefined) updates.workspaceId = patch.workspaceId ?? null
  if (patch.projectAlias !== undefined) updates.projectAlias = patch.projectAlias ?? null
  if (patch.projectAliases !== undefined) updates.projectAliases = patch.projectAliases ?? []
  if (patch.skillItemIds !== undefined) updates.skillItemIds = patch.skillItemIds ?? []
  if (patch.mcpServerIds !== undefined) updates.mcpServerIds = patch.mcpServerIds ?? null
  if (patch.permissionMode !== undefined) updates.permissionMode = patch.permissionMode ?? 'auto'
  if (patch.planApproval !== undefined) updates.planApproval = Boolean(patch.planApproval)
  if (patch.goalMode !== undefined) updates.goalMode = Boolean(patch.goalMode)
  if (patch.goalMaxRounds !== undefined) {
    updates.goalMaxRounds = clampGoalMaxRounds(patch.goalMaxRounds)
  }
  if (patch.shareMemory !== undefined) updates.shareMemory = Boolean(patch.shareMemory)
  if (patch.pinned !== undefined) updates.pinned = Boolean(patch.pinned)
  if (patch.unread !== undefined) updates.unread = Boolean(patch.unread)
  if (patch.lastRunStatus !== undefined) updates.lastRunStatus = patch.lastRunStatus ?? null
  if (patch.lastRunAt !== undefined) updates.lastRunAt = patch.lastRunAt ?? null

  if (Object.keys(updates).length > 0) {
    db.update(sessions).set(updates).where(eq(sessions.id, sessionId)).run()
  }

  return getSession(db, sessionId)
}

export function markSessionRead(db: OpsDatabase, sessionId: string): SessionRow | null {
  const existing = getSession(db, sessionId)
  if (existing === null) {
    return null
  }
  if (existing.unread) {
    db.update(sessions).set({ unread: false }).where(eq(sessions.id, sessionId)).run()
  }
  return getSession(db, sessionId)
}

/** 返回是否真的删到了 session；不存在时返回 false（404 由上层处理）。 */
export function deleteSession(db: OpsDatabase, sessionId: string): boolean {
  return db.transaction((tx) => {
    const existing = tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    if (existing === undefined) {
      return false
    }
    // capability_leases 没有指向 sessions 的外键，必须先手动清理。
    tx.delete(capabilityLeases).where(eq(capabilityLeases.sessionId, sessionId)).run()
    tx.delete(sessions).where(eq(sessions.id, sessionId)).run()
    return true
  })
}

export function listMessages(db: OpsDatabase, sessionId: string): MessageRow[] {
  return db
    .select()
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(messages.id)
    .all()
}


/** 删除模型条目后清空会话对它的引用，避免界面显示“失效模型”。 */
export function clearSessionModelEntry(db: OpsDatabase, entryId: string): void {
  db.update(sessions)
    .set({ modelEntryId: null, modelProviderId: null })
    .where(eq(sessions.modelEntryId, entryId))
    .run()
}

/** 删除模型服务后清空会话对它的引用。 */
export function clearSessionModelProvider(db: OpsDatabase, providerId: string): void {
  db.update(sessions)
    .set({ modelProviderId: null })
    .where(eq(sessions.modelProviderId, providerId))
    .run()
}

/** 启动时清理历史遗留的悬空模型引用。 */
export function clearDanglingModelReferences(db: OpsDatabase): void {
  const entries = db.select({ id: providerModels.id }).from(providerModels)
  db.update(sessions)
    .set({ modelEntryId: null, modelProviderId: null })
    .where(and(isNotNull(sessions.modelEntryId), notInArray(sessions.modelEntryId, entries)))
    .run()
  const providers = db.select({ id: modelProviders.id }).from(modelProviders)
  db.update(sessions)
    .set({ modelProviderId: null })
    .where(and(isNotNull(sessions.modelProviderId), notInArray(sessions.modelProviderId, providers)))
    .run()
}
