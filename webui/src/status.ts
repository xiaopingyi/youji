export const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'budget_exceeded'])
export const ACTIVE_STATUSES = new Set([
  'queued',
  'running',
  'waiting_approval',
  'waiting_client_tool',
])

export const STATUS_TEXT: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '等待审批',
  waiting_client_tool: '等待客户端工具',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  budget_exceeded: '预算停止',
  interjected: '已插话',
}

export const SESSION_STATUS_TEXT: Record<string, string> = {
  ...STATUS_TEXT,
  waiting_client_tool: '等待工具',
}

export const STATUS_COLOR: Record<string, string> = {
  queued: 'default',
  running: 'processing',
  waiting_approval: 'warning',
  waiting_client_tool: 'warning',
  succeeded: 'success',
  failed: 'error',
  cancelled: 'default',
  budget_exceeded: 'warning',
  interjected: 'default',
}

const formatCache = new Map<string, string>()

function cachedFormat(key: string, build: () => string) {
  const hit = formatCache.get(key)
  if (hit !== undefined) return hit
  const text = build()
  if (formatCache.size > 2000) formatCache.clear()
  formatCache.set(key, text)
  return text
}

export function formatTime(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return cachedFormat(`dt:${value}`, () => date.toLocaleString('zh-CN', { hour12: false }))
}

export function formatMessageTime(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const now = new Date()
  const clock = cachedFormat(`clock:${value}`, () =>
    date.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }),
  )
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return clock
  const monthDay = `${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')}`
  if (date.getFullYear() === now.getFullYear()) return `${monthDay} ${clock}`
  return `${date.getFullYear()}-${monthDay} ${clock}`
}

export function formatSessionTime(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return cachedFormat(`clock:${value}`, () =>
      date.toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }),
    )
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  }
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** 会话列表右侧的相对时间：刚刚 / 12分钟前 / 3小时前 / 2天前 */
export function formatRelativeTime(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const diff = Date.now() - date.getTime()
  if (diff < 60_000) return '刚刚'
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return `${minutes}分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}天前`
  return formatSessionTime(value)
}
