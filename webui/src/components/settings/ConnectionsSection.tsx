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
import { ServersSection } from './ServersSection'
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

export function ConnectionsSection({ c }: { c: SettingsController }) {
  const {
    onChanged,
    connectionTab,
    setConnectionTab,
    groupFilter,
    setGroupFilter,
    servers,
    accessNodes,
    connections,
    interactionProfiles,
    otpCredentials,
    groupNames,
    visibleServers,
    visibleNodes,
    visibleConnections,
    visibleOtpCredentials,
    load,
  } = c
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Tabs
        className="settings-connection-tabs"
        activeKey={connectionTab}
        onChange={(key) => setConnectionTab(key as ConnectionTab)}
        items={[
          {
            key: 'servers',
            label: `目标服务器${visibleServers.length ? ` · ${visibleServers.length}` : ''}`,
            children: <ServersSection c={c} />,
          },
          {
            key: 'nodes',
            label: `接入节点${visibleNodes.length ? ` · ${visibleNodes.length}` : ''}`,
            children: (
              <AccessNodesSettings
                nodes={accessNodes}
                otpCredentials={otpCredentials}
                groupNames={groupNames}
                groupFilter={groupFilter}
                onClearGroupFilter={() => setGroupFilter(null)}
                onChanged={() => load(true)}
              />
            ),
          },
          {
            key: 'links',
            label: `连接链路${visibleConnections.length ? ` · ${visibleConnections.length}` : ''}`,
            children: (
              <ConnectionsSettings
                connections={connections}
                targets={servers}
                nodes={accessNodes}
                groupNames={groupNames}
                groupFilter={groupFilter}
                onClearGroupFilter={() => setGroupFilter(null)}
                onChanged={() => load(true)}
              />
            ),
          },
          {
            key: 'interaction',
            label: `交互流程${interactionProfiles.length ? ` · ${interactionProfiles.length}` : ''}`,
            children: (
              <InteractionProfilesSettings
                profiles={interactionProfiles}
                onChanged={() => load(true)}
              />
            ),
          },
          {
            key: 'otp',
            label: `动态口令${visibleOtpCredentials.length ? ` · ${visibleOtpCredentials.length}` : ''}`,
            children: (
              <OtpSettings
                credentials={otpCredentials}
                groupNames={groupNames}
                groupFilter={groupFilter}
                onClearGroupFilter={() => setGroupFilter(null)}
                onChanged={() => load(true)}
              />
            ),
          },
        ]}
      />
    </Space>
  )
}
