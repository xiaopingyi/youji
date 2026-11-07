/* 保活会话：最近查看过的会话按最近激活时间保留，主窗口跨重启恢复最后查看的会话。 */

export type KeepAliveSession = {
  id: string
  title: string
  lastActiveAt: number
}

export const KEEP_ALIVE_LIMIT = 8

// 超过阈值的会话不再保活：大会话的视图重建成本低于长期驻留的内存代价
export const KEEP_ALIVE_MAX_MESSAGES = 300
export const KEEP_ALIVE_MAX_EVENTS = 5000

export function isKeepAliveEligible(snapshot: {
  messages: unknown[]
  runEventHistory: Record<string, unknown[]>
}): boolean {
  if (snapshot.messages.length > KEEP_ALIVE_MAX_MESSAGES) return false
  let events = 0
  for (const events_of_run of Object.values(snapshot.runEventHistory)) {
    events += events_of_run.length
    if (events > KEEP_ALIVE_MAX_EVENTS) return false
  }
  return true
}

const STORAGE_KEY = 'ops-agent.session-keep-alive.v1'

type StoredKeepAlive = {
  sessions: KeepAliveSession[]
  activeId: string | null
}

function keepAliveStorage(): Storage | null {
  try {
    // 子窗口（?session=）各自独立，避免覆盖主窗口的保活列表
    const childWindow = new URLSearchParams(window.location.search).has('session')
    return childWindow ? window.sessionStorage : window.localStorage
  } catch {
    return null
  }
}

export function loadKeepAlive(): StoredKeepAlive {
  const storage = keepAliveStorage()
  if (!storage) return { sessions: [], activeId: null }
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (!raw) return { sessions: [], activeId: null }
    const parsed = JSON.parse(raw) as Partial<StoredKeepAlive>
    const sessions = Array.isArray(parsed.sessions)
      ? parsed.sessions
          .filter((item) => Boolean(item && typeof item.id === 'string'))
          .map((item) => ({
            id: item.id,
            title: String(item.title || ''),
            lastActiveAt: Number(item.lastActiveAt) || 0,
          }))
      : []
    return {
      sessions: sessions.slice(-KEEP_ALIVE_LIMIT),
      activeId: typeof parsed.activeId === 'string' ? parsed.activeId : null,
    }
  } catch {
    return { sessions: [], activeId: null }
  }
}

export function saveKeepAlive(
  sessions: KeepAliveSession[],
  activeId: string | null,
): void {
  const storage = keepAliveStorage()
  if (!storage) return
  try {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({ sessions: sessions.slice(-KEEP_ALIVE_LIMIT), activeId }),
    )
  } catch {
    // 存储不可用时只影响恢复，不影响当前会话
  }
}
