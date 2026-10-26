/* 会话重命名、置顶、导出与删除。 */

import {
  useCallback,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import { message } from 'antd'

import { api, type SessionInfo } from '../api'
import { ACTIVE_STATUSES } from '../status'
import { sanitizeFilename } from './shared'

export function useSessionActionsController({
  sessions,
  setSessions,
  activeSessionId,
  setActiveSessionId,
  activeSessionIdRef,
  openSession,
  createSession,
  refreshSessions,
}: {
  sessions: SessionInfo[]
  setSessions: Dispatch<SetStateAction<SessionInfo[]>>
  activeSessionId: string | null
  setActiveSessionId: Dispatch<SetStateAction<string | null>>
  activeSessionIdRef: MutableRefObject<string | null>
  openSession: (sessionId: string, workspaceHint?: string | null) => Promise<void>
  createSession: (workspaceHint?: string | null) => Promise<void>
  refreshSessions: () => Promise<SessionInfo[]>
}) {
  const [renameTarget, setRenameTarget] = useState<SessionInfo | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<SessionInfo | null>(null)
  const [deleting, setDeleting] = useState(false)

  const startRename = useCallback((session: SessionInfo) => {
    setRenameTarget(session)
    setRenameValue(session.title || '')
  }, [])

  const submitRename = useCallback(async () => {
    if (!renameTarget) return
    const title = renameValue.trim()
    if (!title) {
      message.warning('会话名称不能为空')
      return
    }
    setRenaming(true)
    try {
      const updated = await api.updateSession(renameTarget.id, { title })
      setSessions((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      )
      setRenameTarget(null)
      message.success('会话已重命名')
    } catch (error) {
      console.error(error)
      message.error('重命名失败，请稍后重试')
    } finally {
      setRenaming(false)
    }
  }, [renameTarget, renameValue])

  const togglePin = useCallback(
    async (session: SessionInfo) => {
      try {
        const updated = await api.updateSession(session.id, {
          pinned: !session.pinned,
        })
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        )
        await refreshSessions()
        message.success(updated.pinned ? '会话已置顶' : '已取消置顶')
      } catch (error) {
        console.error(error)
        message.error('置顶操作失败')
      }
    },
    [refreshSessions],
  )

  const exportSession = useCallback(async (session: SessionInfo) => {
    const key = 'session-export'
    message.open({
      key,
      type: 'loading',
      content: '正在导出会话记录…',
      duration: 0,
    })
    try {
      const blob = await api.exportSession(session.id)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      const stamp = new Date().toISOString().slice(0, 10)
      link.href = url
      link.download = `${sanitizeFilename(session.title || '运维会话')}-${stamp}.md`
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      message.open({
        key,
        type: 'success',
        content: '会话记录已导出',
        duration: 2,
      })
    } catch (error) {
      console.error(error)
      message.open({
        key,
        type: 'error',
        content: '导出失败，请稍后重试',
        duration: 3,
      })
    }
  }, [])

  const requestDelete = useCallback((session: SessionInfo) => {
    if (
      session.last_run_status &&
      ACTIVE_STATUSES.has(session.last_run_status)
    ) {
      message.warning('运行中的会话不能删除，请先停止任务')
      return
    }
    setDeleteTarget(session)
  }, [])

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await api.deleteSession(deleteTarget.id)
      const list = await refreshSessions()
      if (activeSessionIdRef.current === deleteTarget.id) {
        const workspace = deleteTarget.workspace_id
        const scoped = workspace
          ? list.filter((session) => session.workspace_id === workspace)
          : list.filter((session) => !session.workspace_id)
        if (scoped.length > 0) {
          await openSession(scoped[0].id, scoped[0].workspace_id)
        } else {
          await createSession(workspace)
        }
      }
      setDeleteTarget(null)
      message.success('会话已删除')
    } catch (error) {
      console.error(error)
      message.error('删除失败，请稍后重试')
    } finally {
      setDeleting(false)
    }
  }, [createSession, deleteTarget, openSession, refreshSessions])


  return {
    setDeleting,
    setDeleteTarget,
    setRenaming,
    setRenameTarget,
    renameTarget,
    renameValue,
    setRenameValue,
    renaming,
    deleteTarget,
    deleting,
    startRename,
    submitRename,
    togglePin,
    exportSession,
    requestDelete,
    confirmDelete,
  }
}
