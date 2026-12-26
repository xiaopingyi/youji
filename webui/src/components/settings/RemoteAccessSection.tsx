/**
 * 远程访问面板。
 *
 * 三层访问方式：本机 → 局域网 → 公网。
 * 关键设计：**开启公网不是点个按钮就完事**，而是先过一个检查清单，
 * required 项不过就不允许开启——这是把安全从文档变成代码约束的地方。
 *
 * 按 AGENTS.md：不使用大块警告卡片，检查项用行内状态 + hint 表达。
 */

import { useCallback, useEffect, useState } from 'react'
import { Button, Space, Tag, Typography, message } from 'antd'
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  ExclamationCircleOutlined,
  GlobalOutlined,
  ReloadOutlined,
} from '@ant-design/icons'

import { request } from '../../api/client'
import { SettingsList, SettingsPanel, SettingsRow } from './shared'

const { Text, Paragraph } = Typography

type Exposure = 'local' | 'lan' | 'public'
type CheckStatus = 'pass' | 'fail' | 'warn' | 'unknown'

interface ReadinessCheck {
  id: string
  label: string
  required: boolean
  status: CheckStatus
  detail: string
  fix?: string
}

interface RemoteAccessPayload {
  exposure: Exposure
  requestScheme: 'http' | 'https'
  ready: boolean
  blockers: ReadinessCheck[]
  checks: ReadinessCheck[]
  hints: string[]
  config: {
    host: string
    port: number
    publicUrl: string | null
    trustProxy: boolean
    allowedHosts: string[]
  }
}

const EXPOSURE_LABELS: Record<Exposure, { label: string; hint: string }> = {
  local: { label: '仅本机', hint: '只有这台机器能访问' },
  lan: { label: '局域网', hint: '同网络的设备可以访问' },
  public: { label: '公网', hint: '任何能连到地址的设备都可以访问' },
}

function statusIcon(status: CheckStatus) {
  if (status === 'pass') return <CheckCircleOutlined style={{ color: 'var(--success)' }} />
  if (status === 'fail') return <CloseCircleOutlined style={{ color: 'var(--danger)' }} />
  return <ExclamationCircleOutlined style={{ color: 'var(--warning)' }} />
}

export function RemoteAccessSection() {
  const [data, setData] = useState<RemoteAccessPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [checking, setChecking] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await request<RemoteAccessPayload>('/api/remote-access'))
    } catch (error) {
      message.error((error as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  /** 点"开启公网"时先跑预检。 */
  const checkPublic = async () => {
    setChecking(true)
    try {
      const result = await request<{
        allowed: boolean
        blockers: ReadinessCheck[]
        checks: ReadinessCheck[]
      }>('/api/remote-access/check', {
        method: 'POST',
        body: JSON.stringify({ target: 'public' }),
      })
      setData((prev) =>
        prev
          ? { ...prev, ready: result.allowed, blockers: result.blockers, checks: result.checks }
          : prev,
      )
      if (!result.allowed) {
        message.warning(`还有 ${result.blockers.length} 项未满足，请按提示处理`)
      }
    } catch (error) {
      message.error((error as Error).message)
    } finally {
      setChecking(false)
    }
  }

  if (!data) {
    return (
      <SettingsPanel
        icon={<GlobalOutlined />}
        title="访问范围"
        description="控制谁能访问这个服务；开启公网前需先通过下方检查。"
      >
        <Text type="secondary">{loading ? '正在检查…' : '加载失败'}</Text>
      </SettingsPanel>
    )
  }

  const exposure = EXPOSURE_LABELS[data.exposure]
  const required = data.checks.filter((item) => item.required)
  const advisory = data.checks.filter((item) => !item.required)

  return (
    <SettingsPanel
      icon={<GlobalOutlined />}
      title="访问范围"
      description="开启公网前需先通过下方检查；修改配置后重启生效。"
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
      <SettingsRow
        icon={<GlobalOutlined />}
        title={
          <Space size={8}>
            <Tag color={data.exposure === 'public' ? 'orange' : 'default'}>{exposure.label}</Tag>
            <span>{exposure.hint}</span>
          </Space>
        }
        control={
          <Text type="secondary" className="settings-inline-hint">
            {data.requestScheme.toUpperCase()} · {data.config.host}:{data.config.port}
          </Text>
        }
      />

      {data.hints.length > 0 && (
        <Paragraph type="secondary" className="settings-inline-hint">
          {data.hints.join(' ')}
        </Paragraph>
      )}

      <SettingsList>
        {required.map((item) => (
          <SettingsRow
            key={item.id}
            icon={statusIcon(item.status)}
            title={item.label}
            description={
              <span>
                {item.detail}
                {item.fix && item.status !== 'pass' && (
                  <>
                    <br />
                    <Text type="secondary">{item.fix}</Text>
                  </>
                )}
              </span>
            }
            control={
              <Tag color={item.status === 'pass' ? 'success' : 'error'}>
                {item.status === 'pass' ? '已满足' : '未满足'}
              </Tag>
            }
          />
        ))}
      </SettingsList>

      {advisory.length > 0 && (
        <SettingsList>
          {advisory.map((item) => (
            <SettingsRow
              key={item.id}
              icon={statusIcon(item.status)}
              title={item.label}
              description={
                <span>
                  {item.detail}
                  {item.fix && item.status === 'warn' && (
                    <>
                      <br />
                      <Text type="secondary">{item.fix}</Text>
                    </>
                  )}
                </span>
              }
              control={
                <Tag color={item.status === 'pass' ? 'default' : 'warning'}>
                  {item.status === 'pass' ? '正常' : '建议优化'}
                </Tag>
              }
            />
          ))}
        </SettingsList>
      )}

      <Space size={8}>
        <Button loading={checking} onClick={() => void checkPublic()}>
          检查公网就绪状态
        </Button>
      </Space>

      {data.blockers.length > 0 && (
        <Paragraph type="secondary" className="settings-inline-hint">
          修改配置后需重启服务生效；重启后可在上方刷新确认。
        </Paragraph>
      )}
    </SettingsPanel>
  )
}
