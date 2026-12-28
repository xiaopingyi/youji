import { ACTIVE_STATUSES } from '../status'

export function errorProbeResult(message: string): DesktopConnectionProbeResult {
  return {
    state: 'error',
    reachable: false,
    authenticated: null,
    bootstrapped: null,
    deviceCount: null,
    status: null,
    message,
  }
}

export type ProbeTone = 'ok' | 'warn' | 'error' | 'muted'

export interface ProbeToneInfo {
  tone: ProbeTone
  label: string
  detail: string
}

export function probeStateTone(
  result: DesktopConnectionProbeResult | null | undefined,
): ProbeToneInfo {
  if (!result) return { tone: 'muted', label: '未检测', detail: '' }
  switch (result.state) {
    case 'ok':
      return { tone: 'ok', label: '在线', detail: '凭证有效' }
    case 'unauthorized':
      return {
        tone: 'error',
        label: '凭证失效',
        detail: result.message || '设备凭证无效或已撤销，切换后需重新授权',
      }
    case 'needs-auth':
      return {
        tone: 'warn',
        label: '未授权',
        detail: '切换后需申请接入并由管理员批准',
      }
    case 'uninitialized':
      return {
        tone: 'warn',
        label: '待初始化',
        detail: '服务器尚未绑定设备，切换后需初始化令牌',
      }
    case 'unreachable':
      return {
        tone: 'error',
        label: '无法连接',
        detail: result.message || '请检查地址与网络',
      }
    case 'invalid':
      return {
        tone: 'error',
        label: '地址无效',
        detail: result.message || '该地址不是 YOUJI 服务器',
      }
    default:
      return {
        tone: 'error',
        label: '检测失败',
        detail: result.message || '请稍后重试',
      }
  }
}

export function connectionDisplayName(
  connection: DesktopConnection | null | undefined,
): string {
  if (!connection || connection.mode === 'local') return '本机模式'
  return (
    connection.name ||
    connection.profiles.find((profile) => profile.id === connection.activeProfileId)?.name ||
    '远程服务器'
  )
}

export function connectionShortName(
  connection: DesktopConnection | null | undefined,
): string {
  if (!connection || connection.mode === 'local') return '本机'
  return (
    connection.name ||
    connection.profiles.find((profile) => profile.id === connection.activeProfileId)?.name ||
    '远程'
  )
}

export function isCurrentTarget(
  connection: DesktopConnection | null | undefined,
  target: { kind: 'local' } | { kind: 'profile'; profileId: string },
): boolean {
  if (!connection) return false
  if (target.kind === 'local') return connection.mode === 'local'
  return connection.mode === 'remote' && connection.activeProfileId === target.profileId
}

export function countRunningSessions(
  sessions: Array<{ id: string; last_run_status?: string | null }>,
  activeRun?: { session_id: string; status: string } | null,
): number {
  const ids = new Set<string>()
  for (const session of sessions) {
    if (session.last_run_status && ACTIVE_STATUSES.has(session.last_run_status)) {
      ids.add(session.id)
    }
  }
  if (activeRun && ACTIVE_STATUSES.has(activeRun.status)) {
    ids.add(activeRun.session_id)
  }
  return ids.size
}

export function defaultNameFromUrl(value: string): string {
  try {
    const parsed = new URL(value.trim())
    return parsed.host || value.trim()
  } catch {
    return value.trim() || '远程服务器'
  }
}

let pendingAddProfile = false

export function requestAddConnectionProfile(): void {
  pendingAddProfile = true
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('youji:add-connection-profile'))
  }
}

export function consumeAddConnectionProfile(): boolean {
  const value = pendingAddProfile
  pendingAddProfile = false
  return value
}
