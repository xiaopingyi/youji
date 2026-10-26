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

export function AdvancedSection({ c }: { c: SettingsController }) {
  const {
    servers,
    status,
    load,
  } = c
  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <SettingsPanel
        icon={<BugOutlined />}
        title="运行状态"
        description="当前进程实际使用的存储、配置来源与默认模型。"
        extra={
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={() => void load(true)}
          >
            刷新状态
          </Button>
        }
      >
        <div className="settings-meta-grid">
          <SettingsMeta
            label="存储引擎"
            value={
              status?.database === 'sqlite'
                ? '本地 SQLite'
                : status?.database === 'postgresql'
                  ? 'PostgreSQL'
                  : status?.database || '未知'
            }
          />
          <SettingsMeta
            label="配置来源"
            value={status?.config_source === 'database' ? '配置中心' : '.env 兜底'}
          />
          <SettingsMeta
            label="默认模型服务"
            value={status?.default_provider_name || '未配置'}
          />
          <SettingsMeta
            label="默认模型"
            value={status?.default_model || '未配置'}
            mono
          />
          <SettingsMeta
            label="启用服务器"
            value={
              status?.servers?.length ? status.servers.join('、') : '未配置'
            }
          />
          <SettingsMeta
            label="配置状态"
            value={
              <SettingsStatusBadge
                ok={!status?.needs_setup}
                label={status?.needs_setup ? '待完成' : '已就绪'}
              />
            }
          />
        </div>
      </SettingsPanel>
      <SettingsPanel
        icon={<SafetyCertificateOutlined />}
        title="密钥与配置优先级"
        description="敏感配置只在本地加密保存，修改后对新运行自动生效。"
      >
        <div className="settings-meta-grid">
          <SettingsMeta
            label="密钥存储"
            value="数据库保存密文，主密钥在本地用户目录"
          />
          <SettingsMeta
            label="配置优先级"
            value="智能体版本 > 全局默认 > .env 部署默认值"
          />
          <SettingsMeta
            label="生效方式"
            value="模型与服务器修改后新运行自动使用，无需重启"
          />
          <SettingsMeta
            label="部署参数"
            value="数据库、Redis 等仍由 .env 管理"
          />
        </div>
        <Alert
          className="settings-inline-alert settings-inline-alert-spaced"
          type="info"
          showIcon
          message="诊断建议"
          description="如果运行异常，先检查默认模型服务、语义检索配置和服务器连接测试，再查看监控面板中的失败运行与审批积压。"
        />
      </SettingsPanel>
    </Space>
  )
}
