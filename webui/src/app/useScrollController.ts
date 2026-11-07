/* 消息区滚动、贴底与历史定位。 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'

import { SCROLL_BOTTOM_THRESHOLD } from './shared'

export function useScrollController({
  activeSessionId,
  settingsOpen,
  composerHeight,
}: {
  activeSessionId: string | null
  settingsOpen: boolean
  composerHeight: number
}) {
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const [historyActiveId, setHistoryActiveId] = useState<number | null>(null)
  const [historyLocatedId, setHistoryLocatedId] = useState<number | null>(null)
  const [historyPreviewId, setHistoryPreviewId] = useState<number | null>(null)
  const messagesScrollRef = useRef<HTMLDivElement | null>(null)
  const lastMessagesScrollRef = useRef<{
    sessionId: string | null
    top: number
    height: number
    atBottom: boolean
  } | null>(null)
  const stickToBottomRef = useRef(true)
  const historyLocateTimerRef = useRef<number | null>(null)
  const historyTurnCountRef = useRef(0)
  const scrollFrameRef = useRef(0)
  const lastUpwardAtRef = useRef(0)
  const interactingRef = useRef(false)
  const intentCleanupRef = useRef<(() => void) | null>(null)
  const activeSessionRef = useRef(activeSessionId)

  useEffect(() => {
    activeSessionRef.current = activeSessionId
  }, [activeSessionId])

  // 上滑意图必须在事件里立刻记录：流式输出时内容增长会触发追底，
  // 如果等 rAF 里比较 scrollTop，滚动可能已经被拉回底部，判断不出用户上滑
  const markUpwardIntent = useCallback(() => {
    lastUpwardAtRef.current = Date.now()
    if (stickToBottomRef.current) {
      stickToBottomRef.current = false
      setShowScrollToBottom(true)
    }
  }, [])

  const clearUpwardIntent = useCallback(() => {
    lastUpwardAtRef.current = 0
  }, [])

  const bindScrollIntent = useCallback(
    (element: HTMLElement | null) => {
      intentCleanupRef.current?.()
      intentCleanupRef.current = null
      if (!element) return
      let touchY: number | null = null
      const onWheel = (event: WheelEvent) => {
        if (event.deltaY < 0) markUpwardIntent()
        else clearUpwardIntent()
      }
      const onTouchStart = (event: TouchEvent) => {
        touchY = event.touches[0]?.clientY ?? null
      }
      const onTouchMove = (event: TouchEvent) => {
        const y = event.touches[0]?.clientY
        if (y != null && touchY != null && y > touchY + 1) markUpwardIntent()
        touchY = y ?? null
      }
      const onKeyDown = (event: KeyboardEvent) => {
        if (
          event.key === 'PageUp' ||
          event.key === 'ArrowUp' ||
          event.key === 'Home'
        ) {
          markUpwardIntent()
        }
      }
      const onPointerDown = () => {
        interactingRef.current = true
      }
      const onPointerUp = () => {
        // 松手后仍可能有余量滚动，用 upwardRecent 的时间窗兜住
        interactingRef.current = false
      }
      element.addEventListener('wheel', onWheel, { passive: true })
      element.addEventListener('touchstart', onTouchStart, { passive: true })
      element.addEventListener('touchmove', onTouchMove, { passive: true })
      element.addEventListener('keydown', onKeyDown)
      element.addEventListener('pointerdown', onPointerDown)
      element.addEventListener('pointerup', onPointerUp)
      element.addEventListener('pointercancel', onPointerUp)
      intentCleanupRef.current = () => {
        element.removeEventListener('wheel', onWheel)
        element.removeEventListener('touchstart', onTouchStart)
        element.removeEventListener('touchmove', onTouchMove)
        element.removeEventListener('keydown', onKeyDown)
        element.removeEventListener('pointerdown', onPointerDown)
        element.removeEventListener('pointerup', onPointerUp)
        element.removeEventListener('pointercancel', onPointerUp)
      }
    },
    [clearUpwardIntent, markUpwardIntent],
  )

  useEffect(
    () => () => {
      intentCleanupRef.current?.()
      intentCleanupRef.current = null
    },
    [],
  )

  const updateScrollState = useCallback(() => {
    const element = messagesScrollRef.current
    if (!element) return
    const distance =
      element.scrollHeight - element.scrollTop - element.clientHeight
    const atBottom = distance <= SCROLL_BOTTOM_THRESHOLD
    const recorded = lastMessagesScrollRef.current
    // 保活视图各自都会上报滚动，只有同一会话的采样才能拿来比较
    const previous =
      recorded && recorded.sessionId === activeSessionId ? recorded : null
    const previousTop = previous?.top
    const movedDown =
      previousTop !== undefined && element.scrollTop > previousTop + 1
    const movingUp =
      previousTop !== undefined && element.scrollTop < previousTop - 1
    // 虚拟列表重新测量条目时会补偿 scrollTop，这会被误判成用户上滑并把跟随状态关掉；
    // 只有「总高度不变 + 指针按在容器里」的上滑才算手势，滚轮/触摸/键盘另有 markUpwardIntent
    const heightStable =
      previous !== null && Math.abs(element.scrollHeight - previous.height) <= 1
    const gestureUp = movingUp && heightStable && interactingRef.current
    if (gestureUp) lastUpwardAtRef.current = Date.now()
    const upwardRecent = Date.now() - lastUpwardAtRef.current < 600
    if (gestureUp || upwardRecent) {
      stickToBottomRef.current = false
    } else if (atBottom && movedDown) {
      stickToBottomRef.current = true
    }
    // 只要离开底部就显示「回到底部」按钮；不受跟随状态影响
    setShowScrollToBottom(!atBottom)
    lastMessagesScrollRef.current = {
      sessionId: activeSessionId,
      top: element.scrollTop,
      height: element.scrollHeight,
      atBottom,
    }

    const userRows = element.querySelectorAll<HTMLElement>(
      '[data-message-role="user"][data-message-id]',
    )
    if (userRows.length === 0) {
      setHistoryActiveId((prev) => (prev === null ? prev : null))
      return
    }
    const anchor =
      element.getBoundingClientRect().top +
      Math.min(140, element.clientHeight * 0.22)
    let nextId = Number(userRows[0].dataset.messageId)
    userRows.forEach((row) => {
      if (row.getBoundingClientRect().top <= anchor) {
        nextId = Number(row.dataset.messageId)
      }
    })
    setHistoryActiveId((prev) => (prev === nextId ? prev : nextId))
  }, [activeSessionId])

  const handleMessagesScroll = useCallback(() => {
    if (scrollFrameRef.current) return
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = 0
      updateScrollState()
    })
  }, [updateScrollState])


  useEffect(
    () => () => {
      if (scrollFrameRef.current) {
        window.cancelAnimationFrame(scrollFrameRef.current)
        scrollFrameRef.current = 0
      }
    },
    [],
  )

  const scrollMessagesToBottom = useCallback(
    (behavior: ScrollBehavior = 'smooth') => {
      const element = messagesScrollRef.current
      if (!element) return
      stickToBottomRef.current = true
      setShowScrollToBottom(false)
      element.scrollTo({ top: element.scrollHeight, behavior })
      if (behavior === 'smooth') {
        window.setTimeout(() => {
          if (!stickToBottomRef.current) return
          element.scrollTop = element.scrollHeight
          setShowScrollToBottom(false)
        }, 450)
      }
    },
    [],
  )

  const jumpToHistoryTurn = useCallback((messageId: number) => {
    const element = messagesScrollRef.current
    if (!element) return
    const target = element.querySelector<HTMLElement>(
      `[data-message-role="user"][data-message-id="${messageId}"]`,
    )
    if (!target) return
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    stickToBottomRef.current = false
    setShowScrollToBottom(true)
    setHistoryActiveId(messageId)
    setHistoryLocatedId(messageId)
    if (historyLocateTimerRef.current) {
      window.clearTimeout(historyLocateTimerRef.current)
    }
    historyLocateTimerRef.current = window.setTimeout(() => {
      setHistoryLocatedId(null)
      historyLocateTimerRef.current = null
    }, 1600)
  }, [])

  // 输入框高度变化或切换会话时补一次贴底；消息增长由组件里的跟随副作用处理
  useEffect(() => {
    const element = messagesScrollRef.current
    if (!element) return
    const frame = window.requestAnimationFrame(() => {
      const distance =
        element.scrollHeight - element.scrollTop - element.clientHeight
      if (stickToBottomRef.current && distance > SCROLL_BOTTOM_THRESHOLD) {
        element.scrollTop = element.scrollHeight
        setShowScrollToBottom(false)
      } else {
        setShowScrollToBottom(distance > SCROLL_BOTTOM_THRESHOLD)
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activeSessionId, composerHeight])

  // 设置页会卸载会话视图，返回时恢复离开前的阅读位置；
  // 切换会话不再恢复旧位置，统一由 App 的待贴底逻辑落到末尾
  useEffect(() => {
    if (settingsOpen) return
    const sessionId = activeSessionRef.current
    const saved = lastMessagesScrollRef.current
    if (!saved || saved.sessionId !== sessionId) return
    const restore = () => {
      const element = messagesScrollRef.current
      if (!element) return
      element.scrollTop = saved.atBottom
        ? element.scrollHeight
        : Math.min(saved.top, element.scrollHeight)
      stickToBottomRef.current = saved.atBottom
      setShowScrollToBottom(!saved.atBottom)
    }
    restore()
    let second = 0
    const first = window.requestAnimationFrame(() => {
      restore()
      second = window.requestAnimationFrame(restore)
    })
    return () => {
      window.cancelAnimationFrame(first)
      window.cancelAnimationFrame(second)
    }
  }, [settingsOpen])

  return {
    showScrollToBottom,
    setShowScrollToBottom,
    historyActiveId,
    setHistoryActiveId,
    historyLocatedId,
    setHistoryLocatedId,
    historyPreviewId,
    setHistoryPreviewId,
    messagesScrollRef,
    lastMessagesScrollRef,
    stickToBottomRef,
    historyLocateTimerRef,
    historyTurnCountRef,
    handleMessagesScroll,
    bindScrollIntent,
    scrollMessagesToBottom,
    jumpToHistoryTurn,
  }
}
