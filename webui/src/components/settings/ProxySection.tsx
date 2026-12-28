import { useCallback, useEffect, useState } from 'react'
import { Button, Input, Segmented, Space, Spin, Tag, message } from 'antd'
import {
  GlobalOutlined,
  KeyOutlined,
  LinkOutlined,
  PlayCircleOutlined,
  SafetyCertificateOutlined,
  UserOutlined,
} from '@ant-design/icons'

import {
  api,
  type ProxyMode,
  type ProxySettingsInfo,
  type ProxyTestResult,
} from '../../api'
import { SettingsList, SettingsPanel, SettingsRow, errorText } from './shared'

const SOURCE_LABELS: Record<ProxySettingsInfo['system_proxy_source'], string> = {
  env: '环境变量',
  macos: 'macOS 系统设置',
  windows: 'Windows 系统设置',
  none: '未检测到',
}

export function ProxySection() {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [info, setInfo] = useState<ProxySettingsInfo | null>(null)
  const [mode, setMode] = useState<ProxyMode>('system')
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [clearPassword, setClearPassword] = useState(false)
  const [noProxy, setNoProxy] = useState('')
  const [testResult, setTestResult] = useState<ProxyTestResult | null>(null)

  const applyInfo = useCallback((next: ProxySettingsInfo) => {
    setInfo(next)
    setMode(next.mode)
    setUrl(next.url)
    setUsername(next.username)
    setPassword('')
    setClearPassword(false)
    setNoProxy(next.no_proxy)
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const next = await api.getProxySettings()
      applyInfo(next)
    } catch (error) {
      message.error(`读取代理配置失败：${errorText(error)}`)
    } finally {
      setLoading(false)
    }
  }, [applyInfo])

  useEffect(() => {
    void load()
  }, [load])

  const currentPayload = () => ({
    mode,
    url: url.trim() || null,
    username: username.trim() || null,
    ...(password ? { password } : {}),
    ...(clearPassword ? { clear_password: true } : {}),
    no_proxy: noProxy.trim() || null,
  })

  const handleSave = async () => {
    if (mode === 'custom' && !url.trim()) {
      message.warning('请先填写代理地址（URL）')
      return
    }
    setSaving(true)
    try {
      const updated = await api.updateProxySettings(currentPayload())
      applyInfo(updated)
      message.success('网络代理配置已保存并立即生效')
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    if (mode === 'custom' && !url.trim()) {
      message.warning('请先填写代理地址（URL）')
      return
    }
    setTesting(true)
    setTestResult(null)
    try {
      const result = await api.testProxySettings(currentPayload())
      setTestResult(result)
      if (result.ok) {
        message.success(`代理连通正常（${result.latency_ms} ms）`)
      } else {
        message.error(`代理测试失败：${result.error || '无法连接'}`)
      }
    } catch (error) {
      message.error(`测试失败：${errorText(error)}`)
    } finally {
      setTesting(false)
    }
  }

  if (loading) {
    return (
      <div className="settings-loading">
        <Spin />
      </div>
    )
  }

  const savedUrlHint =
    info?.url && mode === 'system'
      ? `已保存手动代理地址 ${info.url}，切换到「手动代理」即可使用。`
      : ''
  const systemHint = info?.system_proxy_detected
    ? `当前检测到系统代理（${SOURCE_LABELS[info.system_proxy_source]}）：${info.system_proxy_detected}${savedUrlHint ? `；${savedUrlHint}` : ''}`
    : `当前未检测到系统代理，将默认直连；桌面端不继承启动 shell 的代理环境变量，服务端部署时读取 HTTPS_PROXY / HTTP_PROXY 环境变量。${savedUrlHint}`

  return (
    <div className="settings-form-panels">
      <SettingsPanel
        icon={<GlobalOutlined />}
        title="出站网络代理"
        description="全局默认代理；每个模型服务可在「模型连接」中单独选择跟随全局 / 直连 / 走代理。SSH 服务器连接不受影响，保存后立即生效。"
        extra={
          <Space size={8}>
            <Button
              size="small"
              icon={<PlayCircleOutlined />}
              loading={testing}
              onClick={() => void handleTest()}
            >
              测试代理
            </Button>
            <Button
              size="small"
              type="primary"
              loading={saving}
              onClick={() => void handleSave()}
            >
              保存
            </Button>
          </Space>
        }
      >
        <SettingsList>
          <SettingsRow
            icon={<GlobalOutlined />}
            title="代理模式"
            description={
              mode === 'system'
                ? systemHint
                : mode === 'custom'
                  ? '手动指定代理地址；如代理本身需要鉴权可填写用户名与密码。'
                  : '始终直连，忽略系统代理、环境变量与手动代理地址。'
            }
            control={
              <Segmented<ProxyMode>
                value={mode}
                onChange={(value) => {
                  setMode(value)
                  setTestResult(null)
                }}
                options={[
                  { value: 'system', label: '跟随系统' },
                  { value: 'custom', label: '手动代理' },
                  { value: 'direct', label: '直连' },
                ]}
              />
            }
          />

          {mode === 'custom' && (
            <>
              <SettingsRow
                icon={<LinkOutlined />}
                title="代理地址（URL）"
                description="支持 http://、https://、socks5://；粘贴带 user:pass@ 的地址会自动拆出密码加密保存。"
                control={
                  <Input
                    aria-label="代理地址"
                    style={{ width: 280 }}
                    placeholder="http://127.0.0.1:7897"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                  />
                }
              />
              <SettingsRow
                icon={<UserOutlined />}
                title="用户名（选填）"
                description="代理无需认证时留空即可。"
                control={
                  <Input
                    aria-label="代理用户名"
                    style={{ width: 240 }}
                    placeholder="选填"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                  />
                }
              />
              <SettingsRow
                icon={<KeyOutlined />}
                title="密码（选填）"
                description="加密保存在本地凭据库，不在界面或日志中回显明文。"
                control={
                  <Space size={6}>
                    <Input.Password
                      aria-label="代理密码"
                      style={{ width: 240 }}
                      placeholder={
                        info?.has_password && !clearPassword
                          ? '已加密保存，留空保持不变'
                          : '选填'
                      }
                      value={password}
                      onChange={(event) => {
                        setPassword(event.target.value)
                        if (event.target.value) setClearPassword(false)
                      }}
                    />
                    {info?.has_password && !clearPassword && !password && (
                      <Button
                        size="small"
                        type="link"
                        danger
                        onClick={() => setClearPassword(true)}
                      >
                        清除
                      </Button>
                    )}
                    {clearPassword && <Tag color="orange">保存后清除</Tag>}
                  </Space>
                }
              />
            </>
          )}

          {mode !== 'direct' && (
            <SettingsRow
              icon={<SafetyCertificateOutlined />}
              title="不走代理（选填）"
              description="默认自动直连本机、局域网、内网短主机名、解析到内网 IP 的域名及已连接的 VPN/组网网段（含 Tailscale、ZeroTier 等）；可额外填写其他直连域名或网段，逗号分隔。"
              control={
                <Input
                  aria-label="不走代理名单"
                  style={{ width: 280 }}
                  placeholder="例如 .cn, company.org, 198.18.0.0/15"
                  value={noProxy}
                  onChange={(event) => setNoProxy(event.target.value)}
                />
              }
            />
          )}

          {testResult && (
            <SettingsRow
              icon={<PlayCircleOutlined />}
              title="最近测试结果"
              description={
                testResult.ok
                  ? `出口 ${testResult.effective_proxy || '直连'} · HTTP ${testResult.status ?? 'OK'} · ${testResult.latency_ms} ms`
                  : testResult.error || '连接失败'
              }
              control={
                <Tag color={testResult.ok ? 'green' : 'red'}>
                  {testResult.ok ? '连通正常' : '连通失败'}
                </Tag>
              }
            />
          )}
        </SettingsList>
      </SettingsPanel>
    </div>
  )
}
