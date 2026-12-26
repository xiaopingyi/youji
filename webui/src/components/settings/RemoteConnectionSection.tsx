/**
 * 远程连接设置（仅桌面端可见）。
 *
 * 两种模式：
 * - 本机：启动内置后端，数据只在这台机器（默认）
 * - 远程服务器：连接别人部署好的 YOUJI，本机不再启动后端
 *
 * 凭证只在主进程内经 safeStorage 加密保存，渲染进程只拿到"是否有凭证"。
 */

import { useCallback, useEffect, useState } from 'react'
import { Button, Input, Radio, Space, Typography, message } from 'antd'
import { CloudServerOutlined, DesktopOutlined } from '@ant-design/icons'

import { SettingsPanel, SettingsRow } from './shared'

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

  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop

  const load = useCallback(async () => {
    if (!bridge?.getConnection) return
    const current = await bridge.getConnection()
    setConnection(current)
    setMode(current.mode)
    setBaseUrl(current.baseUrl ?? '')
  }, [bridge])

  useEffect(() => {
    void load()
  }, [load])

  const save = async () => {
    if (!bridge?.saveConnection) return
    setSaving(true)
    try {
      const result = await bridge.saveConnection({
        mode,
        ...(mode === 'remote' ? { baseUrl: baseUrl.trim() } : {}),
        // 留空表示沿用已保存的凭证，避免只改地址就掉登录。
        ...(mode === 'remote' && deviceToken.trim() ? { deviceToken: deviceToken.trim() } : {}),
      })
      if (!result.ok) {
        message.error(result.error ?? '保存失败')
        return
      }
      message.success('已保存，重启应用后生效')
      setDeviceToken('')
      await load()
    } finally {
      setSaving(false)
    }
  }

  if (!bridge?.getConnection) {
    return (
      <SettingsPanel
        icon={<CloudServerOutlined />}
        title="远程连接"
        description="仅桌面客户端支持连接远程服务器。"
      >
        <Text type="secondary">当前运行在浏览器中，后端地址由部署方式决定。</Text>
      </SettingsPanel>
    )
  }

  const needsRestart = connection
    ? connection.mode !== mode || (mode === 'remote' && connection.baseUrl !== baseUrl.trim())
    : false

  return (
    <SettingsPanel
      icon={<CloudServerOutlined />}
      title="远程连接"
      description="选择使用本机内置后端，还是连接一台已部署的 YOUJI 服务器。"
      extra={
        <Button size="small" type="primary" loading={saving} onClick={() => void save()}>
          保存
        </Button>
      }
    >
      <Radio.Group
        value={mode}
        onChange={(event) => setMode(event.target.value as Mode)}
        style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
      >
        <Radio value="local">
          <Space size={6}>
            <DesktopOutlined />
            <span>本机</span>
          </Space>
          <div className="settings-row-desc">启动内置后端，数据保存在这台电脑上。</div>
        </Radio>
        <Radio value="remote">
          <Space size={6}>
            <CloudServerOutlined />
            <span>远程服务器</span>
          </Space>
          <div className="settings-row-desc">
            连接已部署的 YOUJI；本机不再启动后端，多台设备共用同一份数据。
          </div>
        </Radio>
      </Radio.Group>

      {mode === 'remote' && (
        <SettingsRow
          icon={<CloudServerOutlined />}
          title="服务器地址"
          description={
            connection?.hasToken
              ? '已保存设备凭证；同一服务器留空可沿用，更换地址后需重新填写。'
              : '首次连接需要从该服务器的「设备」页面获取授权。'
          }
          control={
            <Space direction="vertical" size={6} style={{ width: '100%', maxWidth: 360 }}>
              <Input
                placeholder="https://youji.example.com"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
              />
              <Input.Password
                placeholder={
                  connection?.hasToken ? '设备凭证（同一服务器留空保持不变）' : '设备凭证'
                }
                value={deviceToken}
                onChange={(event) => setDeviceToken(event.target.value)}
              />
            </Space>
          }
        />
      )}

      {needsRestart && (
        <Text type="secondary" className="settings-inline-hint">
          切换连接方式需要重启应用后生效。
        </Text>
      )}
    </SettingsPanel>
  )
}
