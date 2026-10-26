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
  setRuns,
  setMessages,
  refreshSessions,
  refreshSessionContext,
  showRun,
  stickToBottomRef,
}: {
  activeSessionId: string | null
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
  const [editingMessageId, setEditingMessageId] = useState<number | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [editSaving, setEditSaving] = useState(false)

  const interjectQueuedRun = useCallback(
    async (runId: string) => {
      if (!activeSessionId) return
      setInterjectingRunId(runId)
      try {
        const result = await api.interjectRun(runId)
        setRuns((prev) =>
          prev.map((run) =>
            run.id === result.run.id
              ? result.run
              : run.id === result.active_run.id
                ? result.active_run
                : run,
          ),
        )
        message.success('已插话，当前任务会在下一步处理')
        void api.listRuns(activeSessionId).then(setRuns)
        void refreshSessions()
        void refreshSessionContext(activeSessionId)
      } catch (error) {
        console.error(error)
        const detail = apiErrorMessage(error)
        void api.listRuns(activeSessionId).then(setRuns)
        void api.listMessages(activeSessionId).then(setMessages)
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
    [activeSessionId, refreshSessionContext, refreshSessions],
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
      setRuns(await api.listRuns(activeSessionId))
      setMessages(await api.listMessages(activeSessionId))
      message.success('等待消息已更新')
    } catch (error) {
      console.error(error)
      message.error(`更新等待消息失败：${String(error)}`)
    } finally {
      setQueuedEditSaving(false)
    }
  }, [activeSessionId, queuedEditDraft, queuedEditRunId])

  const deleteQueuedRun = useCallback(
    async (run: RunInfo) => {
      if (!activeSessionId) return
      setDeletingQueuedRunId(run.id)
      try {
        await api.deleteQueuedRun(run.id)
        if (queuedEditRunId === run.id) cancelQueuedEdit()
        setRuns(await api.listRuns(activeSessionId))
        setMessages(await api.listMessages(activeSessionId))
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
      cancelQueuedEdit,
      queuedEditRunId,
      refreshSessions,
    ],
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
    const content = editDraft.trim()
    if (!content) {
      message.warning('消息内容不能为空')
      return
    }
    setEditSaving(true)
    try {
      const run = await api.editLastMessage(
        activeSessionId,
        editingMessageId,
        content,
      )
      setEditingMessageId(null)
      setEditDraft('')
      setMessages(await api.listMessages(activeSessionId))
      setRuns(await api.listRuns(activeSessionId))
      void refreshSessions()
      void refreshSessionContext(activeSessionId)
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
    editingMessageId,
    editDraft,
    setEditDraft,
    editSaving,
    interjectQueuedRun,
    startQueuedEdit,
    cancelQueuedEdit,
    saveQueuedEdit,
    deleteQueuedRun,
    startEditMessage,
    cancelEditMessage,
    submitEditMessage,
  }
}
