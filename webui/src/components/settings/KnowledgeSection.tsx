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
import { EmbeddingSettings } from './EmbeddingSettings'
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

export function KnowledgeSection({ c }: { c: SettingsController }) {
  const {
    onOpenKnowledge,
    defaultsForm,
    defaults,
    saving,
    saveDefaults,
  } = c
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
  return (
    <div className="settings-section-stack">
      <EmbeddingSettings />
      <Form
        form={defaultsForm}
        layout="vertical"
        className="settings-form"
        onValuesChange={scheduleAutoSave}
      >
        <SettingsPanel
          icon={<BookOutlined />}
          title="检索策略"
          description="工作区会话默认检索“当前工作区文档 + 全局文档”，未选择工作区时只检索全局文档。"
          extra={
            <Button size="small" onClick={onOpenKnowledge}>
              打开知识库
            </Button>
          }
        >
          <SettingsList>
            <SettingsRow
              icon={<BookOutlined />}
              title="默认知识范围"
              description="控制智能体可检索的文档可见性。"
              control={
                <Form.Item name="default_knowledge_scope" noStyle>
                  <Select
                    aria-label="默认知识范围"
                    options={[
                      { value: 'public', label: '公开知识（Agent 可检索）' },
                      { value: 'restricted', label: '受限知识（仅面板可检索）' },
                    ]}
                  />
                </Form.Item>
              }
            />
            <SettingsRow
              icon={<SearchOutlined />}
              title="默认检索条数"
              control={<span className="settings-row-value">5 条</span>}
            />
            <SettingsRow
              icon={<DeploymentUnitOutlined />}
              title="分块策略"
              control={<span className="settings-row-value">800 字符 / 100 字符重叠</span>}
            />
            <SettingsRow
              icon={<FolderOpenOutlined />}
              title="文档范围"
              control={<span className="settings-row-value">工作区文档 + 全局文档</span>}
            />
          </SettingsList>
        </SettingsPanel>
        <div className="settings-action-bar">
          <span className="settings-action-hint">
            <InfoCircleOutlined /> {saving ? '正在自动保存…' : '改动会自动保存，立即对新会话生效'}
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
          </Space>
        </div>
      </Form>
    </div>
  )
}
