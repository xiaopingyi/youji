export type DeviceRole = 'admin' | 'operator' | 'viewer'

export const ROLE_LABELS: Record<DeviceRole, string> = {
  admin: '管理员',
  operator: '可执行',
  viewer: '只读',
}

export const ROLE_HINTS: Record<DeviceRole, string> = {
  admin: '可管理设备与全部配置',
  operator: '可执行命令，写操作仍需审批',
  viewer: '只能查看，不能执行或修改',
}

export const ROLE_OPTIONS = (Object.keys(ROLE_LABELS) as DeviceRole[]).map((role) => ({
  value: role,
  label: ROLE_LABELS[role],
}))

/** 与后端 requestCode 保持一致：从请求 id 派生 6 位配对码（ABC-DEF）。 */
export function pairingCode(requestId: string): string {
  const raw = requestId
    .replace(/^req_/i, '')
    .replace(/[^a-z0-9]/gi, '')
    .toUpperCase()
  const tail = raw.slice(-6).padStart(6, '0')
  return `${tail.slice(0, 3)}-${tail.slice(3)}`
}

export function normalizeServerUrl(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

export function isValidServerUrl(value: string): boolean {
  const normalized = normalizeServerUrl(value)
  if (!/^https?:\/\//i.test(normalized)) return false
  try {
    const parsed = new URL(normalized)
    return Boolean(parsed.hostname)
  } catch {
    return false
  }
}

export function platformLabel(platform: string | null): string {
  switch (platform) {
    case 'ios':
      return 'iPhone / iPad'
    case 'android':
      return 'Android'
    case 'macos':
      return 'macOS'
    case 'windows':
      return 'Windows'
    case 'linux':
      return 'Linux'
    case 'web':
      return '浏览器'
    default:
      return '未知平台'
  }
}

export function relativeTime(iso: string): string {
  const value = Date.parse(iso)
  if (!Number.isFinite(value)) return '—'
  const delta = Date.now() - value
  if (delta < 60_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
  return `${Math.floor(delta / 86_400_000)} 天前`
}
