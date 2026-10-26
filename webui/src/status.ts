export const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled'])
export const ACTIVE_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'waiting_client_tool'])

export const STATUS_TEXT: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '等待审批',
  waiting_client_tool: '等待客户端工具',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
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
  interjected: 'default',
}

export function formatTime(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

export function formatMessageTime(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const now = new Date()
  const clock = date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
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
    return date.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  }
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
