import { execFileSync } from 'node:child_process'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import {
  getWorkspace,
  listDataSources,
  listPages,
  listQueryExecutions,
  type OpsDatabase,
  type QueryExecutionRow,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import { getMemoryRuntime } from './memory-core'
import { listProjectMemories } from './project-memory'
import { createOpsProjectsService } from './ops-projects'
import { exportReport } from './ops-reports'
import { sampleProject, type MonitoringNotifier } from './ops-monitoring-sample'
import { enqueueCheckScan, startCheckScanInBackground } from './ops-checks-scan'
import type { RemoteToolExecutor } from './remote-executor'

/** RPC 批量 G：本机目录浏览、项目上下文检索、运维项目聚合与导出（对齐 backend workspaces/memory/ops 路由）。 */
const SLOW_MS = 2000,
  MAX_ENTRIES = 500
const num = (v: unknown, d: number, lo: number, hi: number): number => {
  const n = Number(v)
  return v === undefined || v === null || !Number.isFinite(n)
    ? d
    : Math.max(lo, Math.min(Math.trunc(n), hi))
}
const ts = (v: string | null | undefined): number =>
  typeof v !== 'string' || !v
    ? Number.NaN
    : Date.parse(v.includes('T') ? v : `${v.replace(' ', 'T')}Z`)
const ws = (db: OpsDatabase, v: unknown): string => {
  const id = typeof v === 'string' ? v.trim() : ''
  if (!id || !getWorkspace(db, id))
    throw new RpcError(
      id ? 'not_found' : 'invalid_argument',
      id ? '工作区不存在' : 'workspace_id 不能为空',
    )
  return id
}
/** 允许浏览的根：主目录 + OPS_AGENT_BROWSE_ROOTS，逐个 realpath 归一。 */
const roots = (): string[] =>
  [
    homedir(),
    ...(process.env.OPS_AGENT_BROWSE_ROOTS ?? '').split(process.platform === 'win32' ? ';' : ':'),
  ]
    .map((s) => s.trim())
    .filter(Boolean)
    .flatMap((root) => {
      try {
        return [realpathSync(resolve(root))]
      } catch {
        return []
      }
    })
    .filter((real, i, all) => all.indexOf(real) === i)
const jailed = (t: string, list: string[]): boolean =>
  list.some((r) => t === r || t.startsWith(r.endsWith(sep) ? r : r + sep))
/** 先 realpath 解引用再判定 jail，阻断符号链接逃逸。 */
function enter(input: unknown): { base: string; list: string[] } {
  const list = roots()
  if (!list.length) throw new RpcError('unavailable', '未配置可浏览的根目录')
  const raw = (typeof input === 'string' && input.trim() ? input.trim() : list[0]) ?? homedir()
  const expanded = raw === '~' || raw.startsWith(`~${sep}`) ? join(homedir(), raw.slice(1)) : raw
  let real: string
  try {
    real = realpathSync(resolve(expanded))
  } catch {
    throw new RpcError('invalid_argument', '文件夹不存在或不可访问')
  }
  if (!jailed(real, list)) throw new RpcError('permission_denied', '路径超出允许浏览的根目录')
  if (!statSync(real).isDirectory()) throw new RpcError('invalid_argument', '当前路径不是文件夹')
  return { base: real, list }
}
export function browseWorkspaceDirectory(payload: any) {
  const { base, list } = enter(payload?.path)
  const names = ((): string[] => {
    try {
      return readdirSync(base)
    } catch {
      throw new RpcError('invalid_argument', '无法读取文件夹')
    }
  })()
  const entries: Array<{ name: string; path: string; hidden: boolean }> = []
  for (const name of names) {
    const full = join(base, name)
    try {
      if (jailed(realpathSync(full), list) && statSync(full).isDirectory())
        entries.push({ name, path: full, hidden: name.startsWith('.') })
    } catch {
      /* 断链或不可读跳过 */
    }
  }
  entries.sort(
    (a, b) =>
      Number(a.hidden) - Number(b.hidden) ||
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
  )
  const shortcuts = (
    [
      ['主目录', homedir()],
      ['桌面', join(homedir(), 'Desktop')],
      ['文稿', join(homedir(), 'Documents')],
      ['下载', join(homedir(), 'Downloads')],
    ] as Array<[string, string]>
  ).flatMap(([label, dir]) => {
    try {
      const real = realpathSync(dir)
      return jailed(real, list) ? [{ label, path: real }] : []
    } catch {
      return []
    }
  })
  return {
    path: base,
    parent: base === dirname(base) ? null : dirname(base),
    entries: entries.slice(0, MAX_ENTRIES),
    shortcuts,
    truncated: entries.length > MAX_ENTRIES,
  }
}
function browseNative(_payload: any) {
  if (process.platform !== 'darwin')
    throw new RpcError('unavailable', '系统文件夹选择仅支持 macOS 桌面端')
  const list = roots()
  if (!list.length) throw new RpcError('unavailable', '未配置可浏览的根目录')
  let picked: string
  try {
    picked = execFileSync(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "选择工作区文件夹")'],
      { encoding: 'utf8', timeout: 120_000 },
    )
      .trim()
      .replace(/\/+$/, '')
  } catch {
    throw new RpcError('unavailable', '系统文件夹选择被取消或不可用')
  }
  if (!picked) throw new RpcError('invalid_argument', '未选择文件夹')
  let real: string
  try {
    real = realpathSync(picked)
  } catch {
    throw new RpcError('invalid_argument', '所选文件夹不存在或不可访问')
  }
  if (!jailed(real, list)) throw new RpcError('permission_denied', '所选路径超出允许浏览的根目录')
  return { paths: [real] }
}
function contextSearch(db: OpsDatabase, payload: any) {
  const workspaceId = ws(db, payload?.workspace_id),
    limit = num(payload?.limit, 8, 1, 50)
  const query = typeof payload?.query === 'string' ? payload.query.trim() : ''
  if (!query) throw new RpcError('invalid_argument', '检索关键词不能为空')
  const asked: string[] = Array.isArray(payload?.types)
    ? payload.types.map((item: unknown) => String(item))
    : []
  const kinds = asked.filter((item: string) => ['memory', 'knowledge', 'history'].includes(item))
  const enabled = kinds.length > 0 ? kinds : ['memory', 'knowledge', 'history']
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  const score = (text: string): number => {
    const lower = text.toLowerCase()
    return tokens.reduce((sum: number, t: string) => (lower.includes(t) ? sum + 1 : sum), 0)
  }
  const hits: Array<{ score: number; item: Record<string, unknown> }> = []
  const memory = getMemoryRuntime()
  if (enabled.includes('memory') && memory)
    for (const e of listProjectMemories(memory, workspaceId).items) {
      const hit = score(`${e.entity ?? ''} ${e.predicate ?? ''} ${e.value ?? ''}`)
      if (hit > 0)
        hits.push({
          score: hit,
          item: {
            type: 'memory',
            id: e.id,
            entity: e.entity,
            predicate: e.predicate,
            value: e.value,
            environment_alias: e.environment_alias,
            confidence: e.confidence,
            updated_at: e.updated_at,
          },
        })
    }
  if (enabled.includes('knowledge'))
    for (const p of listPages(db, { workspaceId, includeArchived: false })) {
      const hit = score(`${p.title} ${p.category}`)
      if (hit > 0)
        hits.push({
          score: hit,
          item: {
            type: 'knowledge',
            id: p.id,
            title: p.title,
            category: p.category,
            updated_at: p.updatedAt,
          },
        })
    }
  const items = hits
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((hit) => hit.item)
  const text = items
    .map((i) =>
      String(i.title ?? `${String(i.entity)} ${String(i.predicate)}: ${String(i.value ?? '')}`),
    )
    .join('\n')
  return {
    workspace_id: workspaceId,
    text,
    items,
    degraded: true,
    degraded_reason: '语义向量检索未迁移到 Node 运行时，当前按关键词匹配',
    candidate_truncated: hits.length > limit,
    versions: {},
  }
}
function summarize(rows: QueryExecutionRow[]) {
  const elapsed = rows.map((r) => Number(r.elapsedMs) || 0).sort((a, b) => a - b),
    ok = rows.filter((r) => r.status === 'succeeded').length
  const pct = (q: number): number | null =>
    elapsed.length === 0
      ? null
      : (elapsed[Math.min(elapsed.length - 1, Math.max(0, Math.ceil(q * elapsed.length) - 1))] ??
        null)
  return {
    total: rows.length,
    succeeded: ok,
    failed: rows.length - ok,
    success_rate: rows.length === 0 ? null : Math.round((ok / rows.length) * 10000) / 10000,
    avg_elapsed_ms:
      rows.length === 0 ? null : Math.round(elapsed.reduce((a, b) => a + b, 0) / rows.length),
    p50_elapsed_ms: pct(0.5),
    p95_elapsed_ms: pct(0.95),
    max_elapsed_ms: elapsed.length === 0 ? null : elapsed[elapsed.length - 1],
    slow_count: elapsed.filter((v) => v >= SLOW_MS).length,
    truncated_count: rows.filter((r) => r.truncated).length,
    rows_returned: rows.reduce((sum, r) => sum + (Number(r.rowCount) || 0), 0),
  }
}
function dataSourceMetrics(db: OpsDatabase, payload: any) {
  const workspaceId = ws(db, payload?.workspace_id),
    hours = num(payload?.hours, 24, 1, 720)
  const now = Date.now(),
    since = now - hours * 3_600_000,
    all: QueryExecutionRow[] = []
  const sources = listDataSources(db, { workspaceId }).map((source) => {
    const rows = listQueryExecutions(db, source.id, { limit: 200 }).filter((r) => {
      const at = ts(r.createdAt)
      return Number.isFinite(at) && at >= since && at <= now
    })
    all.push(...rows)
    return {
      data_source_id: source.id,
      name: source.name,
      kind: source.kind,
      enabled: source.enabled,
      last_status: source.lastStatus,
      ...summarize(rows),
    }
  })
  return {
    workspace_id: workspaceId,
    hours,
    window_start: new Date(since).toISOString(),
    window_end: new Date(now).toISOString(),
    summary: summarize(all),
    sources,
    slow_threshold_ms: SLOW_MS,
  }
}
function capacityExport(db: OpsDatabase, payload: any) {
  const workspaceId = ws(db, payload?.workspace_id)
  const r = createOpsProjectsService(db).capacity(workspaceId, {
    metric: typeof payload?.metric === 'string' ? payload.metric : undefined,
    days: payload?.days === undefined ? undefined : num(payload.days, 30, 1, 365),
    threshold: payload?.threshold === undefined ? undefined : Number(payload.threshold),
  })
  const rows = r.series.map((item) => {
    const mount = String(
      (item.dimensions as Record<string, unknown>).mount ??
        (item.dimensions as Record<string, unknown>).mountpoint ??
        item.dimensions_key,
    )
    return `| ${item.server_id} | ${mount} | ${item.last_value} | ${item.sample_count} | ${item.slope_per_day ?? '—'} | ${item.r2 ?? '—'} | ${item.days_to_threshold ?? '—'} | ${item.status} |`
  })
  const statusSummary = Object.entries(r.summary.by_status)
    .map(([status, count]) => `${status} ${count}`)
    .join(' / ')
  const content = [
    `# 容量报告 · ${r.metric}`,
    '',
    `- 工作区：${r.workspace_id}`,
    `- 窗口：${r.start} ~ ${r.end}`,
    `- 阈值：${r.threshold}`,
    '',
    '| 服务器 | 维度 | 最近值 | 样本数 | 斜率/天 | R² | 预计天数 | 状态 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `合计 ${r.summary.series} 条序列${statusSummary ? ` / ${statusSummary}` : ''}`,
  ].join('\n')
  return {
    format: 'markdown',
    filename: `ops-capacity-${r.metric}.md`,
    media_type: 'text/markdown; charset=utf-8',
    content,
  }
}
export function createRpcBatchGServices(
  db: OpsDatabase,
  executor?: RemoteToolExecutor,
  deps?: {
    notifications?: MonitoringNotifier
    notificationCooldownMinutes?: number
  },
): Record<string, Record<string, (payload: any) => unknown>> {
  const unsupported = (reason: string) => (payload: any) => {
    ws(db, payload?.workspace_id)
    throw new RpcError('unavailable', reason)
  }
  return {
    'workspaces.browse': { list: (payload: any) => browseWorkspaceDirectory(payload) },
    'workspaces.browse-native': { create: (payload: any) => browseNative(payload) },
    'workspaces.context.search': { create: (payload: any) => contextSearch(db, payload) },
    'ops.projects.capacity': { export: (payload: any) => capacityExport(db, payload) },
    'ops.projects.check-scan': {
      async create(payload: any) {
        const workspaceId = ws(db, payload?.workspace_id)
        if (!executor) {
          throw new RpcError('unavailable', '巡检需要远端执行器，当前进程未启用')
        }
        const servers = Array.isArray(payload?.servers)
          ? payload.servers.map((item: unknown) => String(item))
          : undefined
        // 入队即返回，采集在后台执行；页面切走不会中断任务。
        const job = enqueueCheckScan(db, { workspaceId, servers })
        startCheckScanInBackground(db, executor, job.id)
        return job
      },
    },
    'ops.projects.data-source-metrics': { list: (payload: any) => dataSourceMetrics(db, payload) },
    'ops.projects.monitoring': {
      escalate: unsupported('告警升级需要真实通知外发通道，Node 运行时尚未迁移'),
      async sample(payload: any) {
        const workspaceId = ws(db, payload?.workspace_id)
        if (!executor) {
          throw new RpcError('unavailable', '监控采样需要远端执行器，当前进程未启用')
        }
        return sampleProject(db, executor, {
          workspaceId,
          ...(deps?.notifications ? { notifications: deps.notifications } : {}),
          ...(deps?.notificationCooldownMinutes !== undefined
            ? { cooldownMinutes: deps.notificationCooldownMinutes }
            : {}),
        })
      },
    },
    'ops.projects.reports': {
      export: (payload: any) => {
        ws(db, payload?.workspace_id)
        return exportReport(db, payload ?? {})
      },
    },
  }
}
