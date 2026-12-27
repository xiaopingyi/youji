/**
 * 连接方式设置（仅桌面端可见）。
 *
 * 两种模式：
 * - 本机：启动内置后端，数据只在这台机器（默认）
 * - 远程服务器：连接别人部署好的 YOUJI，本机不再启动后端
 *
 * 凭证只在主进程内经 safeStorage 加密保存，渲染进程只拿到"是否有凭证"。
 */

import { useCallback, useEffect, useState } from 'react'
import { Button, Input, Tag, Typography, message } from 'antd'
import { CloudServerOutlined, DesktopOutlined } from '@ant-design/icons'

import { isValidServerUrl, normalizeServerUrl } from '../../app/deviceAccess'
import { SettingsPanel } from './shared'

const { Text } = Typography

type Mode = 'local' | 'remote'

interface ConnectionState {
  mode: Mode
  baseUrl: string | null
  name: string | null
  hasToken: boolean
}

export function RemoteConnectionSection() {
  const [connection, setConnection] = useState<ConnectionState | null>(null)
  const [mode, setMode] = useState<Mode>('local')
  const [baseUrl, setBaseUrl] = useState('')
  const [deviceToken, setDeviceToken] = useState('')
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(true)

  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop

  const load = useCallback(async () => {
    if (!bridge?.getConnection) {
      setLoading(false)
      return
    }
    try {
      const current = await bridge.getConnection()
      setConnection(current)
      setMode(current.mode)
      setBaseUrl(current.baseUrl ?? '')
    } finally {
      setLoading(false)
    }
  }, [bridge])

  useEffect(() => {
    void load()
  }, [load])

  const save = async () => {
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

  if (!bridge?.getConnection) {
    return (
      <SettingsPanel
        icon={<CloudServerOutlined />}
        title="本机与远程"
        description="当前运行在浏览器中，连接地址由部署方式决定。"
      >
        <Text type="secondary">
          当前服务器：{typeof window !== 'undefined' ? window.location.origin : '—'}
        </Text>
      </SettingsPanel>
    )
  }

  const normalizedBase = normalizeServerUrl(baseUrl)
  const dirty = connection
    ? connection.mode !== mode ||
      (mode === 'remote' && (connection.baseUrl ?? '') !== normalizedBase) ||
      (mode === 'remote' && deviceToken.trim().length > 0)
    : false

  return (
    <SettingsPanel
      icon={<CloudServerOutlined />}
      title="本机与远程"
      description="选择使用本机内置后端，还是连接一台已部署的 YOUJI 服务器。"
      extra={
        <Button
          size="small"
          type="primary"
          loading={saving}
          disabled={loading || !dirty}
          onClick={() => void save()}
        >
          保存并重启
        </Button>
      }
    >
      {loading ? (
        <Text type="secondary">正在读取连接方式…</Text>
      ) : (
        <>
          <div className="connection-current">
            <span className="connection-current-icon">
              {connection?.mode === 'remote' ? (
                <CloudServerOutlined />
              ) : (
                <DesktopOutlined />
              )}
            </span>
            <div className="connection-current-main">
              <div className="connection-current-title">
                <span>{connection?.mode === 'remote' ? '远程服务器' : '本机模式'}</span>
                <Tag color={connection?.mode === 'remote' ? 'processing' : 'default'}>
                  {connection?.mode === 'remote' ? '远程' : '本机'}
                </Tag>
              </div>
              <div className="connection-current-desc">
                {connection?.mode === 'remote'
                  ? `${connection.baseUrl ?? ''} · ${
                      connection.hasToken ? '已保存设备凭证' : '尚未授权'
                    }`
                  : '数据保存在这台电脑，无需设备授权。'}
              </div>
            </div>
          </div>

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

          <Text type="secondary" className="settings-inline-hint">
            保存后应用会自动重启；切换连接方式不会删除本机数据。
          </Text>
        </>
      )}
    </SettingsPanel>
  )
}
