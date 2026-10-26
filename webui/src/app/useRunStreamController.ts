/* 运行事件流：SSE 订阅、客户端工具回传与终态刷新。 */

import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'

import { api, type MessageInfo, type RunEventInfo, type RunInfo } from '../api'
import { ACTIVE_STATUSES, TERMINAL_STATUSES } from '../status'
import {
  CLIENT_TOOL_HANDLERS,
  EVENT_KINDS,
  reportClientToolResult,
} from './shared'

export function useRunStreamController({
  esRef,
  handledClientCalls,
  activeSessionIdRef,
  setActiveRun,
  setEvents,
  setStreamText,
  setThinkingText,
  setBusy,
  setRuns,
  setMessages,
  markSessionRead,
  refreshSessionContext,
  refreshSessions,
}: {
  esRef: MutableRefObject<EventSource | null>
  handledClientCalls: MutableRefObject<Set<string>>
  activeSessionIdRef: MutableRefObject<string | null>
  setActiveRun: Dispatch<SetStateAction<RunInfo | null>>
  setEvents: Dispatch<SetStateAction<RunEventInfo[]>>
  setStreamText: Dispatch<SetStateAction<string>>
  setThinkingText: Dispatch<SetStateAction<string>>
  setBusy: Dispatch<SetStateAction<boolean>>
  setRuns: Dispatch<SetStateAction<RunInfo[]>>
  setMessages: Dispatch<SetStateAction<MessageInfo[]>>
  markSessionRead: (sessionId: string) => Promise<void>
  refreshSessionContext: (sessionId: string) => Promise<void>
  refreshSessions: () => Promise<unknown>
}) {
  const showRun = useCallback((run: RunInfo) => {
    esRef.current?.close()
    handledClientCalls.current = new Set()
    setActiveRun(run)
    setEvents([])
    setStreamText('')
    setThinkingText('')
    setBusy(ACTIVE_STATUSES.has(run.status))
    const es = new EventSource(api.eventsUrl(run.id))
    esRef.current = es
    for (const kind of EVENT_KINDS) {
      es.addEventListener(kind, (rawEvent) => {
        const event = rawEvent as MessageEvent
        let payload: Record<string, unknown> = {}
        try {
          payload = JSON.parse(event.data) as Record<string, unknown>
        } catch {
          payload = {}
        }
        if (kind === 'assistant_delta') {
          if (!TERMINAL_STATUSES.has(run.status)) {
            setStreamText(String(payload.content ?? ''))
          }
          return
        }
        if (kind === 'assistant_thinking') {
          if (!TERMINAL_STATUSES.has(run.status)) {
            setThinkingText(String(payload.content ?? ''))
          }
          return
        }
        const seq = Number(event.lastEventId) || 0
        setEvents((prev) =>
          prev.some((item) => item.seq === seq) ? prev : [...prev, { seq, kind, payload }],
        )
        if (kind === 'client_tool_required') {
          const callId = String(payload.call_id ?? '')
          const toolName = String(payload.tool ?? '')
          if (!callId || handledClientCalls.current.has(callId)) return
          handledClientCalls.current.add(callId)
          const handler = CLIENT_TOOL_HANDLERS[toolName]
          if (!handler) {
            reportClientToolResult(
              run.id,
              callId,
              `客户端未注册工具：${toolName}`,
              true,
            )
            return
          }
          const arguments_ =
            payload.arguments && typeof payload.arguments === 'object'
              ? (payload.arguments as Record<string, unknown>)
              : {}
          void handler(arguments_)
            .then((content) =>
              reportClientToolResult(run.id, callId, content, false),
            )
            .catch((error: unknown) =>
              reportClientToolResult(run.id, callId, String(error), true),
            )
        }
        if (kind === 'status') {
          const status = String(payload.status ?? '')
          setActiveRun((prev) => (prev && prev.id === run.id ? { ...prev, status } : prev))
          setRuns((prev) => prev.map((item) => (item.id === run.id ? { ...item, status } : item)))
          if (TERMINAL_STATUSES.has(status)) {
            es.close()
            setBusy(false)
            void api.listMessages(run.session_id).then((list) => {
              setMessages(list)
              setStreamText('')
              setThinkingText('')
            })
            void api.listRuns(run.session_id).then(setRuns)
            void refreshSessionContext(run.session_id)
            void refreshSessions()
            if (
              activeSessionIdRef.current === run.session_id &&
              document.visibilityState === 'visible'
            ) {
              void markSessionRead(run.session_id)
            }
          }
        }
      })
    }
  }, [
    markSessionRead,
    refreshSessionContext,
    refreshSessions,
  ])

  return { showRun }
}
