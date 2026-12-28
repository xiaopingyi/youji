/**
 * 连接与设备面板。
 *
 * 把"连到哪里"和"谁被允许进来"放在同一个入口：
 * - 当前连接：本机模式 / 当前服务器与设备
 * - 连接方式与服务器：本机模式 + 已保存的远程服务器（切换、测试、编辑、删除）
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
  Modal,
  Popconfirm,
  Select,
  Space,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  CheckOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DeleteOutlined,
  DesktopOutlined,
  EditOutlined,
  LaptopOutlined,
  MobileOutlined,
  PlayCircleOutlined,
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
import {
  consumeAddConnectionProfile,
  defaultNameFromUrl,
  errorProbeResult,
  probeStateTone,
} from '../../app/connectionProfiles'
import {
  ConnectionSwitchingOverlay,
  useConnectionSwitch,
} from '../../app/useConnectionSwitch'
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

function probeDotClass(tone: string): string {
  if (tone === 'ok') return 'ok'
  if (tone === 'warn') return 'warn'
  if (tone === 'error') return 'err'
  return ''
}

export function DevicesSection({ runningCount = 0 }: { runningCount?: number }) {
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  const isDesktop = Boolean(bridge?.getConnection)
  const [data, setData] = useState<DevicesPayload | null>(null)
  const [connection, setConnection] = useState<DesktopConnection | null>(null)
  const [connectionLoaded, setConnectionLoaded] = useState(!isDesktop)
  const [loading, setLoading] = useState(false)
  const [approveRole, setApproveRole] = useState<Record<string, DeviceRole>>({})
  const [probes, setProbes] = useState<
    Record<string, DesktopConnectionProbeResult | 'loading'>
  >({})
  const [modalOpen, setModalOpen] = useState(false)
  const [editingProfile, setEditingProfile] =
    useState<DesktopConnectionProfile | null>(null)
  const [profileName, setProfileName] = useState('')
  const [profileUrl, setProfileUrl] = useState('')
  const [profileToken, setProfileToken] = useState('')
  const [savingMode, setSavingMode] = useState<'save' | 'switch' | null>(null)
  const [testingProfile, setTestingProfile] = useState(false)
  const [modalTestResult, setModalTestResult] =
    useState<DesktopConnectionProbeResult | null>(null)
  const inFlight = useRef(false)
  const { switchTo, confirm, switchingLabel, setSwitchingLabel, contextHolder } =
    useConnectionSwitch(runningCount)

  const isLocalMode = isDesktop && connection?.mode === 'local'
  const profiles = connection?.profiles ?? []
  const activeProfile =
    connection?.profiles.find((profile) => profile.id === connection.activeProfileId) ??
    null
  const serverUrl = isDesktop
    ? connection?.mode === 'remote'
      ? connection.baseUrl ?? ''
      : ''
    : typeof window !== 'undefined'
      ? window.location.origin
      : ''

  const notifyChanged = useCallback(() => {
    window.dispatchEvent(new Event('youji:connection-changed'))
  }, [])

  const loadConnection = useCallback(async () => {
    if (!bridge?.getConnection) {
      setConnectionLoaded(true)
      return
    }
    try {
      const current = await bridge.getConnection()
      setConnection(current)
    } catch {
      // 读取失败按本机处理
    } finally {
      setConnectionLoaded(true)
    }
  }, [bridge])

  const openAddModal = useCallback(() => {
    setEditingProfile(null)
    setProfileName('')
    setProfileUrl('')
    setProfileToken('')
    setModalTestResult(null)
    setModalOpen(true)
  }, [])

  useEffect(() => {
    void loadConnection()
  }, [loadConnection])

  useEffect(() => {
    if (!connectionLoaded) return
    if (consumeAddConnectionProfile()) openAddModal()
  }, [connectionLoaded, openAddModal])

  useEffect(() => {
    const handler = () => {
      consumeAddConnectionProfile()
      openAddModal()
    }
    window.addEventListener('youji:add-connection-profile', handler)
    return () => window.removeEventListener('youji:add-connection-profile', handler)
  }, [openAddModal])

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

  const openEditModal = (profile: DesktopConnectionProfile) => {
    setEditingProfile(profile)
    setProfileName(profile.name)
    setProfileUrl(profile.baseUrl)
    setProfileToken('')
    setModalTestResult(null)
    setModalOpen(true)
  }

  const probeProfile = async (profile: DesktopConnectionProfile) => {
    if (!bridge?.probeConnection) return
    setProbes((prev) => ({ ...prev, [profile.id]: 'loading' }))
    try {
      const response = await bridge.probeConnection({ profileId: profile.id })
      setProbes((prev) => ({
        ...prev,
        [profile.id]:
          response.ok && response.result
            ? response.result
            : errorProbeResult(response.error ?? '检测失败'),
      }))
    } catch (error) {
      setProbes((prev) => ({
        ...prev,
        [profile.id]: errorProbeResult(
          error instanceof Error ? error.message : String(error),
        ),
      }))
    }
  }

  const testInModal = async () => {
    if (!bridge?.probeConnection) return
    const normalized = normalizeServerUrl(profileUrl)
    if (!isValidServerUrl(normalized)) {
      message.warning('请输入以 http:// 或 https:// 开头的服务器地址')
      return
    }
    setTestingProfile(true)
    setModalTestResult(null)
    try {
      const response = await bridge.probeConnection({
        ...(editingProfile ? { profileId: editingProfile.id } : {}),
        baseUrl: normalized,
        ...(profileToken.trim() ? { deviceToken: profileToken.trim() } : {}),
      })
      setModalTestResult(
        response.ok && response.result
          ? response.result
          : errorProbeResult(response.error ?? '检测失败'),
      )
    } catch (error) {
      setModalTestResult(
        errorProbeResult(error instanceof Error ? error.message : String(error)),
      )
    } finally {
      setTestingProfile(false)
    }
  }

  const saveProfile = async (activate: boolean) => {
    if (!bridge?.saveConnectionProfile) return
    const normalized = normalizeServerUrl(profileUrl)
    if (!isValidServerUrl(normalized)) {
      message.warning('请输入以 http:// 或 https:// 开头的服务器地址')
      return
    }
    const label = profileName.trim() || defaultNameFromUrl(normalized)
    const editingActive = Boolean(
      editingProfile &&
        connection?.mode === 'remote' &&
        connection.activeProfileId === editingProfile.id,
    )
    const needsSwitch =
      activate &&
      (!editingActive ||
        normalized !== editingProfile?.baseUrl ||
        Boolean(profileToken.trim()))
    const input = {
      ...(editingProfile ? { id: editingProfile.id } : {}),
      name: profileName.trim(),
      baseUrl: normalized,
      ...(profileToken.trim() ? { deviceToken: profileToken.trim() } : {}),
      activate: needsSwitch,
    }
    const run = async () => {
      setSavingMode(needsSwitch ? 'switch' : 'save')
      if (needsSwitch) setSwitchingLabel(label)
      try {
        const result = await bridge.saveConnectionProfile!(input)
        if (!result.ok) {
          if (needsSwitch) setSwitchingLabel(null)
          setSavingMode(null)
          message.error(result.error ?? '保存失败')
          return
        }
        if (result.connection) setConnection(result.connection)
        if (editingProfile) {
          setProbes((prev) => {
            const next = { ...prev }
            delete next[editingProfile.id]
            return next
          })
        }
        notifyChanged()
        setModalOpen(false)
        setSavingMode(null)
        if (!result.switching) {
          if (needsSwitch) setSwitchingLabel(null)
          message.success(needsSwitch ? '已保存并切换' : '服务器配置已保存')
        }
      } catch (error) {
        if (needsSwitch) setSwitchingLabel(null)
        setSavingMode(null)
        message.error(error instanceof Error ? error.message : String(error))
      }
    }
    if (needsSwitch) {
      confirm(
        {
          kind: 'profile',
          profileId: editingProfile?.id ?? '',
          label,
          probe: modalTestResult,
        },
        run,
      )
    } else {
      await run()
    }
  }

  const removeProfile = async (profile: DesktopConnectionProfile) => {
    if (!bridge?.deleteConnectionProfile) return
    const isActive =
      connection?.mode === 'remote' && connection.activeProfileId === profile.id
    const run = async () => {
      if (isActive) setSwitchingLabel('本机模式')
      try {
        const result = await bridge.deleteConnectionProfile!(profile.id)
        if (!result.ok) {
          if (isActive) setSwitchingLabel(null)
          message.error(result.error ?? '删除失败')
          return
        }
        if (result.connection) setConnection(result.connection)
        setProbes((prev) => {
          const next = { ...prev }
          delete next[profile.id]
          return next
        })
        notifyChanged()
        if (!result.switching) message.success('服务器配置已删除')
      } catch (error) {
        if (isActive) setSwitchingLabel(null)
        message.error(error instanceof Error ? error.message : String(error))
      }
    }
    if (isActive) {
      confirm({ kind: 'local', label: '本机模式' }, run)
    } else {
      await run()
    }
  }

  const activeDevices = (data?.devices ?? []).filter((item) => item.status === 'active')
  const pending = data?.pending ?? []
  const currentDevice =
    activeDevices.find((item) => item.id === data?.currentDeviceId) ?? null
  const adminCount = activeDevices.filter((item) => item.role === 'admin').length
  const isEditingActive = Boolean(
    editingProfile &&
      connection?.mode === 'remote' &&
      connection.activeProfileId === editingProfile.id,
  )
  const modalTone = modalTestResult ? probeStateTone(modalTestResult) : null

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
                <span>{activeProfile?.name || connection?.name || '远程服务器'}</span>
                <Tag color="processing">当前</Tag>
                {currentDevice && <Tag>当前设备</Tag>}
                {currentDevice && <Tag>{ROLE_LABELS[currentDevice.role]}</Tag>}
              </>
            )}
          </div>
          <div className="device-context-desc">
            {isLocalMode
              ? '数据保存在这台电脑，无需设备授权。'
              : `${serverUrl ? `${serverUrl} · ` : ''}${
                  currentDevice
                    ? `设备 ${currentDevice.name} · ${ROLE_HINTS[currentDevice.role]} · 最近活跃 ${relativeTime(currentDevice.lastSeenAt)}`
                    : '管理员凭证'
                }`}
          </div>
        </div>
        {isDesktop && (
          <Button size="small" icon={<PlusOutlined />} onClick={openAddModal}>
            添加服务器
          </Button>
        )}
      </div>

      {isDesktop && (
        <div className="device-section">
          <div className="device-section-head">
            <span className="device-section-title">连接方式与服务器</span>
            <span className="device-section-count">{profiles.length + 1}</span>
          </div>
          <Text type="secondary" className="settings-inline-hint connection-section-hint">
            切换后页面会自动重新加载；本机与服务器数据互不影响，运行中的任务会继续执行。
          </Text>
          <div className="connection-profile-list">
            <div
              className={`connection-profile-row${isLocalMode ? ' is-current' : ''}`}
            >
              <span className="connection-profile-icon">
                <DesktopOutlined />
              </span>
              <div className="connection-profile-main">
                <div className="connection-profile-title">
                  <span>本机模式</span>
                  {isLocalMode && <Tag color="processing">当前</Tag>}
                </div>
                <div className="connection-profile-desc">
                  切换时自动启动本机后端。
                </div>
              </div>
              <div className="connection-profile-actions">
                {isLocalMode ? (
                  <span className="connection-profile-current">
                    <CheckOutlined /> 当前
                  </span>
                ) : (
                  <Button
                    size="small"
                    onClick={() => switchTo({ kind: 'local', label: '本机模式' })}
                  >
                    切换
                  </Button>
                )}
              </div>
            </div>

            {profiles.map((profile) => {
              const isActive =
                connection?.mode === 'remote' &&
                connection.activeProfileId === profile.id
              const probe = probes[profile.id]
              const loadingProbe = probe === 'loading'
              const tone = probe && probe !== 'loading' ? probeStateTone(probe) : null
              return (
                <div
                  key={profile.id}
                  className={`connection-profile-row${isActive ? ' is-current' : ''}`}
                >
                  <span className="connection-profile-icon">
                    <CloudServerOutlined />
                  </span>
                  <div className="connection-profile-main">
                    <div className="connection-profile-title">
                      <span>{profile.name}</span>
                      {isActive && <Tag color="processing">当前</Tag>}
                      {!profile.hasToken && <Tag>未保存凭证</Tag>}
                    </div>
                    <div className="connection-profile-desc" title={profile.baseUrl}>
                      {profile.baseUrl}
                    </div>
                    {tone && (
                      <div
                        className={`connection-profile-status is-${tone.tone}`}
                        title={tone.detail}
                      >
                        <span className={`status-dot ${probeDotClass(tone.tone)}`} />
                        {tone.label}
                        {tone.detail ? ` · ${tone.detail}` : ''}
                      </div>
                    )}
                  </div>
                  <div className="connection-profile-actions">
                    {isActive ? (
                      <span className="connection-profile-current">
                        <CheckOutlined /> 当前
                      </span>
                    ) : (
                      <Button
                        size="small"
                        type="primary"
                        onClick={() =>
                          switchTo({
                            kind: 'profile',
                            profileId: profile.id,
                            label: profile.name,
                            probe: probe && probe !== 'loading' ? probe : null,
                          })
                        }
                      >
                        切换
                      </Button>
                    )}
                    <Tooltip title="测试连接">
                      <Button
                        size="small"
                        type="text"
                        icon={<PlayCircleOutlined />}
                        loading={loadingProbe}
                        aria-label={`测试 ${profile.name}`}
                        onClick={() => void probeProfile(profile)}
                      />
                    </Tooltip>
                    <Tooltip title="编辑">
                      <Button
                        size="small"
                        type="text"
                        icon={<EditOutlined />}
                        aria-label={`编辑 ${profile.name}`}
                        onClick={() => openEditModal(profile)}
                      />
                    </Tooltip>
                    <Popconfirm
                      title={`删除服务器配置「${profile.name}」？`}
                      description={
                        isActive
                          ? '当前正在使用该配置，删除后会切回本机模式。'
                          : '删除后无法恢复，已保存的设备凭证也会一并移除。'
                      }
                      okText="删除"
                      cancelText="取消"
                      onConfirm={() => void removeProfile(profile)}
                    >
                      <Tooltip title="删除">
                        <Button
                          size="small"
                          type="text"
                          danger
                          icon={<DeleteOutlined />}
                          aria-label={`删除 ${profile.name}`}
                        />
                      </Tooltip>
                    </Popconfirm>
                  </div>
                </div>
              )
            })}
          </div>
          {profiles.length === 0 && (
            <div className="connection-profile-empty">
              <span>还没有保存的服务器。</span>
              <Button
                size="small"
                type="link"
                icon={<PlusOutlined />}
                onClick={openAddModal}
              >
                添加服务器
              </Button>
            </div>
          )}
        </div>
      )}

      {isLocalMode ? (
        <Text type="secondary" className="settings-inline-hint">
          切换到远程服务器后可在这里管理接入设备。
        </Text>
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

      <Modal
        open={modalOpen}
        title={editingProfile ? `编辑服务器「${editingProfile.name}」` : '添加服务器'}
        onCancel={() => {
          if (savingMode) return
          setModalOpen(false)
        }}
        maskClosable={!savingMode}
        destroyOnHidden
        footer={
          <div className="connection-profile-modal-actions">
            <Button disabled={Boolean(savingMode)} onClick={() => setModalOpen(false)}>
              取消
            </Button>
            {!isEditingActive && (
              <Button
                loading={savingMode === 'save'}
                disabled={savingMode === 'switch'}
                onClick={() => void saveProfile(false)}
              >
                保存
              </Button>
            )}
            <Button
              type="primary"
              loading={savingMode === 'switch'}
              disabled={savingMode === 'save'}
              onClick={() => void saveProfile(true)}
            >
              {isEditingActive ? '保存并应用' : '保存并切换'}
            </Button>
          </div>
        }
      >
        <div className="connection-profile-form">
          <div className="connection-field">
            <label className="connection-label" htmlFor="connection-profile-name">
              名称
            </label>
            <Input
              id="connection-profile-name"
              placeholder="例如：家里的 NAS"
              value={profileName}
              onChange={(event) => setProfileName(event.target.value)}
            />
            <div className="connection-hint">
              用于在切换列表里识别这台服务器，留空则使用主机名。
            </div>
          </div>
          <div className="connection-field">
            <label className="connection-label" htmlFor="connection-profile-url">
              服务器地址
            </label>
            <Input
              id="connection-profile-url"
              placeholder="http://192.168.1.226:8787"
              value={profileUrl}
              onChange={(event) => setProfileUrl(event.target.value)}
            />
          </div>
          <div className="connection-field">
            <label className="connection-label" htmlFor="connection-profile-token">
              设备凭证（可选）
            </label>
            <Input.Password
              id="connection-profile-token"
              placeholder={
                editingProfile?.hasToken
                  ? '已保存，留空保持不变'
                  : '可粘贴已有设备凭证；留空则切换后走接入流程'
              }
              value={profileToken}
              onChange={(event) => setProfileToken(event.target.value)}
            />
            <div className="connection-hint">
              {editingProfile?.hasToken
                ? '留空保持已保存的凭证；更换服务器地址时需重新填写或重新授权。'
                : '凭证会加密保存在系统钥匙串中，不会明文写入配置文件。'}
            </div>
          </div>
          <div className="connection-profile-test">
            <Button
              size="small"
              icon={<PlayCircleOutlined />}
              loading={testingProfile}
              onClick={() => void testInModal()}
            >
              测试连接
            </Button>
            {modalTone && (
              <span className={`connection-profile-status is-${modalTone.tone}`}>
                <span className={`status-dot ${probeDotClass(modalTone.tone)}`} />
                {modalTone.label}
                {modalTone.detail ? ` · ${modalTone.detail}` : ''}
              </span>
            )}
          </div>
          {isEditingActive && (
            <div className="connection-hint">
              保存后会立即重新加载当前页面以应用新配置。
            </div>
          )}
        </div>
      </Modal>
      {contextHolder}
      <ConnectionSwitchingOverlay label={switchingLabel} />
    </SettingsPanel>
  )
}
