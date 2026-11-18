import { randomUUID } from 'node:crypto'
import {
  getWorkspace,
  opsJobs,
  projectResources,
  sqliteNow,
  type OpsDatabase,
  type WorkspaceRow,
} from '@ops-agent/core-db'
import { and, asc, eq } from 'drizzle-orm'

import { refreshProjectWikiFromFacts, refreshServerWikiPage } from './ops-wiki-refresh'

/**
 * `wiki_refresh` 工具语义（对齐 Python `ops/jobs.py` 的 enqueue + 执行分支）。
 *
 * 同步路径：解析项目服务器 → 逐台按八类重渲染服务器页面 →
 * 汇总项目概览 → 落一条已成功的 ops_job。失败时不留下 succeeded 记录。
 */

export interface RefreshWikiResult {
  job_id: string
  servers: string[]
  pages: Array<{ id: string; title: string }>
}

const DEFAULT_CREATED_BY = 'agent'

/** 只接受启用且未归档的项目。 */
function requireActiveWorkspace(db: OpsDatabase, workspaceId: string): WorkspaceRow {
  const workspace = getWorkspace(db, workspaceId)
  if (!workspace) throw new Error('项目不存在')
  if (!workspace.enabled) throw new Error('项目未启用')
  if (workspace.archivedAt) throw new Error('项目已归档')
  return workspace
}

/** 项目内启用的服务器资源，按登记顺序稳定返回。 */
function listProjectServerIds(db: OpsDatabase, workspaceId: string): string[] {
  return db
    .select({ resourceId: projectResources.resourceId })
    .from(projectResources)
    .where(
      and(
        eq(projectResources.workspaceId, workspaceId),
        eq(projectResources.resourceType, 'server'),
        eq(projectResources.enabled, true),
      ),
    )
    .orderBy(asc(projectResources.createdAt), asc(projectResources.id))
    .all()
    .map((row) => row.resourceId)
}

/** 去空、去重并保持调用方顺序。 */
function normalizeRequestedServerIds(serverIds: string[] | null | undefined): string[] {
  const ids: string[] = []
  for (const raw of serverIds ?? []) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!value || ids.includes(value)) continue
    ids.push(value)
  }
  return ids
}

function resolveTargetServers(
  db: OpsDatabase,
  workspaceId: string,
  serverIds: string[] | null | undefined,
): string[] {
  const scope = listProjectServerIds(db, workspaceId)
  if (scope.length === 0) throw new Error('项目尚未绑定服务器')
  const requested = normalizeRequestedServerIds(serverIds)
  if (requested.length === 0) return scope
  const invalid = requested.filter((serverId) => !scope.includes(serverId))
  if (invalid.length > 0) throw new Error(`服务器不在项目范围：${invalid.join(', ')}`)
  return requested
}

/**
 * 按事实刷新项目 Wiki，并记录一条已完成的 `wiki_refresh` 任务。
 * 传入 `serverIds` 时只为这些服务器重渲染手册页，项目页始终按全项目事实汇总。
 */
export function refreshWikiForWorkspace(
  db: OpsDatabase,
  input: { workspaceId: string; serverIds?: string[] | null; createdBy?: string | null },
): RefreshWikiResult {
  const workspace = requireActiveWorkspace(db, input.workspaceId)
  const servers = resolveTargetServers(db, input.workspaceId, input.serverIds)

  const pages: Array<{ id: string; title: string }> = servers.map((serverId) =>
    refreshServerWikiPage(db, input.workspaceId, serverId),
  )
  const project = refreshProjectWikiFromFacts(
    db,
    input.workspaceId,
    workspace.name || '项目',
  ).project
  pages.push(project)

  const createdBy = input.createdBy?.trim() || DEFAULT_CREATED_BY
  const jobId = randomUUID()
  const now = sqliteNow()
  db.insert(opsJobs)
    .values({
      id: jobId,
      workspaceId: input.workspaceId,
      jobType: 'wiki_refresh',
      scopeType: 'project',
      scopeId: input.workspaceId,
      status: 'succeeded',
      progress: { done: servers.length, total: servers.length },
      payload: { servers },
      result: { servers, pages },
      createdBy,
      attempts: 1,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
    })
    .run()

  return { job_id: jobId, servers, pages }
}
