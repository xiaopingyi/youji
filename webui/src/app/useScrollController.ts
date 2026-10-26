/* 消息区滚动、贴底与历史定位。 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'

import type { MessageInfo } from '../api'
import { SCROLL_BOTTOM_THRESHOLD } from './shared'

export function useScrollController({
  activeSessionId,
  settingsOpen,
  composerHeight,
  messages,
  streamText,
  thinkingText,
}: {
  activeSessionId: string | null
  settingsOpen: boolean
  composerHeight: number
  messages: MessageInfo[]
  streamText: string
  thinkingText: string
}) {
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const [historyActiveId, setHistoryActiveId] = useState<number | null>(null)
  const [historyLocatedId, setHistoryLocatedId] = useState<number | null>(null)
  const [historyPreviewId, setHistoryPreviewId] = useState<number | null>(null)
  const messagesScrollRef = useRef<HTMLDivElement | null>(null)
  const lastMessagesScrollRef = useRef<{
    sessionId: string | null
    top: number
    atBottom: boolean
  } | null>(null)
  const stickToBottomRef = useRef(true)
  const historyLocateTimerRef = useRef<number | null>(null)
  const historyTurnCountRef = useRef(0)

  const handleMessagesScroll = useCallback(() => {
    const element = messagesScrollRef.current
    if (!element) return
    const distance =
      element.scrollHeight - element.scrollTop - element.clientHeight
    const atBottom = distance <= SCROLL_BOTTOM_THRESHOLD
    stickToBottomRef.current = atBottom
    setShowScrollToBottom(!atBottom)
    lastMessagesScrollRef.current = {
      sessionId: activeSessionId,
      top: element.scrollTop,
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
          const distance =
            element.scrollHeight - element.scrollTop - element.clientHeight
          if (distance <= 120) element.scrollTop = element.scrollHeight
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

  useEffect(() => {
    stickToBottomRef.current = true
    setShowScrollToBottom(false)
    const element = messagesScrollRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [activeSessionId])

  useEffect(() => {
    const element = messagesScrollRef.current
    if (!element) return
    const frame = window.requestAnimationFrame(() => {
      const distance =
        element.scrollHeight - element.scrollTop - element.clientHeight
      if (stickToBottomRef.current) {
        element.scrollTop = element.scrollHeight
        setShowScrollToBottom(false)
      } else {
        setShowScrollToBottom(distance > SCROLL_BOTTOM_THRESHOLD)
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activeSessionId, composerHeight, messages, streamText, thinkingText])

  // 设置页会卸载会话视图，返回时恢复离开前的阅读位置
  useEffect(() => {
    if (settingsOpen) return
    const saved = lastMessagesScrollRef.current
    if (!saved || saved.sessionId !== activeSessionId) return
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
  }, [settingsOpen, activeSessionId])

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
    scrollMessagesToBottom,
    jumpToHistoryTurn,
  }
}
