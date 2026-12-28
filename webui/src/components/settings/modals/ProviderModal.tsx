import { useCallback, useEffect, useMemo, useRef, useState, type Key, type ReactNode } from 'react'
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
  Table,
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
  type ProviderModelFetchCandidate,
  type ProviderModelFetchResult,
  type ProviderModelPayload,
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
  const [fetchingModels, setFetchingModels] = useState(false)
  const [fetchResult, setFetchResult] = useState<ProviderModelFetchResult | null>(null)
  const [selectedModelIds, setSelectedModelIds] = useState<Key[]>([])
  const [modelQuery, setModelQuery] = useState('')
  const baseUrl = Form.useWatch('base_url', providerForm)
  const protocol = Form.useWatch('protocol', providerForm)

  useEffect(() => {
    setFetchResult(null)
    setSelectedModelIds([])
    setModelQuery('')
  }, [providerModalOpen, editingProvider?.id])

  const fetchCandidates = async () => {
    let base = ''
    try {
      const values = await providerForm.validateFields(['base_url'])
      base = String(values.base_url || '').trim()
    } catch {
      return
    }
    const apiKey = String(providerForm.getFieldValue('api_key') || '').trim()
    setFetchingModels(true)
    try {
      const result = await api.fetchModelCandidates({
        base_url: base,
        api_key: apiKey || undefined,
        protocol: protocol || 'openai',
        provider_id: editingProvider?.id,
      })
      const available = result.models.filter((item) => !item.already_added)
      setFetchResult(result)
      setSelectedModelIds(available.length === 1 ? [available[0].id] : [])
      setModelQuery('')
      if (result.base_url !== base.replace(/\/+$/, '')) {
        providerForm.setFieldValue('base_url', result.base_url)
        message.info(`已自动使用可用的接口地址：${result.base_url}`)
      }
    } catch (error) {
      message.error(`获取模型失败：${errorText(error)}`)
    } finally {
      setFetchingModels(false)
    }
  }

  const candidates = useMemo(() => {
    const keyword = modelQuery.trim().toLowerCase()
    const list = fetchResult?.models ?? []
    if (!keyword) return list
    return list.filter((item) =>
      `${item.id} ${item.display_name || ''}`.toLowerCase().includes(keyword),
    )
  }, [fetchResult, modelQuery])

  const availableCandidates = useMemo(
    () => (fetchResult?.models ?? []).filter((item) => !item.already_added),
    [fetchResult],
  )
  const selectedCount = selectedModelIds.length

  const buildSelectedPayloads = (): ProviderModelPayload[] | undefined => {
    if (!fetchResult) return undefined
    return fetchResult.models
      .filter(
        (item) =>
          selectedModelIds.includes(item.id) && !item.already_added,
      )
      .map((item) => ({
        model_id: item.id,
        display_name: item.display_name || item.id,
        protocol: protocol || 'openai',
        context_window: item.context_window ?? 32768,
        max_output_tokens:
          item.max_output_tokens ??
          Math.min(4096, Math.max(256, (item.context_window ?? 32768) - 1)),
        context_source: item.context_window ? item.context_source : 'default',
      }))
  }

  const candidateColumns = [
    {
      title: '模型',
      dataIndex: 'id',
      key: 'id',
      render: (value: string, item: ProviderModelFetchCandidate) => (
        <div>
          <div className="settings-mono">{value}</div>
          {item.display_name && item.display_name !== value && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              {item.display_name}
            </Text>
          )}
        </div>
      ),
    },
    {
      title: '上下文',
      key: 'context',
      width: 110,
      render: (_: unknown, item: ProviderModelFetchCandidate) =>
        item.context_window ? formatContextSize(item.context_window) : '默认',
    },
    {
      title: '状态',
      key: 'status',
      width: 80,
      render: (_: unknown, item: ProviderModelFetchCandidate) =>
        item.already_added ? <Tag color="blue">已添加</Tag> : <Tag>可添加</Tag>,
    },
  ]

  return (
      <Modal
        className="settings-modal"
        title={editingProvider ? '编辑模型服务' : '添加模型服务'}
        open={providerModalOpen}
        onCancel={() => setProviderModalOpen(false)}
        onOk={() => void saveProvider(buildSelectedPayloads())}
        confirmLoading={saving}
        okText={selectedCount ? `保存并添加 ${selectedCount} 个模型` : '保存'}
        cancelText="取消"
        width={720}
        forceRender
      >
        <Form form={providerForm} layout="vertical" className="settings-form">
          <FormSection
            title="连接服务"
            description="填写连接信息后可立即获取模型并勾选，保存时一并写入。"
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
                extra="OpenAI Chat Completions 或 Anthropic Messages；Base URL 支持根地址或 /v1"
              >
                <Select
                  options={[
                    { value: 'openai', label: 'OpenAI Chat Completions' },
                    { value: 'anthropic', label: 'Anthropic Messages' },
                  ]}
                />
              </Form.Item>
              <Form.Item
                name="proxy_mode"
                label="网络代理"
                extra="跟随全局使用「网络代理」设置；内网/本机地址自动直连；走代理会强制使用全局代理地址"
              >
                <Select
                  options={[
                    { value: 'inherit', label: '跟随全局' },
                    { value: 'direct', label: '直连' },
                    { value: 'proxy', label: '走代理' },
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
            description="获取服务端返回的全部模型，勾选要启用的模型；上下文和价格可保存后在模型目录中调整。"
          >
            <Space direction="vertical" size={10} style={{ width: '100%' }}>
              <Space wrap>
                <Button
                  icon={<SyncOutlined />}
                  loading={fetchingModels}
                  disabled={!String(baseUrl || '').trim()}
                  onClick={() => void fetchCandidates()}
                >
                  获取模型
                </Button>
                {fetchResult ? (
                  <Text type="secondary">
                    从 {fetchResult.base_url} 获取到 {fetchResult.models.length} 个模型
                  </Text>
                ) : (
                  <Text type="secondary">
                    读取 /models 列表
                    {editingProvider ? '；Key 留空时使用已保存的密钥' : ''}
                  </Text>
                )}
              </Space>
              {editingProvider && (
                <Button
                  icon={<DeploymentUnitOutlined />}
                  onClick={() => {
                    const provider = editingProvider
                    setProviderModalOpen(false)
                    openProviderModels(provider)
                  }}
                >
                  管理已有模型（{editingProvider.model_count}）
                </Button>
              )}
              {fetchResult && (
                <>
                  <Space wrap>
                    <Input
                      allowClear
                      prefix={<SearchOutlined />}
                      placeholder="搜索模型"
                      value={modelQuery}
                      onChange={(event) => setModelQuery(event.target.value)}
                      style={{ width: 220 }}
                    />
                    <Button
                      size="small"
                      disabled={!availableCandidates.length}
                      onClick={() =>
                        setSelectedModelIds(
                          availableCandidates.map((item) => item.id),
                        )
                      }
                    >
                      全选可添加
                    </Button>
                    <Button
                      size="small"
                      disabled={!selectedCount}
                      onClick={() => setSelectedModelIds([])}
                    >
                      清空
                    </Button>
                    <Text type="secondary">已选 {selectedCount} 个</Text>
                  </Space>
                  <Table
                    rowKey="id"
                    size="small"
                    pagination={false}
                    scroll={{ y: 240 }}
                    dataSource={candidates}
                    columns={candidateColumns}
                    rowSelection={{
                      selectedRowKeys: selectedModelIds,
                      onChange: (keys) => setSelectedModelIds(keys),
                      getCheckboxProps: (item: ProviderModelFetchCandidate) => ({
                        disabled: item.already_added,
                      }),
                    }}
                    locale={{
                      emptyText: (
                        <Empty
                          image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={
                            fetchResult.models.length
                              ? '没有匹配的模型'
                              : '没有可用的模型'
                          }
                        />
                      ),
                    }}
                  />
                  {availableCandidates.length === 0 && (
                    <Text type="secondary">列表中的模型都已添加。</Text>
                  )}
                </>
              )}
            </Space>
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
