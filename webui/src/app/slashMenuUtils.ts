export type SlashTabKey = 'recent' | 'expert' | 'skill' | 'mcp' | 'command'

export interface SlashTabMeta {
  key: SlashTabKey
  label: string
}

export const SLASH_TABS: SlashTabMeta[] = [
  { key: 'recent', label: '最近使用' },
  { key: 'expert', label: '专家' },
  { key: 'skill', label: '技能' },
  { key: 'mcp', label: '连接器' },
  { key: 'command', label: '命令' },
]

export interface SlashToken {
  start: number
  end: number
  query: string
}

export interface RecentSlashEntry {
  kind: Exclude<SlashTabKey, 'recent'>
  id: string
}

const RECENT_STORAGE_KEY = 'ops-agent.slash-recent.v1'
const MAX_RECENT = 12

/**
 * 检测光标处是否处于 `/` 快捷触发态：
 * 仅在行首或空白字符后输入 `/` 时触发，避免 URL（https://...）或路径（/etc/nginx）误触发。
 */
export function extractSlashToken(text: string, cursor: number): SlashToken | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length))
  let pos = safeCursor - 1
  while (pos >= 0) {
    const ch = text[pos]!
    if (ch === '/') {
      const prev = pos > 0 ? text[pos - 1]! : ''
      if (pos === 0 || /\s/.test(prev)) {
        const query = text.slice(pos + 1, safeCursor)
        // 如果查询里包含第二个 `/`，大概率是在输入文件系统路径（如 /var/log），关闭面板
        if (query.includes('/')) return null
        return { start: pos, end: safeCursor, query }
      }
      return null
    }
    if (/\s/.test(ch)) return null
    pos -= 1
  }
  return null
}

/** 选中快捷项后移除输入框中的 `/query` 片段，保留其余文本与合理空格。 */
export function stripSlashToken(
  text: string,
  token: { start: number; end: number },
): { text: string; cursor: number } {
  const before = text.slice(0, token.start)
  const after = text.slice(token.end)
  const needsTrimmedSpace = before.endsWith(' ') && after.startsWith(' ')
  const nextAfter = needsTrimmedSpace ? after.slice(1) : after
  const combined = `${before}${nextAfter}`
  return { text: combined, cursor: before.length }
}

export function loadRecentSlashItems(): RecentSlashEntry[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is RecentSlashEntry =>
        Boolean(item) &&
        typeof item === 'object' &&
        (item.kind === 'expert' ||
          item.kind === 'skill' ||
          item.kind === 'mcp' ||
          item.kind === 'command') &&
        typeof item.id === 'string' &&
        item.id.length > 0,
    )
  } catch {
    return []
  }
}

export function recordRecentSlashItem(entry: RecentSlashEntry): RecentSlashEntry[] {
  const existing = loadRecentSlashItems().filter(
    (item) => !(item.kind === entry.kind && item.id === entry.id),
  )
  const next = [entry, ...existing].slice(0, MAX_RECENT)
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // 隐私模式下忽略 localStorage 限制
    }
  }
  return next
}
