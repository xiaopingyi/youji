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

interface DesktopConnectionProfile {
  id: string
  name: string
  baseUrl: string
  hasToken: boolean
  lastUsedAt: string | null
  updatedAt: string | null
}

interface DesktopConnection {
  mode: 'local' | 'remote'
  baseUrl: string | null
  name: string | null
  hasToken: boolean
  activeProfileId: string | null
  profiles: DesktopConnectionProfile[]
}

interface DesktopConnectionProbeResult {
  state:
    | 'ok'
    | 'unauthorized'
    | 'needs-auth'
    | 'uninitialized'
    | 'unreachable'
    | 'invalid'
    | 'error'
  reachable: boolean
  authenticated: boolean | null
  bootstrapped: boolean | null
  deviceCount: number | null
  status: number | null
  message: string | null
}

interface DesktopConnectionSaveResult {
  ok: boolean
  connection?: DesktopConnection
  switching?: boolean
  reloading?: boolean
  relaunching?: boolean
  error?: string
}

interface DesktopConnectionProbeResponse {
  ok: boolean
  result?: DesktopConnectionProbeResult
  error?: string
}

interface Window {
  opsDesktop?: {
    isDesktop: boolean
    transport?: 'rpc' | 'http'
    openSessionWindow: (sessionId: string) => Promise<boolean>
    getApiToken?: () => Promise<string | null>
    /** 首次启动的一次性设备绑定令牌；已有设备后为 null。 */
    getBootstrapToken?: () => Promise<string | null>
    /** 当前连接配置与已保存的服务器列表（不含明文凭证）。 */
    getConnection?: () => Promise<DesktopConnection>
    /** 保存连接配置；mode='local' 时切回本机模式并保留已保存的服务器。 */
    saveConnection?: (input: {
      mode: 'local' | 'remote'
      profileId?: string
      baseUrl?: string
      name?: string
      deviceToken?: string | null
      /** 保存后由主进程原地重载窗口；切换连接方式时必须使用。 */
      relaunch?: boolean
      reload?: boolean
    }) => Promise<DesktopConnectionSaveResult>
    /** 切换到已保存的服务器（profileId=null 切回本机模式），由主进程原地重载窗口。 */
    activateConnection?: (profileId: string | null) => Promise<DesktopConnectionSaveResult>
    /** 新增或编辑服务器配置；activate=true 时保存后立即切换。 */
    saveConnectionProfile?: (input: {
      id?: string
      name?: string
      baseUrl?: string
      deviceToken?: string | null
      activate?: boolean
    }) => Promise<DesktopConnectionSaveResult>
    /** 删除服务器配置；删除当前配置时主进程会切回本机模式。 */
    deleteConnectionProfile?: (id: string) => Promise<DesktopConnectionSaveResult>
    /** 探测服务器可达性与设备凭证有效性。 */
    probeConnection?: (input: {
      profileId?: string
      baseUrl?: string
      deviceToken?: string
    }) => Promise<DesktopConnectionProbeResponse>
    /** 把当前运行中的任务数同步给主进程，供原生菜单切换前确认。 */
    setActiveRuns?: (count: number) => void
    /** 主进程菜单「管理服务器配置…」打开设置页。 */
    onOpenSettings?: (callback: (section?: string) => void) => () => void
    /** 保存连接配置后重启应用（保留给旧版渲染进程兼容）。 */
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
