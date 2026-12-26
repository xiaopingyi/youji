/**
 * 设备管理面板。
 *
 * 一个用户多台设备，这里就是"谁被允许进来、能做什么"的唯一入口：
 * - 待确认请求：批准（选角色）或拒绝
 * - 已授权设备：改备注、调角色、撤销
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
  Typography,
  message,
} from 'antd'
import { LaptopOutlined, MobileOutlined, ReloadOutlined } from '@ant-design/icons'

import { request } from '../../api/client'
import { SettingsEmpty, SettingsList, SettingsPanel, SettingsRow } from './shared'

const { Text } = Typography

type Role = 'admin' | 'operator' | 'viewer'

interface DeviceRow {
  id: string
  name: string
  platform: string | null
  role: Role
  status: 'active' | 'revoked'
  createdAt: string
  lastSeenAt: string
  approvedAt: string | null
  revokedAt: string | null
}

interface PendingRow {
  id: string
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

const ROLE_LABELS: Record<Role, string> = {
  admin: '管理员',
  operator: '可执行',
  viewer: '只读',
}

const ROLE_HINTS: Record<Role, string> = {
  admin: '可管理设备与全部配置',
  operator: '可执行命令，写操作仍需审批',
  viewer: '只能查看，不能执行或修改',
}

function relativeTime(iso: string): string {
  const value = Date.parse(iso)
  if (!Number.isFinite(value)) return '—'
  const delta = Date.now() - value
  if (delta < 60_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
  return `${Math.floor(delta / 86_400_000)} 天前`
}

function platformIcon(platform: string | null) {
  if (platform === 'ios' || platform === 'android') return <MobileOutlined />
  return <LaptopOutlined />
}

export function DevicesSection() {
  const [data, setData] = useState<DevicesPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [approveRole, setApproveRole] = useState<Record<string, Role>>({})
  const inFlight = useRef(false)

  const load = useCallback(async (silent = false) => {
    if (silent && inFlight.current) return
    inFlight.current = true
    if (!silent) setLoading(true)
    try {
      const payload = await request<DevicesPayload>('/api/devices')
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
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void load(true)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [load])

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

  return (
    <SettingsPanel
      icon={<LaptopOutlined />}
      title="已授权设备"
      description="一个账号可在多台设备上使用。新设备接入需要在这里批准，权限按设备授予。"
      extra={
        <Button
          size="small"
          icon={<ReloadOutlined />}
          loading={loading}
          onClick={() => void load()}
        >
          刷新
        </Button>
      }
    >
      {pending.length > 0 && (
        <SettingsList>
          {pending.map((item) => (
            <SettingsRow
              key={item.id}
              icon={platformIcon(item.platform)}
              title={
                <Space size={8}>
                  <span>{item.name}</span>
                  <Tag color="processing">待确认</Tag>
                </Space>
              }
              description={
                <span>
                  {item.clientIp ? `${item.clientIp} · ` : ''}
                  {relativeTime(item.createdAt)}发起
                </span>
              }
              control={
                <Space size={6}>
                  <Select<Role>
                    size="small"
                    value={approveRole[item.id] ?? 'viewer'}
                    style={{ width: 104 }}
                    onChange={(value) =>
                      setApproveRole((prev) => ({ ...prev, [item.id]: value }))
                    }
                    options={(Object.keys(ROLE_LABELS) as Role[]).map((role) => ({
                      value: role,
                      label: ROLE_LABELS[role],
                    }))}
                  />
                  <Button size="small" type="primary" onClick={() => void approve(item.id)}>
                    批准
                  </Button>
                  <Button size="small" onClick={() => void deny(item.id)}>
                    拒绝
                  </Button>
                </Space>
              }
            />
          ))}
        </SettingsList>
      )}

      {activeDevices.length === 0 ? (
        <SettingsEmpty
          icon={<LaptopOutlined />}
          title="还没有已授权的设备"
          description="首次绑定可在启动日志中查看初始化令牌。"
        />
      ) : (
        <SettingsList>
          {activeDevices.map((item) => {
            const isCurrent = item.id === data?.currentDeviceId
            return (
              <SettingsRow
                key={item.id}
                icon={platformIcon(item.platform)}
                title={
                  <Space size={8}>
                    <span>{item.name}</span>
                    {isCurrent && <Tag>当前设备</Tag>}
                  </Space>
                }
                description={
                  <span>
                    {ROLE_HINTS[item.role]} · 最近活跃 {relativeTime(item.lastSeenAt)}
                  </span>
                }
                control={
                  <Space size={6}>
                    <Select<Role>
                      size="small"
                      value={item.role}
                      style={{ width: 96 }}
                      disabled={isCurrent && item.role === 'admin'}
                      onChange={(role) => void patch(item.id, { role })}
                      options={(Object.keys(ROLE_LABELS) as Role[]).map((role) => ({
                        value: role,
                        label: ROLE_LABELS[role],
                      }))}
                    />
                    <Popconfirm
                      title="撤销后该设备需重新申请接入"
                      okText="撤销"
                      cancelText="取消"
                      onConfirm={() => void revoke(item.id)}
                      disabled={isCurrent}
                    >
                      <Button size="small" danger disabled={isCurrent}>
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

      <Text type="secondary" className="settings-inline-hint">
        设备凭证保存在各自的浏览器或系统钥匙串中，撤销后立即失效。
      </Text>
    </SettingsPanel>
  )
}
