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
  BorderOutlined,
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
  GlobalOutlined,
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

export function AppearanceSection({ c }: { c: SettingsController }) {
  const {
    section,
  } = c
  return (
    <div className="settings-section-stack">
      <SettingsPanel
        icon={<BgColorsOutlined />}
        title="当前外观"
        description="界面统一使用浅色主题与 8px 卡片圆角，保持桌面端舒适密度。"
        extra={<Tag>浅色</Tag>}
      >
        <SettingsList>
          <SettingsRow
            icon={<BgColorsOutlined />}
            title="主题"
            control={<span className="settings-row-value">浅色</span>}
          />
          <SettingsRow
            icon={<GlobalOutlined />}
            title="语言"
            control={<span className="settings-row-value">简体中文</span>}
          />
          <SettingsRow
            icon={<DesktopOutlined />}
            title="布局密度"
            control={<span className="settings-row-value">桌面端舒适</span>}
          />
          <SettingsRow
            icon={<BorderOutlined />}
            title="圆角"
            control={<span className="settings-row-value">8px</span>}
          />
        </SettingsList>
        <div className="settings-note">
          主题切换与多语言将在后续版本开放；当前版本优先保证配置页面在浅色主题下的可读性。
        </div>
      </SettingsPanel>
    </div>
  )
}
