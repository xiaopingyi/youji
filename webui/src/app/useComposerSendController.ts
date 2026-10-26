/* Composer 发送、取消当前运行与会话停止。 */

import {
  useCallback,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import { message } from 'antd'

import {
  api,
  type AttachmentInfo,
  type MessageInfo,
  type RunInfo,
} from '../api'
import { TERMINAL_STATUSES } from '../status'

export function useComposerSendController({
  question,
  activeSessionId,
  uploadingFiles,
  agentId,
  attachments,
  busy,
  activeRun,
  stickToBottomRef,
  setShowScrollToBottom,
  setQuestion,
  setAttachments,
  setRuns,
  setMessages,
  setActiveRun,
  setBusy,
  showRun,
  refreshSessionContext,
  refreshSessions,
}: {
  question: string
  activeSessionId: string | null
  uploadingFiles: boolean
  agentId?: string
  attachments: AttachmentInfo[]
  busy: boolean
  activeRun: RunInfo | null
  stickToBottomRef: MutableRefObject<boolean>
  setShowScrollToBottom: Dispatch<SetStateAction<boolean>>
  setQuestion: Dispatch<SetStateAction<string>>
  setAttachments: Dispatch<SetStateAction<AttachmentInfo[]>>
  setRuns: Dispatch<SetStateAction<RunInfo[]>>
  setMessages: Dispatch<SetStateAction<MessageInfo[]>>
  setActiveRun: Dispatch<SetStateAction<RunInfo | null>>
  setBusy: Dispatch<SetStateAction<boolean>>
  showRun: (run: RunInfo) => void
  refreshSessionContext: (sessionId: string) => Promise<void>
  refreshSessions: () => Promise<unknown>
}) {
  const [stoppingSession, setStoppingSession] = useState(false)

  const send = useCallback(async () => {
    const text = question.trim()
    if (!text || !activeSessionId || uploadingFiles) return
    stickToBottomRef.current = true
    setShowScrollToBottom(false)
    setQuestion('')
    const run = await api.createRun(
      activeSessionId,
      text,
      agentId,
      attachments.map((item) => item.id),
    )
    setAttachments([])
    setRuns((prev) => [run, ...prev])
    void api.listMessages(activeSessionId).then(setMessages)
    void refreshSessionContext(activeSessionId)
    void refreshSessions()
    if (!busy) showRun(run)
  }, [
    activeSessionId,
    agentId,
    attachments,
    busy,
    question,
    refreshSessionContext,
    refreshSessions,
    showRun,
    uploadingFiles,
  ])

  const cancelActiveRun = useCallback(async () => {
    if (!activeRun) return
    await api.cancelRun(activeRun.id)
  }, [activeRun])

  const stopCurrentSession = useCallback(async () => {
    if (!activeSessionId) return
    setStoppingSession(true)
    try {
      const result = await api.stopSession(activeSessionId)
      message.success(
        result.running
          ? '正在停止当前任务，等待中的消息已取消'
          : '会话已停止',
      )
      const list = await api.listRuns(activeSessionId)
      setRuns(list)
      if (activeRun) {
        const current = list.find((run) => run.id === activeRun.id)
        if (current) setActiveRun(current)
        if (current && TERMINAL_STATUSES.has(current.status)) setBusy(false)
      }
      void api.listMessages(activeSessionId).then(setMessages)
      void refreshSessions()
      void refreshSessionContext(activeSessionId)
    } catch (error) {
      console.error(error)
      message.error(`停止会话失败：${String(error)}`)
    } finally {
      setStoppingSession(false)
    }
  }, [activeRun, activeSessionId, refreshSessionContext, refreshSessions])

  return {
    stoppingSession,
    setStoppingSession,
    send,
    cancelActiveRun,
    stopCurrentSession,
  }
}
