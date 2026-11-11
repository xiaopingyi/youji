import { Button, Space } from 'antd'
import {
  ApiOutlined,
  BookOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
} from '@ant-design/icons'

import {
  SettingsList,
  SettingsPanel,
  SettingsRow,
  SettingsStatusBadge,
  copyText,
} from './shared'
import type { SettingsController } from './useSettingsController'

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
