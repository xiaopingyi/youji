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
  DollarOutlined,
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
  SettingsList,
  SettingsPanel,
  SettingsRow,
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

export function MonitorSection({ c }: { c: SettingsController }) {
  const {
    onOpenMonitoring,
    section,
  } = c
  return (
    <div className="settings-section-stack">
      <SettingsPanel
        icon={<BarChartOutlined />}
        title="计量与预算"
        description="每次模型调用都会记录 Token 用量；优先使用服务商返回的 usage，缺失时按文本长度估算。"
        extra={
          <Button
            size="small"
            icon={<ThunderboltOutlined />}
            onClick={onOpenMonitoring}
          >
            打开监控面板
          </Button>
        }
      >
        <SettingsList>
          <SettingsRow
            icon={<BarChartOutlined />}
            title="计费口径"
            control={<span className="settings-row-value">Token 计量</span>}
          />
          <SettingsRow
            icon={<DollarOutlined />}
            title="模型单价"
            control={<span className="settings-row-value">在模型服务中维护</span>}
          />
          <SettingsRow
            icon={<ThunderboltOutlined />}
            title="运行预算"
            control={<span className="settings-row-value">在运行与审批中配置</span>}
          />
          <SettingsRow
            icon={<InfoCircleOutlined />}
            title="告警范围"
            control={<span className="settings-row-value">失败运行与审批积压</span>}
          />
        </SettingsList>
      </SettingsPanel>
      <SettingsPanel
        icon={<InfoCircleOutlined />}
        title="监控视图"
        description="监控面板聚焦运行健康度与成本，不在这里重复展示图表。"
      >
        <div className="settings-feature-grid">
          <div className="settings-feature">
            <span className="settings-feature-title">用量趋势</span>
            <span className="settings-feature-desc">
              按天查看 Token 消耗、估算费用与模型分布。
            </span>
          </div>
          <div className="settings-feature">
            <span className="settings-feature-title">失败运行</span>
            <span className="settings-feature-desc">
              汇总失败原因与最近错误，快速定位配置或工具问题。
            </span>
          </div>
          <div className="settings-feature">
            <span className="settings-feature-title">审批积压</span>
            <span className="settings-feature-desc">
              查看长时间未处理的审批，避免运行一直挂起。
            </span>
          </div>
        </div>
      </SettingsPanel>
    </div>
  )
}
