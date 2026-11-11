import { useEffect, useState } from 'react'
import { Button, Progress, Space, message } from 'antd'
import {
  ApiOutlined,
  BookOutlined,
  CloudDownloadOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  FolderOpenOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  SyncOutlined,
} from '@ant-design/icons'

import {
  SettingsList,
  SettingsPanel,
  SettingsRow,
  SettingsStatusBadge,
  copyText,
} from './shared'
import type { SettingsController } from './useSettingsController'

const UPDATE_STATE_LABELS: Record<string, string> = {
  idle: '尚未检查',
  checking: '正在检查',
  current: '已是最新版本',
  available: '发现新版本',
  downloading: '正在下载',
  ready: '已下载，等待重启',
  installing: '正在安装',
  error: '检查或下载失败',
  disabled: '未启用',
}

function updateStateOk(state: string): boolean {
  return ['current', 'available', 'downloading', 'ready', 'installing'].includes(
    state,
  )
}

function formatBytes(value: number | null | undefined): string {
  const size = Number(value ?? 0)
  if (!size) return '—'
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(2)} GB`
  if (size >= 1024 ** 2) return `${(size / 1024 ** 2).toFixed(1)} MB`
  if (size >= 1024) return `${(size / 1024).toFixed(0)} KB`
  return `${size} B`
}

export function AboutSection({ c }: { c: SettingsController }) {
  const { providers, servers, status, load } = c
  const updateBridge =
    typeof window === 'undefined' ? undefined : window.opsDesktop?.updater
  const [update, setUpdate] = useState<DesktopUpdateStatus | null>(null)
  const [updateBusy, setUpdateBusy] = useState(false)

  useEffect(() => {
    if (!updateBridge) return
    let alive = true
    updateBridge
      .getStatus()
      .then((next) => {
        if (alive) setUpdate(next)
      })
      .catch(() => {})
    const unsubscribe = updateBridge.onStatus((next) => {
      if (alive) setUpdate(next)
    })
    return () => {
      alive = false
      unsubscribe?.()
    }
  }, [updateBridge])

  const runUpdate = async (action: 'check' | 'download' | 'install') => {
    if (!updateBridge) return
    setUpdateBusy(true)
    try {
      const next = await updateBridge[action]()
      if (next) setUpdate(next)
    } catch (error) {
      message.error(
        error instanceof Error ? error.message : '更新操作失败，请稍后重试',
      )
    } finally {
      setUpdateBusy(false)
    }
  }
  const defaultProvider =
    providers.find((item) => item.is_default && item.enabled) ??
    providers.find((item) => item.enabled) ??
    null
  const embeddingProvider =
    providers.find((item) => item.embedding_model) ?? null
  const enabledServers = servers.filter(
    (item) => item.enabled && !item.jump_only,
  )
  const jumpNodes = servers.filter((item) => item.enabled && item.jump_only)

  const storageLabel =
    status?.database === 'sqlite'
      ? '本地 SQLite'
      : status?.database === 'postgresql'
        ? 'PostgreSQL'
        : status?.database || '未知'
  const ready = Boolean(status) && !status?.needs_setup
  const version = status?.version ? `v${status.version}` : '—'
  const dbFile = status?.database_path
    ? `${status.database_path}${
        status.database_size_bytes
          ? ` · ${formatBytes(status.database_size_bytes)}`
          : ''
      }`
    : '由外部数据库托管'

  const diagnostics = [
    `remote-ops-agent ${version}`,
    `存储方式: ${storageLabel}`,
    `数据库文件: ${dbFile}`,
    `数据目录: ${status?.data_dir || '—'}`,
    `配置来源: ${status?.config_source === 'database' ? '配置中心' : '.env 兜底'}`,
    `默认模型服务: ${
      defaultProvider
        ? `${defaultProvider.name} · ${defaultProvider.model}`
        : '未配置'
    }`,
    `模型服务: ${providers.length} 个（${
      defaultProvider ? `默认 ${defaultProvider.name}` : '无默认'
    }）`,
    `语义检索: ${
      embeddingProvider?.embedding_model
        ? `${embeddingProvider.name} · ${embeddingProvider.embedding_model}`
        : '未启用'
    }`,
    `服务器: ${enabledServers.length} 台启用${
      jumpNodes.length ? `（${jumpNodes.length} 台跳板）` : ''
    }`,
    `配置状态: ${ready ? '已就绪' : '待完成'}`,
  ].join('\n')

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <SettingsPanel
        icon={<DatabaseOutlined />}
        title="本机与存储"
        description="配置保存在本机，路径与占用如下。"
        extra={
          <Space size={6}>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => void load(true)}
            >
              刷新
            </Button>
            <Button
              size="small"
              icon={<CopyOutlined />}
              onClick={() =>
                void copyText(diagnostics, '诊断信息已复制，可直接粘贴给支持人员')
              }
            >
              复制诊断信息
            </Button>
          </Space>
        }
      >
        <SettingsList>
          <SettingsRow
            icon={<SafetyCertificateOutlined />}
            title="版本"
            control={<span className="settings-row-value">{version}</span>}
          />
          <SettingsRow
            icon={<DatabaseOutlined />}
            title="存储方式"
            control={<span className="settings-row-value">{storageLabel}</span>}
          />
          <SettingsRow
            icon={<FolderOpenOutlined />}
            title="数据库文件"
            control={
              <span className="settings-row-value about-mono">{dbFile}</span>
            }
          />
          <SettingsRow
            icon={<FolderOpenOutlined />}
            title="数据目录"
            control={
              <span className="settings-row-value about-mono">
                {status?.data_dir || '—'}
              </span>
            }
          />
          <SettingsRow
            icon={<SettingOutlined />}
            title="配置来源"
            control={
              <span className="settings-row-value">
                {status?.config_source === 'database' ? '配置中心' : '.env 兜底'}
              </span>
            }
          />
        </SettingsList>
      </SettingsPanel>

      <SettingsPanel
        icon={<CloudDownloadOutlined />}
        title="软件更新"
        description="检查、下载和安装都由你手动触发；更新源与签名由发布配置提供。"
        extra={
          updateBridge ? (
            <Space size={6}>
              <Button
                size="small"
                icon={<SyncOutlined />}
                loading={updateBusy && update?.state === 'checking'}
                disabled={
                  updateBusy ||
                  ['checking', 'downloading', 'installing'].includes(
                    update?.state || '',
                  )
                }
                onClick={() => void runUpdate('check')}
              >
                检查更新
              </Button>
              {update?.state === 'available' && (
                <Button
                  size="small"
                  type="primary"
                  icon={<CloudDownloadOutlined />}
                  disabled={updateBusy}
                  onClick={() => void runUpdate('download')}
                >
                  下载更新
                </Button>
              )}
              {update?.state === 'ready' && (
                <Button
                  size="small"
                  type="primary"
                  icon={<PoweroffOutlined />}
                  disabled={updateBusy}
                  onClick={() => void runUpdate('install')}
                >
                  重启并安装
                </Button>
              )}
            </Space>
          ) : null
        }
      >
        <SettingsList>
          <SettingsRow
            icon={<DeploymentUnitOutlined />}
            title="客户端版本"
            control={
              <span className="settings-row-value">
                {update?.currentVersion ? `v${update.currentVersion}` : '—'}
              </span>
            }
          />
          <SettingsRow
            icon={<CloudDownloadOutlined />}
            title="更新状态"
            control={
              updateBridge ? (
                <SettingsStatusBadge
                  ok={updateStateOk(update?.state || 'idle')}
                  label={
                    update?.state === 'available' && update.version
                      ? `可升级到 v${update.version}`
                      : UPDATE_STATE_LABELS[update?.state || 'idle'] ||
                        update?.state ||
                        '尚未检查'
                  }
                />
              ) : (
                <span className="settings-row-value">网页版不支持在线更新</span>
              )
            }
          />
          <SettingsRow
            icon={<SyncOutlined />}
            title="说明"
            control={
              <span className="settings-row-value">
                {update?.message ||
                  (updateBridge
                    ? '尚未检查更新'
                    : '请使用桌面客户端检查更新')}
              </span>
            }
          />
          {update?.state === 'downloading' && (
            <SettingsRow
              icon={<CloudDownloadOutlined />}
              title="下载进度"
              control={
                <div style={{ minWidth: 260 }}>
                  <Progress
                    percent={update.percent}
                    size="small"
                    status="active"
                  />
                  <span className="settings-row-value">
                    {formatBytes(update.transferred)} / {formatBytes(update.total)}
                    {update.bytesPerSecond
                      ? ` · ${formatBytes(update.bytesPerSecond)}/s`
                      : ''}
                  </span>
                </div>
              }
            />
          )}
        </SettingsList>
      </SettingsPanel>

      <SettingsPanel
        icon={<ApiOutlined />}
        title="连接与就绪"
        description="只显示配置是否就绪，密钥内容不会出现在这里。"
      >
        <SettingsList>
          <SettingsRow
            icon={<ApiOutlined />}
            title="默认模型服务"
            control={
              <span className="settings-row-value">
                {defaultProvider
                  ? `${defaultProvider.name} · ${defaultProvider.model}`
                  : '未配置'}
              </span>
            }
          />
          <SettingsRow
            icon={<BookOutlined />}
            title="语义检索"
            control={
              <span className="settings-row-value">
                {embeddingProvider?.embedding_model
                  ? `${embeddingProvider.name} · ${embeddingProvider.embedding_model}`
                  : '未启用'}
              </span>
            }
          />
          <SettingsRow
            icon={<CloudServerOutlined />}
            title="服务器"
            control={
              <span className="settings-row-value">
                {enabledServers.length
                  ? `${enabledServers.length} 台启用${
                      jumpNodes.length ? ` · ${jumpNodes.length} 台跳板` : ''
                    }`
                  : '未配置'}
              </span>
            }
          />
          <SettingsRow
            icon={<DeploymentUnitOutlined />}
            title="配置状态"
            control={
              <SettingsStatusBadge
                ok={ready}
                label={ready ? '已就绪' : '待完成'}
              />
            }
          />
        </SettingsList>
      </SettingsPanel>
    </Space>
  )
}
