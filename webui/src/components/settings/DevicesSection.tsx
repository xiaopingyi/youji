/**
 * 设备与接入面板。
 *
 * 一个用户多台设备，这里就是"谁被允许进来、能做什么"的唯一入口：
 * - 当前连接：本机模式 / 远程服务器与当前设备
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
  pairingCode,
  platformLabel,
  relativeTime,
  type DeviceRole,
} from '../../app/deviceAccess'
import { SettingsEmpty, SettingsList, SettingsPanel, SettingsRow, copyText } from './shared'

const { Text } = Typography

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

export function DevicesSection({
  onOpenConnection,
}: {
  onOpenConnection?: () => void
}) {
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  const isDesktop = Boolean(bridge?.getConnection)
  const [data, setData] = useState<DevicesPayload | null>(null)
  const [connection, setConnection] = useState<DesktopConnection | null>(null)
  const [connectionLoaded, setConnectionLoaded] = useState(!isDesktop)
  const [loading, setLoading] = useState(false)
  const [approveRole, setApproveRole] = useState<Record<string, DeviceRole>>({})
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

  const activeDevices = (data?.devices ?? []).filter((item) => item.status === 'active')
  const pending = data?.pending ?? []
  const currentDevice =
    activeDevices.find((item) => item.id === data?.currentDeviceId) ?? null
  const adminCount = activeDevices.filter((item) => item.role === 'admin').length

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
        title="接入与权限"
        description="正在读取当前连接…"
      >
        <Text type="secondary">加载中…</Text>
      </SettingsPanel>
    )
  }

  if (isLocalMode) {
    return (
      <SettingsPanel
        icon={<LaptopOutlined />}
        title="接入与权限"
        description="本机模式无需设备授权；连接服务器后可管理多台设备。"
        extra={refreshButton}
      >
        <div className="device-context">
          <span className="device-context-icon">
            <DesktopOutlined />
          </span>
          <div className="device-context-main">
            <div className="device-context-title">
              <span>本机模式</span>
              <Tag>当前</Tag>
            </div>
            <div className="device-context-desc">
              数据保存在这台电脑，不需要初始化令牌或审批。
            </div>
          </div>
          {onOpenConnection && (
            <Button size="small" onClick={onOpenConnection}>
              连接服务器
            </Button>
          )}
        </div>
        <Text type="secondary" className="settings-inline-hint">
          需要多台设备共用数据时，在「连接方式」中切换到远程服务器；接入请求会在这里批准。
        </Text>
      </SettingsPanel>
    )
  }

  return (
    <SettingsPanel
      icon={<LaptopOutlined />}
      title="接入与权限"
      description="一个账号可在多台设备上使用。新设备接入需要在这里批准，权限按设备授予。"
      extra={refreshButton}
    >
      <div className="device-context">
        <span className="device-context-icon">
          {currentDevice ? platformIcon(currentDevice.platform) : <CloudServerOutlined />}
        </span>
        <div className="device-context-main">
          <div className="device-context-title">
            <span>{currentDevice ? currentDevice.name : '当前连接'}</span>
            <Tag color="processing">当前设备</Tag>
            {currentDevice && <Tag>{ROLE_LABELS[currentDevice.role]}</Tag>}
          </div>
          <div className="device-context-desc">
            {serverUrl ? `${serverUrl} · ` : ''}
            {currentDevice
              ? `${ROLE_HINTS[currentDevice.role]} · 最近活跃 ${relativeTime(currentDevice.lastSeenAt)}`
              : '管理员凭证'}
          </div>
        </div>
        {isDesktop && onOpenConnection && (
          <Button size="small" onClick={onOpenConnection}>
            连接设置
          </Button>
        )}
      </div>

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
                        <span className="device-pair-code" title="请与设备端显示的配对码核对">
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
    </SettingsPanel>
  )
}
