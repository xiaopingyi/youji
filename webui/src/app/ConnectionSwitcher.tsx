import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Dropdown, Tooltip } from 'antd'
import {
  CheckOutlined,
  CloudServerOutlined,
  DesktopOutlined,
  DownOutlined,
  LoadingOutlined,
  PlusOutlined,
  ReloadOutlined,
  SettingOutlined,
} from '@ant-design/icons'

import {
  connectionDisplayName,
  connectionShortName,
  errorProbeResult,
  isCurrentTarget,
  probeStateTone,
  requestAddConnectionProfile,
} from './connectionProfiles'
import {
  ConnectionSwitchingOverlay,
  useConnectionSwitch,
  type ConnectionSwitchTarget,
} from './useConnectionSwitch'

export function ConnectionSwitcher({
  runningCount,
  onOpenSettings,
  variant = 'topbar',
}: {
  runningCount: number
  onOpenSettings: () => void
  variant?: 'topbar' | 'sider'
}) {
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  const [connection, setConnection] = useState<DesktopConnection | null>(null)
  const [open, setOpen] = useState(false)
  const [probes, setProbes] = useState<
    Record<string, DesktopConnectionProbeResult | 'loading'>
  >({})
  const probeSeq = useRef(0)
  const { switchTo, switchingLabel, contextHolder } = useConnectionSwitch(runningCount)

  const refresh = useCallback(async (): Promise<DesktopConnection | null> => {
    if (!bridge?.getConnection) return null
    try {
      const current = await bridge.getConnection()
      setConnection(current)
      return current
    } catch {
      return null
    }
  }, [bridge])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const handler = () => {
      void refresh()
    }
    window.addEventListener('youji:connection-changed', handler)
    return () => window.removeEventListener('youji:connection-changed', handler)
  }, [refresh])

  const probeAll = useCallback(
    async (profiles: DesktopConnectionProfile[]) => {
      if (!bridge?.probeConnection || profiles.length === 0) {
        setProbes({})
        return
      }
      const seq = ++probeSeq.current
      setProbes(Object.fromEntries(profiles.map((profile) => [profile.id, 'loading' as const])))
      await Promise.allSettled(
        profiles.map(async (profile) => {
          try {
            const response = await bridge.probeConnection!({ profileId: profile.id })
            if (seq !== probeSeq.current) return
            setProbes((prev) => ({
              ...prev,
              [profile.id]:
                response.ok && response.result
                  ? response.result
                  : errorProbeResult(response.error ?? '检测失败'),
            }))
          } catch (error) {
            if (seq !== probeSeq.current) return
            setProbes((prev) => ({
              ...prev,
              [profile.id]: errorProbeResult(
                error instanceof Error ? error.message : String(error),
              ),
            }))
          }
        }),
      )
    },
    [bridge],
  )

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (next) {
      void refresh().then((current) => {
        if (current) void probeAll(current.profiles)
      })
    } else {
      probeSeq.current += 1
    }
  }

  const switchTarget = (target: ConnectionSwitchTarget) => {
    const current = isCurrentTarget(
      connection,
      target.kind === 'local'
        ? { kind: 'local' }
        : { kind: 'profile', profileId: target.profileId },
    )
    setOpen(false)
    if (current) return
    switchTo(target)
  }

  const isLocal = !connection || connection.mode === 'local'
  const profiles = connection?.profiles ?? []
  const probing = profiles.some((profile) => probes[profile.id] === 'loading')

  return (
    <>
      <Dropdown
        open={open}
        onOpenChange={handleOpenChange}
        trigger={['click']}
        placement={variant === 'sider' ? 'topLeft' : 'bottomLeft'}
        dropdownRender={() => (
          <div className="connection-switcher-panel" role="menu" aria-label="切换连接">
            <div className="connection-switcher-head">
              <span className="connection-switcher-title">切换连接</span>
              <Tooltip title="重新检测服务器状态">
                <Button
                  type="text"
                  size="small"
                  className="connection-switcher-refresh"
                  icon={<ReloadOutlined />}
                  loading={probing}
                  aria-label="重新检测服务器状态"
                  onClick={() => void probeAll(profiles)}
                />
              </Tooltip>
            </div>
            <div className="connection-switcher-section-label">本机</div>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isLocal}
              className={`connection-switcher-row${isLocal ? ' is-current' : ''}`}
              onClick={() => switchTarget({ kind: 'local', label: '本机模式' })}
            >
              <span className="connection-switcher-row-icon">
                <DesktopOutlined />
              </span>
              <span className="connection-switcher-row-main">
                <span className="connection-switcher-row-title">本机模式</span>
                <span className="connection-switcher-row-desc">
                  数据保存在这台电脑 · 无需设备授权
                </span>
              </span>
              <span className="connection-switcher-row-side">
                {isLocal ? (
                  <CheckOutlined className="connection-switcher-check" />
                ) : (
                  <span className="connection-switcher-action">切换</span>
                )}
              </span>
            </button>
            <div className="connection-switcher-section-label">
              已保存的服务器
              {profiles.length > 0 && (
                <span className="connection-switcher-count">{profiles.length}</span>
              )}
            </div>
            {profiles.length > 0 ? (
              <div className="connection-switcher-list">
                {profiles.map((profile) => {
                  const current =
                    connection?.mode === 'remote' &&
                    connection.activeProfileId === profile.id
                  const probe = probes[profile.id]
                  const loading = probe === 'loading'
                  const tone =
                    probe && probe !== 'loading' ? probeStateTone(probe) : null
                  return (
                    <button
                      key={profile.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={current}
                      className={`connection-switcher-row${current ? ' is-current' : ''}`}
                      onClick={() =>
                        switchTarget({
                          kind: 'profile',
                          profileId: profile.id,
                          label: profile.name,
                          probe: probe && probe !== 'loading' ? probe : null,
                        })
                      }
                    >
                      <span className="connection-switcher-row-icon">
                        <CloudServerOutlined />
                      </span>
                      <span className="connection-switcher-row-main">
                        <span className="connection-switcher-row-title">
                          {profile.name}
                          {!profile.hasToken && (
                            <span className="connection-switcher-tag">未保存凭证</span>
                          )}
                        </span>
                        <span
                          className="connection-switcher-row-desc"
                          title={profile.baseUrl}
                        >
                          {profile.baseUrl}
                        </span>
                        {tone && (
                          <span
                            className={`connection-switcher-status is-${tone.tone}`}
                            title={tone.detail}
                          >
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
                            {tone.detail && tone.tone !== 'ok' ? ` · ${tone.detail}` : ''}
                          </span>
                        )}
                      </span>
                      <span className="connection-switcher-row-side">
                        {loading ? (
                          <LoadingOutlined />
                        ) : current ? (
                          <CheckOutlined className="connection-switcher-check" />
                        ) : (
                          <span className="connection-switcher-action">切换</span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="connection-switcher-empty">
                <span>还没有保存的服务器</span>
                <span>保存常用地址与凭证后，可在这里一键切换。</span>
              </div>
            )}
            <div className="connection-switcher-foot">
              <Button
                type="text"
                size="small"
                icon={<PlusOutlined />}
                onClick={() => {
                  setOpen(false)
                  requestAddConnectionProfile()
                  onOpenSettings()
                }}
              >
                添加服务器
              </Button>
              <Button
                type="text"
                size="small"
                icon={<SettingOutlined />}
                onClick={() => {
                  setOpen(false)
                  onOpenSettings()
                }}
              >
                管理配置
              </Button>
            </div>
          </div>
        )}
      >
        <button
          type="button"
          className={`topbar-connection-chip${open ? ' is-open' : ''}${
            variant === 'sider' ? ' is-sider' : ''
          }`}
          aria-label={`当前连接：${connectionDisplayName(connection)}，点击切换`}
          title={`当前连接：${connectionDisplayName(connection)}${
            connection?.baseUrl ? ` · ${connection.baseUrl}` : ''
          }`}
        >
          <span className="topbar-connection-icon">
            {isLocal ? <DesktopOutlined /> : <CloudServerOutlined />}
          </span>
          <span className="topbar-connection-label">
            {connectionShortName(connection)}
          </span>
          <DownOutlined className="topbar-icon-caret" aria-hidden="true" />
        </button>
      </Dropdown>
      {contextHolder}
      <ConnectionSwitchingOverlay label={switchingLabel} />
    </>
  )
}
