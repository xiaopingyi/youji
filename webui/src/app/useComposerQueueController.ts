/* 排队消息插话/编辑/删除，以及最后一条用户消息编辑。 */

import {
  useCallback,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import { message } from 'antd'

import { api, type MessageInfo, type RunInfo } from '../api'
import { apiErrorMessage } from './shared'

export function useComposerQueueController({
  activeSessionId,
  activeSessionIdRef,
  setRuns,
  setMessages,
  refreshSessions,
  refreshSessionContext,
  showRun,
  stickToBottomRef,
}: {
  activeSessionId: string | null
  activeSessionIdRef: MutableRefObject<string | null>
  setRuns: Dispatch<SetStateAction<RunInfo[]>>
  setMessages: Dispatch<SetStateAction<MessageInfo[]>>
  refreshSessions: () => Promise<unknown>
  refreshSessionContext: (sessionId: string) => Promise<void>
  showRun: (run: RunInfo) => void
  stickToBottomRef: MutableRefObject<boolean>
}) {
  const [interjectingRunId, setInterjectingRunId] = useState<string | null>(null)
  const [queuedEditRunId, setQueuedEditRunId] = useState<string | null>(null)
  const [queuedEditDraft, setQueuedEditDraft] = useState('')
  const [queuedEditSaving, setQueuedEditSaving] = useState(false)
  const [deletingQueuedRunId, setDeletingQueuedRunId] = useState<string | null>(
    null,
  )
  const [movingQueuedRunId, setMovingQueuedRunId] = useState<string | null>(
    null,
  )
  const [editingMessageId, setEditingMessageId] = useState<number | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [editSaving, setEditSaving] = useState(false)

  const interjectQueuedRun = useCallback(
    async (runId: string) => {
      if (!activeSessionId) return
      const sessionId = activeSessionId
      setInterjectingRunId(runId)
      try {
        const result = await api.interjectRun(runId)
        if (activeSessionIdRef.current !== sessionId) return
        setRuns((prev) =>
          prev.map((run) =>
            run.id === result.run.id
              ? result.run
              : run.id === result.active_run.id
                ? result.active_run
                : run,
          ),
        )
        // 插话并入的是正在执行的 Run，焦点跟着切过去，后续输出才会实时显示
        showRun(result.active_run)
        void api.listMessages(sessionId).then((list) => {
          if (activeSessionIdRef.current === sessionId) setMessages(list)
        })
        void api.listRuns(sessionId).then((list) => {
          if (activeSessionIdRef.current === sessionId) setRuns(list)
        })
        void refreshSessions()
        void refreshSessionContext(sessionId)
      } catch (error) {
        console.error(error)
        const detail = apiErrorMessage(error)
        void api.listRuns(sessionId).then((list) => {
          if (activeSessionIdRef.current === sessionId) setRuns(list)
        })
        void api.listMessages(sessionId).then((list) => {
          if (activeSessionIdRef.current === sessionId) setMessages(list)
        })
        void refreshSessions()
        if (
          detail.includes('已经开始执行') ||
          detail.includes('没有运行中的任务')
        ) {
          message.info(detail)
        } else {
          message.warning(`插话失败：${detail}`)
        }
      } finally {
        setInterjectingRunId(null)
      }
    },
    [activeSessionId, activeSessionIdRef, refreshSessionContext, refreshSessions, showRun],
  )

  const startQueuedEdit = useCallback((run: RunInfo) => {
    setQueuedEditRunId(run.id)
    setQueuedEditDraft(run.question)
  }, [])

  const cancelQueuedEdit = useCallback(() => {
    setQueuedEditRunId(null)
    setQueuedEditDraft('')
  }, [])

  const saveQueuedEdit = useCallback(async () => {
    if (!activeSessionId || !queuedEditRunId) return
    const sessionId = activeSessionId
    const content = queuedEditDraft.trim()
    if (!content) {
      message.warning('消息内容不能为空')
      return
    }
    setQueuedEditSaving(true)
    try {
      await api.updateQueuedRun(queuedEditRunId, content)
      setQueuedEditRunId(null)
      setQueuedEditDraft('')
      const runs = await api.listRuns(sessionId)
      const messages = await api.listMessages(sessionId)
      if (activeSessionIdRef.current !== sessionId) return
      setRuns(runs)
      setMessages(messages)
      message.success('等待消息已更新')
    } catch (error) {
      console.error(error)
      message.error(`更新等待消息失败：${String(error)}`)
    } finally {
      setQueuedEditSaving(false)
    }
  }, [activeSessionId, activeSessionIdRef, queuedEditDraft, queuedEditRunId])

  const deleteQueuedRun = useCallback(
    async (run: RunInfo) => {
      if (!activeSessionId) return
      const sessionId = activeSessionId
      setDeletingQueuedRunId(run.id)
      try {
        await api.deleteQueuedRun(run.id)
        if (queuedEditRunId === run.id) cancelQueuedEdit()
        const runs = await api.listRuns(sessionId)
        const messages = await api.listMessages(sessionId)
        if (activeSessionIdRef.current !== sessionId) return
        setRuns(runs)
        setMessages(messages)
        void refreshSessions()
        message.success('等待消息已删除')
      } catch (error) {
        console.error(error)
        message.error(`删除等待消息失败：${String(error)}`)
      } finally {
        setDeletingQueuedRunId(null)
      }
    },
    [
      activeSessionId,
      activeSessionIdRef,
      cancelQueuedEdit,
      queuedEditRunId,
      refreshSessions,
    ],
  )

  const moveQueuedRun = useCallback(
    async (runId: string, direction: 'up' | 'down') => {
      if (!activeSessionId) return
      const sessionId = activeSessionId
      setMovingQueuedRunId(runId)
      try {
        await api.moveQueuedRun(runId, direction)
        if (activeSessionIdRef.current !== sessionId) return
        const runs = await api.listRuns(sessionId)
        if (activeSessionIdRef.current === sessionId) setRuns(runs)
      } catch (error) {
        console.error(error)
        message.warning(`调整排队顺序失败：${String(error)}`)
      } finally {
        setMovingQueuedRunId(null)
      }
    },
    [activeSessionId, activeSessionIdRef, setRuns],
  )

  const startEditMessage = useCallback((message: MessageInfo) => {
    setEditingMessageId(message.id)
    setEditDraft(message.content)
  }, [])

  const cancelEditMessage = useCallback(() => {
    setEditingMessageId(null)
    setEditDraft('')
  }, [])

  const submitEditMessage = useCallback(async () => {
    if (!activeSessionId || editingMessageId === null) return
    const sessionId = activeSessionId
    const content = editDraft.trim()
    if (!content) {
      message.warning('消息内容不能为空')
      return
    }
    setEditSaving(true)
    try {
      const run = await api.editLastMessage(
        sessionId,
        editingMessageId,
        content,
      )
      if (activeSessionIdRef.current !== sessionId) return
      setEditingMessageId(null)
      setEditDraft('')
      const messages = await api.listMessages(sessionId)
      const runs = await api.listRuns(sessionId)
      if (activeSessionIdRef.current !== sessionId) return
      setMessages(messages)
      setRuns(runs)
      void refreshSessions()
      void refreshSessionContext(sessionId)
      stickToBottomRef.current = true
      showRun(run)
      message.success('消息已更新，正在重新运行')
    } catch (error) {
      console.error(error)
      message.error(`编辑失败：${String(error)}`)
    } finally {
      setEditSaving(false)
    }
  }, [
    activeSessionId,
    editDraft,
    editingMessageId,
    refreshSessionContext,
    refreshSessions,
    showRun,
  ])

  return {
    setEditSaving,
    setEditingMessageId,
    setDeletingQueuedRunId,
    setQueuedEditSaving,
    setQueuedEditRunId,
    setInterjectingRunId,
    interjectingRunId,
    queuedEditRunId,
    queuedEditDraft,
    setQueuedEditDraft,
    queuedEditSaving,
    deletingQueuedRunId,
    movingQueuedRunId,
    editingMessageId,
    editDraft,
    setEditDraft,
    editSaving,
    interjectQueuedRun,
    startQueuedEdit,
    cancelQueuedEdit,
    saveQueuedEdit,
    deleteQueuedRun,
    moveQueuedRun,
    startEditMessage,
    cancelEditMessage,
    submitEditMessage,
  }
}
