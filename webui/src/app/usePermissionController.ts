/* 权限模式切换与完全访问确认。 */

import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react'

export function usePermissionController({
  permissionMode,
  activeSessionId,
  setPermissionMode,
  updateSessionSettings,
}: {
  permissionMode: string
  activeSessionId: string | null
  setPermissionMode: Dispatch<SetStateAction<string>>
  updateSessionSettings: (patch: Record<string, unknown>) => Promise<void>
}) {
  const [fullAccessConfirmOpen, setFullAccessConfirmOpen] = useState(false)
  const pendingPermissionMode = useRef<string | null>(null)

  const applyPermissionMode = useCallback(
    async (value: string) => {
      if (value === 'full' && permissionMode !== 'full') {
        pendingPermissionMode.current = value
        setFullAccessConfirmOpen(true)
        return
      }
      if (!activeSessionId) {
        setPermissionMode(value)
        return
      }
      await updateSessionSettings({ permission_mode: value })
    },
    [activeSessionId, permissionMode, updateSessionSettings],
  )

  const cancelFullAccess = useCallback(() => {
    pendingPermissionMode.current = null
    setFullAccessConfirmOpen(false)
  }, [])

  const confirmFullAccess = useCallback(async () => {
    const value = pendingPermissionMode.current ?? 'full'
    pendingPermissionMode.current = null
    setFullAccessConfirmOpen(false)
    if (!activeSessionId) {
      setPermissionMode(value)
      return
    }
    await updateSessionSettings({ permission_mode: value })
  }, [activeSessionId, updateSessionSettings])

  return {
    fullAccessConfirmOpen,
    setFullAccessConfirmOpen,
    pendingPermissionMode,
    applyPermissionMode,
    cancelFullAccess,
    confirmFullAccess,
  }
}
