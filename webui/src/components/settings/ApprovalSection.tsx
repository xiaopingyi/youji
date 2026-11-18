import { useCallback, useEffect, useRef, type ReactNode } from 'react'
import {
  Alert,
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
  FieldTimeOutlined,
  FileTextOutlined,
  FilterOutlined,
  FolderOpenOutlined,
  GatewayOutlined,
  ImportOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SettingOutlined,
  SlidersOutlined,
  StarFilled,
  ThunderboltOutlined,
  ToolOutlined,
  UserOutlined,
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
  ContextBudgetSlider,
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

export function ApprovalSection({ c }: { c: SettingsController }) {
  const {
    defaultsForm,
    defaults,
    saveDefaults,
  } = c

  const withCurrent = (values: number[], current: number) =>
    Array.from(new Set([...values, Number(current || 0)])).sort((a, b) => a - b)

  const autoSaveTimer = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (autoSaveTimer.current !== null) {
        window.clearTimeout(autoSaveTimer.current)
        autoSaveTimer.current = null
      }
    },
    [],
  )
  const scheduleAutoSave = () => {
    if (autoSaveTimer.current !== null) {
      window.clearTimeout(autoSaveTimer.current)
    }
    autoSaveTimer.current = window.setTimeout(() => {
      autoSaveTimer.current = null
      void saveDefaults({ silent: true })
    }, 650)
  }

  const retentionOptions = withCurrent(
    [7, 14, 30, 60, 90, 180, 365],
    defaults?.context_ref_retention_days ?? 30,
  ).map((value) => ({ value, label: `${value} 天` }))

  const tokenOptions = withCurrent(
    [0, 100_000, 200_000, 500_000, 1_000_000, 2_000_000],
    defaults?.run_max_total_tokens ?? 0,
  ).map((value) => ({
    value,
    label: value === 0 ? '不限制' : `${formatContextSize(value)} tokens`,
  }))

  const durationLabel = (value: number) =>
    value >= 3600 && value % 3600 === 0
      ? `${value / 3600} 小时`
      : `${Math.round(value / 60)} 分钟`

  const durationOptions = withCurrent(
    [300, 600, 900, 1800, 3600, 7200, 14400, 86400],
    defaults?.run_max_active_seconds ?? 900,
  ).map((value) => ({ value, label: durationLabel(value) }))

  const toolCallOptions = withCurrent(
    [10, 20, 30, 50, 100, 200],
    defaults?.run_max_tool_calls ?? 30,
  ).map((value) => ({ value, label: `${value} 次` }))

  return (
    <Form
      form={defaultsForm}
      layout="vertical"
      className="settings-form"
      onValuesChange={scheduleAutoSave}
    >
      <div className="settings-form-panels">
        <SettingsPanel
          icon={<SafetyCertificateOutlined />}
          title="上下文"
          description="控制对话历史的保留与压缩方式。"
        >
          <SettingsList>
            <SettingsRow
              icon={<SlidersOutlined />}
              title="默认上下文预算"
              description="模型未单独配置时使用。"
              control={
                <Form.Item name="context_max_tokens" noStyle>
                  <ContextBudgetSlider />
                </Form.Item>
              }
            />
            <SettingsRow
              icon={<FileTextOutlined />}
              title="工具原文保留期"
              description="原文超期后清理，摘要与最近对话仍保留。"
              control={
                <Form.Item name="context_ref_retention_days" noStyle>
                  <Select
                    aria-label="工具原文保留期"
                    options={retentionOptions}
                  />
                </Form.Item>
              }
            />
          </SettingsList>
        </SettingsPanel>
        <SettingsPanel
          icon={<ThunderboltOutlined />}
          title="运行预算"
          description="限制单次运行可消耗的资源；超限后停止运行。"
        >
          <SettingsList>
            <SettingsRow
              icon={<DatabaseOutlined />}
              title="Token 上限"
              description="累计输入与输出 tokens，0 表示不限制。"
              control={
                <Form.Item name="run_max_total_tokens" noStyle>
                  <Select
                    aria-label="Token 上限"
                    options={tokenOptions}
                  />
                </Form.Item>
              }
            />
            <SettingsRow
              icon={<FieldTimeOutlined />}
              title="执行时长上限"
              description="只计算模型和工具执行时间，不包含等待审批。"
              control={
                <Form.Item name="run_max_active_seconds" noStyle>
                  <Select
                    aria-label="执行时长上限"
                    options={durationOptions}
                  />
                </Form.Item>
              }
            />
            <SettingsRow
              icon={<ToolOutlined />}
              title="工具调用上限"
              description="超限后不再执行新的工具。"
              control={
                <Form.Item name="run_max_tool_calls" noStyle>
                  <Select
                    aria-label="工具调用上限"
                    options={toolCallOptions}
                  />
                </Form.Item>
              }
            />
            <SettingsRow
              icon={<DollarOutlined />}
              title="估算费用上限"
              description="0 表示不启用，需要先配置模型单价。"
              control={
                <Form.Item name="run_max_cost_usd" noStyle>
                  <InputNumber
                    aria-label="估算费用上限"
                    min={0}
                    max={1000}
                    step={0.1}
                    prefix="$"
                  />
                </Form.Item>
              }
            />
          </SettingsList>
        </SettingsPanel>
      </div>
    </Form>
  )
}
