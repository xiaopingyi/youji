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
import { ACTIVE_STATUSES, TERMINAL_STATUSES } from '../status'

export function useComposerSendController({
  question,
  activeSessionId,
  activeSessionIdRef,
  uploadingFiles,
  agentId,
  attachments,
  busy,
  activeRun,
  runs,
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
  activeSessionIdRef: MutableRefObject<string | null>
  uploadingFiles: boolean
  agentId?: string
  attachments: AttachmentInfo[]
  busy: boolean
  activeRun: RunInfo | null
  runs: RunInfo[]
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

  const send = useCallback(async (
    override?: string,
    options?: { interject?: boolean },
  ): Promise<boolean> => {
    const text = (override ?? question).trim()
    if (!text || !activeSessionId || uploadingFiles) return false
    const sessionId = activeSessionId
    stickToBottomRef.current = true
    setShowScrollToBottom(false)
    setQuestion('')
    const sentAttachments = attachments
    const tempId = -Date.now()
    const tempRun: RunInfo = {
      id: `pending-${Math.abs(tempId)}`,
      session_id: activeSessionId,
      status: 'queued',
      question: text,
      question_message_id: tempId,
      answer: null,
      error: null,
      cancel_requested: false,
      agent_version_id: null,
      attachment_ids: sentAttachments.map((item) => item.id),
      created_at: new Date().toISOString(),
      started_at: null,
      finished_at: null,
    }
    // 先本地渲染用户消息与执行过程，接口返回后再替换成真实记录
    setMessages((prev) => [
      ...prev,
      {
        id: tempId,
        role: 'user',
        content: text,
        attachment_ids: tempRun.attachment_ids,
        attachments: sentAttachments,
        run_id: null,
        usage: null,
        feedback: null,
        created_at: tempRun.created_at,
      },
    ])
    setRuns((prev) => [tempRun, ...prev])
    setAttachments([])
    let run: RunInfo
    const waitingApproval = runs.find(
      (item) => item.session_id === sessionId && item.status === 'waiting_approval',
    )
    if (waitingApproval) {
      message.info('当前任务正在等待审批，这条消息会排队；请先批准或拒绝审批。')
    }
    try {
      run = await api.createRun(
        sessionId,
        text,
        agentId,
        tempRun.attachment_ids,
      )
    } catch (error) {
      setMessages((prev) => prev.filter((item) => item.id !== tempId))
      setRuns((prev) => prev.filter((item) => item.id !== tempRun.id))
      // 发送失败时恢复未发出的输入与附件；用户已切换会话或重新输入则不覆盖。
      if (activeSessionIdRef.current === sessionId) {
        if (!override) setQuestion((prev) => (prev ? prev : text))
        setAttachments((prev) => (prev.length === 0 ? sentAttachments : prev))
      }
      message.error(`发送失败：${String(error)}`)
      return false
    }
    let interjected = false
    const interjectTarget = runs.find(
      (item) =>
        item.session_id === sessionId && ACTIVE_STATUSES.has(item.status),
    )
    if (options?.interject && interjectTarget) {
      try {
        const result = await api.interjectRun(run.id)
        run = result.run
        interjected = true
        if (activeSessionIdRef.current === sessionId) {
          setActiveRun(result.active_run)
          showRun(result.active_run)
        }
        message.success('已插话，将在下一次工具调用后送达')
      } catch (error) {
        console.error(error)
        message.info('插话未生效，消息继续排队')
      }
    }
    if (activeSessionIdRef.current === sessionId) {
      setRuns((prev) =>
        prev.map((item) => (item.id === tempRun.id ? run : item)),
      )
      if (run.question_message_id != null) {
        setMessages((prev) =>
          prev.map((item) =>
            item.id === tempId
              ? { ...item, id: run.question_message_id as number }
              : item,
          ),
        )
      }
      void api.listMessages(sessionId).then((list) => {
        if (activeSessionIdRef.current === sessionId) setMessages(list)
      })
    }
    void refreshSessionContext(sessionId)
    void refreshSessions()
    if (!busy && !interjected) showRun(run)
    return true
  }, [
    activeSessionId,
    activeRun,
    agentId,
    attachments,
    busy,
    question,
    activeSessionIdRef,
    refreshSessionContext,
    refreshSessions,
    runs,
    setActiveRun,
    showRun,
    uploadingFiles,
  ])

  const cancelActiveRun = useCallback(async () => {
    if (!activeRun) return
    await api.cancelRun(activeRun.id)
  }, [activeRun])

  const stopCurrentSession = useCallback(async () => {
    if (!activeSessionId) return
    const sessionId = activeSessionId
    setStoppingSession(true)
    try {
      const result = await api.stopSession(sessionId)
      message.success(
        result.running
          ? '正在停止当前任务，等待中的消息已取消'
          : '会话已停止',
      )
      const list = await api.listRuns(sessionId)
      if (activeSessionIdRef.current !== sessionId) return
      setRuns(list)
      if (activeRun) {
        const current = list.find((run) => run.id === activeRun.id)
        if (current) setActiveRun(current)
        if (current && TERMINAL_STATUSES.has(current.status)) setBusy(false)
      }
      void api.listMessages(sessionId).then((items) => {
        if (activeSessionIdRef.current === sessionId) setMessages(items)
      })
      void refreshSessions()
      void refreshSessionContext(sessionId)
    } catch (error) {
      console.error(error)
      message.error(`停止会话失败：${String(error)}`)
    } finally {
      setStoppingSession(false)
    }
  }, [
    activeRun,
    activeSessionId,
    activeSessionIdRef,
    refreshSessionContext,
    refreshSessions,
  ])

  return {
    stoppingSession,
    setStoppingSession,
    send,
    cancelActiveRun,
    stopCurrentSession,
  }
}
