/* 会话消息视口：每个保活会话一份，隐藏时保留 DOM 与滚动位置。 */

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react'

import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { SCROLL_BOTTOM_THRESHOLD, type ConversationTurn } from './shared'
import {
  buildTurnViewData,
  turnsFromSnapshot,
  type PaneSnapshot,
  type TurnViewData,
} from './sessionTurns'

export const LIVE_RUN_ITEM_ID = -1
export const LIVE_STREAM_ITEM_ID = -2

type ListItem = ConversationTurn | { userId: number; live: 'run' | 'stream' }

export type ViewportApi = {
  scrollToMessage: (messageId: number) => boolean
}

function SessionMessageViewportInner({
  sessionId,
  active,
  settling,
  snapshot,
  turns,
  view,
  messagesCount,
  streamActivity,
  liveRunNode,
  liveStreamNode,
  setupBanner,
  welcomeNode,
  renderTurnItem,
  stickToBottomRef,
  onActiveScrollerChange,
  onScroll,
  registerApi,
}: {
  sessionId: string
  active: boolean
  /** 会话数据正在加载且尚未结算，先遮住列表 */
  settling: boolean
  /** 隐藏视图用离开时的数据快照继续渲染 */
  snapshot: PaneSnapshot | null
  turns: ConversationTurn[]
  view: TurnViewData
  messagesCount: number
  streamActivity: boolean
  liveRunNode: ReactNode | null
  liveStreamNode: ReactNode | null
  setupBanner: ReactNode
  welcomeNode: ReactNode
  renderTurnItem: (turn: ConversationTurn, view: TurnViewData) => ReactNode
  stickToBottomRef: MutableRefObject<boolean>
  onActiveScrollerChange: (sessionId: string, element: HTMLDivElement | null) => void
  onScroll: () => void
  registerApi: (sessionId: string, api: ViewportApi | null) => void
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
  const [flowElement, setFlowElement] = useState<HTMLDivElement | null>(null)
  const virtuosoRef = useRef<VirtuosoHandle | null>(null)
  const settledRef = useRef(false)
  const settlingRef = useRef(false)
  const settleGenerationRef = useRef(0)
  const savedDistanceRef = useRef<number | null>(null)
  const activeRef = useRef(active)

  useEffect(() => {
    activeRef.current = active
  }, [active])

  // 隐藏视图用离开时的快照渲染，活动视图直接用实时数据
  const snapshotTurns = useMemo(
    () => (active || !snapshot ? [] : turnsFromSnapshot(snapshot)),
    [active, snapshot],
  )
  const snapshotView = useMemo<TurnViewData>(
    () =>
      buildTurnViewData(snapshot ?? { messages: [], runs: [], runEventHistory: {} }),
    [snapshot],
  )

  const effectiveTurns = active ? turns : snapshotTurns
  const effectiveView = active ? view : snapshotView

  const items = useMemo(() => {
    const list: ListItem[] = [...effectiveTurns]
    if (active && liveRunNode) {
      list.push({ userId: LIVE_RUN_ITEM_ID, live: 'run' })
    }
    if (active && liveStreamNode) {
      list.push({ userId: LIVE_STREAM_ITEM_ID, live: 'stream' })
    }
    return list
  }, [active, effectiveTurns, liveRunNode, liveStreamNode])

  const itemsRef = useRef(items)
  itemsRef.current = items

  const attachScroller = useCallback((element: HTMLDivElement | null) => {
    scrollerRef.current = element
    setScrollElement((prev) => (prev === element ? prev : element))
  }, [])

  const attachFlow = useCallback((element: HTMLDivElement | null) => {
    setFlowElement((prev) => (prev === element ? prev : element))
  }, [])

  // 全局滚动状态只描述当前会话，隐藏视图的滚动（内容增长、夹取）不能上报
  const handleScroll = useCallback(() => {
    if (!activeRef.current) return
    onScroll()
  }, [onScroll])

  const scrollToMessage = useCallback((messageId: number) => {
    const index = itemsRef.current.findIndex(
      (item) =>
        !('live' in item) &&
        (item.user.id === messageId ||
          item.interjections.some((entry) => entry.id === messageId) ||
          item.assistants.some((entry) => entry.id === messageId) ||
          item.runs.some((entry) =>
            entry.assistants.some((assistant) => assistant.id === messageId),
          )),
    )
    if (index < 0) return false
    virtuosoRef.current?.scrollToIndex({ index, align: 'center' })
    return true
  }, [])

  const renderItem = useCallback(
    (item: ListItem) => (
      <div className="messages-list-item">
        {'live' in item
          ? item.live === 'run'
            ? liveRunNode
            : liveStreamNode
          : renderTurnItem(item, effectiveView)}
      </div>
    ),
    [effectiveView, liveRunNode, liveStreamNode, renderTurnItem],
  )

  // 首次有内容：隐藏列表 → 等高度静默 → 一次性落底 → 显示
  const [listSettling, setListSettling] = useState(false)
  const contentCount = items.length
  useLayoutEffect(() => {
    if (!active) {
      settlingRef.current = false
      setListSettling(false)
      return
    }
    if (contentCount === 0) {
      settlingRef.current = false
      setListSettling(false)
      return
    }
    // 已结算且没有进行中的结算：内容增长不再重新隐藏列表
    if (settledRef.current && !settlingRef.current) return
    settledRef.current = true
    settlingRef.current = true
    setListSettling(true)
    const generation = settleGenerationRef.current + 1
    settleGenerationRef.current = generation
    stickToBottomRef.current = true
    const startedAt = performance.now()
    let lastHeight = -1
    let lastChangeAt = startedAt
    let frames = 0
    let raf = 0
    const finish = () => {
      if (settleGenerationRef.current !== generation) return
      const element = scrollerRef.current
      if (element) element.scrollTop = element.scrollHeight
      virtuosoRef.current?.scrollToIndex({
        index: 'LAST',
        align: 'end',
        behavior: 'auto',
      })
      settlingRef.current = false
      setListSettling(false)
    }
    const tick = () => {
      if (settleGenerationRef.current !== generation) return
      frames += 1
      const element = scrollerRef.current
      const height = element?.scrollHeight ?? 0
      const now = performance.now()
      if (height > 0 && height !== lastHeight) lastChangeAt = now
      lastHeight = height
      const elapsed = now - startedAt
      const quiet = now - lastChangeAt
      // 高度静默 120ms 才显示：覆盖 Markdown/运行步骤的延迟渲染，避免显示后再长高
      if ((height > 0 && quiet >= 120 && elapsed >= 100) || frames >= 36) {
        finish()
        return
      }
      raf = window.requestAnimationFrame(tick)
    }
    raf = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(raf)
  }, [active, contentCount, stickToBottomRef])

  // 隐藏时记录离底距离，再次显示时按同一距离恢复，避免回到顶部
  useLayoutEffect(() => {
    const element = scrollerRef.current
    if (!element) return
    if (!active) {
      savedDistanceRef.current =
        element.scrollHeight - element.scrollTop - element.clientHeight
      return
    }
    const saved = savedDistanceRef.current
    savedDistanceRef.current = null
    if (saved === null || !settledRef.current) return
    const atBottom = saved <= SCROLL_BOTTOM_THRESHOLD
    stickToBottomRef.current = atBottom
    const apply = () => {
      const node = scrollerRef.current
      if (!node || !activeRef.current) return false
      node.scrollTop = atBottom
        ? node.scrollHeight
        : Math.max(0, node.scrollHeight - node.clientHeight - saved)
      return true
    }
    apply()
    // 快照切回实时数据、懒加载 Markdown 会在恢复之后再撑高内容，短窗口内继续修正
    let frames = 0
    let raf = 0
    const tick = () => {
      frames += 1
      if (frames > (atBottom ? 30 : 6)) return
      if (atBottom && !stickToBottomRef.current) return
      if (!apply()) return
      raf = window.requestAnimationFrame(tick)
    }
    raf = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(raf)
  }, [active, stickToBottomRef])

  // 字体、懒加载 Markdown 等会在首帧之后撑高内容；跟随状态下补到底部
  useEffect(() => {
    if (!flowElement || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (!activeRef.current) return
      const element = scrollerRef.current
      if (!element) return
      if (stickToBottomRef.current) {
        element.scrollTop = element.scrollHeight
      } else {
        // 未跟随时内容变高，按钮/历史位置也要同步（没有滚动事件）
        onScroll()
      }
    })
    observer.observe(flowElement)
    return () => observer.disconnect()
  }, [flowElement, onScroll, stickToBottomRef])

  // 只有当前会话接管全局滚动状态与定位接口
  useLayoutEffect(() => {
    if (!active) return
    onActiveScrollerChange(sessionId, scrollerRef.current)
    registerApi(sessionId, { scrollToMessage })
    return () => {
      onActiveScrollerChange(sessionId, null)
      registerApi(sessionId, null)
    }
  }, [
    active,
    onActiveScrollerChange,
    registerApi,
    scrollToMessage,
    sessionId,
  ])

  // 隐藏视图用快照里的消息数判断空会话，流式内容只属于当前会话
  const ownMessagesCount = active ? messagesCount : snapshot?.messages.length ?? 0
  const showWelcome =
    ownMessagesCount === 0 && items.length === 0 && (!active || !streamActivity)

  const hideList = active && (listSettling || settling)

  return (
    <div
      className={`session-view${active ? '' : ' is-hidden'}`}
      aria-hidden={active ? undefined : true}
    >
      <div className="messages-scroll" ref={attachScroller} onScroll={handleScroll}>
        <div className="messages-flow" ref={attachFlow}>
          {showWelcome ? (
            <div className="messages-inner">
              {setupBanner}
              {welcomeNode}
            </div>
          ) : (
            <div
              className="messages-list"
              style={hideList ? { visibility: 'hidden' } : undefined}
            >
              {setupBanner && (
                <div className="messages-list-header">{setupBanner}</div>
              )}
              {scrollElement ? (
                <Virtuoso
                  key={sessionId}
                  ref={virtuosoRef}
                  data={items}
                  customScrollParent={scrollElement}
                  computeItemKey={(_, item) => item.userId}
                  itemContent={(_, item) => renderItem(item)}
                  initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
                  increaseViewportBy={{ top: 600, bottom: 600 }}
                />
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export const SessionMessageViewport = memo(
  SessionMessageViewportInner,
  (prev, next) => {
    // 后台保活面板不可见时跳过重绘，避免当前会话每次按键或流式分片带动 7 个隐藏视口全量重渲染。
    if (!prev.active && !next.active) {
      return prev.sessionId === next.sessionId && prev.snapshot === next.snapshot
    }
    return false
  },
)
