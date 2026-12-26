import type { ToolExecution } from '@ops-agent/core-agent'
import {
  appendRunEvent,
  loadExtensionPayload,
  saveExtensionPayload,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { redactText } from './redaction'

export const INVESTIGATION_NAMESPACE = 'ops.investigation_state'

export const INVESTIGATION_LAYERS = [
  { id: 'L0', label: '控制面/云 API' },
  { id: 'L1', label: '网络路径/端口' },
  { id: 'L2', label: '主机可达/身份' },
  { id: 'L3', label: '主机防火墙/安全' },
  { id: 'L4', label: '服务/容器/编排' },
  { id: 'L5', label: '应用/数据' },
] as const

export type InvestigationLayerId = (typeof INVESTIGATION_LAYERS)[number]['id']
export type InvestigationLayerStatus = 'verified' | 'unknown' | 'not_applicable'

export interface InvestigationLayerEntry {
  status: InvestigationLayerStatus
  evidence: string[]
  reason?: string
}

export interface InvestigationGap {
  layer: InvestigationLayerId | ''
  reason: string
}

export interface InvestigationState {
  layers: Partial<Record<InvestigationLayerId, InvestigationLayerEntry>>
  gaps: InvestigationGap[]
  updated_at: string | null
}

const META_TOOLS = new Set([
  'update_plan',
  'search_tools',
  'remember_fact',
  'AskUserQuestion',
  'authorize_diagnostic_scope',
  'read_context_ref',
  'complete_goal',
  'dispatch_subagent',
  'check_subagent',
])

const GAP_PATTERN =
  /capability_unsupported|不支持|未支持|not supported|command not found|permission denied|权限不足|无权访问|未安装|missing_config|unsupported/i

function emptyState(): InvestigationState {
  return { layers: {}, gaps: [], updated_at: null }
}

function isLayerId(value: unknown): value is InvestigationLayerId {
  return INVESTIGATION_LAYERS.some((layer) => layer.id === value)
}

export function readInvestigationState(db: OpsDatabase, runId: string | null): InvestigationState {
  if (!runId) return emptyState()
  const payload = loadExtensionPayload(db, 'runs', runId, INVESTIGATION_NAMESPACE)
  const layers: InvestigationState['layers'] = {}
  for (const [key, raw] of Object.entries(payload?.layers ?? {})) {
    if (!isLayerId(key) || !raw || typeof raw !== 'object') continue
    const entry = raw as Record<string, unknown>
    const status = entry.status
    if (status !== 'verified' && status !== 'unknown' && status !== 'not_applicable') continue
    layers[key] = {
      status,
      evidence: Array.isArray(entry.evidence)
        ? entry.evidence.filter((item): item is string => typeof item === 'string').slice(-4)
        : [],
      ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
    }
  }
  return {
    layers,
    gaps: Array.isArray(payload?.gaps)
      ? payload.gaps
          .filter(
            (item: unknown): item is Record<string, unknown> =>
              Boolean(item) && typeof item === 'object',
          )
          .map((item): InvestigationGap => ({
            layer: isLayerId(item.layer) ? item.layer : '',
            reason: String(item.reason ?? '').slice(0, 200),
          }))
          .filter((item) => item.reason)
      : [],
    updated_at: typeof payload?.updated_at === 'string' ? payload.updated_at : null,
  }
}

function layersFor(toolName: string, args: Record<string, unknown>): InvestigationLayerId[] {
  const layers = new Set<InvestigationLayerId>()
  if (toolName === 'cloud_read') layers.add('L0')
  if (toolName === 'network_probe') layers.add('L1')
  if (toolName === 'ssh_probe') layers.add('L2')
  if (toolName === 'run_diagnostic') layers.add('L2')
  if (toolName === 'remote_file_read' || toolName === 'workspace_read') layers.add('L4')
  if (toolName.startsWith('docker_')) layers.add('L4')
  if (toolName.startsWith('k8s_')) layers.add('L4')
  const command = String(args.command ?? '')
  if (['run_command', 'run_shell'].includes(toolName) && String(args.host ?? '').trim()) {
    // 成功在目标主机上执行命令，证明该主机网络可达；失败时仍保持 unknown。
    layers.add('L1')
  }
  if (['run_command', 'run_shell', 'workspace_shell'].includes(toolName) && command) {
    if (/(ufw|iptables|ip6tables|nft|fail2ban|firewall-cmd|sshd\s+-T)/i.test(command)) {
      layers.add('L3')
    }
    if (
      /(systemctl|journalctl|docker|podman|kubectl|crictl|psql|mysql|redis-cli|pg_isready|supervisorctl|pm2)/i.test(
        command,
      )
    ) {
      layers.add('L4')
    }
    if (/(ss\s|netstat|curl|openssl|nginx|httpd|dig\s|nslookup)/i.test(command)) {
      layers.add('L5')
    }
    if (/(ping\s|traceroute|mtr\s)/i.test(command)) layers.add('L1')
    if (
      /(free|df\s|uptime|ps\s|top|dmesg|iostat|vmstat|uname|hostnamectl|timedatectl)/i.test(command)
    ) {
      layers.add('L2')
    }
    if (layers.size === 0) layers.add('L2')
  }
  return [...layers]
}

function executionOk(toolName: string, result: ToolExecution): boolean {
  if (result.isError === true || result.executed === false || !result.content.trim()) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(result.content)
  } catch {
    // 日志中的 error/timeout 不是外层执行状态。
    return toolName !== 'network_probe' && toolName !== 'ssh_probe'
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const payload = parsed as Record<string, unknown>
  if (payload.complete === false || payload.executed === false || payload.ok === false) return false
  if (
    [
      'partial',
      'no_data',
      'invalid_output',
      'unsupported',
      'missing_config',
      'timeout',
      'refused',
      'dns_error',
      'transport_error',
      'auth_error',
      'invalid_arguments',
      'failed',
      'error',
      'host_key_error',
      'output_limit',
      'config_changed',
      'connection_timeout',
      'connection_failed',
    ].includes(String(payload.status))
  )
    return false
  if ([payload.code, payload.exit_code].some((code) => typeof code === 'number' && code !== 0))
    return false
  if ('data' in payload && payload.data == null) return false
  if (toolName === 'ssh_probe') return payload.executed === true && payload.status === 'succeeded'
  if (toolName === 'network_probe') {
    if (payload.executed !== true || payload.status !== 'succeeded') return false
    const data =
      payload.data && typeof payload.data === 'object'
        ? (payload.data as Record<string, unknown>)
        : payload
    const ports = data.ports
    return (
      Array.isArray(ports) &&
      ports.length > 0 &&
      ports.every((port) => port && typeof port === 'object' && port.status === 'open')
    )
  }
  return true
}

function evidenceLabel(toolName: string, args: Record<string, unknown>): string {
  const host = String(args.host ?? args.target ?? '').trim()
  const command = String(args.command ?? '').trim()
  const raw = `${toolName}${host ? ` @${host}` : ''}${command ? `: ${command}` : ''}`
  return redactText(raw).slice(0, 220)
}

export function recordInvestigationEvidence(
  db: OpsDatabase,
  runId: string | null,
  toolName: string,
  args: Record<string, unknown>,
  result: ToolExecution,
): void {
  if (!runId || META_TOOLS.has(toolName)) return
  const layers = layersFor(toolName, args)
  if (layers.length === 0) return
  const content = String(result.content ?? '')
  const ok = executionOk(toolName, result)
  const gap =
    !ok &&
    (GAP_PATTERN.test(`${result.errorCode ?? ''} ${content}`) ||
      result.executed === false ||
      /"(?:complete|executed)"\s*:\s*false|"status"\s*:\s*"partial"/.test(content) ||
      content.trim() === 'null')
  const state = readInvestigationState(db, runId)
  const evidence = evidenceLabel(toolName, args)
  for (const layer of layers) {
    const entry = state.layers[layer] ?? { status: 'unknown', evidence: [] }
    if (ok) {
      entry.status = 'verified'
      delete entry.reason
    } else if (entry.status !== 'verified') entry.status = 'unknown'
    if (!ok && !entry.reason) entry.reason = content.slice(0, 180)
    if (evidence && !entry.evidence.includes(evidence)) {
      entry.evidence = [...entry.evidence, evidence].slice(-4)
    }
    state.layers[layer] = entry
    appendRunEvent(db, runId, 'investigation_layer', {
      layer,
      status: entry.status,
      evidence: entry.evidence.length,
      ...(entry.reason ? { reason: entry.reason } : {}),
    })
  }
  if (gap) {
    const layer = layers[0] ?? ''
    if (!state.gaps.some((item) => item.layer === layer && item.reason === content.slice(0, 200))) {
      state.gaps.push({ layer, reason: content.slice(0, 200) })
      appendRunEvent(db, runId, 'capability_gap', {
        layer,
        reason: content.slice(0, 200),
      })
    }
  }
  state.updated_at = new Date().toISOString()
  saveExtensionPayload(
    db,
    'runs',
    runId,
    INVESTIGATION_NAMESPACE,
    state as unknown as Record<string, unknown>,
  )
}
