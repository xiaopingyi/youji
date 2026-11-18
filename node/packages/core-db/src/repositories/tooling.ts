import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { customTools, mcpServers } from '../schema.generated'
import { sqliteNow } from './runs'

export type CustomToolRow = typeof customTools.$inferSelect
export type McpServerRow = typeof mcpServers.$inferSelect

export interface CustomToolInput {
  name: string
  description?: string | null
  method?: string | null
  url?: string | null
  inputSchema?: Record<string, unknown> | null
  allowedHosts?: string[] | null
  domain?: string | null
  tags?: string[] | null
  readOnly?: boolean | null
  approvalMode?: string | null
  timeoutSeconds?: number | null
  enabled?: boolean | null
  version?: string | null
}

export function listCustomTools(db: OpsDatabase): CustomToolRow[] {
  return db.select().from(customTools).orderBy(asc(customTools.name)).all() as CustomToolRow[]
}

export function getCustomTool(db: OpsDatabase, id: string): CustomToolRow | null {
  return (
    (db.select().from(customTools).where(eq(customTools.id, id)).get() as
      CustomToolRow | undefined) ?? null
  )
}

export function createCustomTool(db: OpsDatabase, input: CustomToolInput): CustomToolRow {
  const id = randomUUID()
  db.insert(customTools)
    .values({
      id,
      name: input.name,
      description: input.description ?? '',
      method: (input.method ?? 'GET').toUpperCase(),
      url: input.url ?? '',
      inputSchema: input.inputSchema ?? { type: 'object', properties: {} },
      allowedHosts: input.allowedHosts ?? [],
      domain: input.domain ?? null,
      tags: input.tags ?? [],
      readOnly: input.readOnly ?? true,
      approvalMode: input.approvalMode ?? 'auto',
      timeoutSeconds: input.timeoutSeconds ?? 15,
      enabled: input.enabled ?? true,
      version: input.version ?? '1.0',
      updatedAt: sqliteNow(),
    })
    .run()
  return getCustomTool(db, id) as CustomToolRow
}

export function updateCustomTool(
  db: OpsDatabase,
  id: string,
  patch: Partial<CustomToolInput>,
): CustomToolRow | null {
  const existing = getCustomTool(db, id)
  if (!existing) return null
  db.update(customTools)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description ?? '' } : {}),
      ...(patch.method !== undefined ? { method: (patch.method ?? 'GET').toUpperCase() } : {}),
      ...(patch.url !== undefined ? { url: patch.url ?? '' } : {}),
      ...(patch.inputSchema !== undefined ? { inputSchema: patch.inputSchema ?? {} } : {}),
      ...(patch.allowedHosts !== undefined ? { allowedHosts: patch.allowedHosts ?? [] } : {}),
      ...(patch.domain !== undefined ? { domain: patch.domain } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags ?? [] } : {}),
      ...(patch.readOnly !== undefined ? { readOnly: Boolean(patch.readOnly) } : {}),
      ...(patch.approvalMode !== undefined ? { approvalMode: patch.approvalMode ?? 'auto' } : {}),
      ...(patch.timeoutSeconds !== undefined
        ? { timeoutSeconds: Number(patch.timeoutSeconds) }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      updatedAt: sqliteNow(),
    })
    .where(eq(customTools.id, id))
    .run()
  return getCustomTool(db, id)
}

export function deleteCustomTool(db: OpsDatabase, id: string): boolean {
  return db.delete(customTools).where(eq(customTools.id, id)).run().changes > 0
}

export interface McpServerInput {
  name: string
  description?: string | null
  command?: string | null
  args?: string[] | null
  enabled?: boolean | null
  approvalMode?: string | null
  allowedTools?: string[] | null
  trustReadonlyAnnotations?: boolean | null
  timeoutSeconds?: number | null
  presetId?: string | null
  workspaceId?: string | null
}

export function listMcpServers(db: OpsDatabase): McpServerRow[] {
  return db.select().from(mcpServers).orderBy(asc(mcpServers.name)).all() as McpServerRow[]
}

export function getMcpServer(db: OpsDatabase, id: string): McpServerRow | null {
  return (
    (db.select().from(mcpServers).where(eq(mcpServers.id, id)).get() as McpServerRow | undefined) ??
    null
  )
}

export function createMcpServer(db: OpsDatabase, input: McpServerInput): McpServerRow {
  const id = randomUUID()
  db.insert(mcpServers)
    .values({
      id,
      name: input.name,
      description: input.description ?? null,
      command: input.command ?? '',
      args: input.args ?? [],
      enabled: input.enabled ?? true,
      approvalMode: input.approvalMode ?? 'auto',
      allowedTools: input.allowedTools ?? [],
      trustReadonlyAnnotations: input.trustReadonlyAnnotations ?? false,
      timeoutSeconds: input.timeoutSeconds ?? 20,
      presetId: input.presetId ?? null,
      workspaceId: input.workspaceId ?? null,
      updatedAt: sqliteNow(),
    })
    .run()
  return getMcpServer(db, id) as McpServerRow
}

export function updateMcpServer(
  db: OpsDatabase,
  id: string,
  patch: Partial<McpServerInput>,
): McpServerRow | null {
  const existing = getMcpServer(db, id)
  if (!existing) return null
  db.update(mcpServers)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.command !== undefined ? { command: patch.command ?? '' } : {}),
      ...(patch.args !== undefined ? { args: patch.args ?? [] } : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(patch.approvalMode !== undefined ? { approvalMode: patch.approvalMode ?? 'auto' } : {}),
      ...(patch.allowedTools !== undefined ? { allowedTools: patch.allowedTools ?? [] } : {}),
      ...(patch.trustReadonlyAnnotations !== undefined
        ? { trustReadonlyAnnotations: Boolean(patch.trustReadonlyAnnotations) }
        : {}),
      ...(patch.timeoutSeconds !== undefined
        ? { timeoutSeconds: Number(patch.timeoutSeconds) }
        : {}),
      updatedAt: sqliteNow(),
    })
    .where(eq(mcpServers.id, id))
    .run()
  return getMcpServer(db, id)
}

export function deleteMcpServer(db: OpsDatabase, id: string): boolean {
  return db.delete(mcpServers).where(eq(mcpServers.id, id)).run().changes > 0
}
