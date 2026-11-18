import { randomUUID } from 'node:crypto'
import { asc, eq, isNull, sql } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { sessions, workspaces } from '../schema'
import { sqliteNow } from './runs'

export type WorkspaceRow = typeof workspaces.$inferSelect

export const MAX_WORKSPACE_FOLDERS = 8

export class WorkspaceValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceValidationError'
  }
}

export interface CreateWorkspaceInput {
  name: string
  description?: string | null
  folders?: string[]
  instructions?: string | null
  icon?: string | null
  color?: string | null
  enabled?: boolean
  indexEnabled?: boolean
}

export interface UpdateWorkspacePatch {
  name?: string
  description?: string | null
  folders?: string[]
  instructions?: string | null
  icon?: string | null
  color?: string | null
  enabled?: boolean
  indexEnabled?: boolean
}

export interface ListWorkspacesOptions {
  includeArchived?: boolean
}

function isAbsoluteFolderPath(value: string): boolean {
  return /^\//.test(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value)
}

/** 字符串级文件夹校验：去空白、去空项、去重，只判断绝对路径形态，不访问文件系统。 */
export function normalizeWorkspaceFolders(values: string[] | null | undefined): string[] {
  const folders: string[] = []
  for (const raw of values ?? []) {
    if (typeof raw !== 'string') {
      throw new WorkspaceValidationError('文件夹路径必须是字符串')
    }
    const value = raw.trim()
    if (!value) continue
    if (!isAbsoluteFolderPath(value)) {
      throw new WorkspaceValidationError(`工作区文件夹必须是绝对路径：${value}`)
    }
    if (!folders.includes(value)) folders.push(value)
  }
  if (folders.length > MAX_WORKSPACE_FOLDERS) {
    throw new WorkspaceValidationError(`一个工作区最多关联 ${MAX_WORKSPACE_FOLDERS} 个文件夹`)
  }
  return folders
}

export function normalizeWorkspaceName(value: string): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name) throw new WorkspaceValidationError('工作区名称不能为空')
  return name
}

export function listWorkspaces(
  db: OpsDatabase,
  options: ListWorkspacesOptions = {},
): WorkspaceRow[] {
  const base = db.select().from(workspaces)
  const query = options.includeArchived ? base : base.where(isNull(workspaces.archivedAt))
  return query.orderBy(asc(workspaces.sortOrder), asc(workspaces.createdAt)).all() as WorkspaceRow[]
}

export function getWorkspace(db: OpsDatabase, workspaceId: string): WorkspaceRow | null {
  return (
    (db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get() as
      WorkspaceRow | undefined) ?? null
  )
}

export function createWorkspace(db: OpsDatabase, input: CreateWorkspaceInput): WorkspaceRow {
  const name = normalizeWorkspaceName(input.name)
  const folders = normalizeWorkspaceFolders(input.folders ?? [])
  return db.transaction((tx) => {
    const current = tx
      .select({ value: sql<number | null>`max(${workspaces.sortOrder})` })
      .from(workspaces)
      .get()
    const nextOrder = Number(current?.value ?? 0) + 1
    const id = randomUUID()
    tx.insert(workspaces)
      .values({
        id,
        name,
        description: input.description ?? null,
        folders,
        instructions: input.instructions ?? null,
        icon: input.icon ?? null,
        color: input.color ?? null,
        indexEnabled: input.indexEnabled ?? true,
        enabled: input.enabled ?? true,
        sortOrder: nextOrder,
        retrievalRevision: 0,
        archivedAt: null,
      })
      .run()
    return tx.select().from(workspaces).where(eq(workspaces.id, id)).get() as WorkspaceRow
  }) as WorkspaceRow
}

export function updateWorkspace(
  db: OpsDatabase,
  workspaceId: string,
  patch: UpdateWorkspacePatch,
): WorkspaceRow | null {
  const existing = getWorkspace(db, workspaceId)
  if (!existing) return null
  const next: Partial<typeof workspaces.$inferInsert> = {}
  if (patch.name !== undefined) next.name = normalizeWorkspaceName(patch.name)
  if (patch.description !== undefined) next.description = patch.description
  if (patch.folders !== undefined) next.folders = normalizeWorkspaceFolders(patch.folders)
  if (patch.instructions !== undefined) next.instructions = patch.instructions
  if (patch.icon !== undefined) next.icon = patch.icon
  if (patch.color !== undefined) next.color = patch.color
  if (patch.enabled !== undefined) next.enabled = patch.enabled
  if (patch.indexEnabled !== undefined) next.indexEnabled = patch.indexEnabled
  next.updatedAt = sqliteNow()
  if (patch.enabled !== undefined) {
    next.retrievalRevision = existing.retrievalRevision + 1
  }
  db.update(workspaces).set(next).where(eq(workspaces.id, workspaceId)).run()
  return getWorkspace(db, workspaceId)
}

export function archiveWorkspace(db: OpsDatabase, workspaceId: string): WorkspaceRow | null {
  const existing = getWorkspace(db, workspaceId)
  if (!existing) return null
  db.update(workspaces)
    .set({
      enabled: false,
      archivedAt: sqliteNow(),
      updatedAt: sqliteNow(),
      retrievalRevision: existing.retrievalRevision + 1,
    })
    .where(eq(workspaces.id, workspaceId))
    .run()
  return getWorkspace(db, workspaceId)
}

export function restoreWorkspace(db: OpsDatabase, workspaceId: string): WorkspaceRow | null {
  const existing = getWorkspace(db, workspaceId)
  if (!existing) return null
  db.update(workspaces)
    .set({
      enabled: true,
      archivedAt: null,
      updatedAt: sqliteNow(),
      retrievalRevision: existing.retrievalRevision + 1,
    })
    .where(eq(workspaces.id, workspaceId))
    .run()
  return getWorkspace(db, workspaceId)
}

/** 删除工作区，但保留会话：它们回到未归属状态。 */
export function deleteWorkspace(db: OpsDatabase, workspaceId: string): boolean {
  const existing = getWorkspace(db, workspaceId)
  if (!existing) return false
  return db.transaction((tx) => {
    tx.update(sessions)
      .set({ workspaceId: null })
      .where(eq(sessions.workspaceId, workspaceId))
      .run()
    const result = tx.delete(workspaces).where(eq(workspaces.id, workspaceId)).run()
    return result.changes > 0
  }) as boolean
}
