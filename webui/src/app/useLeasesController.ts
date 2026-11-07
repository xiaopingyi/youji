/* 会话能力租约：加载、轮询与撤销。 */

import { useCallback, useEffect, useState } from 'react'
import { message } from 'antd'

import { api, type LeaseInfo } from '../api'

export function useLeasesController(activeSessionId: string | null) {
  const [leases, setLeases] = useState<LeaseInfo[]>([])

  const loadLeases = useCallback(async (sessionId: string) => {
    try {
      const items = await api.listSessionLeases(sessionId)
      if (activeSessionId === sessionId) setLeases(items)
    } catch (error) {
      // 旧后端尚未提供租约接口时静默降级，避免轮询刷错误。
      if (!String(error).startsWith('404')) console.error(error)
      if (activeSessionId === sessionId) setLeases([])
    }
  }, [activeSessionId])

  useEffect(() => {
    if (!activeSessionId) {
      setLeases([])
      return
    }
    setLeases([])
    void loadLeases(activeSessionId)
    const timer = window.setInterval(() => {
      void loadLeases(activeSessionId)
    }, 15000)
    return () => window.clearInterval(timer)
  }, [activeSessionId, loadLeases])

  const revokeLease = useCallback(
    async (leaseId: string) => {
      if (!activeSessionId) return
      try {
        await api.revokeSessionLease(activeSessionId, leaseId)
        await loadLeases(activeSessionId)
        message.success('已撤销授权')
      } catch (error) {
        console.error(error)
        message.error('撤销授权失败，请稍后重试')
      }
    },
    [activeSessionId, loadLeases],
  )

  return { leases, setLeases, loadLeases, revokeLease }
}
