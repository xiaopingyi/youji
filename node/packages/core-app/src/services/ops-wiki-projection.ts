import {
  alertInstances,
  fileOperations,
  opsFacts,
  projectResources,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { and, desc, eq } from 'drizzle-orm'

export const SERVER_WIKI_CATEGORIES = [
  { code: 'identity', title: '身份与访问' },
  { code: 'services', title: '服务与端口' },
  { code: 'network', title: '网络与暴露面' },
  { code: 'storage', title: '存储与容量' },
  { code: 'runtime', title: '运行时与依赖' },
  { code: 'security', title: '安全与合规' },
  { code: 'monitoring', title: '监控与健康' },
  { code: 'changes', title: '变更与事件' },
] as const

export type ServerWikiCategory = (typeof SERVER_WIKI_CATEGORIES)[number]['code']

export interface ProjectedWikiPage {
  category: string
  title: string
  contentMd: string
  contentJson: Record<string, unknown>
  sourceJson: Record<string, unknown>
  freshnessAt: string | null
}

type FactRow = typeof opsFacts.$inferSelect

const CATEGORY_FACT_KEYS: Record<ServerWikiCategory, string[]> = {
  identity: ['os.name', 'kernel', 'uptime', 'sshd'],
  services: [
    'services',
    'failed',
    'units',
    'custom_units',
    'nginx_options',
    'nginx_configs',
    'nginx_files',
    'nginx_t_files',
    'nginx_upstreams',
    'nginx_sites',
  ],
  network: ['ports', 'firewall', 'sysctl', 'certs'],
  storage: ['disks', 'inodes', 'readonly_mounts', 'www_dirs', 'source_dirs'],
  runtime: [
    'memory',
    'swap',
    'load',
    'cpu_count',
    'middleware',
    'containers',
    'compose_services',
    'app_processes',
    'container_env',
  ],
  security: ['world_writable', 'suid', 'sudoers_nopasswd', 'authorized_keys', 'selinux'],
  monitoring: [],
  changes: ['deploy_scripts', 'startup_scripts', 'app_artifacts', 'rc_local'],
}

const CATEGORY_TITLES = Object.fromEntries(
  SERVER_WIKI_CATEGORIES.map((item) => [item.code, item.title]),
) as Record<ServerWikiCategory, string>

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function cell(value: unknown, fallback = '—'): string {
  if (value === null || value === undefined || value === '') return fallback
  return String(value).replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function numberValue(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function table(headers: string[], rows: string[][]): string {
  const lines = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`]
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`)
  return lines.join('\n')
}

function latestObserved(rows: FactRow[]): string | null {
  return (
    rows
      .map((row) => row.observedAt)
      .sort()
      .at(-1) ?? null
  )
}

function valuesOf(rows: FactRow[]): Map<string, unknown> {
  const values = new Map<string, unknown>()
  for (const row of rows) values.set(row.factKey, row.value)
  return values
}

function statusOf(rows: FactRow[]): Map<string, string> {
  const status = new Map<string, string>()
  for (const row of rows) status.set(row.factKey, row.collectionStatus)
  return status
}

/** 采集缺失时的统一文案：权限不足、命令不存在或被截断，不再显示成“未发现”。 */
const MISSING_TEXT = '未采集（权限不足或命令不可用）'

const missingFact = (status: Map<string, string>, key: string): boolean =>
  status.get(key) === 'missing'

/** df 输出是 1K 块；旧数据直接是 “12G” 这类字符串。 */
function humanSize(value: unknown): string {
  const text = String(value ?? '').trim()
  if (!text) return '—'
  if (/[A-Za-z]$/.test(text)) return text
  const kb = Number(text)
  if (!Number.isFinite(kb)) return text
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let size = kb
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)}${units[unit]}`
}

/** 采集脚本把键统一转成小写，历史数据则是原始大小写，这里统一按小写读取。 */
function sshValue(ssh: Record<string, unknown>, key: string): unknown {
  const target = key.toLowerCase()
  for (const [name, value] of Object.entries(ssh)) {
    if (name.toLowerCase() === target) return value
  }
  return undefined
}

function sourceJsonFor(
  rows: FactRow[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const observed = rows.map((row) => row.observedAt).sort()
  return {
    batches: [...new Set(rows.map((row) => row.batchId))],
    collectors: [...new Set(rows.map((row) => `${row.collectorId}@${row.collectorVersion}`))],
    observed_from: observed[0] ?? null,
    observed_to: observed.at(-1) ?? null,
    ...extra,
  }
}

function contentJsonFor(
  category: string,
  scope: Record<string, unknown>,
  rows: FactRow[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema_version: 1,
    category,
    scope,
    facts: rows.map((row) => ({
      key: row.factKey,
      value: row.value,
      unit: row.unit,
      observed_at: row.observedAt,
      status: row.collectionStatus,
      batch_id: row.batchId,
      evidence_id: row.evidenceId,
      collector: `${row.collectorId}@${row.collectorVersion}`,
    })),
    coverage: {
      fact_count: rows.length,
      observed_at: latestObserved(rows),
    },
    ...extra,
  }
}

function renderIdentity(
  serverId: string,
  resource: { role: string | null; environment: string | null } | null,
  rows: FactRow[],
): string {
  const values = valuesOf(rows)
  const status = statusOf(rows)
  const ssh = asRecord(values.get('sshd'))
  return [
    `# ${serverId} · ${CATEGORY_TITLES.identity}`,
    '',
    '> 由只读采集器按实际状态确定性生成，不调用模型；观测时间见页面新鲜度。',
    '',
    '## 主机',
    '',
    `- 服务器：${serverId}`,
    `- 角色：${resource?.role || '未配置'}`,
    `- 环境：${resource?.environment || '未配置'}`,
    `- 发行版：${missingFact(status, 'os.name') ? MISSING_TEXT : cell(values.get('os.name'), '未采集')}`,
    `- 内核：${missingFact(status, 'kernel') ? MISSING_TEXT : cell(values.get('kernel'), '未采集')}`,
    `- 运行时长：${
      numberValue(values.get('uptime')) > 0
        ? `${Math.floor(numberValue(values.get('uptime')) / 3600)} 小时`
        : missingFact(status, 'uptime')
          ? MISSING_TEXT
          : '未采集'
    }`,
    '',
    '## SSH 登录策略',
    '',
    `- PermitRootLogin：${missingFact(status, 'sshd') ? MISSING_TEXT : cell(sshValue(ssh, 'PermitRootLogin'), '未知')}`,
    `- PasswordAuthentication：${missingFact(status, 'sshd') ? MISSING_TEXT : cell(sshValue(ssh, 'PasswordAuthentication'), '未知')}`,
    `- PubkeyAuthentication：${missingFact(status, 'sshd') ? MISSING_TEXT : cell(sshValue(ssh, 'PubkeyAuthentication'), '未知')}`,
    '',
  ].join('\n')
}

function renderServices(rows: FactRow[]): string {
  const values = valuesOf(rows)
  const services = asRecord(values.get('services'))
  const failed = asArray(values.get('failed')).map((item) => String(item))
  const units = asArray(values.get('units')).map(asRecord)
  const customUnits = asArray(values.get('custom_units')).map(asRecord)
  const nginxOptions = asRecord(values.get('nginx_options'))
  const nginxFiles = asArray(values.get('nginx_files')).map((item) => String(item))
  const nginxTFiles = asArray(values.get('nginx_t_files')).map((item) => String(item))
  const nginxUpstreams = asArray(values.get('nginx_upstreams')).map(asRecord)
  const nginxSites = asArray(values.get('nginx_sites')).map(asRecord)
  return [
    `# ${CATEGORY_TITLES.services}`,
    '',
    '> 服务状态、单元与 Nginx 站点；端口见“网络与暴露面”。',
    '',
    '## 服务状态',
    '',
    failed.length > 0 ? `- 失败服务：${failed.join('、')}` : '- 失败服务：未发现（或未采集）',
    Object.keys(services).length > 0
      ? table(
          ['服务', '状态'],
          Object.entries(services).map(([name, state]) => [cell(name), cell(state)]),
        )
      : '> 尚未采集到 systemd 服务状态。',
    '',
    '## 运行单元',
    '',
    units.length > 0
      ? table(
          ['单元', 'ExecStart', '工作目录'],
          units.map((item) => [cell(item.unit), cell(item.exec), cell(item.workdir)]),
        )
      : '> 尚未采集到自定义运行单元。',
    customUnits.length > 0
      ? table(
          ['单元', 'FragmentPath', '环境文件', '说明'],
          customUnits.map((item) => [
            cell(item.unit),
            cell(item.fragmentPath),
            cell(item.environmentFiles),
            cell(item.description),
          ]),
        )
      : '',
    '',
    '## Nginx',
    '',
    Object.keys(nginxOptions).length > 0
      ? Object.entries(nginxOptions)
          .map(([key, value]) => `- ${key}: \`${cell(value)}\``)
          .join('\n')
      : '> 未发现 Nginx 运行参数（或未安装 Nginx）。',
    nginxFiles.length > 0
      ? `- 配置路径：${nginxFiles.map((path) => `\`${path}\``).join('、')}`
      : '',
    nginxTFiles.length > 0
      ? `- 实际加载：${nginxTFiles.map((path) => `\`${path}\``).join('、')}`
      : '',
    nginxUpstreams.length > 0
      ? table(
          ['upstream', '后端'],
          nginxUpstreams.map((item) => [
            cell(item.name),
            asArray(item.servers).map(String).join('<br>') || '—',
          ]),
        )
      : '',
    nginxSites.length > 0
      ? table(
          ['配置文件', 'server_name', 'listen', 'root / proxy_pass'],
          nginxSites.map((site) => [
            cell(site.path),
            asArray(site.serverNames).map(String).join('<br>') || '—',
            asArray(site.listens).map(String).join('<br>') || '—',
            [...asArray(site.roots), ...asArray(site.proxies)].map(String).join('<br>') || '—',
          ]),
        )
      : '> 未发现 Nginx 站点配置。',
    '',
    ...nginxSites
      .filter((site) => site.content)
      .map(
        (site) =>
          `**${cell(site.path)}**\n\n\`\`\`\n${String(site.content).slice(0, 4000)}\n\`\`\`\n`,
      ),
  ].join('\n')
}

function renderNetwork(rows: FactRow[]): string {
  const values = valuesOf(rows)
  const ports = asArray(values.get('ports')).map(asRecord)
  const firewall = asRecord(values.get('firewall'))
  const sysctl = asRecord(values.get('sysctl'))
  const certs = asArray(values.get('certs')).map(asRecord)
  return [
    `# ${CATEGORY_TITLES.network}`,
    '',
    '> 只记录已观测的监听、证书与防火墙状态；端口开放不等于互联网可达。',
    '',
    '## 监听端口',
    '',
    ports.length > 0
      ? table(
          ['协议', '监听地址', '端口'],
          ports.map((port) => [cell(port.proto), cell(port.address), cell(port.port)]),
        )
      : '> 尚未采集到监听端口。',
    '',
    '## 防火墙与内核参数',
    '',
    Object.keys(firewall).length > 0
      ? Object.entries(firewall)
          .map(([key, value]) => `- ${key}: ${cell(value)}`)
          .join('\n')
      : '> 尚未采集到防火墙状态。',
    Object.keys(sysctl).length > 0
      ? Object.entries(sysctl)
          .map(([key, value]) => `- ${key}: ${cell(value)}`)
          .join('\n')
      : '',
    '',
    '## 证书',
    '',
    certs.length > 0
      ? table(
          ['文件', '到期时间', '主题'],
          certs.map((item) => [cell(item.path), cell(item.expires), cell(item.subject)]),
        )
      : '> 未发现可读证书文件。',
    '',
  ].join('\n')
}

function renderStorage(rows: FactRow[]): string {
  const values = valuesOf(rows)
  const status = statusOf(rows)
  const disks = asArray(values.get('disks')).map(asRecord)
  const inodes = asArray(values.get('inodes')).map(asRecord)
  const readonly = asArray(values.get('readonly_mounts')).map((item) => String(item))
  const wwwDirs = asArray(values.get('www_dirs')).map((item) => String(item))
  const sourceDirs = asArray(values.get('source_dirs')).map((item) => String(item))
  return [
    `# ${CATEGORY_TITLES.storage}`,
    '',
    '> 磁盘、inode 与只读挂载；超过阈值的容量风险见监控与健康。',
    '',
    '## 磁盘',
    '',
    disks.length > 0
      ? table(
          ['挂载点', '使用率', '已用/总量'],
          disks.map((disk) => [
            cell(disk.mount),
            `${numberValue(disk.percent)}%`,
            `${humanSize(disk.used)} / ${humanSize(disk.total ?? disk.size)}`,
          ]),
        )
      : missingFact(status, 'disks')
        ? `> ${MISSING_TEXT}`
        : '> 尚未采集到磁盘信息。',
    '',
    '## inode',
    '',
    inodes.length > 0
      ? table(
          ['挂载点', '使用率'],
          inodes.map((item) => [cell(item.mount), `${numberValue(item.percent)}%`]),
        )
      : missingFact(status, 'inodes')
        ? `> ${MISSING_TEXT}`
        : '> 尚未采集到 inode 信息。',
    '',
    '## 只读挂载',
    '',
    readonly.length > 0
      ? readonly.map((item) => `- \`${item}\``).join('\n')
      : missingFact(status, 'readonly_mounts')
        ? `> ${MISSING_TEXT}`
        : '> 未发现只读挂载。',
    '',
    wwwDirs.length > 0 ? `**Web 目录**：${wwwDirs.map((path) => `\`${path}\``).join('、')}` : '',
    sourceDirs.length > 0
      ? `**源码目录**：${sourceDirs.map((path) => `\`${path}\``).join('、')}`
      : '',
    '',
  ].join('\n')
}

function renderRuntime(rows: FactRow[]): string {
  const values = valuesOf(rows)
  const status = statusOf(rows)
  const memory = asRecord(values.get('memory'))
  const swap = asRecord(values.get('swap'))
  const load = asArray(values.get('load')).map((item) => String(item))
  const middleware = asArray(values.get('middleware')).map(asRecord)
  const containers = asArray(values.get('containers')).map(asRecord)
  const compose = asArray(values.get('compose_services')).map(asRecord)
  const appProcesses = asArray(values.get('app_processes')).map(asRecord)
  const containerEnv = asArray(values.get('container_env')).map(asRecord)
  return [
    `# ${CATEGORY_TITLES.runtime}`,
    '',
    '> 运行时资源、依赖版本与容器摘要；不推断业务依赖。',
    '',
    '## 资源',
    '',
    `- CPU 核数：${
      missingFact(status, 'cpu_count')
        ? MISSING_TEXT
        : numberValue(values.get('cpu_count')) || '未采集'
    }`,
    `- 负载：${load.length > 0 ? load.join(' / ') : missingFact(status, 'load') ? MISSING_TEXT : '未采集'}`,
    `- 内存：${
      numberValue(memory.total) > 0
        ? `${numberValue(memory.used)} / ${numberValue(memory.total)} MB`
        : missingFact(status, 'memory')
          ? MISSING_TEXT
          : '未采集'
    }`,
    `- Swap：${
      numberValue(swap.total) > 0
        ? `${numberValue(swap.used)} / ${numberValue(swap.total)} MB`
        : missingFact(status, 'swap')
          ? MISSING_TEXT
          : '未启用'
    }`,
    '',
    '## 中间件',
    '',
    middleware.length > 0
      ? table(
          ['组件', '版本', '路径'],
          middleware.map((item) => [cell(item.name), cell(item.version), cell(item.path)]),
        )
      : '> 尚未在 PATH 中发现常见中间件。',
    '',
    '## 容器',
    '',
    containers.length > 0
      ? table(
          ['容器', '镜像', '状态', '端口'],
          containers.map((item) => [
            cell(item.name),
            cell(item.image),
            cell(item.status),
            cell(item.ports),
          ]),
        )
      : '> 未发现运行中的容器。',
    compose.length > 0
      ? table(
          ['Compose 服务', '镜像', '端口', '依赖', '健康检查'],
          compose.map((item) => [
            cell(item.name),
            cell(item.image),
            asArray(item.ports).map(String).join('<br>') || '—',
            asArray(item.dependsOn).map(String).join('<br>') || '—',
            item.healthcheck ? '有' : '—',
          ]),
        )
      : '',
    '',
    '## 应用进程',
    '',
    appProcesses.length > 0
      ? table(
          ['PID', '用户', '工作目录', '命令'],
          appProcesses.map((item) => [
            cell(item.pid),
            cell(item.user),
            cell(item.cwd),
            cell(item.cmd || item.exe).slice(0, 160),
          ]),
        )
      : '> 尚未采集到应用进程。',
    '',
    containerEnv.length > 0
      ? table(
          ['容器', '环境变量', '值'],
          containerEnv.map((item) => [cell(item.container), cell(item.key), cell(item.value)]),
        )
      : '',
    '',
  ].join('\n')
}

function renderSecurity(rows: FactRow[]): string {
  const values = valuesOf(rows)
  const worldWritable = asArray(values.get('world_writable')).map(asRecord)
  const suid = asArray(values.get('suid')).map(asRecord)
  const sudoNopasswd = asArray(values.get('sudoers_nopasswd'))
  const authorizedKeys = asArray(values.get('authorized_keys'))
  const selinux = values.get('selinux')
  const status = statusOf(rows)
  return [
    `# ${CATEGORY_TITLES.security}`,
    '',
    '> 只展示确定性安全基线；不给出模型定性结论。',
    '',
    '## 基线',
    '',
    `- SELinux：${
      missingFact(status, 'selinux')
        ? MISSING_TEXT
        : String(selinux ?? '').trim()
          ? cell(selinux)
          : '未启用'
    }`,
    `- world-writable 文件：${worldWritable.length}`,
    `- SUID 文件：${suid.length}`,
    `- sudo NOPASSWD 规则：${
      missingFact(status, 'sudoers_nopasswd') ? MISSING_TEXT : sudoNopasswd.length
    }`,
    `- authorized_keys 条目：${authorizedKeys.length}`,
    '',
    worldWritable.length > 0
      ? table(
          ['权限', '文件'],
          worldWritable.map((item) => [cell(item.mode), cell(item.path)]),
        )
      : '',
    suid.length > 0
      ? table(
          ['权限', '属主', '文件'],
          suid.map((item) => [cell(item.mode), cell(item.user), cell(item.path)]),
        )
      : '',
    '',
  ].join('\n')
}

function renderMonitoring(
  db: OpsDatabase,
  workspaceId: string,
  serverId: string,
  rows: FactRow[],
): { content: string; freshnessAt: string | null; events: Record<string, unknown> } {
  const alerts = db
    .select()
    .from(alertInstances)
    .where(
      and(
        eq(alertInstances.workspaceId, workspaceId),
        eq(alertInstances.serverId, serverId),
        eq(alertInstances.conditionState, 'firing'),
      ),
    )
    .orderBy(desc(alertInstances.lastFiredAt))
    .limit(20)
    .all()
  const freshnessAt =
    alerts
      .map((alert) => alert.lastFiredAt ?? '')
      .sort()
      .at(-1) || latestObserved(rows)
  return {
    content: [
      `# ${CATEGORY_TITLES.monitoring}`,
      '',
      '> 只汇总已触发的告警；未启用监控时显示无活动告警，不代表健康。',
      '',
      '## 活动告警',
      '',
      alerts.length > 0
        ? table(
            ['级别', '指标', '当前值', '阈值', '最近触发'],
            alerts.map((alert) => [
              cell(alert.severity),
              cell(alert.metric),
              alert.value === null ? '—' : String(alert.value),
              cell(alert.threshold),
              cell(alert.lastFiredAt),
            ]),
          )
        : '> 当前没有活动告警（或监控采样未启用）。',
      '',
    ].join('\n'),
    freshnessAt,
    events: { alerts: alerts.map((alert) => alert.id) },
  }
}

function renderChanges(
  db: OpsDatabase,
  workspaceId: string,
  serverId: string,
  rows: FactRow[],
): { content: string; freshnessAt: string | null; events: Record<string, unknown> } {
  const operations = db
    .select()
    .from(fileOperations)
    .where(and(eq(fileOperations.workspaceId, workspaceId), eq(fileOperations.serverId, serverId)))
    .orderBy(desc(fileOperations.createdAt))
    .limit(10)
    .all()
  const values = valuesOf(rows)
  const artifacts = asArray(values.get('app_artifacts')).map(asRecord)
  const deployScripts = asArray(values.get('deploy_scripts')).map(asRecord)
  const startupScripts = asArray(values.get('startup_scripts')).map(asRecord)
  const rcLocal = asArray(values.get('rc_local')).map((item) => String(item))
  const freshnessAt =
    [
      latestObserved(rows),
      operations
        .map((item) => item.createdAt)
        .sort()
        .at(-1) ?? null,
    ]
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1) ?? null
  return {
    content: [
      `# ${CATEGORY_TITLES.changes}`,
      '',
      '> 已记录的文件操作与应用制品；外部修改只能通过下一次采集差异体现。',
      '',
      '## 文件操作',
      '',
      operations.length > 0
        ? table(
            ['时间', '操作', '路径', '状态'],
            operations.map((item) => [
              cell(item.createdAt),
              cell(item.operation),
              cell(item.path),
              cell(item.status),
            ]),
          )
        : '> 尚无受控文件操作记录。',
      '',
      '## 应用制品',
      '',
      artifacts.length > 0
        ? table(
            ['制品', '修改时间', '大小'],
            artifacts.map((item) => [
              cell(item.path),
              cell(item.modifiedAt),
              item.sizeBytes ? `${Math.round(numberValue(item.sizeBytes) / 1024)} KiB` : '—',
            ]),
          )
        : '> 未发现 .jar / .war 应用制品。',
      '',
      '## 部署与启停脚本',
      '',
      deployScripts.length > 0
        ? deployScripts
            .map((item) =>
              item.content
                ? `- \`${cell(item.path)}\`\n\n\`\`\`\n${String(item.content).slice(0, 4000)}\n\`\`\``
                : `- \`${cell(item.path)}\``,
            )
            .join('\n\n')
        : '> 未发现部署脚本。',
      startupScripts.length > 0
        ? startupScripts
            .map((item) =>
              item.content
                ? `- \`${cell(item.path)}\`\n\n\`\`\`\n${String(item.content).slice(0, 4000)}\n\`\`\``
                : `- \`${cell(item.path)}\``,
            )
            .join('\n\n')
        : '> 未发现启停脚本。',
      rcLocal.length > 0 ? `\n**/etc/rc.local**\n\n\`\`\`bash\n${rcLocal.join('\n')}\n\`\`\`` : '',
      '',
    ].join('\n'),
    freshnessAt,
    events: { file_operations: operations.map((item) => item.id) },
  }
}

export function projectServerWikiPages(
  db: OpsDatabase,
  workspaceId: string,
  serverId: string,
): ProjectedWikiPage[] {
  const rows = db
    .select()
    .from(opsFacts)
    .where(and(eq(opsFacts.workspaceId, workspaceId), eq(opsFacts.resourceId, serverId)))
    .all()
  const resource =
    db
      .select()
      .from(projectResources)
      .where(
        and(
          eq(projectResources.workspaceId, workspaceId),
          eq(projectResources.resourceType, 'server'),
          eq(projectResources.resourceId, serverId),
        ),
      )
      .get() ?? null
  const scope = { type: 'server', id: serverId }

  return SERVER_WIKI_CATEGORIES.map((definition) => {
    const keys = CATEGORY_FACT_KEYS[definition.code]
    const categoryRows = rows.filter((row) => keys.includes(row.factKey))
    let rendered: { content: string; freshnessAt: string | null; events?: Record<string, unknown> }
    if (definition.code === 'identity') {
      rendered = {
        content: renderIdentity(serverId, resource, categoryRows),
        freshnessAt: latestObserved(categoryRows),
      }
    } else if (definition.code === 'services') {
      rendered = {
        content: renderServices(categoryRows),
        freshnessAt: latestObserved(categoryRows),
      }
    } else if (definition.code === 'network') {
      rendered = { content: renderNetwork(categoryRows), freshnessAt: latestObserved(categoryRows) }
    } else if (definition.code === 'storage') {
      rendered = { content: renderStorage(categoryRows), freshnessAt: latestObserved(categoryRows) }
    } else if (definition.code === 'runtime') {
      rendered = { content: renderRuntime(categoryRows), freshnessAt: latestObserved(categoryRows) }
    } else if (definition.code === 'security') {
      rendered = {
        content: renderSecurity(categoryRows),
        freshnessAt: latestObserved(categoryRows),
      }
    } else if (definition.code === 'monitoring') {
      rendered = renderMonitoring(db, workspaceId, serverId, categoryRows)
    } else {
      rendered = renderChanges(db, workspaceId, serverId, categoryRows)
    }
    const content = rendered.content.startsWith(`# ${serverId} ·`)
      ? rendered.content
      : rendered.content.replace(/^# /, `# ${serverId} · `)
    return {
      category: definition.code,
      title: `${serverId} · ${definition.title}`,
      contentMd: content,
      contentJson: contentJsonFor(definition.code, scope, categoryRows, {
        ...(rendered.events ? { events: rendered.events } : {}),
      }),
      sourceJson: sourceJsonFor(categoryRows, rendered.events ?? {}),
      freshnessAt: rendered.freshnessAt,
    }
  })
}

export function projectProjectOverview(
  db: OpsDatabase,
  workspaceId: string,
  workspaceName: string,
): ProjectedWikiPage {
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
  const rows: string[][] = []
  const servers: Array<Record<string, unknown>> = []
  const allFacts: FactRow[] = []
  let freshnessAt: string | null = null
  for (const resource of resources) {
    const facts = db
      .select()
      .from(opsFacts)
      .where(
        and(eq(opsFacts.workspaceId, workspaceId), eq(opsFacts.resourceId, resource.resourceId)),
      )
      .all()
    allFacts.push(...facts)
    const values = valuesOf(facts)
    const disks = asArray(values.get('disks')).map(asRecord)
    const maxDisk = disks.reduce((max, disk) => Math.max(max, numberValue(disk.percent)), 0)
    const failed = asArray(values.get('failed'))
    const ssh = asRecord(values.get('sshd'))
    const alerts = db
      .select()
      .from(alertInstances)
      .where(
        and(
          eq(alertInstances.workspaceId, workspaceId),
          eq(alertInstances.serverId, resource.resourceId),
          eq(alertInstances.conditionState, 'firing'),
        ),
      )
      .all()
    const observedAt = latestObserved(facts)
    if (observedAt && (!freshnessAt || observedAt > freshnessAt)) freshnessAt = observedAt
    rows.push([
      resource.resourceId,
      resource.role || resource.environment || '—',
      cell(values.get('os.name'), '—'),
      `${failed.length} / ${alerts.length}`,
      maxDisk > 0 ? `${maxDisk}%` : '—',
      ['yes', 'prohibit-password'].includes(
        String(sshValue(ssh, 'PermitRootLogin') ?? '').toLowerCase(),
      )
        ? '是'
        : '否/未知',
    ])
    servers.push({
      id: resource.resourceId,
      role: resource.role,
      environment: resource.environment,
      os: values.get('os.name') ?? null,
      failed_services: failed.length,
      firing_alerts: alerts.length,
      max_disk_percent: maxDisk,
      observed_at: observedAt,
    })
  }
  return {
    category: 'overview',
    title: `${workspaceName} · 项目概览`,
    contentMd: [
      `# ${workspaceName} · 项目概览`,
      '',
      '> 由各服务器巡检事实确定性汇总，不调用模型；观测时间见页面新鲜度。',
      '',
      rows.length > 0
        ? table(['服务器', '角色/环境', '系统', '失败/告警', '最高磁盘', 'root 登录'], rows)
        : '> 项目尚未绑定服务器。',
      '',
      '## 说明',
      '',
      '- 详细部署、中间件与配置信息见各服务器八类页面。',
      '- 未采集的字段留空，不猜测。',
      '',
    ].join('\n'),
    contentJson: {
      schema_version: 1,
      category: 'overview',
      scope: { type: 'project', id: workspaceId },
      servers,
      coverage: { server_count: servers.length, observed_at: freshnessAt },
    },
    sourceJson: sourceJsonFor(allFacts, { servers: servers.map((item) => item.id) }),
    freshnessAt,
  }
}
