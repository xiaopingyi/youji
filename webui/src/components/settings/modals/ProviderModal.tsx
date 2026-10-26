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

import { AccessNodesSettings } from '../../AccessNodesSettings'
import { ConnectionsSettings } from '../../ConnectionsSettings'
import { ExternalToolsSettings } from '../../ExternalToolsSettings'
import { GroupSelect } from '../../GroupSelect'
import { InteractionProfilesSettings } from '../../InteractionProfilesSettings'
import { OtpSettings } from '../../OtpSettings'
import { ProviderModelsModal } from '../../ProviderModelsModal'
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
} from '../../../api'
import { useSettingsController, type SettingsController } from '../useSettingsController'
import {
  ContextBudgetKInput,
  FormSection,
  SERVER_TEST_STAGE_LABELS,
  SettingsEmpty,
  SettingsMeta,
  SettingsPanel,
  SettingsStatusBadge,
  contextSourceLabel,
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
} from '../shared'

const { Text, Title } = Typography

export function ProviderModal({ c }: { c: SettingsController }) {
  const {
    providerForm,
    saving,
    providerModalOpen,
    setProviderModalOpen,
    editingProvider,
    openProviderModels,
    saveProvider,
  } = c
  return (
      <Modal
        className="settings-modal"
        title={editingProvider ? '编辑模型服务' : '添加模型服务'}
        open={providerModalOpen}
        onCancel={() => setProviderModalOpen(false)}
        onOk={() => void saveProvider()}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={720}
        forceRender
      >
        <Form form={providerForm} layout="vertical" className="settings-form">
          <FormSection
            title="连接服务"
            description="按协议填写连接信息；保存后到模型目录中获取并添加模型，每个模型独立配置能力与价格。"
          >
            <div className="settings-form-grid">
              <Form.Item
                name="name"
                label="名称"
                rules={[{ required: true, message: '请输入名称' }]}
              >
                <Input placeholder="例如：Pipio 网关" />
              </Form.Item>
              <Form.Item
                name="base_url"
                label="Base URL"
                rules={[{ required: true, message: '请输入 Base URL' }]}
                extra="填根地址会自动尝试 /v1"
              >
                <Input placeholder="https://pipio.io/ 或 https://host/v1" />
              </Form.Item>
              <Form.Item
                name="protocol"
                label="协议"
                extra="Anthropic 适配将在下一阶段接入"
              >
                <Select
                  options={[
                    { value: 'openai', label: 'OpenAI Chat Completions' },
                    { value: 'anthropic', label: 'Anthropic Messages' },
                  ]}
                />
              </Form.Item>
              <Form.Item
                name="api_key"
                label="API Key"
                extra={
                  editingProvider
                    ? '留空表示保持现有密钥'
                    : '可选；本地服务可留空'
                }
              >
                <Input.Password
                  placeholder={editingProvider ? '••••••••' : 'sk-...'}
                />
              </Form.Item>
            </div>
          </FormSection>
          <FormSection
            title="模型目录"
            description="获取模型列表后勾选添加；上下文、价格和思考方式在模型目录中逐项设置。"
          >
            {editingProvider ? (
              <Button
                icon={<DeploymentUnitOutlined />}
                onClick={() => {
                  const provider = editingProvider
                  setProviderModalOpen(false)
                  openProviderModels(provider)
                }}
              >
                管理模型（{editingProvider.model_count}）
              </Button>
            ) : (
              <Text type="secondary">保存连接后会自动打开模型目录。</Text>
            )}
          </FormSection>
          <FormSection title="状态">
            <div className="settings-switch-row">
              <Form.Item name="is_default" label="设为默认" valuePropName="checked">
                <Switch disabled={Boolean(editingProvider?.is_default)} />
              </Form.Item>
              <Form.Item name="enabled" label="启用" valuePropName="checked">
                <Switch />
              </Form.Item>
            </div>
            <Form.Item
              name="supports_tool_list_change"
              label="运行中可增减工具"
              valuePropName="checked"
              extra="网关不支持同一次运行中变更工具列表时（例如 Pipio 报 invalid_tool_contract），关闭此项：每次运行改用固定工具集，不再提供工具检索。"
            >
              <Switch />
            </Form.Item>
          </FormSection>
        </Form>
      </Modal>
  )
}
