/**
 * 当前设备的访问能力。
 *
 * 用途：
 * 1. 手机等 viewer 设备进入只读模式：输入框禁用、执行按钮隐藏、明确告知原因
 * 2. 会话被其他设备占用时提示"XX 正在操作"，并提供接管入口
 *
 * 注意：这**不是**安全边界。真正的拦截在后端（access-control.ts）。
 * 这里只负责让用户看到正确的界面状态，而不是点了才报错。
 */

import { useCallback, useEffect, useState } from 'react'

import { request } from '../api/client'

export interface SessionLease {
  holder: { deviceId: string; name: string; expiresAt: string } | null
  mine: boolean
  canWrite: boolean
}

export interface DeviceCapability {
  /** 当前设备能否执行写操作（后端角色判定） */
  canWrite: boolean
  /** 是否是窄屏（手机等），用于额外的功能降级 */
  isNarrow: boolean
  loading: boolean
  error: string | null
}

const NARROW_BREAKPOINT = 760

/** 监听窗口宽度，判断是否移动端。 */
export function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < NARROW_BREAKPOINT,
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const query = window.matchMedia(`(max-width: ${NARROW_BREAKPOINT - 1}px)`)
    const update = () => setNarrow(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])

  return narrow
}

/**
 * 读取当前设备的写权限。
 * 从 /api/remote-access 的返回里拿不到角色，所以走一个轻量端点。
 */
export function useDeviceCapability(): DeviceCapability & { refresh: () => void } {
  const [canWriteState, setCanWrite] = useState(true)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const isNarrow = useIsNarrow()

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await request<{ canWrite?: boolean }>('/api/device/capability')
      if (typeof result?.canWrite === 'boolean') {
        setCanWrite(result.canWrite)
      }
      setError(null)
    } catch (err) {
      // 旧后端没有该接口时保持可写，避免误锁住界面；真正拦截仍在后端。
      setError((err as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  return { canWrite: canWriteState, isNarrow, loading, error, refresh: load }
}

/** 读取某个会话的写入权状态。空闲会话不轮询。 */
export function useSessionLease(
  sessionId: string | null,
  options: { enabled?: boolean } = {},
): SessionLease & { takeover: () => Promise<void>; refresh: () => void } {
  const [lease, setLease] = useState<SessionLease>({
    holder: null,
    mine: true,
    canWrite: true,
  })
  const enabled = options.enabled !== false

  const load = useCallback(async () => {
    if (!sessionId || !enabled) return
    try {
      const result = await request<Partial<SessionLease>>(`/api/sessions/${sessionId}/lease`)
      if (result && typeof result.mine === 'boolean') {
        setLease({
          holder: result.holder ?? null,
          mine: result.mine,
          canWrite: typeof result.canWrite === 'boolean' ? result.canWrite : true,
        })
      }
    } catch {
      // 读取失败时按"自己可写"处理，不误伤正常使用。
    }
  }, [sessionId, enabled])

  useEffect(() => {
    void load()
  }, [load])

  // 当前持有设备每分钟通过查询端点续租；其他设备每 5 秒获知 holder 是否变化。
  useEffect(() => {
    if (!sessionId || !enabled) return
    const timer = window.setInterval(() => void load(), lease.mine ? 60_000 : 5000)
    return () => window.clearInterval(timer)
  }, [sessionId, enabled, lease.mine, load])

  const takeover = useCallback(async () => {
    if (!sessionId) return
    await request(`/api/sessions/${sessionId}/lease/takeover`, { method: 'POST' })
    await load()
  }, [sessionId, load])

  return { ...lease, takeover, refresh: load }
}
