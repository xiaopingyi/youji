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
  SettingsList,
  SettingsMeta,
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

export function ModelSection({ c }: { c: SettingsController }) {
  const {
    providers,
    loading,
    testingProviderId,
    reloadAfterChange,
    openProviderModels,
    openProviderModal,
    testProvider,
    defaultsForm,
    defaults,
    saving,
    saveDefaults,
  } = c
  const [promptOpen, setPromptOpen] = useState(false)
  const promptValue = Form.useWatch('default_system_prompt', defaultsForm) as
    | string
    | undefined
  const promptPreview = promptValue?.trim()
    ? promptValue.trim().slice(0, 32) +
      (promptValue.trim().length > 32 ? '…' : '')
    : '留空则使用内置运维提示词。'
  return (
    <div className="settings-section-stack">
      <Form form={defaultsForm} layout="vertical" className="settings-form">
        <SettingsPanel
          icon={<RobotOutlined />}
          title="默认行为"
          description="新会话在未单独指定时使用这里的模型与系统提示词。"
        >
          <SettingsList>
            <SettingsRow
              icon={<ApiOutlined />}
              title="默认模型服务"
              description="与模型卡片上的“设为默认”一致。"
              control={
                <Form.Item name="default_provider_id" noStyle>
                  <Select
                    aria-label="默认模型服务"
                    placeholder="选择默认模型服务"
                    options={providers
                      .filter((provider) => provider.enabled)
                      .map((provider) => ({
                        value: provider.id,
                        label: `${provider.name} · ${provider.model}`,
                      }))}
                  />
                </Form.Item>
              }
            />
            <SettingsRow
              icon={<BookOutlined />}
              title="默认系统提示词"
              description={promptPreview}
              control={
                <Button size="small" onClick={() => setPromptOpen(true)}>
                  编辑
                </Button>
              }
            />
          </SettingsList>
        </SettingsPanel>
        <Modal
          title="默认系统提示词"
          open={promptOpen}
          onCancel={() => setPromptOpen(false)}
          footer={[
            <Button key="done" type="primary" onClick={() => setPromptOpen(false)}>
              完成
            </Button>,
          ]}
        >
          <p className="settings-modal-hint">
            智能体发布版本中的提示词优先；留空则使用内置运维提示词。
          </p>
          <Form.Item name="default_system_prompt" noStyle>
            <Input.TextArea
              autoSize={{ minRows: 8, maxRows: 16 }}
              placeholder="例如：你是负责线上稳定性的运维助手，回答必须基于工具返回的真实数据。"
            />
          </Form.Item>
        </Modal>
        <div className="settings-action-bar">
          <span className="settings-action-hint">
            <InfoCircleOutlined /> 保存后立即对新会话生效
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
            <Button
              type="primary"
              loading={saving}
              onClick={() => void saveDefaults()}
            >
              保存配置
            </Button>
          </Space>
        </div>
      </Form>
      {providers.length === 0 ? (
        <SettingsPanel
        icon={<ApiOutlined />}
        title="模型连接"
        description="对话服务是智能体运行的基础，可配置多个 OpenAI 兼容端点。"
      >
        <SettingsEmpty
          icon={<ApiOutlined />}
          title="还没有模型服务"
          description="添加一个 OpenAI 兼容端点后，即可开始对话、检索知识库并执行运维任务。"
          action={
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => openProviderModal()}
            >
              添加模型服务
            </Button>
          }
        />
      </SettingsPanel>
    ) : (
      <div className="settings-resource-list is-grid">
        {providers.map((provider) => (
          <article
            key={provider.id}
            className="settings-resource-card settings-grid-card"
          >
            <div className="settings-card-head">
              <div className="settings-card-identity">
                <span className="settings-resource-icon">
                  <ApiOutlined />
                </span>
                <div className="settings-card-title-block">
                  <div className="settings-card-title-row">
                    <span className="settings-card-title">{provider.name}</span>
                    {provider.is_default && <Tag color="blue">默认</Tag>}
                    {!provider.enabled && <Tag>已停用</Tag>}
                    {!provider.has_api_key && <Tag color="orange">未配置 Key</Tag>}
                    {provider.model_count === 0 && (
                      <Tag color="orange">未添加模型</Tag>
                    )}
                    <Tag>{provider.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI'}</Tag>
                  </div>
                  <div className="settings-card-subtitle settings-mono">
                    {provider.base_url}
                  </div>
                </div>
              </div>
              <Space
                wrap
                className="settings-card-actions settings-grid-card-actions"
              >
                <Tooltip title={`模型目录（${provider.model_count}）`}>
                  <Button
                    size="small"
                    type="text"
                    aria-label="模型目录"
                    icon={<DeploymentUnitOutlined />}
                    onClick={() => openProviderModels(provider)}
                  />
                </Tooltip>
                <Tooltip title="测试连接">
                  <Button
                    size="small"
                    type="text"
                    aria-label="测试连接"
                    icon={<PlayCircleOutlined />}
                    loading={testingProviderId === provider.id}
                    disabled={provider.model_count === 0}
                    onClick={() => void testProvider(provider)}
                  />
                </Tooltip>
                {!provider.is_default && provider.enabled && (
                  <Tooltip title="设为默认">
                    <Button
                      size="small"
                      type="text"
                      aria-label="设为默认"
                      icon={<StarFilled />}
                      onClick={async () => {
                        try {
                          await api.setDefaultModelProvider(provider.id)
                          message.success(`已将 ${provider.name} 设为默认`)
                          await reloadAfterChange()
                        } catch (error) {
                          message.error(`设置失败：${errorText(error)}`)
                        }
                      }}
                    />
                  </Tooltip>
                )}
                <Tooltip title="编辑连接">
                  <Button
                    size="small"
                    type="text"
                    aria-label="编辑连接"
                    icon={<EditOutlined />}
                    onClick={() => openProviderModal(provider)}
                  />
                </Tooltip>
                <Popconfirm
                  title={`删除模型服务「${provider.name}」？`}
                  description="引用该服务的运行会回退到其他默认配置。"
                  onConfirm={async () => {
                    try {
                      await api.deleteModelProvider(provider.id)
                      message.success('已删除')
                      await reloadAfterChange()
                    } catch (error) {
                      message.error(`删除失败：${errorText(error)}`)
                    }
                  }}
                >
                  <Tooltip title="删除连接">
                    <Button
                      size="small"
                      type="text"
                      danger
                      aria-label="删除连接"
                      icon={<DeleteOutlined />}
                    />
                  </Tooltip>
                </Popconfirm>
              </Space>
            </div>
            <div className="settings-meta-grid">
              <SettingsMeta
                label="模型目录"
                value={
                  provider.model_count === 0 ? (
                    <Text type="warning">尚未添加，点击「模型」配置</Text>
                  ) : (
                    <Space size={4} wrap>
                      <span>{provider.model_count} 个模型</span>
                      {provider.default_model_name && (
                        <Tag color="blue">{provider.default_model_name}</Tag>
                      )}
                    </Space>
                  )
                }
              />
              <SettingsMeta
                label="默认模型上下文"
                value={
                  <Space size={4} wrap>
                    <span>
                      {formatContextSize(provider.context_window)}
                    </span>
                    <Tag
                      color={
                        provider.context_source === 'detected' ||
                        provider.context_source === 'known'
                          ? 'green'
                          : provider.context_source === 'fallback'
                            ? 'orange'
                            : 'default'
                      }
                    >
                      {contextSourceLabel(provider.context_source)}
                    </Tag>
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      输出 {formatContextSize(provider.max_output_tokens)}
                    </Text>
                  </Space>
                }
              />
              <SettingsMeta
                label="Reasoning"
                value={provider.reasoning_effort || '不发送'}
              />
              <SettingsMeta
                label="API Key"
                value={
                  <SettingsStatusBadge
                    ok={provider.has_api_key}
                    label={provider.has_api_key ? '已配置' : '未配置'}
                  />
                }
              />
              <SettingsMeta
                label="计费单价"
                value={
                  provider.input_price_per_million ||
                  provider.output_price_per_million
                    ? `$${provider.input_price_per_million} / $${provider.output_price_per_million} 每百万 tokens`
                    : '未配置'
                }
              />
            </div>
          </article>
        ))}
      </div>
      )}
    </div>
  )
}
