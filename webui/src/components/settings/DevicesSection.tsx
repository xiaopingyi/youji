/**
 * 连接与设备面板。
 *
 * 把"连到哪里"和"谁被允许进来"放在同一个入口：
 * - 当前连接：本机模式 / 远程服务器与当前设备
 * - 连接方式：本机 / 远程服务器切换（桌面端可展开编辑）
 * - 待确认请求：核对配对码，选择角色后批准或拒绝
 * - 添加设备：复制服务器地址与三步接入指引
 * - 已授权设备：调角色、撤销
 *
 * 按 AGENTS.md 的信息密度要求：不使用整块警告卡片，
 * 安全含义写在行内 hint 与按钮 tooltip 里。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  Input,
  Popconfirm,
  Select,
  Space,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  CloudServerOutlined,
  CopyOutlined,
  DesktopOutlined,
  LaptopOutlined,
  MobileOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons'

import { request } from '../../api/client'
import {
  ROLE_HINTS,
  ROLE_LABELS,
  ROLE_OPTIONS,
  isValidServerUrl,
  normalizeServerUrl,
  pairingCode,
  platformLabel,
  relativeTime,
  type DeviceRole,
} from '../../app/deviceAccess'
import { SettingsEmpty, SettingsList, SettingsPanel, SettingsRow, copyText } from './shared'

const { Text } = Typography

type Mode = 'local' | 'remote'

interface DeviceRow {
  id: string
  name: string
  platform: string | null
  role: DeviceRole
  status: 'active' | 'revoked'
  createdAt: string
  lastSeenAt: string
  approvedAt: string | null
  revokedAt: string | null
}

interface PendingRow {
  id: string
  code?: string
  name: string
  platform: string | null
  clientIp: string | null
  createdAt: string
}

interface DevicesPayload {
  devices: DeviceRow[]
  pending: PendingRow[]
  currentDeviceId: string | null
}

function platformIcon(platform: string | null) {
  if (platform === 'ios' || platform === 'android') return <MobileOutlined />
  return <LaptopOutlined />
}

export function DevicesSection() {
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  const isDesktop = Boolean(bridge?.getConnection)
  const [data, setData] = useState<DevicesPayload | null>(null)
  const [connection, setConnection] = useState<DesktopConnection | null>(null)
  const [connectionLoaded, setConnectionLoaded] = useState(!isDesktop)
  const [loading, setLoading] = useState(false)
  const [approveRole, setApproveRole] = useState<Record<string, DeviceRole>>({})
  const [editorOpen, setEditorOpen] = useState(false)
  const [mode, setMode] = useState<Mode>('local')
  const [baseUrl, setBaseUrl] = useState('')
  const [deviceToken, setDeviceToken] = useState('')
  const [saving, setSaving] = useState(false)
  const inFlight = useRef(false)

  const isLocalMode = isDesktop && connection?.mode === 'local'
  const serverUrl = isDesktop
    ? connection?.mode === 'remote'
      ? connection.baseUrl ?? ''
      : ''
    : typeof window !== 'undefined'
      ? window.location.origin
      : ''

  useEffect(() => {
    if (!bridge?.getConnection) {
      setConnectionLoaded(true)
      return
    }
    let cancelled = false
    void bridge
      .getConnection()
      .then((current) => {
        if (cancelled) return
        setConnection(current)
        setMode(current.mode)
        setBaseUrl(current.baseUrl ?? '')
        setConnectionLoaded(true)
      })
      .catch(() => {
        if (!cancelled) setConnectionLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [bridge])

  const load = useCallback(async (silent = false) => {
    if (silent && inFlight.current) return
    inFlight.current = true
    if (!silent) setLoading(true)
    try {
      const payload = await request<DevicesPayload>('/api/devices', { cache: 'no-store' })
      setData(payload)
    } catch (error) {
      if (!silent) message.error((error as Error).message)
    } finally {
      inFlight.current = false
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // 常驻轮询：没有待确认请求时也要能自动发现新设备申请，后台标签页暂停。
  useEffect(() => {
    if (!connectionLoaded || isLocalMode) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void load(true)
    }, 3000)
    return () => window.clearInterval(timer)
  }, [connectionLoaded, isLocalMode, load])

  const approve = async (requestId: string) => {
    const role = approveRole[requestId] ?? 'viewer'
    try {
      await request(`/api/devices/requests/${requestId}/approve`, {
        method: 'POST',
        body: JSON.stringify({ role }),
      })
      message.success('已批准')
      await load()
    } catch (error) {
      message.error((error as Error).message)
    }
  }

  const deny = async (requestId: string) => {
    try {
      await request(`/api/devices/requests/${requestId}/deny`, { method: 'POST' })
      message.success('已拒绝')
      await load()
    } catch (error) {
      message.error((error as Error).message)
    }
  }

  const revoke = async (deviceId: string) => {
    try {
      await request(`/api/devices/${deviceId}`, { method: 'DELETE' })
      message.success('已撤销，该设备的凭证立即失效')
      await load()
    } catch (error) {
      message.error((error as Error).message)
    }
  }

  const patch = async (deviceId: string, body: Record<string, unknown>) => {
    try {
      await request(`/api/devices/${deviceId}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      })
      await load()
    } catch (error) {
      message.error((error as Error).message)
    }
  }

  const openEditor = (preferred: Mode) => {
    setMode(preferred)
    setBaseUrl(connection?.baseUrl ?? '')
    setDeviceToken('')
    setEditorOpen(true)
  }

  const saveConnection = async () => {
    if (!bridge?.saveConnection) return
    const normalizedBase = normalizeServerUrl(baseUrl)
    if (mode === 'remote' && !isValidServerUrl(normalizedBase)) {
      message.warning('请输入以 http:// 或 https:// 开头的服务器地址')
      return
    }
    setSaving(true)
    try {
      const result = await bridge.saveConnection({
        mode,
        ...(mode === 'remote' ? { baseUrl: normalizedBase } : {}),
        // 留空表示沿用已保存的凭证，避免只改地址就掉登录。
        ...(mode === 'remote' && deviceToken.trim()
          ? { deviceToken: deviceToken.trim() }
          : {}),
        relaunch: true,
      })
      if (!result.ok) {
        message.error(result.error ?? '保存失败')
        return
      }
      message.success('已保存，正在重启应用…')
      setDeviceToken('')
      if (result.relaunching) return
      if (bridge.relaunch) await bridge.relaunch()
      else message.info('请手动退出并重新打开应用')
    } finally {
      setSaving(false)
    }
  }

  const activeDevices = (data?.devices ?? []).filter((item) => item.status === 'active')
  const pending = data?.pending ?? []
  const currentDevice =
    activeDevices.find((item) => item.id === data?.currentDeviceId) ?? null
  const adminCount = activeDevices.filter((item) => item.role === 'admin').length
  const normalizedBase = normalizeServerUrl(baseUrl)
  const dirty = connection
    ? connection.mode !== mode ||
      (mode === 'remote' && (connection.baseUrl ?? '') !== normalizedBase) ||
      (mode === 'remote' && deviceToken.trim().length > 0)
    : false

  const refreshButton = (
    <Button
      size="small"
      icon={<ReloadOutlined />}
      loading={loading}
      onClick={() => void load()}
    >
      刷新
    </Button>
  )

  if (!connectionLoaded) {
    return (
      <SettingsPanel
        icon={<LaptopOutlined />}
        title="连接与权限"
        description="正在读取当前连接…"
      >
        <Text type="secondary">加载中…</Text>
      </SettingsPanel>
    )
  }

  return (
    <SettingsPanel
      icon={<LaptopOutlined />}
      title="连接与权限"
      extra={refreshButton}
    >
      <div className="device-context">
        <span className="device-context-icon">
          {isLocalMode ? (
            <DesktopOutlined />
          ) : currentDevice ? (
            platformIcon(currentDevice.platform)
          ) : (
            <CloudServerOutlined />
          )}
        </span>
        <div className="device-context-main">
          <div className="device-context-title">
            {isLocalMode ? (
              <>
                <span>本机模式</span>
                <Tag>当前</Tag>
              </>
            ) : (
              <>
                <span>{currentDevice ? currentDevice.name : '当前连接'}</span>
                <Tag color="processing">当前设备</Tag>
                {currentDevice && <Tag>{ROLE_LABELS[currentDevice.role]}</Tag>}
              </>
            )}
          </div>
          <div className="device-context-desc">
            {isLocalMode
              ? '数据保存在这台电脑，无需设备授权。'
              : `${serverUrl ? `${serverUrl} · ` : ''}${
                  currentDevice
                    ? `${ROLE_HINTS[currentDevice.role]} · 最近活跃 ${relativeTime(currentDevice.lastSeenAt)}`
                    : '管理员凭证'
                }`}
          </div>
        </div>
        {isDesktop && (
          <Button
            size="small"
            onClick={() => {
              if (editorOpen) setEditorOpen(false)
              else openEditor(isLocalMode ? 'remote' : connection?.mode ?? 'remote')
            }}
          >
            {editorOpen ? '收起' : isLocalMode ? '连接服务器' : '切换连接方式'}
          </Button>
        )}
      </div>

      {isDesktop && editorOpen && (
        <div className="connection-editor">
          <div className="connection-modes" role="radiogroup" aria-label="连接方式">
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'local'}
              className={`connection-mode${mode === 'local' ? ' is-active' : ''}`}
              onClick={() => setMode('local')}
            >
              <span className="connection-mode-icon">
                <DesktopOutlined />
              </span>
              <span className="connection-mode-main">
                <span className="connection-mode-title">本机模式</span>
                <span className="connection-mode-desc">
                  启动内置后端，数据保存在这台电脑；无需设备授权。
                </span>
              </span>
              <span className="connection-mode-radio" aria-hidden="true" />
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'remote'}
              className={`connection-mode${mode === 'remote' ? ' is-active' : ''}`}
              onClick={() => setMode('remote')}
            >
              <span className="connection-mode-icon">
                <CloudServerOutlined />
              </span>
              <span className="connection-mode-main">
                <span className="connection-mode-title">远程服务器</span>
                <span className="connection-mode-desc">
                  连接已部署的 YOUJI；本机不再启动后端，多台设备共用同一份数据。
                </span>
              </span>
              <span className="connection-mode-radio" aria-hidden="true" />
            </button>
          </div>

          {mode === 'remote' && (
            <div className="connection-form">
              <div className="connection-field">
                <label className="connection-label" htmlFor="connection-base-url">
                  服务器地址
                </label>
                <Input
                  id="connection-base-url"
                  placeholder="https://youji.example.com"
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                />
              </div>
              <div className="connection-field">
                <label className="connection-label" htmlFor="connection-device-token">
                  设备凭证（可选）
                </label>
                <Input.Password
                  id="connection-device-token"
                  placeholder={
                    connection?.hasToken
                      ? '已保存，留空保持不变'
                      : '首次连接留空，保存后走接入流程'
                  }
                  value={deviceToken}
                  onChange={(event) => setDeviceToken(event.target.value)}
                />
                <div className="connection-hint">
                  {connection?.hasToken
                    ? '同一服务器留空会沿用已保存的凭证；更换服务器后需要重新授权。'
                    : '留空保存后，应用会重启并进入接入流程；已有凭证可直接粘贴。'}
                </div>
              </div>
            </div>
          )}

          <div className="connection-editor-actions">
            <Button
              size="small"
              type="primary"
              loading={saving}
              disabled={!dirty}
              onClick={() => void saveConnection()}
            >
              保存并重启
            </Button>
            <Button size="small" onClick={() => setEditorOpen(false)}>
              取消
            </Button>
            <Text type="secondary" className="connection-editor-hint">
              切换连接方式不会删除本机数据。
            </Text>
          </div>
        </div>
      )}

      {isLocalMode ? (
        !editorOpen && (
          <Text type="secondary" className="settings-inline-hint">
            本机模式无需设备授权；需要多台设备共用数据时，点击上方「连接服务器」切换到远程服务器。
          </Text>
        )
      ) : (
        <>
          {pending.length > 0 && (
            <div className="device-section">
              <div className="device-section-head">
                <span className="device-section-title">待确认请求</span>
                <Tag color="processing">{pending.length}</Tag>
              </div>
              <div className="device-pending">
                <SettingsList>
                  {pending.map((item) => {
                    const role = approveRole[item.id] ?? 'viewer'
                    const code = item.code ?? pairingCode(item.id)
                    return (
                      <SettingsRow
                        key={item.id}
                        icon={platformIcon(item.platform)}
                        title={
                          <Space size={8} wrap>
                            <span>{item.name}</span>
                            <span
                              className="device-pair-code"
                              title="请与设备端显示的配对码核对"
                            >
                              <span className="device-pair-code-label">配对码</span>
                              {code}
                            </span>
                          </Space>
                        }
                        description={
                          <span>
                            {item.clientIp ? `${item.clientIp} · ` : ''}
                            {relativeTime(item.createdAt)}发起 · {platformLabel(item.platform)}
                          </span>
                        }
                        control={
                          <Space size={6} wrap>
                            <Tooltip title={ROLE_HINTS[role]}>
                              <Select<DeviceRole>
                                size="small"
                                value={role}
                                style={{ width: 104 }}
                                onChange={(value) =>
                                  setApproveRole((prev) => ({ ...prev, [item.id]: value }))
                                }
                                options={ROLE_OPTIONS}
                              />
                            </Tooltip>
                            <Button
                              size="small"
                              type="primary"
                              onClick={() => void approve(item.id)}
                            >
                              批准
                            </Button>
                            <Button size="small" onClick={() => void deny(item.id)}>
                              拒绝
                            </Button>
                          </Space>
                        }
                      />
                    )
                  })}
                </SettingsList>
              </div>
            </div>
          )}

          {serverUrl && (
            <div className="device-section">
              <div className="device-section-head">
                <span className="device-section-title">添加设备</span>
              </div>
              <div className="device-add">
                <div className="device-add-head">
                  <span className="device-add-icon">
                    <PlusOutlined />
                  </span>
                  <div className="device-add-main">
                    <div className="device-add-title">在另一台设备上接入</div>
                    <div className="device-add-desc">
                      打开下面的地址，发送接入请求后回到这里核对配对码并批准。
                    </div>
                  </div>
                </div>
                <div className="device-add-url">
                  <code>{serverUrl}</code>
                  <Button
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={() => void copyText(serverUrl, '接入地址已复制')}
                  >
                    复制地址
                  </Button>
                </div>
                <ol className="device-add-steps">
                  <li>在另一台设备打开上面的地址，或桌面客户端选择「连接服务器」</li>
                  <li>输入设备名称并发送接入请求</li>
                  <li>回到这里核对配对码，选择权限并批准</li>
                </ol>
              </div>
            </div>
          )}

          <div className="device-section">
            <div className="device-section-head">
              <span className="device-section-title">已授权设备</span>
              <span className="device-section-count">{activeDevices.length}</span>
            </div>
            {activeDevices.length === 0 ? (
              <SettingsEmpty
                icon={<LaptopOutlined />}
                title="还没有已授权的设备"
                description="新设备发送接入请求后会出现在这里。"
              />
            ) : (
              <SettingsList>
                {activeDevices.map((item) => {
                  const isCurrent = item.id === data?.currentDeviceId
                  const roleLocked = isCurrent && item.role === 'admin' && adminCount <= 1
                  return (
                    <SettingsRow
                      key={item.id}
                      icon={platformIcon(item.platform)}
                      title={
                        <Space size={8} wrap>
                          <span>{item.name}</span>
                          {isCurrent && <Tag color="processing">当前设备</Tag>}
                        </Space>
                      }
                      description={
                        <span>
                          {ROLE_HINTS[item.role]} · {platformLabel(item.platform)} · 最近活跃{' '}
                          {relativeTime(item.lastSeenAt)}
                        </span>
                      }
                      control={
                        <Space size={6} wrap>
                          <Tooltip
                            title={
                              roleLocked ? '至少保留一台管理员设备' : ROLE_HINTS[item.role]
                            }
                          >
                            <Select<DeviceRole>
                              size="small"
                              value={item.role}
                              style={{ width: 96 }}
                              disabled={roleLocked}
                              onChange={(role) => void patch(item.id, { role })}
                              options={ROLE_OPTIONS}
                            />
                          </Tooltip>
                          <Popconfirm
                            title="撤销后该设备需重新申请接入"
                            okText="撤销"
                            cancelText="取消"
                            onConfirm={() => void revoke(item.id)}
                            disabled={isCurrent}
                          >
                            <Button
                              size="small"
                              danger
                              disabled={isCurrent}
                              title={isCurrent ? '不能撤销当前设备' : undefined}
                            >
                              撤销
                            </Button>
                          </Popconfirm>
                        </Space>
                      }
                    />
                  )
                })}
              </SettingsList>
            )}
          </div>

          <Text type="secondary" className="settings-inline-hint">
            设备凭证保存在各自的浏览器或系统钥匙串中，撤销后立即失效。
          </Text>
        </>
      )}
    </SettingsPanel>
  )
}
