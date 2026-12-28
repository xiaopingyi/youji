/* 运行事件流：SSE 订阅、客户端工具回传与终态刷新。 */

import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'

import { api, type MessageInfo, type RunEventInfo, type RunInfo } from '../api'
import { openRunStream } from '../api/runStream'
import type { SseHandle } from '../api/sse'
import { ASK_USER_QUESTION_TOOL } from '../askQuestion'
import { ACTIVE_STATUSES, TERMINAL_STATUSES } from '../status'
import {
  CLIENT_TOOL_HANDLERS,
  EVENT_KINDS,
  reportClientToolResult,
} from './shared'
import { appendUniqueRunEvent } from './sessionRunStore'
import { getStreamText } from './streamStore'

// 状态心跳、用量等穿插事件不切分思考段
const THINKING_NEUTRAL_KINDS = new Set([
  'context_usage',
  'status',
  'plan_updated',
  'approval_decided',
  'context_compacting',
  'context_compacted',
])

export function useRunStreamController({
  esRef,
  handledClientCalls,
  activeSessionIdRef,
  activeRun,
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
  esRef: MutableRefObject<SseHandle | null>
  handledClientCalls: MutableRefObject<Set<string>>
  activeSessionIdRef: MutableRefObject<string | null>
  activeRun: RunInfo | null
  setActiveRun: Dispatch<SetStateAction<RunInfo | null>>
  setEvents: Dispatch<SetStateAction<RunEventInfo[]>>
  setStreamText: (value: string) => void
  setThinkingText: (value: string) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setRuns: Dispatch<SetStateAction<RunInfo[]>>
  setMessages: Dispatch<SetStateAction<MessageInfo[]>>
  markSessionRead: (sessionId: string) => Promise<void>
  refreshSessionContext: (sessionId: string) => Promise<void>
  refreshSessions: () => Promise<unknown>
}) {
  const showRun = useCallback((run: RunInfo, seedEvents?: RunEventInfo[]) => {    // 插话后的排队运行已并入当前执行，没有独立事件流，不能作为当前运行展示
    if (run.status === 'interjected') return
    // 防止异步回调把其它会话的运行挂到当前会话上
    if (
      activeSessionIdRef.current &&
      run.session_id !== activeSessionIdRef.current
    ) {
      return
    }
    // 同一个 Run（例如插话并入当前任务）：保留已输出内容与现有订阅
    if (activeRun?.id === run.id) {
      setBusy(ACTIVE_STATUSES.has(run.status))
      return
    }
    esRef.current?.close()
    handledClientCalls.current = new Set()
    setActiveRun(run)
    // 用已预取的历史直接渲染，避免先空着再被 SSE 回放逐条填满
    setEvents(seedEvents ?? [])
    setStreamText('')
    setThinkingText('')
    setBusy(ACTIVE_STATUSES.has(run.status))
    let stream: SseHandle | null = null
    stream = openRunStream(run.id, (event) => {
      // 订阅已切换（换会话/换运行）后，旧连接的事件一律忽略
      if (!stream || esRef.current !== stream) return
      const kind = event.event
      if (!EVENT_KINDS.includes(kind)) return
      const sameSession = activeSessionIdRef.current === run.session_id
      let payload: Record<string, unknown> = {}
        try {
          payload = JSON.parse(event.data) as Record<string, unknown>
        } catch {
          payload = {}
        }
        if (kind === 'assistant_delta') {
          if (sameSession && !TERMINAL_STATUSES.has(run.status)) {
            // 增量是片段而不是全量快照：追加显示，否则暂停/审批时只剩最后几个字。
            setStreamText(getStreamText() + String(payload.content ?? ''))
          }
          return
        }
        if (kind === 'tool_output_delta') {
          if (!sameSession) return
          const callId = String(payload.id ?? '')
          if (!callId) return
          // 只保留同一工具的最新预览，避免长命令把事件数组撑大
          setEvents((prev) => {
            const next = prev.filter(
              (item) =>
                !(
                  item.kind === 'tool_output_delta' &&
                  String(item.payload.id) === callId
                ),
            )
            next.push({ seq: Number(event.id) || 0, kind, payload })
            return next
          })
          return
        }
        if (kind === 'assistant_thinking') {
          const content = String(payload.content ?? '')
          // 终态运行的思考只用于回放执行过程，不再驱动正在输出的思考块
          if (sameSession && !TERMINAL_STATUSES.has(run.status)) {
            setThinkingText(content)
          }
          // 思考快照是累计全文：连续快照合并成一段，方便执行过程按段展示；
          // 状态/用量这类穿插事件不打断当前思考段
          if (!sameSession) return
          const seq = Number(event.id) || 0
          setEvents((prev) => {
            // 历史预填已包含该段思考，回放时不要重复追加
            if (
              prev.some(
                (item) =>
                  item.kind === 'assistant_thinking' &&
                  String(item.payload?.content ?? '') === content,
              )
            ) {
              return prev
            }
            for (let index = prev.length - 1; index >= 0; index -= 1) {
              const item = prev[index]
              if (item.kind === 'assistant_thinking') {
                const next = prev.slice()
                next[index] = { seq: item.seq, kind, payload: { content } }
                return next
              }
              if (!THINKING_NEUTRAL_KINDS.has(item.kind)) break
            }
            return [...prev, { seq, kind, payload: { content } }]
          })
          return
        }
        const seq = Number(event.id) || 0
        if (kind === 'tool_call') {
          // 模型已经开始调用工具：上一步流出的结论已进入历史，不能继续挂在
          // 底部盖在新审批/新工具行下面。
          setStreamText('')
          setThinkingText('')
        }
        if (sameSession) {
          setEvents((prev) => appendUniqueRunEvent(prev, { seq, kind, payload }))
        }
        if (kind === 'client_tool_required') {
          const callId = String(payload.call_id ?? '')
          const toolName = String(payload.tool ?? payload.name ?? '')
          if (!callId || handledClientCalls.current.has(callId)) return
          handledClientCalls.current.add(callId)
          // 提问必须由用户在聊天区作答，不能像普通客户端工具一样自动回传
          if (toolName === ASK_USER_QUESTION_TOOL) return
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
          if (sameSession) {
            setActiveRun((prev) =>
              prev && prev.id === run.id ? { ...prev, status } : prev,
            )
            setRuns((prev) =>
              prev.map((item) =>
                item.id === run.id ? { ...item, status } : item,
              ),
            )
          }
          if (TERMINAL_STATUSES.has(status)) {
            stream?.close()
            if (sameSession) {
              setBusy(false)
              void api.listMessages(run.session_id).then((list) => {
                if (
                  esRef.current !== stream ||
                  activeSessionIdRef.current !== run.session_id
                ) {
                  return
                }
                setMessages(list)
                setStreamText('')
                setThinkingText('')
              }).catch(() => {
                setStreamText('')
                setThinkingText('')
              })
              void api.listRuns(run.session_id).then((list) => {
                if (activeSessionIdRef.current === run.session_id) {
                  setRuns(list)
                }
              }).catch(() => undefined)
            }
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
    }, {
      onEnd: () => {
        if (esRef.current !== stream) return
        void api
          .getRun(run.id)
          .then((latest) => {
            if (esRef.current !== stream) return
            if (activeSessionIdRef.current === run.session_id) {
              setActiveRun(latest)
              if (TERMINAL_STATUSES.has(latest.status)) {
                setBusy(false)
                setStreamText('')
                setThinkingText('')
              }
            }
          })
          .catch(() => {
            if (activeSessionIdRef.current === run.session_id) setBusy(false)
          })
      },
    })
    esRef.current = stream
  }, [
    activeRun?.id,
    markSessionRead,
    refreshSessionContext,
    refreshSessions,
  ])

  return { showRun }
}
