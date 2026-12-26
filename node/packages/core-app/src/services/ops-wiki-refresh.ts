import {
  createPage,
  listPages,
  projectResources,
  updatePage,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { and, eq } from 'drizzle-orm'

import type { CheckContext } from './ops-checks-scan'
import { writeObservationBatch } from './ops-observation-write'
import { projectProjectOverview, projectServerWikiPages } from './ops-wiki-projection'

/**
 * 采集事务落批次/观测，Wiki 只做确定性投影。
 * 事实入 ops_facts，页面按八类渲染，不调用模型。
 */

const COLLECTOR_ID = 'node-check-scan'
const COLLECTOR_VERSION = '1'

const FACT_CATEGORIES: Array<{
  category: string
  values: (ctx: CheckContext) => Record<string, unknown>
  /** 该分类下每个事实依赖的采集段落；段落缺失时标记 missing 而不是空值。 */
  section?: string
}> = [
  {
    category: 'identity',
    section: '__OPS_CHECK_ID__',
    values: (ctx) => ({
      'os.name': ctx.os,
      kernel: ctx.kernel,
      uptime: ctx.uptime_seconds,
      sshd: ctx.ssh,
    }),
  },
  {
    category: 'runtime',
    values: (ctx) => ({
      memory: ctx.memory,
      swap: ctx.swap,
      load: ctx.load,
      cpu_count: ctx.cpu_count,
    }),
  },
  {
    category: 'storage',
    values: (ctx) => ({
      disks: ctx.disks,
      inodes: ctx.inodes,
      readonly_mounts: ctx.readonly_mounts,
    }),
  },
  {
    category: 'services',
    values: (ctx) => ({
      services: ctx.services,
      failed: ctx.failed_services,
    }),
  },
  {
    category: 'network',
    values: (ctx) => ({
      ports: ctx.ports,
      firewall: ctx.firewall,
      sysctl: ctx.sysctl,
    }),
  },
  {
    category: 'security',
    values: (ctx) => ({
      selinux: ctx.selinux,
      sudoers_nopasswd: ctx.sudoers_nopasswd,
      authorized_keys: ctx.authorized_keys,
      world_writable: ctx.world_writable,
      suid: ctx.suid,
    }),
  },
]

/** 各事实依赖的采集段落；缺失即视为未采集。 */
const FACT_SECTIONS: Record<string, string> = {
  memory: '__OPS_CHECK_MEM__',
  swap: '__OPS_CHECK_MEM__',
  load: '__OPS_CHECK_LOAD__',
  cpu_count: '__OPS_CHECK_LOAD__',
  disks: '__OPS_CHECK_DISK__',
  inodes: '__OPS_CHECK_INODE__',
  readonly_mounts: '__OPS_CHECK_RO__',
  services: '__OPS_CHECK_SERVICES__',
  failed: '__OPS_CHECK_FAILED__',
  sshd: '__OPS_CHECK_SSH__',
  ports: '__OPS_CHECK_PORTS__',
  firewall: '__OPS_CHECK_FIREWALL__',
  sysctl: '__OPS_CHECK_SYSCTL__',
  selinux: '__OPS_CHECK_SELINUX__',
  sudoers_nopasswd: '__OPS_CHECK_SUDOERS__',
  authorized_keys: '__OPS_CHECK_AUTHKEYS__',
  world_writable: '__OPS_CHECK_WORLD_WRITABLE__',
  suid: '__OPS_CHECK_SUID__',
}

const LEGACY_CATEGORIES = ['os', 'disks', 'sshd', 'health', 'storage', 'deploy']

function sqliteNowAt(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

/** 把一次巡检上下文写成批次、不可变观测与当前事实指针。 */
export function recordFactsFromContext(
  db: OpsDatabase,
  input: {
    workspaceId: string
    serverId: string
    jobId: string
    context: CheckContext
    observedAt: Date
  },
): number {
  const observedAt = sqliteNowAt(input.observedAt)
  const missing = new Set(input.context.missing_sections ?? [])
  const factStatus = (factKey: string): 'missing' | undefined => {
    if (factKey === 'sudoers_nopasswd' && input.context.sudoers_status !== 'ok') {
      return 'missing'
    }
    const section = FACT_SECTIONS[factKey]
    return section && missing.has(section) ? 'missing' : undefined
  }
  const facts = FACT_CATEGORIES.flatMap((entry) =>
    Object.entries(entry.values(input.context)).map(([factKey, value]) => {
      const status = factStatus(factKey)
      return {
        category: entry.category,
        factKey,
        value,
        ...(status ? { status } : {}),
      }
    }),
  )
  return writeObservationBatch(db, {
    workspaceId: input.workspaceId,
    resourceId: input.serverId,
    jobId: input.jobId,
    mode: 'check_scan',
    collectorId: COLLECTOR_ID,
    collectorVersion: COLLECTOR_VERSION,
    observedAt,
    facts,
    replaceCategories: [...FACT_CATEGORIES.map((entry) => entry.category), ...LEGACY_CATEGORIES],
  }).count
}

function findPage(
  db: OpsDatabase,
  workspaceId: string,
  scopeType: string,
  scopeId: string,
  category: string,
) {
  return (
    listPages(db, { workspaceId }).find(
      (page) =>
        page.scopeType === scopeType && page.scopeId === scopeId && page.category === category,
    ) ?? null
  )
}

function upsertProjectedPage(
  db: OpsDatabase,
  input: {
    workspaceId: string
    scopeType: 'server' | 'project'
    scopeId: string
    category: string
    title: string
    contentMd: string
    contentJson: Record<string, unknown>
    sourceJson: Record<string, unknown>
    freshnessAt: string | null
  },
): { id: string; title: string } {
  let existing = findPage(db, input.workspaceId, input.scopeType, input.scopeId, input.category)
  if (!existing && input.scopeType === 'server' && input.category === 'identity') {
    existing = findPage(db, input.workspaceId, 'server', input.scopeId, 'handbook')
  }
  if (!existing && input.scopeType === 'project' && input.category === 'overview') {
    existing = findPage(db, input.workspaceId, 'project', input.scopeId, 'handbook')
  }
  if (existing) {
    const updated = updatePage(db, existing.id, {
      title: input.title,
      category: input.category,
      content: input.contentMd,
      contentJson: input.contentJson,
      sourceJson: input.sourceJson,
      freshnessAt: input.freshnessAt,
    })
    return { id: updated?.id ?? existing.id, title: updated?.title ?? existing.title }
  }
  const created = createPage(db, {
    workspaceId: input.workspaceId,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    category: input.category,
    title: input.title,
    content: input.contentMd,
    contentJson: input.contentJson,
    sourceJson: input.sourceJson,
    freshnessAt: input.freshnessAt,
  })
  return { id: created.id, title: created.title }
}

/** 按八类重渲染服务器页面；返回值中的 id/title 为主页面（身份与访问）。 */
export function refreshServerWikiPages(
  db: OpsDatabase,
  workspaceId: string,
  serverId: string,
): Array<{ id: string; title: string }> {
  return projectServerWikiPages(db, workspaceId, serverId).map((page) =>
    upsertProjectedPage(db, {
      workspaceId,
      scopeType: 'server',
      scopeId: serverId,
      category: page.category,
      title: page.title,
      contentMd: page.contentMd,
      contentJson: page.contentJson,
      sourceJson: page.sourceJson,
      freshnessAt: page.freshnessAt,
    }),
  )
}

export function refreshServerWikiPage(
  db: OpsDatabase,
  workspaceId: string,
  serverId: string,
): { id: string; title: string } {
  const pages = refreshServerWikiPages(db, workspaceId, serverId)
  const primary = pages[0]
  if (!primary) throw new Error('Wiki 投影未生成页面')
  return primary
}

/** 项目概览：聚合各服务器事实与活动告警数，类别固定为 overview。 */
export function refreshProjectWikiPage(
  db: OpsDatabase,
  workspaceId: string,
  workspaceName: string,
): { id: string; title: string } {
  const page = projectProjectOverview(db, workspaceId, workspaceName)
  return upsertProjectedPage(db, {
    workspaceId,
    scopeType: 'project',
    scopeId: workspaceId,
    category: page.category,
    title: page.title,
    contentMd: page.contentMd,
    contentJson: page.contentJson,
    sourceJson: page.sourceJson,
    freshnessAt: page.freshnessAt,
  })
}

/** 从现有事实刷新整个项目（wiki_refresh 无 server_id 的语义）。 */
export function refreshProjectWikiFromFacts(
  db: OpsDatabase,
  workspaceId: string,
  workspaceName: string,
): { servers: Array<{ id: string; title: string }>; project: { id: string; title: string } } {
  const resources = db
    .select()
    .from(projectResources)
    .where(
      and(
        eq(projectResources.workspaceId, workspaceId),
        eq(projectResources.resourceType, 'server'),
        eq(projectResources.enabled, true),
      ),
    )
    .all()
  const servers = resources.map((resource) =>
    refreshServerWikiPage(db, workspaceId, resource.resourceId),
  )
  return {
    servers,
    project: refreshProjectWikiPage(db, workspaceId, workspaceName),
  }
}

/** RPC/CLI 入口见 `ops-wiki-refresh-job.ts` 的 refreshWikiForWorkspace。 */
