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
    transport?: 'rpc' | 'http'
    openSessionWindow: (sessionId: string) => Promise<boolean>
    getApiToken?: () => Promise<string | null>
    rpcInvoke?: (method: string, payload?: Record<string, unknown>) => Promise<unknown>
    rpcSubscribe?: (
      method: string,
      payload?: Record<string, unknown>,
    ) => Promise<{ ok: boolean; id?: string; error?: { code: string; message: string } }>
    rpcCancel?: (subscriptionId: string) => Promise<unknown>
    onRpcEvent?: (
      callback: (subscriptionId: string, payload: unknown) => void,
    ) => () => void
    updater?: {
      getStatus: () => Promise<DesktopUpdateStatus>
      check: () => Promise<DesktopUpdateStatus>
      download: () => Promise<DesktopUpdateStatus>
      install: () => Promise<DesktopUpdateStatus>
      onStatus: (callback: (status: DesktopUpdateStatus) => void) => () => void
    }
  }
}
