/* 权限模式切换、默认模式记忆与完全访问首次确认。 */

import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react'

import {
  hasConfirmedFullAccess,
  markFullAccessConfirmed,
  normalizePermissionMode,
  type PermissionMode,
} from './permissionPrefs'

export function usePermissionController({
  permissionMode,
  defaultPermissionMode,
  activeSessionId,
  setPermissionMode,
  updateSessionSettings,
  persistDefaultPermissionMode,
}: {
  permissionMode: string
  defaultPermissionMode: PermissionMode
  activeSessionId: string | null
  setPermissionMode: Dispatch<SetStateAction<string>>
  updateSessionSettings: (patch: Record<string, unknown>) => Promise<void>
  persistDefaultPermissionMode: (mode: PermissionMode) => Promise<void>
}) {
  const [fullAccessConfirmOpen, setFullAccessConfirmOpen] = useState(false)
  const pendingPermissionMode = useRef<PermissionMode | null>(null)

  const commitPermissionMode = useCallback(
    async (mode: PermissionMode) => {
      if (mode === 'full') markFullAccessConfirmed()
      await persistDefaultPermissionMode(mode)
      if (!activeSessionId) {
        setPermissionMode(mode)
        return
      }
      await updateSessionSettings({ permission_mode: mode })
    },
    [
      activeSessionId,
      persistDefaultPermissionMode,
      setPermissionMode,
      updateSessionSettings,
    ],
  )

  const applyPermissionMode = useCallback(
    async (rawValue: string) => {
      const value = normalizePermissionMode(rawValue)
      const needsConfirm =
        value === 'full' &&
        permissionMode !== 'full' &&
        defaultPermissionMode !== 'full' &&
        !hasConfirmedFullAccess()
      if (needsConfirm) {
        pendingPermissionMode.current = value
        setFullAccessConfirmOpen(true)
        return
      }
      await commitPermissionMode(value)
    },
    [commitPermissionMode, defaultPermissionMode, permissionMode],
  )

  const cancelFullAccess = useCallback(() => {
    pendingPermissionMode.current = null
    setFullAccessConfirmOpen(false)
  }, [])

  const confirmFullAccess = useCallback(async () => {
    const value = pendingPermissionMode.current ?? 'full'
    pendingPermissionMode.current = null
    setFullAccessConfirmOpen(false)
    await commitPermissionMode(value)
  }, [commitPermissionMode])

  return {
    fullAccessConfirmOpen,
    setFullAccessConfirmOpen,
    pendingPermissionMode,
    applyPermissionMode,
    cancelFullAccess,
    confirmFullAccess,
  }
}
