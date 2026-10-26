import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  Dropdown,
  Empty,
  Form,
  Input,
  InputNumber,
  Layout,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Steps,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  ApiOutlined,
  AppstoreAddOutlined,
  ArrowLeftOutlined,
  BarChartOutlined,
  BgColorsOutlined,
  BookOutlined,
  BugOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DeploymentUnitOutlined,
  DesktopOutlined,
  DownloadOutlined,
  EditOutlined,
  FilterOutlined,
  FolderOpenOutlined,
  GatewayOutlined,
  ImportOutlined,
  InfoCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SettingOutlined,
  StarFilled,
  SyncOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'

import { AccessNodesSettings } from '../AccessNodesSettings'
import { ConnectionsSettings } from '../ConnectionsSettings'
import { ExternalToolsSettings } from '../ExternalToolsSettings'
import { GroupSelect } from '../GroupSelect'
import { InteractionProfilesSettings } from '../InteractionProfilesSettings'
import { OtpSettings } from '../OtpSettings'
import { ProviderModelsModal } from '../ProviderModelsModal'
import {
  api,
  type AccessNodeInfo,
  type ConnectSessionSpec,
  type ConnectionGroupInfo,
  type ConnectionLinkInfo,
  type CustomToolInfo,
  type InteractionProfileInfo,
  type InteractionRecording,
  type CustomToolPayload,
  type CustomToolTestResult,
  type McpServerInfo,
  type McpServerPayload,
  type McpToolInfo,
  type ModelProviderInfo,
  type ModelProviderPayload,
  type OtpCredentialInfo,
  type ProviderTestResult,
  type ServerTargetInfo,
  type ServerTargetPayload,
  type ServerTestResult,
  type SshConfigHostCandidate,
  type SettingsDefaults,
  type SettingsStatus,
} from '../../api'
import { useSettingsController, type SettingsController } from './useSettingsController'
import { presetIcon } from './modals/McpPresetModal'
import {
  CONNECTION_TABS,
  ContextBudgetKInput,
  FormSection,
  NAV_GROUPS,
  NAV_ITEMS,
  SERVER_TEST_STAGE_LABELS,
  SettingsEmpty,
  SettingsMeta,
  SettingsPanel,
  SettingsStatusBadge,
  contextSourceLabel,
  copyText,
  downloadText,
  errorText,
  formatContextSize,
  formatInteractionVars,
  formatTestedAt,
  isConnectionTab,
  matchesGroup,
  parseEnvText,
  parseHeaderText,
  parseInteractionVars,
  serverCardDetail,
  type ConnectionTab,
  type SectionKey,
  type SettingsPageProps,
  type TestModalState,
} from './shared'

const { Text, Title } = Typography

export function McpSection({ c }: { c: SettingsController }) {
  const {
    mcpServers,
    mcpPresets,
    setMcpPresetTarget,
    discoveringMcpId,
    load,
    openMcpModal,
    discoverMcp,
  } = c
  const [tab, setTab] = useState<'market' | 'installed'>('market')
  const [category, setCategory] = useState('全部')
  const categories = ['全部', ...new Set(mcpPresets.map((preset) => preset.category))]
  const visiblePresets =
    category === '全部'
      ? mcpPresets
      : mcpPresets.filter((preset) => preset.category === category)
  const market = (
    <>
      <div className="mcp-market-filter">
        {categories.map((item) => (
          <button
            key={item}
            type="button"
            className={`mcp-market-chip${category === item ? ' is-active' : ''}`}
            onClick={() => setCategory(item)}
          >
            {item}
            <span>
              {item === '全部'
                ? mcpPresets.length
                : mcpPresets.filter((preset) => preset.category === item).length}
            </span>
          </button>
        ))}
      </div>
      <div className="mcp-market-grid">
        {visiblePresets.map((preset) => {
          const installed = preset.installed_server_ids.length > 0
          return (
            <article key={preset.id} className="mcp-market-card">
              <span className="settings-resource-icon">{presetIcon(preset.id)}</span>
              <div className="mcp-preset-body">
                <span className="mcp-preset-title">
                  {preset.title}
                  <Tag>{preset.category}</Tag>
                </span>
                <span className="mcp-preset-desc">{preset.description}</span>
              </div>
              <div className="mcp-market-action">
                {installed ? (
                  <Tooltip title="查看已安装">
                    <Tag
                      color="green"
                      className="mcp-market-installed"
                      onClick={() => setTab('installed')}
                    >
                      已安装
                    </Tag>
                  </Tooltip>
                ) : (
                  <Tooltip
                    title={
                      preset.runtime_available
                        ? `安装 ${preset.title}`
                        : preset.runtime_hint
                    }
                  >
                    <Button
                      size="small"
                      shape="circle"
                      icon={<PlusOutlined />}
                      aria-label={`安装 ${preset.title}`}
                      disabled={!preset.runtime_available}
                      onClick={() => setMcpPresetTarget(preset)}
                    />
                  </Tooltip>
                )}
              </div>
            </article>
          )
        })}
      </div>
    </>
  )
  const installedList = (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      {mcpServers.length === 0 ? (
        <SettingsEmpty
          icon={<ToolOutlined />}
          title="还没有安装 MCP"
          description="在市场中点击应用右上角的 + 安装，或点击页面右上角「自定义 MCP」。"
          action={
            <Button type="primary" onClick={() => setTab('market')}>
              去市场
            </Button>
          }
        />
      ) : (
        <div className="settings-resource-list">
          {mcpServers.map((server) => (
            <article key={server.id} className="settings-resource-card">
              <div className="settings-card-head">
                <div className="settings-card-identity">
                  <span className="settings-resource-icon">
                    {presetIcon(server.preset_id)}
                  </span>
                  <div className="settings-card-title-block">
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{server.name}</span>
                      {!server.enabled && <Tag>已停用</Tag>}
                      <Tag
                        color={
                          server.approval_mode === 'always' ? 'orange' : 'blue'
                        }
                      >
                        {server.approval_mode === 'always'
                          ? '全部审批'
                          : server.trust_readonly_annotations &&
                              server.allowed_tools.length > 0
                            ? '白名单只读免批'
                            : '未审核需审批'}
                      </Tag>
                    </div>
                    <div className="settings-card-subtitle settings-mono">
                      {server.command} {server.args.join(' ')}
                    </div>
                  </div>
                </div>
                <Space wrap className="settings-card-actions">
                  <Button
                    size="small"
                    icon={<SearchOutlined />}
                    loading={discoveringMcpId === server.id}
                    onClick={() => void discoverMcp(server)}
                  >
                    发现工具
                  </Button>
                  <Button
                    size="small"
                    icon={<EditOutlined />}
                    onClick={() => openMcpModal(server)}
                  >
                    编辑
                  </Button>
                  <Popconfirm
                    title={`删除 MCP Server「${server.name}」？`}
                    description="保存后下一条消息生效。"
                    onConfirm={async () => {
                      try {
                        await api.deleteMcpServer(server.id)
                        message.success('已删除，下一条消息生效')
                        await load(true)
                      } catch (error) {
                        message.error(`删除失败：${errorText(error)}`)
                      }
                    }}
                  >
                    <Button size="small" danger icon={<DeleteOutlined />}>
                      删除
                    </Button>
                  </Popconfirm>
                </Space>
              </div>
              <div className="settings-meta-grid">
                <SettingsMeta
                  label="环境变量"
                  value={
                    server.has_env
                      ? server.env_keys.join('、') || '已配置'
                      : '未配置'
                  }
                />
                <SettingsMeta
                  label="允许工具"
                  value={
                    server.allowed_tools.length > 0 ? (
                      <Space size={4} wrap>
                        {server.allowed_tools.map((name) => (
                          <Tag key={name}>{name}</Tag>
                        ))}
                      </Space>
                    ) : (
                      '全部工具'
                    )
                  }
                />
                <SettingsMeta
                  label="调用超时"
                  value={`${server.timeout_seconds} 秒`}
                />
                <SettingsMeta
                  label="说明"
                  value={server.description || '暂无说明'}
                />
              </div>
            </article>
          ))}
        </div>
      )}
    </Space>
  )
  return (
    <Tabs
      className="mcp-section-tabs"
      activeKey={tab}
      onChange={(key) => setTab(key as 'market' | 'installed')}
      items={[
        { key: 'market', label: '市场', children: market },
        {
          key: 'installed',
          label: `已安装${mcpServers.length ? ` ${mcpServers.length}` : ''}`,
          children: installedList,
        },
      ]}
    />
  )
}
