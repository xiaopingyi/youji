import { randomUUID } from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { dataSources, queryExecutions } from '../schema.generated'
import { sqliteNow } from './runs'

export type DataSourceRow = typeof dataSources.$inferSelect
export type QueryExecutionRow = typeof queryExecutions.$inferSelect

export interface DataSourceInput {
  name: string
  kind?: string | null
  endpoint?: string | null
  port?: number | null
  database?: string | null
  username?: string | null
  passwordCiphertext?: string | null
  options?: Record<string, unknown> | null
  workspaceId: string
  serverId?: string | null
  enabled?: boolean | null
  readOnly?: boolean | null
}

export function listDataSources(
  db: OpsDatabase,
  filters: { workspaceId?: string } = {},
): DataSourceRow[] {
  const base = db.select().from(dataSources)
  const query = filters.workspaceId
    ? base.where(eq(dataSources.workspaceId, filters.workspaceId))
    : base
  return query.orderBy(desc(dataSources.createdAt)).all() as DataSourceRow[]
}

export function getDataSource(db: OpsDatabase, id: string): DataSourceRow | null {
  return (
    (db.select().from(dataSources).where(eq(dataSources.id, id)).get() as
      DataSourceRow | undefined) ?? null
  )
}

export function createDataSource(db: OpsDatabase, input: DataSourceInput): DataSourceRow {
  const id = randomUUID()
  db.insert(dataSources)
    .values({
      id,
      name: input.name,
      kind: input.kind ?? 'postgres',
      endpoint: input.endpoint ?? '',
      port: input.port ?? null,
      database: input.database ?? null,
      username: input.username ?? null,
      passwordCiphertext: input.passwordCiphertext ?? null,
      options: input.options ?? {},
      workspaceId: input.workspaceId,
      serverId: input.serverId ?? null,
      enabled: input.enabled ?? true,
      readOnly: input.readOnly ?? true,
      updatedAt: sqliteNow(),
    })
    .run()
  return getDataSource(db, id) as DataSourceRow
}

export function updateDataSource(
  db: OpsDatabase,
  id: string,
  patch: Partial<DataSourceInput> & { lastStatus?: string | null; lastError?: string | null },
): DataSourceRow | null {
  const existing = getDataSource(db, id)
  if (!existing) return null
  const values: Partial<DataSourceRow> = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.kind !== undefined ? { kind: patch.kind ?? 'postgres' } : {}),
    ...(patch.endpoint !== undefined ? { endpoint: patch.endpoint ?? '' } : {}),
    ...(patch.port !== undefined ? { port: patch.port } : {}),
    ...(patch.database !== undefined ? { database: patch.database } : {}),
    ...(patch.username !== undefined ? { username: patch.username } : {}),
    ...(patch.passwordCiphertext !== undefined
      ? { passwordCiphertext: patch.passwordCiphertext }
      : {}),
    ...(patch.options !== undefined ? { options: patch.options ?? {} } : {}),
    ...(patch.serverId !== undefined ? { serverId: patch.serverId } : {}),
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    ...(patch.readOnly !== undefined ? { readOnly: Boolean(patch.readOnly) } : {}),
    ...(patch.lastStatus !== undefined ? { lastStatus: patch.lastStatus } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    updatedAt: sqliteNow(),
  }
  db.update(dataSources).set(values).where(eq(dataSources.id, id)).run()
  return getDataSource(db, id)
}

export function deleteDataSource(db: OpsDatabase, id: string): boolean {
  return db.delete(dataSources).where(eq(dataSources.id, id)).run().changes > 0
}

export interface QueryExecutionInput {
  dataSourceId: string
  workspaceId: string
  kind?: string | null
  statement: string
  paramsDigest?: string | null
  status: string
  rowCount?: number | null
  elapsedMs?: number | null
  truncated?: boolean | null
  error?: string | null
  actorId?: string | null
}

export function recordQueryExecution(
  db: OpsDatabase,
  input: QueryExecutionInput,
): QueryExecutionRow {
  const id = randomUUID()
  db.insert(queryExecutions)
    .values({
      id,
      dataSourceId: input.dataSourceId,
      workspaceId: input.workspaceId,
      kind: input.kind ?? 'query',
      statement: input.statement,
      paramsDigest: input.paramsDigest ?? null,
      status: input.status,
      rowCount: input.rowCount ?? 0,
      elapsedMs: input.elapsedMs ?? 0,
      truncated: Boolean(input.truncated),
      error: input.error ?? null,
      actorId: input.actorId ?? 'user',
    })
    .run()
  return db
    .select()
    .from(queryExecutions)
    .where(eq(queryExecutions.id, id))
    .get() as QueryExecutionRow
}

export function listQueryExecutions(
  db: OpsDatabase,
  dataSourceId: string,
  filters: { limit?: number } = {},
): QueryExecutionRow[] {
  return db
    .select()
    .from(queryExecutions)
    .where(eq(queryExecutions.dataSourceId, dataSourceId))
    .orderBy(desc(queryExecutions.createdAt))
    .limit(Math.max(1, Math.min(filters.limit ?? 50, 200)))
    .all() as QueryExecutionRow[]
}

export function latestQueryExecution(
  db: OpsDatabase,
  dataSourceId: string,
): QueryExecutionRow | null {
  return (
    (db
      .select()
      .from(queryExecutions)
      .where(and(eq(queryExecutions.dataSourceId, dataSourceId)))
      .orderBy(desc(queryExecutions.createdAt))
      .get() as QueryExecutionRow | undefined) ?? null
  )
}
