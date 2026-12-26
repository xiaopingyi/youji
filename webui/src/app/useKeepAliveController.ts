/* 会话保活快照与预热控制器：管理最近查看会话的 LRU 缓存、后台预热和会话删除同步。 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'

import {
  api,
  type MessageInfo,
  type RunEventInfo,
  type RunInfo,
  type SessionInfo,
} from '../api'
import {
  KEEP_ALIVE_LIMIT,
  isKeepAliveEligible,
  loadKeepAlive,
  saveKeepAlive,
  type KeepAliveSession,
} from './sessionKeepAlive'

// 会话快照缓存：切回最近看过的会话时直接同步渲染，避免“清空 → 加载 → 补滚动”
export const SESSION_SNAPSHOT_LIMIT = 20
// 启动后预热多少个保活会话（不含当前会话）：切过去时视图已经挂好
const KEEP_ALIVE_PREWARM_LIMIT = 4

export type SessionSnapshot = {
  messages: MessageInfo[]
  runs: RunInfo[]
  runEventHistory: Record<string, RunEventInfo[]>
  runHistoryStatus: Record<string, string>
}

export function useKeepAliveController({
  sessions,
  activeSessionId,
  activeSessionIdRef,
  messages,
  runs,
  runEventHistory,
  runHistoryStatusRef,
}: {
  sessions: SessionInfo[]
  activeSessionId: string | null
  activeSessionIdRef: MutableRefObject<string | null>
  messages: MessageInfo[]
  runs: RunInfo[]
  runEventHistory: Record<string, RunEventInfo[]>
  runHistoryStatusRef: MutableRefObject<Record<string, string>>
}) {
  const [keepAliveSessions, setKeepAliveSessions] = useState<KeepAliveSession[]>(
    () => loadKeepAlive().sessions,
  )
  const [keepAliveSnapshots, setKeepAliveSnapshots] = useState<
    Record<string, SessionSnapshot>
  >({})
  const keepAliveRef = useRef(keepAliveSessions)
  keepAliveRef.current = keepAliveSessions
  const sessionSnapshotRef = useRef(new Map<string, SessionSnapshot>())

  // 当前会话数据变化时写入 LRU 快照缓存
  useEffect(() => {
    if (!activeSessionId) return
    const cache = sessionSnapshotRef.current
    cache.delete(activeSessionId)
    cache.set(activeSessionId, {
      messages,
      runs,
      runEventHistory,
      runHistoryStatus: { ...runHistoryStatusRef.current },
    })
    while (cache.size > SESSION_SNAPSHOT_LIMIT) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }, [activeSessionId, messages, runs, runEventHistory, runHistoryStatusRef])

  // 启动后把最近用过的保活会话预热成隐藏面板：切过去直接是热切换
  const prewarmedRef = useRef(false)
  useEffect(() => {
    if (prewarmedRef.current || !activeSessionId) return
    const targets = keepAliveSessions
      .filter((item) => item.id !== activeSessionId)
      .slice(-KEEP_ALIVE_PREWARM_LIMIT)
    if (targets.length === 0) return
    prewarmedRef.current = true
    let cancelled = false

    const prewarm = async () => {
      for (const target of targets) {
        if (cancelled) return
        // 逐个小间隔加载，避免启动瞬间抢当前会话的请求
        await new Promise((resolve) => setTimeout(resolve, 250))
        try {
          const snapshot = await api.getSessionSnapshot(target.id)
          if (cancelled) return
          const pane: SessionSnapshot = {
            messages: snapshot.messages,
            runs: snapshot.runs,
            runEventHistory: snapshot.run_events,
            runHistoryStatus: Object.fromEntries(
              snapshot.runs.map((run) => [run.id, run.status]),
            ),
          }
          if (!isKeepAliveEligible(pane)) continue
          const cache = sessionSnapshotRef.current
          cache.delete(target.id)
          cache.set(target.id, pane)
          while (cache.size > SESSION_SNAPSHOT_LIMIT) {
            const oldest = cache.keys().next().value
            if (oldest === undefined || oldest === activeSessionIdRef.current) break
            cache.delete(oldest)
          }
          setKeepAliveSnapshots((prev) =>
            prev[target.id] === pane ? prev : { ...prev, [target.id]: pane },
          )
        } catch (error) {
          console.warn('[keep-alive] 预热失败', target.id, error)
        }
      }
    }
    void prewarm()
    return () => {
      cancelled = true
    }
  }, [activeSessionId, activeSessionIdRef, keepAliveSessions])

  useEffect(() => {
    saveKeepAlive(keepAliveSessions, activeSessionId)
  }, [keepAliveSessions, activeSessionId])

  // 标题跟随侧栏同步；会话被删除时丢掉它的保活视图与快照
  useEffect(() => {
    if (sessions.length === 0) return
    const byId = new Map(sessions.map((item) => [item.id, item]))
    setKeepAliveSessions((prev) => {
      const alive = prev.filter((item) => byId.has(item.id))
      const next = alive.map((item) => {
        const title = byId.get(item.id)?.title
        return title && title !== item.title ? { ...item, title } : item
      })
      const same =
        next.length === prev.length &&
        next.every((item, index) => item === prev[index])
      return same ? prev : next
    })
    setKeepAliveSnapshots((prev) => {
      const stale = Object.keys(prev).filter((id) => !byId.has(id))
      if (stale.length === 0) return prev
      const next = { ...prev }
      for (const id of stale) delete next[id]
      return next
    })
  }, [sessions])

  const rememberKeepAlive = useCallback((sessionId: string, title?: string | null) => {
    const prev = keepAliveRef.current
    const existing = prev.find((item) => item.id === sessionId)
    const entry: KeepAliveSession = {
      id: sessionId,
      title: (title || '').trim() || existing?.title || '新会话',
      lastActiveAt: Date.now(),
    }
    let next = existing
      ? prev.map((item) => (item.id === sessionId ? entry : item))
      : [...prev, entry]
    let evicted: string | null = null
    if (next.length > KEEP_ALIVE_LIMIT) {
      // 按最近查看时间淘汰，顺序保持不变
      const victim = next
        .filter((item) => item.id !== sessionId)
        .sort((left, right) => left.lastActiveAt - right.lastActiveAt)[0]
      if (victim) {
        evicted = victim.id
        next = next.filter((item) => item.id !== victim.id)
      }
    }
    keepAliveRef.current = next
    setKeepAliveSessions(next)
    if (evicted) {
      const dropped = evicted
      setKeepAliveSnapshots((snapshots) => {
        if (!(dropped in snapshots)) return snapshots
        const remaining = { ...snapshots }
        delete remaining[dropped]
        return remaining
      })
    }
  }, [])

  const snapshotBeforeLeave = useCallback((previousSessionId: string | null, nextSessionId: string) => {
    if (!previousSessionId || previousSessionId === nextSessionId) return
    const previousSnapshot = sessionSnapshotRef.current.get(previousSessionId)
    const keep = previousSnapshot && isKeepAliveEligible(previousSnapshot)
    setKeepAliveSnapshots((prev) => {
      if (keep) {
        if (prev[previousSessionId] === previousSnapshot) return prev
        return { ...prev, [previousSessionId]: previousSnapshot }
      }
      if (!(previousSessionId in prev)) return prev
      const next = { ...prev }
      delete next[previousSessionId]
      return next
    })
  }, [])

  return {
    keepAliveSessions,
    setKeepAliveSessions,
    keepAliveSnapshots,
    sessionSnapshotRef,
    rememberKeepAlive,
    snapshotBeforeLeave,
  }
}
