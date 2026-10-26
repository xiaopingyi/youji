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

export function CustomToolsSection({ c }: { c: SettingsController }) {
  const {
    customTools,
    load,
    openCustomModal,
    openCustomTest,
  } = c
  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      {customTools.length === 0 ? (
        <SettingsEmpty
          icon={<ThunderboltOutlined />}
          title="还没有自定义工具"
          description="把内部 HTTP API 接进来，配置参数 Schema 和主机白名单后即可被智能体调用。"
          action={
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => openCustomModal()}
            >
              添加自定义工具
            </Button>
          }
        />
      ) : (
        <div className="settings-resource-list">
          {customTools.map((tool) => (
            <article key={tool.id} className="settings-resource-card">
              <div className="settings-card-head">
                <div className="settings-card-identity">
                  <span className="settings-resource-icon">
                    <ThunderboltOutlined />
                  </span>
                  <div className="settings-card-title-block">
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{tool.name}</span>
                      <Tag color={tool.read_only ? 'blue' : 'orange'}>
                        {tool.read_only ? '只读' : '写操作'}
                      </Tag>
                      {!tool.enabled && <Tag>已停用</Tag>}
                      {tool.domain && <Tag>{tool.domain}</Tag>}
                    </div>
                    <div className="settings-card-subtitle settings-mono">
                      {tool.method} {tool.url}
                    </div>
                  </div>
                </div>
                <Space wrap className="settings-card-actions">
                  <Button
                    size="small"
                    icon={<PlayCircleOutlined />}
                    onClick={() => openCustomTest(tool)}
                  >
                    测试
                  </Button>
                  <Button
                    size="small"
                    icon={<EditOutlined />}
                    onClick={() => openCustomModal(tool)}
                  >
                    编辑
                  </Button>
                  <Popconfirm
                    title={`删除自定义工具「${tool.name}」？`}
                    description="保存后新运行生效。"
                    onConfirm={async () => {
                      try {
                        await api.deleteCustomTool(tool.id)
                        message.success('已删除')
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
                  label="审批策略"
                  value={
                    tool.approval_mode === 'always' || !tool.read_only
                      ? '需要审批'
                      : '只读自动'
                  }
                />
                <SettingsMeta
                  label="Header"
                  value={
                    tool.has_headers
                      ? tool.header_keys.join('、') || '已配置'
                      : '未配置'
                  }
                />
                <SettingsMeta
                  label="允许主机"
                  value={tool.allowed_hosts.join('、') || '未配置'}
                />
                <SettingsMeta
                  label="标签"
                  value={tool.tags.length > 0 ? tool.tags.join('、') : '未设置'}
                />
                <SettingsMeta
                  label="超时与版本"
                  value={`${tool.timeout_seconds} 秒 · v${tool.version}`}
                />
                <SettingsMeta
                  label="说明"
                  value={tool.description || '暂无说明'}
                />
              </div>
            </article>
          ))}
        </div>
      )}
    </Space>
  )
}
