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

export function ApprovalSection({ c }: { c: SettingsController }) {
  const {
    defaultsForm,
    defaults,
    saving,
    saveDefaults,
  } = c
  return (
    <Form form={defaultsForm} layout="vertical" className="settings-form">
      <div className="settings-form-panels">
        <SettingsPanel
          icon={<SafetyCertificateOutlined />}
          title="审批与上下文"
          description="控制需要人工确认的写操作，以及对话历史的保留与压缩方式。"
        >
          <div className="settings-form-grid">
            <Form.Item
              name="approval_ttl_minutes"
              label="审批有效期"
              extra="单位：分钟。过期后需要重新发起审批。"
            >
              <InputNumber min={1} max={1440} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="context_max_tokens"
              label="默认上下文预算"
              extra="模型服务未单独设置时使用；每个模型可在其卡片内单独调整，最终不会超过模型窗口。"
            >
              <ContextBudgetKInput />
            </Form.Item>
            <Form.Item
              name="context_ref_retention_days"
              label="工具原文保留期"
              extra="单位：天。大工具结果的原文超期后会清理，摘要与最近对话仍保留。"
            >
              <InputNumber min={1} max={3650} style={{ width: '100%' }} />
            </Form.Item>
          </div>
        </SettingsPanel>
        <SettingsPanel
          icon={<ThunderboltOutlined />}
          title="运行预算"
          description="限制单次运行可消耗的资源；超限后停止调用新工具并返回已有结论。"
        >
          <div className="settings-form-grid">
            <Form.Item
              name="default_max_iterations"
              label="最大工具轮数"
              extra="模型与工具循环达到上限后停止调用新工具，并总结已有结论。"
            >
              <InputNumber min={1} max={20} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="run_max_total_tokens"
              label="Token 上限"
              extra="累计输入与输出 tokens。0 表示不限制，仍受上下文窗口、时长与工具次数约束。"
            >
              <InputNumber
                min={0}
                max={10000000}
                step={10000}
                placeholder="0 表示不限制"
                style={{ width: '100%' }}
              />
            </Form.Item>
            <Form.Item
              name="run_max_active_seconds"
              label="执行时长上限"
              extra="单位：秒。只计算模型和工具执行时间，不包含等待审批。"
            >
              <InputNumber
                min={10}
                max={86400}
                step={30}
                style={{ width: '100%' }}
              />
            </Form.Item>
            <Form.Item
              name="run_max_tool_calls"
              label="工具调用上限"
              extra="超限后不再执行新的工具。"
            >
              <InputNumber min={1} max={500} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="run_max_cost_usd"
              label="估算费用上限"
              extra="单位：美元。0 表示不启用，需要先配置模型单价。"
            >
              <InputNumber
                min={0}
                max={1000}
                step={0.1}
                style={{ width: '100%' }}
              />
            </Form.Item>
          </div>
        </SettingsPanel>
        <SettingsPanel
          icon={<InfoCircleOutlined />}
          title="运行机制"
          description="当前版本使用的审批、上下文与预算实现。"
        >
          <div className="settings-meta-grid settings-meta-grid-compact">
            <SettingsMeta label="审批方式" value="LangGraph 中断 + 审批记录" />
            <SettingsMeta label="决策人" value="local-user" />
            <SettingsMeta label="过期策略" value="过期后重新发起审批" />
            <SettingsMeta
              label="上下文策略"
              value="事件原文 + 视图投影 + 压缩检查点"
            />
            <SettingsMeta
              label="预算口径"
              value="Token / 时长 / 工具次数 / 估算费用"
            />
            <SettingsMeta label="执行保证" value="原子认领，重复请求返回历史结果" />
          </div>
        </SettingsPanel>
      </div>
      <div className="settings-action-bar">
        <span className="settings-action-hint">
          <InfoCircleOutlined /> 保存后立即对新运行生效
        </span>
        <Space>
          <Button
            onClick={() => {
              if (!defaults) return
              defaultsForm.setFieldsValue({
                ...defaults,
                default_provider_id: defaults.default_provider_id ?? undefined,
                default_system_prompt: defaults.default_system_prompt ?? '',
              })
            }}
          >
            还原修改
          </Button>
          <Button type="primary" loading={saving} onClick={() => void saveDefaults()}>
            保存配置
          </Button>
        </Space>
      </div>
    </Form>
  )
}
