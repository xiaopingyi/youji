/**
 * 设备接入门禁。
 *
 * 挂载 App 之前先过这道门：
 * - 已绑定设备且凭证有效 → 直接进应用
 * - 从未绑定过任何设备     → 显示 bootstrap 绑定页
 * - 已绑定但本设备没凭证   → 显示"申请接入 → 等待主设备确认"
 *
 * 桌面端（Electron）走内嵌后端且本机启动，首次会自动完成绑定，不会看到这个页面。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Input, Space, Spin, Typography, message } from 'antd'

import { authFetch, isRemoteConnection, resetApiToken, withBase } from '../api/client'

const { Title, Paragraph, Text } = Typography

type Phase = 'checking' | 'ready' | 'bootstrap' | 'request' | 'pending' | 'offline'

interface StatusPayload {
  bootstrapped: boolean
  deviceCount: number
  secureCookie: boolean
}

interface PendingRequest {
  requestId: string
  token: string
}

const REQUEST_STORAGE_KEY = 'youji.device.request'

/** 保存申请信息：页面刷新后仍能继续轮询，不必重新申请。 */
function loadPendingRequest(): PendingRequest | null {
  try {
    const raw = localStorage.getItem(REQUEST_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PendingRequest>
    if (!parsed.requestId || !parsed.token) return null
    return { requestId: parsed.requestId, token: parsed.token }
  } catch {
    return null
  }
}

function savePendingRequest(value: PendingRequest | null): void {
  try {
    if (value) localStorage.setItem(REQUEST_STORAGE_KEY, JSON.stringify(value))
    else localStorage.removeItem(REQUEST_STORAGE_KEY)
  } catch {
    // 隐私模式下 localStorage 可能不可用，退化为"刷新后需重新申请"。
  }
}

async function readStatus(): Promise<StatusPayload | null> {
  try {
    const response = await fetch(withBase('/api/device-access/status'))
    if (!response.ok) return null
    return (await response.json()) as StatusPayload
  } catch {
    return null
  }
}

/** 用 bootstrap token 绑定首台设备。返回是否成功（cookie 由响应写入）。 */
async function bindDevice(token: string, name: string): Promise<boolean> {
  try {
    const response = await fetch(withBase('/api/device-access/bootstrap'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, name: name.trim() || undefined }),
    })
    return response.ok
  } catch {
    return false
  }
}

/** 用当前 cookie 或已保存的设备凭证探测是否已通过认证。 */
async function probeAuthenticated(): Promise<boolean> {
  try {
    // 本机桌面模式不能用 api-token 判定：首次启动需要走 bootstrap 绑定第一台设备。
    const response = isRemoteConnection()
      ? await authFetch(withBase('/api/sessions'))
      : await fetch(withBase('/api/sessions'))
    return response.ok
  } catch {
    return false
  }
}

/**
 * 桌面端连接模式切换。
 *
 * 首次启动时本机后端还没有绑定设备，DeviceGate 会挡住设置页；
 * 这里提供一个入口，让用户在绑定本机之前就能切到远程服务器。
 */
function ConnectionSwitch() {
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  const [connection, setConnection] = useState<DesktopConnection | null>(null)
  const [editing, setEditing] = useState(false)
  const [baseUrl, setBaseUrl] = useState('')
  const [deviceToken, setDeviceToken] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!bridge?.getConnection) return
    let cancelled = false
    void bridge.getConnection().then((current) => {
      if (cancelled) return
      setConnection(current)
      setBaseUrl(current.baseUrl ?? '')
    })
    return () => {
      cancelled = true
    }
  }, [bridge])

  if (!bridge?.getConnection || !bridge?.saveConnection) return null
  const saveConnection = bridge.saveConnection

  const save = async (input: Parameters<typeof saveConnection>[0]) => {
    setSaving(true)
    try {
      const result = await saveConnection(input)
      if (!result.ok) {
        message.error(result.error ?? '保存失败')
        return
      }
      message.success('已保存，正在重启应用…')
      if (bridge.relaunch) await bridge.relaunch()
      else message.info('请手动退出并重新打开应用')
    } finally {
      setSaving(false)
    }
  }

  if (connection?.mode === 'remote') {
    return (
      <div className="device-gate-switch">
        <Text type="secondary" className="device-gate-switch-label">
          当前：远程服务器 {connection.baseUrl}
        </Text>
        <Button
          type="link"
          size="small"
          loading={saving}
          onClick={() => void save({ mode: 'local' })}
        >
          切换回本机模式
        </Button>
      </div>
    )
  }

  if (!editing) {
    return (
      <div className="device-gate-switch">
        <Button type="link" size="small" onClick={() => setEditing(true)}>
          连接远程服务器
        </Button>
      </div>
    )
  }

  return (
    <div className="device-gate-switch-form">
      <Input
        size="small"
        placeholder="http://192.168.1.226:8787"
        value={baseUrl}
        onChange={(event) => setBaseUrl(event.target.value)}
      />
      <Input.Password
        size="small"
        placeholder="设备凭证（首次留空，批准后自动保存）"
        value={deviceToken}
        onChange={(event) => setDeviceToken(event.target.value)}
      />
      <Space size={6}>
        <Button
          type="primary"
          size="small"
          loading={saving}
          onClick={() =>
            void save({
              mode: 'remote',
              baseUrl: baseUrl.trim(),
              ...(deviceToken.trim() ? { deviceToken: deviceToken.trim() } : {}),
            })
          }
        >
          保存并重启
        </Button>
        <Button size="small" onClick={() => setEditing(false)}>
          取消
        </Button>
      </Space>
    </div>
  )
}

export interface DeviceGateProps {
  children: React.ReactNode
}

export function DeviceGate({ children }: DeviceGateProps) {
  const [phase, setPhase] = useState<Phase>('checking')
  const [status, setStatus] = useState<StatusPayload | null>(null)
  const [bootstrapToken, setBootstrapToken] = useState('')
  const [deviceName, setDeviceName] = useState(defaultDeviceName())
  const [submitting, setSubmitting] = useState(false)
  const [pending, setPending] = useState<PendingRequest | null>(loadPendingRequest())
  const pollTimer = useRef<number | null>(null)

  /** 首屏判定：先看是否已认证，再看是"未初始化"还是"未授权"。 */
  const evaluate = useCallback(async () => {
    const authed = await probeAuthenticated()
    if (authed) {
      setPhase('ready')
      return
    }
    const info = await readStatus()
    if (!info) {
      setPhase('offline')
      return
    }
    setStatus(info)
    if (!info.bootstrapped) {
      // 仅本机模式自动绑定：本机 bootstrap token 对远程服务器无效，
      // 远程场景应由用户输入该服务器打印的令牌，或走"申请接入"流程。
      if (!isRemoteConnection()) {
        const auto = await window.opsDesktop?.getBootstrapToken?.()
        if (auto) {
          const bound = await bindDevice(auto, defaultDeviceName())
          if (bound) {
            setPhase('ready')
            return
          }
        }
      }
      setPhase('bootstrap')
      return
    }
    setPhase(loadPendingRequest() ? 'pending' : 'request')
  }, [])

  useEffect(() => {
    void evaluate()
  }, [evaluate])

  /** 待确认阶段轮询：主设备批准后自动换成正式凭证并进入应用。 */
  useEffect(() => {
    if (phase !== 'pending' || !pending) return
    let cancelled = false

    const tick = async () => {
      try {
        // 凭证走 body，不放 URL：URL 会进日志、代理访问记录与浏览器历史。
        const response = await fetch(withBase('/api/device-access/claim'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ request_id: pending.requestId, token: pending.token }),
        })
        if (cancelled || !response.ok) return
        const body = (await response.json()) as { status?: string }
        if (body.status === 'approved') {
          // 批准后才持久化凭证：远程模式下交给主进程加密保存，重启免重新申请。
          // 保存失败不阻断进入应用：同源 cookie 已经生效。
          if (isRemoteConnection()) {
            try {
              const connection = await window.opsDesktop?.getConnection?.()
              const baseUrl =
                connection?.baseUrl || (await window.opsDesktop?.getApiOrigin?.()) || ''
              if (baseUrl) {
                await window.opsDesktop?.saveConnection?.({
                  mode: 'remote',
                  baseUrl,
                  deviceToken: pending.token,
                })
              }
            } catch {
              // 凭证保存失败时仍可依赖 cookie 使用当前会话。
            }
          }
          savePendingRequest(null)
          setPending(null)
          resetApiToken()
          setPhase('ready')
        } else if (body.status === 'denied') {
          savePendingRequest(null)
          setPending(null)
          message.error('主设备拒绝了本次接入请求')
          setPhase('request')
        }
      } catch {
        // 网络抖动继续轮询即可。
      }
    }

    void tick()
    pollTimer.current = window.setInterval(tick, 3000)
    return () => {
      cancelled = true
      if (pollTimer.current) window.clearInterval(pollTimer.current)
      pollTimer.current = null
    }
  }, [phase, pending])

  const submitBootstrap = async () => {
    const token = bootstrapToken.trim()
    if (!token) {
      message.warning('请填写初始化令牌')
      return
    }
    setSubmitting(true)
    try {
      const response = await fetch(withBase('/api/device-access/bootstrap'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, name: deviceName.trim() || undefined }),
      })
      if (!response.ok) {
        const detail = (await response.json().catch(() => ({}))) as { detail?: string }
        message.error(detail.detail ?? '初始化失败')
        return
      }
      message.success('设备已绑定')
      resetApiToken()
      setPhase('ready')
    } finally {
      setSubmitting(false)
    }
  }

  const submitRequest = async () => {
    setSubmitting(true)
    try {
      const response = await fetch(withBase('/api/device-access/request'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: deviceName.trim() || undefined }),
      })
      if (!response.ok) {
        const detail = (await response.json().catch(() => ({}))) as { detail?: string }
        message.error(detail.detail ?? '申请失败')
        return
      }
      const body = (await response.json()) as { request: { id: string }; token: string }
      const next = { requestId: body.request.id, token: body.token }
      // 申请阶段的 token 尚未生效，不能提前交给主进程；
      // 批准后在 claim 成功时再持久化（见下方轮询逻辑）。
      savePendingRequest(next)
      setPending(next)
      setPhase('pending')
    } finally {
      setSubmitting(false)
    }
  }

  if (phase === 'checking') {
    return (
      <Center>
        <Spin />
      </Center>
    )
  }

  if (phase === 'ready') return <>{children}</>

  if (phase === 'offline') {
    return (
      <Center>
        <div className="device-gate-panel">
          <Title level={4}>无法连接后端</Title>
          <Paragraph type="secondary">
            后端服务可能正在重启。请确认服务已启动后重试。
          </Paragraph>
          <Button type="primary" onClick={() => void evaluate()}>
            重试
          </Button>
          <ConnectionSwitch />
        </div>
      </Center>
    )
  }

  if (phase === 'bootstrap') {
    return (
      <Center>
        <div className="device-gate-panel">
          <Title level={4}>初始化这台设备</Title>
          <Paragraph type="secondary">
            这是第一次启动。请填入初始化令牌完成绑定，这台设备将成为管理员。
          </Paragraph>
          <Paragraph type="secondary" className="device-gate-hint">
            令牌在数据目录的 <Text code>bootstrap-token</Text> 文件里；
            容器部署可用 <Text code>docker compose logs</Text> 查看。
          </Paragraph>
          <Input
            placeholder="初始化令牌"
            value={bootstrapToken}
            onChange={(event) => setBootstrapToken(event.target.value)}
            onPressEnter={() => void submitBootstrap()}
          />
          <Input
            placeholder="设备名称（可选）"
            value={deviceName}
            onChange={(event) => setDeviceName(event.target.value)}
            onPressEnter={() => void submitBootstrap()}
          />
          <Button type="primary" loading={submitting} onClick={() => void submitBootstrap()}>
            绑定这台设备
          </Button>
          <ConnectionSwitch />
        </div>
      </Center>
    )
  }

  if (phase === 'pending' && pending) {
    return (
      <Center>
        <div className="device-gate-panel">
          <Title level={4}>等待主设备确认</Title>
          <Paragraph type="secondary">
            请到已绑定的设备上打开「设置 → 设备」，批准这条请求并选择权限。
            本页会自动进入，无需刷新。
          </Paragraph>
          <div className="device-gate-pending">
            <Spin size="small" />
            <Text type="secondary">等待批准…</Text>
          </div>
          <Button
            onClick={() => {
              savePendingRequest(null)
              setPending(null)
              setPhase('request')
            }}
          >
            取消申请
          </Button>
          <ConnectionSwitch />
        </div>
      </Center>
    )
  }

  return (
    <Center>
      <div className="device-gate-panel">
        <Title level={4}>此设备尚未授权</Title>
        <Paragraph type="secondary">
          向已绑定的设备发送接入请求，由它决定是否允许以及权限级别。
        </Paragraph>
        <Input
          placeholder="设备名称"
          value={deviceName}
          onChange={(event) => setDeviceName(event.target.value)}
          onPressEnter={() => void submitRequest()}
        />
        <Button type="primary" loading={submitting} onClick={() => void submitRequest()}>
          发送接入请求
        </Button>
        <ConnectionSwitch />
      </div>
    </Center>
  )
}

function Center({ children }: { children: React.ReactNode }) {
  return <div className="device-gate">{children}</div>
}

function defaultDeviceName(): string {
  if (typeof navigator === 'undefined') return ''
  const ua = navigator.userAgent
  if (/iPhone/i.test(ua)) return 'iPhone'
  if (/iPad/i.test(ua)) return 'iPad'
  if (/Android/i.test(ua)) return 'Android 设备'
  if (/Macintosh/i.test(ua)) return 'Mac'
  if (/Windows/i.test(ua)) return 'Windows'
  if (/Linux/i.test(ua)) return 'Linux'
  return ''
}
