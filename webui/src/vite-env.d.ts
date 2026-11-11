/// <reference types="vite/client" />

interface DesktopUpdateStatus {
  state:
    | 'idle'
    | 'checking'
    | 'current'
    | 'available'
    | 'downloading'
    | 'ready'
    | 'installing'
    | 'error'
    | 'disabled'
  currentVersion: string
  version: string | null
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
  message: string
  manual: boolean
  checkedAt: number | null
}

interface Window {
  opsDesktop?: {
    isDesktop: boolean
    openSessionWindow: (sessionId: string) => Promise<boolean>
    getApiToken?: () => Promise<string | null>
    updater?: {
      getStatus: () => Promise<DesktopUpdateStatus>
      check: () => Promise<DesktopUpdateStatus>
      download: () => Promise<DesktopUpdateStatus>
      install: () => Promise<DesktopUpdateStatus>
      onStatus: (callback: (status: DesktopUpdateStatus) => void) => () => void
    }
  }
}
