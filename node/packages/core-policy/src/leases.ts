import { createHash } from 'node:crypto'

export const LEASE_DEFAULT_MINUTES = 30
export const LEASE_MAX_MINUTES = 60
export const LEASE_SCOPE_KEYS = ['tool', 'source', 'host', 'resource', 'kind', 'digest'] as const

const NON_LEASABLE_TOOLS = new Set([
  'search_tools',
  'update_plan',
  'dispatch_subagent',
  'docker_ps',
  'docker_logs',
  'docker_container_action',
  'k8s_get',
  'k8s_logs',
  'k8s_rollout',
  'k8s_delete_pod',
])

const SHELL_CHANGE_MARKERS =
  /(?<![0-9&])>{1,2}(?!\s*\/dev\/null)|<<|\b(rm|mv|cp|ln|tee|truncate|chmod|chown|kill|pkill|reboot|shutdown)\b|\bsed\s+-i|\bsystemctl\s+(restart|stop|start|enable|disable|daemon-reload)|\bdocker\s+(rm|run|stop|start|restart|compose|cp|build|pull|push)|\b(pip|pip3|npm|yarn|apt|apt-get|yum|dnf|brew)\s+(install|remove|uninstall|update|upgrade)|\bcrontab\s+(-e|-r)|\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE)\b/i

const SHELL_SECRET_MARKERS =
  /(\.env|\.ssh\/|id_rsa|id_ed25519|credential|secret|\.pem\b|\.key\b|\.netrc|\.pgpass)/i

export interface LeaseTool {
  name: string
  source?: string
  executor?: 'server' | 'client'
  config_digest?: string
}

export interface LeaseScope {
  tool: string
  source: string
  host: string | null
  resource: string | null
  kind: string
  label: string
  digest: string
}

function normalized(value: unknown): string {
  return String(value ?? '').trim()
}

function makeScope(options: {
  tool: LeaseTool
  source: string
  host: string | null
  resource: string | null
  kind: string
  label: string
}): LeaseScope {
  return {
    tool: options.tool.name,
    source: options.source,
    host: options.host,
    resource: options.resource,
    kind: options.kind,
    label: options.label,
    digest: normalized(options.tool.config_digest),
  }
}

export function buildLeaseScope(
  tool: LeaseTool,
  arguments_: Record<string, unknown> | null | undefined,
  options: { permissionMode: string },
): LeaseScope | null {
  if (options.permissionMode === 'always_ask') return null
  if ((tool.executor ?? 'server') === 'client') return null
  if (NON_LEASABLE_TOOLS.has(tool.name)) return null

  const parsed = arguments_ ?? {}
  const source = normalized(tool.source) || 'builtin'
  const host = normalized(parsed.host) || null

  if (['mcp', 'custom_http'].includes(source) && !normalized(tool.config_digest)) {
    return null
  }

  if (tool.name === 'run_shell' || tool.name === 'workspace_shell') {
    const command = normalized(parsed.command)
    if (!command) return null
    if (SHELL_CHANGE_MARKERS.test(command) || SHELL_SECRET_MARKERS.test(command)) return null
    return makeScope({
      tool,
      source,
      host,
      resource: createHash('sha256').update(command).digest('hex'),
      kind: 'exact_command',
      label: `${host ?? '本地'} · 本次运行内重复执行同一命令`,
    })
  }

  if (tool.name === 'run_command') return null

  if (['remote_file_write', 'remote_file_delete', 'file_backup_create'].includes(tool.name)) {
    const path = normalized(parsed.path)
    if (!path.startsWith('/')) return null
    const directory = path.slice(0, path.lastIndexOf('/')) || '/'
    return makeScope({
      tool,
      source,
      host,
      resource: directory,
      kind: 'dir',
      label: `${host ?? '目标主机'} · 目录 ${directory} 内的文件操作`,
    })
  }

  if (tool.name === 'restart_service') {
    const service = normalized(parsed.service)
    if (!service) return null
    return makeScope({
      tool,
      source,
      host,
      resource: service,
      kind: 'service',
      label: `${host ?? '本地'} · 重启服务 ${service}`,
    })
  }

  if (source === 'mcp') {
    return makeScope({
      tool,
      source,
      host,
      resource: null,
      kind: 'mcp_tool',
      label: `MCP 工具 ${tool.name}${host ? `（${host}）` : ''}`,
    })
  }

  if (source === 'custom_http') {
    return makeScope({
      tool,
      source,
      host,
      resource: null,
      kind: 'http_tool',
      label: `自定义工具 ${tool.name}${host ? `（${host}）` : ''}`,
    })
  }

  return makeScope({
    tool,
    source,
    host,
    resource: null,
    kind: 'tool',
    label: `${host ?? '本地'} · ${tool.name}`,
  })
}

export function leaseMatches(
  scope: Partial<Record<(typeof LEASE_SCOPE_KEYS)[number], unknown>>,
  candidate: Partial<Record<(typeof LEASE_SCOPE_KEYS)[number], unknown>>,
): boolean {
  return LEASE_SCOPE_KEYS.every((key) => normalized(scope[key]) === normalized(candidate[key]))
}
