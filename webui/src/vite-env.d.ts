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

interface DesktopConnection {
  mode: 'local' | 'remote'
  baseUrl: string | null
  name: string | null
  hasToken: boolean
}

interface Window {
  opsDesktop?: {
    isDesktop: boolean
    transport?: 'rpc' | 'http'
    openSessionWindow: (sessionId: string) => Promise<boolean>
    getApiToken?: () => Promise<string | null>
    /** 首次启动的一次性设备绑定令牌；已有设备后为 null。 */
    getBootstrapToken?: () => Promise<string | null>
    /** 当前连接配置（不含明文凭证）。 */
    getConnection?: () => Promise<DesktopConnection>
    /** 保存连接配置；mode='local' 时清除远程配置。 */
    saveConnection?: (input: {
      mode: 'local' | 'remote'
      baseUrl?: string
      name?: string
      deviceToken?: string | null
      /** 保存后由主进程重启应用；切换连接方式时必须使用。 */
      relaunch?: boolean
    }) => Promise<{
      ok: boolean
      connection?: DesktopConnection
      relaunching?: boolean
      error?: string
    }>
    /** 保存连接配置后重启应用，使新模式生效。 */
    relaunch?: () => Promise<void>
    /** 远程模式下的设备凭证明文；本机模式返回 null。 */
    getDeviceToken?: () => Promise<string | null>
    /** 实际使用的后端地址（远程模式为服务器 URL）。 */
    getApiOrigin?: () => Promise<string>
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
