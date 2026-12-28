/**
 * 设备接入门禁。
 *
 * 挂载 App 之前先过这道门：
 * - 本机桌面模式：使用本机 API 凭证直接进入，不再要求设备授权
 * - 远程模式已授权：直接进入应用
 * - 远程服务器未绑定：用初始化令牌绑定第一台设备（管理员）
 * - 远程服务器已绑定：发送接入请求 → 管理员核对配对码并批准 → 自动进入
 *
 * 桌面端首次启动会先让用户选择「本机使用」或「连接服务器」。
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Input, Space, Spin, message } from 'antd'
import {
  ArrowLeftOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DesktopOutlined,
  LockOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SwapOutlined,
} from '@ant-design/icons'

import { authFetch, isRemoteConnection, resetApiToken, withBase } from '../api/client'
import {
  isValidServerUrl,
  normalizeServerUrl,
  pairingCode,
} from './deviceAccess'
import { errorProbeResult, probeStateTone } from './connectionProfiles'

type Phase =
  | 'checking'
  | 'ready'
  | 'choose'
  | 'bootstrap'
  | 'request'
  | 'pending'
  | 'offline'
  | 'local-error'

interface StatusPayload {
  bootstrapped: boolean
  deviceCount: number
  secureCookie: boolean
}

interface PendingRequest {
  requestId: string
  token: string
  code?: string
  name?: string
  createdAt?: number
}

type SaveConnectionInput = {
  mode: 'local' | 'remote'
  profileId?: string
  baseUrl?: string
  name?: string
  deviceToken?: string | null
}

const REQUEST_STORAGE_KEY = 'youji.device.request'
const ONBOARDED_KEY = 'youji.connection.onboarded'

/** 保存申请信息：页面刷新后仍能继续轮询，不必重新申请。 */
function loadPendingRequest(): PendingRequest | null {
  try {
    const raw = localStorage.getItem(REQUEST_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PendingRequest>
    if (!parsed.requestId || !parsed.token) return null
    return {
      requestId: parsed.requestId,
      token: parsed.token,
      code: typeof parsed.code === 'string' ? parsed.code : undefined,
      name: typeof parsed.name === 'string' ? parsed.name : undefined,
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : undefined,
    }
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

function hasOnboarded(): boolean {
  try {
    return localStorage.getItem(ONBOARDED_KEY) === '1'
  } catch {
    // 无法持久化时跳过首次选择，避免每次启动都打断。
    return true
  }
}

function markOnboarded(): void {
  try {
    localStorage.setItem(ONBOARDED_KEY, '1')
  } catch {
    // 忽略
  }
}

async function readStatus(): Promise<StatusPayload | null> {
  try {
    const response = await fetch(withBase('/api/device-access/status'), {
      cache: 'no-store',
    })
    if (!response.ok) return null
    return (await response.json()) as StatusPayload
  } catch {
    return null
  }
}

/** 用当前凭证探测是否已通过认证；本机模式走 api-token，远程模式走设备凭证/cookie。 */
async function probeAuthenticated(): Promise<boolean> {
  try {
    const response = await authFetch(withBase('/api/sessions'), { cache: 'no-store' })
    return response.ok
  } catch {
    return false
  }
}

/** 本机桌面首次安装：没有任何会话，且模型服务尚未配置。 */
async function isFreshLocalInstall(): Promise<boolean> {
  try {
    const [sessionsResponse, statusResponse] = await Promise.all([
      authFetch(withBase('/api/sessions'), { cache: 'no-store' }),
      authFetch(withBase('/api/settings/status'), { cache: 'no-store' }),
    ])
    if (!sessionsResponse.ok || !statusResponse.ok) return false
    const sessions = (await sessionsResponse.json()) as unknown
    const status = (await statusResponse.json()) as { needs_setup?: boolean }
    return Array.isArray(sessions) && sessions.length === 0 && Boolean(status?.needs_setup)
  } catch {
    return false
  }
}

/** 远程模式下把设备凭证交给主进程加密保存；失败不阻断当前会话。 */
async function persistRemoteToken(token: string): Promise<void> {
  if (!isRemoteConnection()) return
  try {
    const connection = await window.opsDesktop?.getConnection?.()
    const baseUrl =
      connection?.baseUrl || (await window.opsDesktop?.getApiOrigin?.()) || ''
    if (baseUrl) {
      await window.opsDesktop?.saveConnection?.({
        mode: 'remote',
        baseUrl,
        deviceToken: token,
      })
    }
  } catch {
    // 凭证保存失败时仍可依赖同源 cookie 使用当前会话。
  }
}

async function validateDeviceToken(token: string): Promise<boolean> {
  try {
    const response = await fetch(withBase('/api/sessions'), {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
    })
    return response.ok
  } catch {
    return false
  }
}

async function copyText(value: string, success: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    message.success(success)
  } catch {
    message.error('复制失败，请手动选择')
  }
}

function BrandMark() {
  return (
    <span className="device-gate-logo" aria-hidden="true">
      <svg viewBox="0 0 64 64" width="26" height="26" fill="none">
        <line
          x1="17"
          y1="45"
          x2="47"
          y2="19"
          stroke="currentColor"
          strokeWidth="3.2"
          strokeLinecap="round"
          opacity=".5"
        />
        <circle cx="17" cy="45" r="4" fill="currentColor" />
        <circle cx="32" cy="32" r="4" fill="currentColor" />
        <rect x="41.5" y="13.5" width="11" height="11" rx="2.5" fill="currentColor" />
      </svg>
    </span>
  )
}

function BrandHeader() {
  return (
    <div className="device-gate-brand">
      <BrandMark />
      <div className="device-gate-brand-text">
        <div className="device-gate-wordmark">YOUJI</div>
        <div className="device-gate-tagline">有迹 · 远程运维智能体</div>
      </div>
    </div>
  )
}

function GateShell({ wide, children }: { wide?: boolean; children: ReactNode }) {
  return (
    <div className="device-gate">
      <div className={`device-gate-shell${wide ? ' is-wide' : ''}`}>
        <BrandHeader />
        {children}
      </div>
    </div>
  )
}

function GateCard({ wide, children }: { wide?: boolean; children: ReactNode }) {
  return <div className={`device-gate-card${wide ? ' is-wide' : ''}`}>{children}</div>
}

function ServerChip({
  url,
  online,
  label = '远程服务器',
}: {
  url: string
  online: boolean
  label?: string
}) {
  return (
    <div className="device-gate-server">
      <span className="device-gate-server-icon">
        <CloudServerOutlined />
      </span>
      <div className="device-gate-server-text">
        <span className="device-gate-server-label">{label}</span>
        <span className="device-gate-server-url" title={url}>
          {url || '—'}
        </span>
      </div>
      <span className={`device-gate-server-status${online ? ' is-online' : ''}`}>
        <span className={`status-dot${online ? ' ok' : ''}`} />
        {online ? '在线' : '离线'}
      </span>
    </div>
  )
}

function ConnectionFooter({
  connection,
  isDesktop,
  onSwitch,
}: {
  connection: DesktopConnection | null
  isDesktop: boolean
  onSwitch?: () => void
}) {
  if (!isDesktop) return null
  const label =
    connection?.mode === 'remote'
      ? connection.name || '远程服务器'
      : '本机模式 · 数据保存在这台电脑'
  return (
    <div className="device-gate-footer">
      <span className="device-gate-footer-label" title={label}>
        {label}
      </span>
      {isDesktop && onSwitch && (
        <Button
          type="link"
          size="small"
          className="device-gate-footer-action"
          icon={<SwapOutlined />}
          onClick={onSwitch}
        >
          切换连接方式
        </Button>
      )}
    </div>
  )
}

export interface DeviceGateProps {
  children: ReactNode
}

export function DeviceGate({ children }: DeviceGateProps) {
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  const isDesktop = Boolean(bridge?.getConnection)
  const [phase, setPhase] = useState<Phase>('checking')
  const [status, setStatus] = useState<StatusPayload | null>(null)
  const [connection, setConnection] = useState<DesktopConnection | null>(null)
  const [chooserCanGoBack, setChooserCanGoBack] = useState(false)
  const [chooserUrl, setChooserUrl] = useState('')
  const [bootstrapToken, setBootstrapToken] = useState('')
  const [deviceName, setDeviceName] = useState(defaultDeviceName())
  const [submitting, setSubmitting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [pending, setPending] = useState<PendingRequest | null>(loadPendingRequest())
  const [showTokenForm, setShowTokenForm] = useState(false)
  const [deviceTokenInput, setDeviceTokenInput] = useState('')
  const [tokenSubmitting, setTokenSubmitting] = useState(false)
  const [probes, setProbes] = useState<
    Record<string, DesktopConnectionProbeResult | 'loading'>
  >({})
  const evaluatingRef = useRef(false)

  const remote = isRemoteConnection()
  const serverUrl = remote
    ? connection?.baseUrl ?? ''
    : isDesktop
      ? '本机'
      : typeof window !== 'undefined'
        ? window.location.origin
        : ''

  useEffect(() => {
    if (!bridge?.getConnection) return
    let cancelled = false
    void bridge
      .getConnection()
      .then((current) => {
        if (cancelled) return
        setConnection(current)
        if (current.baseUrl) setChooserUrl(current.baseUrl)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [bridge])

  useEffect(() => {
    if (phase !== 'choose' || !bridge?.probeConnection) return
    const profiles = connection?.profiles ?? []
    if (profiles.length === 0) return
    let cancelled = false
    setProbes(
      Object.fromEntries(profiles.map((profile) => [profile.id, 'loading' as const])),
    )
    for (const profile of profiles) {
      void bridge
        .probeConnection({ profileId: profile.id })
        .then((response) => {
          if (cancelled) return
          setProbes((prev) => ({
            ...prev,
            [profile.id]:
              response.ok && response.result
                ? response.result
                : errorProbeResult(response.error ?? '检测失败'),
          }))
        })
        .catch((error) => {
          if (cancelled) return
          setProbes((prev) => ({
            ...prev,
            [profile.id]: errorProbeResult(
              error instanceof Error ? error.message : String(error),
            ),
          }))
        })
    }
    return () => {
      cancelled = true
    }
  }, [phase, connection, bridge])

  /** 首屏判定：先看是否已认证，再看是"未初始化"还是"未授权"。 */
  const evaluate = useCallback(async (silent = false) => {
    if (evaluatingRef.current) return
    evaluatingRef.current = true
    if (!silent) setPhase('checking')
    try {
      const desktop = Boolean(window.opsDesktop?.getConnection)
      const remoteMode = isRemoteConnection()
      const authed = await probeAuthenticated()
      if (authed) {
        if (desktop && !remoteMode && !hasOnboarded()) {
          if (await isFreshLocalInstall()) {
            setChooserCanGoBack(false)
            setPhase('choose')
            return
          }
          markOnboarded()
        }
        setPhase('ready')
        return
      }
      const info = await readStatus()
      if (!info) {
        setPhase('offline')
        return
      }
      setStatus(info)
      if (desktop && !remoteMode) {
        // 本机桌面使用 api-token 认证；走到这里说明本机凭证没有通过校验。
        setPhase('local-error')
        return
      }
      if (!info.bootstrapped) {
        savePendingRequest(null)
        setPending(null)
        setPhase('bootstrap')
        return
      }
      const stored = loadPendingRequest()
      if (stored) {
        setPending(stored)
        setPhase('pending')
      } else {
        setPhase('request')
      }
    } finally {
      evaluatingRef.current = false
    }
  }, [])

  useEffect(() => {
    void evaluate()
  }, [evaluate])

  // 离线时自动重试，用户也可以手动点重试。
  useEffect(() => {
    if (phase !== 'offline') return
    const timer = window.setInterval(() => {
      void evaluate(true)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [phase, evaluate])

  /** 待确认阶段轮询：管理员批准后自动换成正式凭证并进入应用。 */
  useEffect(() => {
    if (phase !== 'pending' || !pending) return
    let cancelled = false
    let timer: number | null = null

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
          await persistRemoteToken(pending.token)
          savePendingRequest(null)
          setPending(null)
          resetApiToken()
          setPhase('ready')
        } else if (body.status === 'denied') {
          savePendingRequest(null)
          setPending(null)
          message.error('管理员拒绝了本次接入请求')
          setPhase('request')
        }
      } catch {
        // 网络抖动继续轮询即可。
      }
    }

    void tick()
    timer = window.setInterval(() => void tick(), 2000)
    return () => {
      cancelled = true
      if (timer) window.clearInterval(timer)
    }
  }, [phase, pending])

  const saveAndRelaunch = async (input: SaveConnectionInput): Promise<boolean> => {
    if (!bridge?.saveConnection) return false
    setSaving(true)
    try {
      const result = await bridge.saveConnection({ ...input, relaunch: true })
      if (!result.ok) {
        message.error(result.error ?? '保存失败')
        return false
      }
      message.success('已保存，正在切换…')
      if (result.reloading || result.relaunching) return true
      if (bridge.relaunch) {
        await bridge.relaunch()
        return true
      }
      message.info('请手动退出并重新打开应用')
      return true
    } finally {
      setSaving(false)
    }
  }

  const openChooser = () => {
    setChooserUrl(connection?.baseUrl ?? '')
    setChooserCanGoBack(true)
    setPhase('choose')
  }

  const chooseLocal = async () => {
    const current = await bridge?.getConnection?.().catch(() => null)
    if (current?.mode === 'local') {
      markOnboarded()
      setPhase('checking')
      await evaluate()
      return
    }
    if (bridge?.activateConnection) {
      setSaving(true)
      try {
        const result = await bridge.activateConnection(null)
        if (!result.ok) {
          message.error(result.error ?? '切换失败')
          return
        }
        message.success('正在切换到本机模式…')
      } finally {
        setSaving(false)
      }
      return
    }
    await saveAndRelaunch({ mode: 'local' })
  }

  const switchToProfile = async (profile: DesktopConnectionProfile) => {
    const current = await bridge?.getConnection?.().catch(() => null)
    if (current?.mode === 'remote' && current.activeProfileId === profile.id) {
      setPhase('checking')
      await evaluate()
      return
    }
    if (bridge?.activateConnection) {
      setSaving(true)
      try {
        const result = await bridge.activateConnection(profile.id)
        if (!result.ok) {
          message.error(result.error ?? '切换失败')
          return
        }
        message.success(`正在切换到「${profile.name}」…`)
      } finally {
        setSaving(false)
      }
      return
    }
    await saveAndRelaunch({ mode: 'remote', profileId: profile.id })
  }

  const chooseRemote = async () => {
    const url = normalizeServerUrl(chooserUrl)
    if (!isValidServerUrl(url)) {
      message.warning('请输入以 http:// 或 https:// 开头的服务器地址')
      return
    }
    const current = await bridge?.getConnection?.().catch(() => null)
    if (current?.mode === 'remote' && current.baseUrl === url) {
      setPhase('checking')
      await evaluate()
      return
    }
    const saved = current?.profiles.find((profile) => profile.baseUrl === url)
    if (saved) {
      await switchToProfile(saved)
      return
    }
    await saveAndRelaunch({ mode: 'remote', baseUrl: url })
  }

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
      const body = (await response.json()) as { token?: string }
      if (body.token) await persistRemoteToken(body.token)
      message.success('设备已绑定')
      savePendingRequest(null)
      setPending(null)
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
      const body = (await response.json()) as {
        request: { id: string; code?: string; name?: string }
        token: string
      }
      const next: PendingRequest = {
        requestId: body.request.id,
        token: body.token,
        code: body.request.code ?? pairingCode(body.request.id),
        name: body.request.name ?? deviceName.trim(),
        createdAt: Date.now(),
      }
      // 申请阶段的 token 尚未生效，不能提前交给主进程；
      // 批准后在 claim 成功时再持久化（见上方轮询逻辑）。
      savePendingRequest(next)
      setPending(next)
      setPhase('pending')
    } finally {
      setSubmitting(false)
    }
  }

  const cancelPending = () => {
    const current = pending
    savePendingRequest(null)
    setPending(null)
    setPhase('request')
    if (current) {
      void fetch(withBase('/api/device-access/cancel'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: current.requestId, token: current.token }),
      }).catch(() => {})
    }
  }

  const submitDeviceToken = async () => {
    const token = deviceTokenInput.trim()
    if (!token) {
      message.warning('请填写设备凭证')
      return
    }
    setTokenSubmitting(true)
    try {
      const valid = await validateDeviceToken(token)
      if (!valid) {
        message.error('设备凭证无效或已撤销')
        return
      }
      const saved = await saveAndRelaunch({
        mode: 'remote',
        baseUrl: serverUrl,
        deviceToken: token,
      })
      if (saved) {
        setShowTokenForm(false)
        setDeviceTokenInput('')
      }
    } finally {
      setTokenSubmitting(false)
    }
  }

  if (phase === 'ready') return <>{children}</>

  if (phase === 'checking') {
    return (
      <GateShell>
        <GateCard>
          <div className="device-gate-loading">
            <Spin />
            <span>正在检查连接…</span>
          </div>
        </GateCard>
      </GateShell>
    )
  }

  if (phase === 'choose') {
    const currentMode = connection?.mode ?? 'local'
    const profiles = connection?.profiles ?? []
    return (
      <GateShell wide>
        <GateCard wide>
          <div className="device-gate-head">
            <div className="device-gate-eyebrow">开始使用</div>
            <h1 className="device-gate-title">选择使用方式</h1>
            <p className="device-gate-subtitle">
              本机模式开箱即用；需要多台设备共用数据时，连接一台已部署的 YOUJI 服务器。
            </p>
          </div>

          <div className="device-gate-chooser">
            <section className="device-gate-choice">
              <span className="device-gate-choice-icon">
                <DesktopOutlined />
              </span>
              <div className="device-gate-choice-heading">
                <div className="device-gate-choice-title">
                  本机使用
                  <span className="device-gate-choice-badge">默认</span>
                </div>
                <p className="device-gate-choice-desc">
                  在这台电脑上运行，数据只保存在本机。无需设备授权，打开即用。
                </p>
              </div>
              <ul className="device-gate-choice-points">
                <li>内置后端随客户端启动</li>
                <li>不需要初始化令牌或审批</li>
                <li>可随时切换到远程服务器</li>
              </ul>
              <Button
                type={currentMode === 'local' ? 'primary' : 'default'}
                block
                loading={saving}
                onClick={() => void chooseLocal()}
              >
                {currentMode === 'local' ? '继续使用本机' : '切换回本机模式'}
              </Button>
            </section>

            <section className="device-gate-choice">
              <span className="device-gate-choice-icon">
                <CloudServerOutlined />
              </span>
              <div className="device-gate-choice-heading">
                <div className="device-gate-choice-title">连接服务器</div>
                <p className="device-gate-choice-desc">
                  连接已部署的 YOUJI，多台设备共用同一份数据，权限按设备授予。
                </p>
              </div>
              <ul className="device-gate-choice-points">
                <li>手机、平板、其他电脑都能接入</li>
                <li>新设备需要管理员核对配对码后批准</li>
                <li>可分别设置为管理员、可执行或只读</li>
              </ul>
              {profiles.length > 0 && (
                <div className="device-gate-saved">
                  <div className="device-gate-saved-label">已保存的服务器</div>
                  {profiles.map((profile) => {
                    const isCurrent =
                      connection?.mode === 'remote' &&
                      connection.activeProfileId === profile.id
                    const probe = probes[profile.id]
                    const loadingProbe = probe === 'loading'
                    const tone =
                      probe && probe !== 'loading' ? probeStateTone(probe) : null
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        className={`device-gate-saved-item${isCurrent ? ' is-current' : ''}`}
                        disabled={saving}
                        onClick={() => void switchToProfile(profile)}
                      >
                        <span className="device-gate-saved-icon">
                          <CloudServerOutlined />
                        </span>
                        <span className="device-gate-saved-main">
                          <span className="device-gate-saved-name">
                            {profile.name}
                            {isCurrent && (
                              <span className="device-gate-saved-current">当前</span>
                            )}
                          </span>
                          <span
                            className="device-gate-saved-url"
                            title={profile.baseUrl}
                          >
                            {profile.baseUrl}
                          </span>
                          {tone && (
                            <span className={`device-gate-saved-status is-${tone.tone}`}>
                              <span
                                className={`status-dot ${
                                  tone.tone === 'ok'
                                    ? 'ok'
                                    : tone.tone === 'warn'
                                      ? 'warn'
                                      : tone.tone === 'error'
                                        ? 'err'
                                        : ''
                                }`}
                              />
                              {tone.label}
                              {tone.detail && tone.tone !== 'ok'
                                ? ` · ${tone.detail}`
                                : ''}
                            </span>
                          )}
                        </span>
                        <span className="device-gate-saved-action">
                          {loadingProbe ? (
                            <Spin size="small" />
                          ) : isCurrent ? (
                            '继续'
                          ) : (
                            '连接'
                          )}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
              <div className="device-gate-choice-form">
                <label className="device-gate-label" htmlFor="device-gate-chooser-url">
                  {profiles.length > 0 ? '添加新服务器' : '服务器地址'}
                </label>
                <Input
                  id="device-gate-chooser-url"
                  placeholder="http://192.168.1.10:8787"
                  value={chooserUrl}
                  onChange={(event) => setChooserUrl(event.target.value)}
                  onPressEnter={() => void chooseRemote()}
                />
                <Button
                  type={currentMode === 'remote' ? 'primary' : 'default'}
                  block
                  loading={saving}
                  onClick={() => void chooseRemote()}
                >
                  {currentMode === 'remote' ? '保存并切换' : '连接服务器'}
                </Button>
              </div>
            </section>
          </div>

          <div className="device-gate-chooser-foot">
            {chooserCanGoBack && (
              <Button
                type="link"
                size="small"
                icon={<ArrowLeftOutlined />}
                onClick={() => {
                  setPhase('checking')
                  void evaluate()
                }}
              >
                返回
              </Button>
            )}
            <span className="device-gate-hint">
              切换后页面会自动重新加载，本机与服务器数据互不影响。
            </span>
          </div>
        </GateCard>
      </GateShell>
    )
  }

  if (phase === 'offline') {
    return (
      <GateShell>
        <GateCard>
          <div className="device-gate-head">
            <div className="device-gate-eyebrow">{isDesktop && !remote ? '本机模式' : '远程服务器'}</div>
            <h1 className="device-gate-title">
              {isDesktop && !remote ? '本机服务未就绪' : '无法连接服务器'}
            </h1>
            <p className="device-gate-subtitle">
              {isDesktop && !remote
                ? '本机后端可能正在启动。请稍候重试，或切换连接方式。'
                : connection?.profiles.length
                  ? '请确认服务器已启动、地址可访问；也可以切换到其他已保存的服务器或本机模式。本页会自动重试。'
                  : '请确认服务器已启动、地址可访问；本页会自动重试。'}
            </p>
          </div>
          {!isDesktop || remote ? (
            <ServerChip
              url={serverUrl}
              online={false}
              label={isDesktop ? connection?.name || '远程服务器' : '当前服务器'}
            />
          ) : null}
          <div className="device-gate-actions">
            <Button
              type="primary"
              block
              icon={<ReloadOutlined />}
              onClick={() => void evaluate()}
            >
              重试
            </Button>
          </div>
          <ConnectionFooter
            connection={connection}
            isDesktop={isDesktop}
            onSwitch={isDesktop ? openChooser : undefined}
          />
        </GateCard>
      </GateShell>
    )
  }

  if (phase === 'local-error') {
    return (
      <GateShell>
        <GateCard>
          <div className="device-gate-head">
            <div className="device-gate-eyebrow">本机模式</div>
            <h1 className="device-gate-title">本机服务需要重新连接</h1>
            <p className="device-gate-subtitle">
              本机后端已启动，但当前凭证没有通过验证。请重试，或切换连接方式。
            </p>
          </div>
          <div className="device-gate-actions">
            <Button
              type="primary"
              block
              icon={<ReloadOutlined />}
              onClick={() => void evaluate()}
            >
              重试
            </Button>
          </div>
          <ConnectionFooter
            connection={connection}
            isDesktop={isDesktop}
            onSwitch={openChooser}
          />
        </GateCard>
      </GateShell>
    )
  }

  if (phase === 'bootstrap') {
    return (
      <GateShell>
        <GateCard>
          <div className="device-gate-head">
            <div className="device-gate-eyebrow">首次初始化</div>
            <h1 className="device-gate-title">绑定第一台设备</h1>
            <p className="device-gate-subtitle">
              这台服务器还没有绑定任何设备。第一台绑定的设备将成为管理员。
            </p>
          </div>
          <ServerChip
            url={serverUrl}
            online
            label={isDesktop ? connection?.name || '远程服务器' : '当前服务器'}
          />
          <div className="device-gate-field">
            <label className="device-gate-label" htmlFor="device-gate-bootstrap-token">
              初始化令牌
            </label>
            <Input.Password
              id="device-gate-bootstrap-token"
              placeholder="粘贴服务器启动日志里的令牌"
              value={bootstrapToken}
              onChange={(event) => setBootstrapToken(event.target.value)}
              onPressEnter={() => void submitBootstrap()}
            />
          </div>
          <div className="device-gate-field">
            <label className="device-gate-label" htmlFor="device-gate-bootstrap-name">
              设备名称
            </label>
            <Input
              id="device-gate-bootstrap-name"
              placeholder="例如：我的 Mac"
              value={deviceName}
              onChange={(event) => setDeviceName(event.target.value)}
              onPressEnter={() => void submitBootstrap()}
            />
          </div>
          <div className="device-gate-actions">
            <Button
              type="primary"
              block
              loading={submitting}
              icon={<SafetyCertificateOutlined />}
              onClick={() => void submitBootstrap()}
            >
              绑定并进入
            </Button>
          </div>
          <p className="device-gate-hint">
            令牌在服务器的数据目录 <code>bootstrap-token</code> 中；容器部署可查看 api 容器启动日志。绑定后令牌立即作废。
          </p>
          <ConnectionFooter
            connection={connection}
            isDesktop={isDesktop}
            onSwitch={isDesktop ? openChooser : undefined}
          />
        </GateCard>
      </GateShell>
    )
  }

  if (phase === 'pending' && pending) {
    const code = pending.code ?? pairingCode(pending.requestId)
    const name = pending.name || deviceName || '这台设备'
    return (
      <GateShell>
        <GateCard>
          <div className="device-gate-head">
            <div className="device-gate-eyebrow">等待管理员批准</div>
            <h1 className="device-gate-title">核对配对码</h1>
            <p className="device-gate-subtitle">
              请在已授权的设备上打开「设置 → 连接与设备」，找到这条请求并核对配对码。
            </p>
          </div>
          <ServerChip
            url={serverUrl}
            online
            label={isDesktop ? connection?.name || '远程服务器' : '当前服务器'}
          />
          <div className="device-gate-code">
            <div className="device-gate-code-main">
              <span className="device-gate-code-label">配对码</span>
              <span className="device-gate-code-value">{code}</span>
            </div>
            <Button
              size="small"
              icon={<CopyOutlined />}
              onClick={() => void copyText(code, '配对码已复制')}
            >
              复制
            </Button>
          </div>
          <ol className="device-gate-steps">
            <li>在已授权的设备上打开「设置 → 连接与设备」</li>
            <li>
              找到 <strong>{name}</strong> 的接入请求，核对配对码 <strong>{code}</strong>
            </li>
            <li>选择权限并批准，本页会自动进入</li>
          </ol>
          <div className="device-gate-wait">
            <Spin size="small" />
            <span>等待批准…</span>
          </div>
          <Space size={8} className="device-gate-pending-actions">
            <Button onClick={cancelPending}>取消申请</Button>
          </Space>
          <ConnectionFooter
            connection={connection}
            isDesktop={isDesktop}
            onSwitch={isDesktop ? openChooser : undefined}
          />
        </GateCard>
      </GateShell>
    )
  }

  // request 阶段
  return (
    <GateShell>
      <GateCard>
        <div className="device-gate-head">
          <div className="device-gate-eyebrow">连接服务器</div>
          <h1 className="device-gate-title">请求接入</h1>
          <p className="device-gate-subtitle">
            这台设备还没有获得授权。发送请求后，由管理员在已授权设备上批准。
          </p>
        </div>
        <ServerChip
          url={serverUrl}
          online
          label={isDesktop ? connection?.name || '远程服务器' : '当前服务器'}
        />
        {status && status.deviceCount > 0 && (
          <div className="device-gate-server-meta">
            服务器已绑定 {status.deviceCount} 台设备
          </div>
        )}
        <div className="device-gate-field">
          <label className="device-gate-label" htmlFor="device-gate-request-name">
            设备名称
          </label>
          <Input
            id="device-gate-request-name"
            placeholder="例如：我的 iPhone"
            value={deviceName}
            onChange={(event) => setDeviceName(event.target.value)}
            onPressEnter={() => void submitRequest()}
          />
        </div>
        <div className="device-gate-actions">
          <Button
            type="primary"
            block
            loading={submitting}
            icon={<LockOutlined />}
            onClick={() => void submitRequest()}
          >
            发送接入请求
          </Button>
        </div>

        {isDesktop && (
          <div className="device-gate-token-area">
            {!showTokenForm ? (
              <Button
                type="link"
                size="small"
                className="device-gate-token-toggle"
                onClick={() => setShowTokenForm(true)}
              >
                已有设备凭证？直接连接
              </Button>
            ) : (
              <div className="device-gate-token-form">
                <label className="device-gate-label" htmlFor="device-gate-device-token">
                  设备凭证
                </label>
                <Input.Password
                  id="device-gate-device-token"
                  placeholder="粘贴之前保存的设备凭证"
                  value={deviceTokenInput}
                  onChange={(event) => setDeviceTokenInput(event.target.value)}
                  onPressEnter={() => void submitDeviceToken()}
                />
                <Space size={8}>
                  <Button
                    size="small"
                    type="primary"
                    loading={tokenSubmitting}
                    onClick={() => void submitDeviceToken()}
                  >
                    使用凭证连接
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      setShowTokenForm(false)
                      setDeviceTokenInput('')
                    }}
                  >
                    取消
                  </Button>
                </Space>
              </div>
            )}
          </div>
        )}

        <ConnectionFooter
          connection={connection}
          isDesktop={isDesktop}
          onSwitch={isDesktop ? openChooser : undefined}
        />
      </GateCard>
    </GateShell>
  )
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
