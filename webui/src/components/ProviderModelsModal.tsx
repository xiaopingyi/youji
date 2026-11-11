import { useEffect, useMemo, useState, type Key } from 'react'
import {
  Alert,
  Button,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Slider,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import type { TableColumnsType } from 'antd'
import {
  ApiOutlined,
  DeleteOutlined,
  EditOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  StarFilled,
} from '@ant-design/icons'

import {
  api,
  type ModelProviderInfo,
  type ProviderModelFetchCandidate,
  type ProviderModelFetchResult,
  type ProviderModelInfo,
  type ProviderModelPayload,
  type ProviderModelTestResult,
} from '../api'

const { Text } = Typography

function errorText(error: unknown): string {
  const text = String(error)
  const match = text.match(/"detail"\s*:\s*"([^"]+)"/)
  return match ? match[1] : text
}

function formatTokens(value: number | null | undefined): string {
  if (!value) return '未设置'
  if (value >= 1_000_000) return `${Math.round((value / 1_000_000) * 10) / 10}M`
  if (value >= 1000) return `${Math.round((value / 1000) * 10) / 10}k`
  return String(value)
}

function niceMarkStep(target: number): number {
  if (target <= 0) return 1
  const magnitude = 10 ** Math.floor(Math.log10(target))
  return [1, 2, 2.5, 5, 10]
    .map((item) => item * magnitude)
    .reduce((best, current) =>
      Math.abs(current - target) < Math.abs(best - target) ? current : best,
    )
}

function contextSourceLabel(source: string): string {
  if (source === 'detected') return '自动识别'
  if (source === 'known') return '内置能力'
  if (source === 'manual') return '手动'
  return '默认'
}

function ContextWindowCell({
  model,
  fallbackBudget,
  onCommitWindow,
  onCommitBudget,
  onResetBudget,
}: {
  model: ProviderModelInfo
  fallbackBudget: number
  onCommitWindow: (value: number) => void
  onCommitBudget: (value: number) => void
  onResetBudget: () => void
}) {
  const [windowValue, setWindowValue] = useState(model.context_window)
  useEffect(() => {
    setWindowValue(model.context_window)
  }, [model.context_window])
  const confirmed = !['default', 'fallback'].includes(model.context_source)
  if (!confirmed) {
    return (
      <div className="model-window-cell">
        <InputNumber
          size="small"
          min={1000}
          max={2000000}
          step={1024}
          value={windowValue}
          style={{ width: 116 }}
          onChange={(next) => setWindowValue(Number(next || 0))}
          onBlur={() => {
            if (windowValue !== model.context_window) onCommitWindow(windowValue)
          }}
          onPressEnter={() => {
            if (windowValue !== model.context_window) onCommitWindow(windowValue)
          }}
        />
        <Tag color="orange">未确认</Tag>
      </div>
    )
  }
  const max = Math.max(1000, model.context_window)
  const initial = Math.min(
    max,
    Math.max(1000, model.context_budget_tokens || fallbackBudget || 12000),
  )
  const markStep = niceMarkStep(max / 4)
  const marks = Object.fromEntries(
    [1, 2, 3, 4].map((index) => {
      const point = index === 4 ? max : Math.min(max, markStep * index)
      return [point, formatTokens(point)]
    }),
  )
  return (
    <BudgetSlider
      model={model}
      max={max}
      initial={initial}
      marks={marks}
      onCommit={onCommitBudget}
      onReset={onResetBudget}
    />
  )
}

function BudgetSlider({
  model,
  max,
  initial,
  marks,
  onCommit,
  onReset,
}: {
  model: ProviderModelInfo
  max: number
  initial: number
  marks: Record<number, string>
  onCommit: (value: number) => void
  onReset: () => void
}) {
  const [value, setValue] = useState(initial)
  useEffect(() => {
    setValue(initial)
  }, [initial])
  return (
    <div className="model-budget-cell">
      <div className="model-budget-value">
        <span className="model-budget-numbers">
          {formatTokens(value)} / {formatTokens(max)}
          <Tag color={model.context_source === 'manual' ? 'blue' : 'green'}>
            {contextSourceLabel(model.context_source)}
          </Tag>
        </span>
        {model.context_budget_tokens > 0 ? (
          <button type="button" onClick={onReset}>
            跟随全局
          </button>
        ) : (
          <span>全局默认</span>
        )}
      </div>
      <Slider
        min={1000}
        max={max}
        step={1024}
        value={value}
        marks={marks}
        disabled={!model.enabled}
        tooltip={{ formatter: (current) => formatTokens(Number(current)) }}
        onChange={(next) => setValue(Number(next))}
        onAfterChange={(next) => onCommit(Number(next))}
      />
    </div>
  )
}

export function ProviderModelsModal({
  provider,
  open,
  onClose,
  onChanged,
  fallbackBudget,
}: {
  provider: ModelProviderInfo | null
  open: boolean
  onClose: () => void
  onChanged: () => void | Promise<void>
  fallbackBudget: number
}) {
  const [models, setModels] = useState<ProviderModelInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [fetching, setFetching] = useState(false)
  const [fetchOpen, setFetchOpen] = useState(false)
  const [fetchResult, setFetchResult] = useState<ProviderModelFetchResult | null>(
    null,
  )
  const [selectedIds, setSelectedIds] = useState<Key[]>([])
  const [defaultContext, setDefaultContext] = useState(32768)
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<ProviderModelInfo | null>(null)
  const [savingModel, setSavingModel] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<{
    model: ProviderModelInfo
    result: ProviderModelTestResult
  } | null>(null)
  const [form] = Form.useForm()

  const load = async () => {
    if (!provider) return
    setLoading(true)
    try {
      setModels(await api.listProviderModels(provider.id))
    } catch (error) {
      message.error(`读取模型目录失败：${errorText(error)}`)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open || !provider) return
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, provider?.id])

  const closeAll = () => {
    setFetchOpen(false)
    setFetchResult(null)
    setSelectedIds([])
    setEditing(null)
    setTestResult(null)
    onClose()
  }

  const openFetch = async () => {
    if (!provider) return
    setFetching(true)
    try {
      const result = await api.fetchProviderModels(provider.id)
      setFetchResult(result)
      setSelectedIds(
        result.models.filter((item) => !item.already_added).map((item) => item.id),
      )
      setDefaultContext(32768)
      setFetchOpen(true)
      if (result.base_url !== provider.base_url) {
        message.info(`已自动使用可用的接口地址：${result.base_url}`)
      }
    } catch (error) {
      message.error(`获取模型失败：${errorText(error)}`)
    } finally {
      setFetching(false)
    }
  }

  const addSelected = async () => {
    if (!provider || !fetchResult) return
    const selected = fetchResult.models.filter((item) =>
      selectedIds.includes(item.id),
    )
    if (!selected.length) {
      message.warning('请选择要添加的模型')
      return
    }
    const payloads: ProviderModelPayload[] = selected.map((item) => ({
      model_id: item.id,
      display_name: item.display_name || item.id,
      protocol: provider.protocol,
      context_window: item.context_window ?? defaultContext,
      max_output_tokens:
        item.max_output_tokens ??
        Math.min(4096, Math.max(256, defaultContext - 1)),
      context_source: item.context_window ? item.context_source : 'default',
    }))
    setAdding(true)
    try {
      const result = await api.addProviderModels(provider.id, payloads)
      message.success(
        `已添加 ${result.added.length} 个模型${
          result.skipped.length ? `，跳过 ${result.skipped.length} 个` : ''
        }`,
      )
      setFetchOpen(false)
      setFetchResult(null)
      setSelectedIds([])
      await load()
      await onChanged()
    } catch (error) {
      message.error(`添加模型失败：${errorText(error)}`)
    } finally {
      setAdding(false)
    }
  }

  const updateModel = async (
    model: ProviderModelInfo,
    payload: Partial<ProviderModelPayload>,
  ) => {
    try {
      await api.updateProviderModel(model.id, payload)
      await load()
      await onChanged()
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
      await load()
    }
  }

  const commitWindow = async (model: ProviderModelInfo, value: number) => {
    if (value <= model.max_output_tokens) {
      message.warning(
        `上下文窗口必须大于最大输出（${formatTokens(model.max_output_tokens)}）`,
      )
      await load()
      return
    }
    await updateModel(model, {
      context_window: value,
      context_source: 'manual',
    })
  }

  const setDefault = async (model: ProviderModelInfo) => {
    try {
      await api.setDefaultProviderModel(model.id)
      message.success(`已将 ${model.display_name} 设为该连接的默认模型`)
      await load()
      await onChanged()
    } catch (error) {
      message.error(`设置失败：${errorText(error)}`)
    }
  }

  const removeModel = async (model: ProviderModelInfo) => {
    try {
      await api.deleteProviderModel(model.id)
      message.success('模型已删除')
      await load()
      await onChanged()
    } catch (error) {
      message.error(`删除失败：${errorText(error)}`)
    }
  }

  const testModel = async (model: ProviderModelInfo) => {
    setTestingId(model.id)
    try {
      const result = await api.testProviderModel(model.id)
      setTestResult({ model, result })
      await load()
    } catch (error) {
      message.error(`测试失败：${errorText(error)}`)
    } finally {
      setTestingId(null)
    }
  }

  const openEdit = (model: ProviderModelInfo) => {
    setEditing(model)
    form.resetFields()
    form.setFieldsValue({
      display_name: model.display_name,
      protocol: model.protocol,
      context_window: model.context_window,
      max_output_tokens: model.max_output_tokens,
      context_budget_tokens: model.context_budget_tokens,
      input_price_per_million: model.input_price_per_million,
      output_price_per_million: model.output_price_per_million,
      reasoning_mode: model.reasoning_mode,
      reasoning_effort: model.reasoning_effort ?? undefined,
      reasoning_budget_tokens: model.reasoning_budget_tokens,
      extra_body: model.extra_body ? JSON.stringify(model.extra_body, null, 2) : '',
      supports_tools:
        model.supports_tools === true
          ? 'yes'
          : model.supports_tools === false
            ? 'no'
            : 'unknown',
      enabled: model.enabled,
    })
  }

  const saveModel = async () => {
    if (!editing) return
    const values = await form.validateFields()
    let extraBody: Record<string, unknown> | null = null
    if (values.extra_body?.trim()) {
      try {
        const parsed = JSON.parse(values.extra_body)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('必须是 JSON 对象')
        }
        extraBody = parsed
      } catch (error) {
        message.error(`额外请求参数不是合法的 JSON 对象：${errorText(error)}`)
        return
      }
    }
    setSavingModel(true)
    try {
      await api.updateProviderModel(editing.id, {
        display_name: values.display_name?.trim() || editing.model_id,
        protocol: values.protocol,
        context_window: Number(values.context_window),
        max_output_tokens: Number(values.max_output_tokens),
        context_budget_tokens: Number(values.context_budget_tokens || 0),
        context_source:
          Number(values.context_window) !== editing.context_window
            ? 'manual'
            : editing.context_source,
        input_price_per_million: Number(values.input_price_per_million || 0),
        output_price_per_million: Number(values.output_price_per_million || 0),
        reasoning_mode: values.reasoning_mode,
        reasoning_effort: values.reasoning_effort || null,
        reasoning_budget_tokens: Number(values.reasoning_budget_tokens || 0),
        extra_body: extraBody,
        supports_tools:
          values.supports_tools === 'yes'
            ? true
            : values.supports_tools === 'no'
              ? false
              : null,
        enabled: Boolean(values.enabled),
      })
      message.success('模型配置已保存')
      setEditing(null)
      await load()
      await onChanged()
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSavingModel(false)
    }
  }

  const renderActions = (model: ProviderModelInfo) => (
    <Space size={2}>
      <Tooltip
        title={
          model.last_test_ok === false
            ? `测试失败：${model.last_test_error || '未知错误'}`
            : model.last_test_ok === true
              ? '上次测试可用，点击重新测试'
              : '测试模型'
        }
      >
        <Button
          size="small"
          type="text"
          aria-label="测试模型"
          icon={<PlayCircleOutlined />}
          style={
            model.last_test_ok === true
              ? { color: '#389e0d' }
              : model.last_test_ok === false
                ? { color: '#cf1322' }
                : undefined
          }
          loading={testingId === model.id}
          onClick={() => void testModel(model)}
        />
      </Tooltip>
      {!model.is_default && (
        <Tooltip title="设为默认模型">
          <Button
            size="small"
            type="text"
            aria-label="设为默认模型"
            icon={<StarFilled />}
            onClick={() => void setDefault(model)}
          />
        </Tooltip>
      )}
      <Tooltip title="编辑模型配置">
        <Button
          size="small"
          type="text"
          aria-label="编辑模型配置"
          icon={<EditOutlined />}
          onClick={() => openEdit(model)}
        />
      </Tooltip>
      <Popconfirm
        title={`删除模型「${model.display_name}」？`}
        description="引用该模型的会话会提示重新选择模型。"
        okText="删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        onConfirm={() => void removeModel(model)}
      >
        <Tooltip title="删除模型">
          <Button
            size="small"
            type="text"
            danger
            aria-label="删除模型"
            icon={<DeleteOutlined />}
          />
        </Tooltip>
      </Popconfirm>
    </Space>
  )

  const settingsColumns: TableColumnsType<ProviderModelInfo> = [
    {
      title: '模型名称',
      key: 'model',
      width: 256,
      render: (_, model) => (
        <div className="model-config-identity">
          <span className="model-config-icon">
            <ApiOutlined />
          </span>
          <div style={{ minWidth: 0 }}>
            <div className="model-config-name-row">
              <span className="model-config-name">{model.display_name}</span>
              {model.is_default && <Tag color="blue">默认</Tag>}
              {!model.enabled && <Tag>已停用</Tag>}
            </div>
            <Text
              type="secondary"
              className="settings-mono"
              style={{ fontSize: 11 }}
            >
              {model.model_id}
            </Text>
          </div>
        </div>
      ),
    },
    {
      title: '思考',
      key: 'thinking',
      width: 64,
      render: (_, model) => (
        <Switch
          size="small"
          checked={model.reasoning_mode !== 'none'}
          disabled={!model.enabled}
          onChange={(checked) =>
            void updateModel(model, {
              reasoning_mode: checked ? 'effort' : 'none',
              reasoning_effort: checked
                ? model.reasoning_effort || 'medium'
                : null,
            })
          }
        />
      ),
    },
    {
      title: '思考强度',
      key: 'effort',
      width: 120,
      render: (_, model) => (
        <Select
          size="small"
          style={{ width: 100 }}
          value={model.reasoning_effort || undefined}
          disabled={!model.enabled || model.reasoning_mode !== 'effort'}
          placeholder={
            model.reasoning_mode === 'budget'
              ? '预算模式'
              : model.reasoning_mode === 'switch'
                ? '开关模式'
                : '—'
          }
          options={[
            { value: 'low', label: 'low' },
            { value: 'medium', label: 'medium' },
            { value: 'high', label: 'high' },
            { value: 'xhigh', label: 'xhigh' },
          ]}
          onChange={(value) =>
            void updateModel(model, {
              reasoning_mode: 'effort',
              reasoning_effort: value,
            })
          }
        />
      ),
    },
    {
      title: '显示状态',
      key: 'enabled',
      width: 96,
      render: (_, model) => (
        <Switch
          size="small"
          checked={model.enabled}
          onChange={(checked) => void updateModel(model, { enabled: checked })}
        />
      ),
    },
    {
      title: '上下文窗口',
      key: 'context_window',
      width: 340,
      render: (_, model) => (
        <ContextWindowCell
          model={model}
          fallbackBudget={fallbackBudget}
          onCommitWindow={(value) => void commitWindow(model, value)}
          onCommitBudget={(value) =>
            void updateModel(model, { context_budget_tokens: value })
          }
          onResetBudget={() =>
            void updateModel(model, { context_budget_tokens: 0 })
          }
        />
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 150,
      render: (_, model) => renderActions(model),
    },
  ]

  const fetchColumns: TableColumnsType<ProviderModelFetchCandidate> = [
    {
      title: '模型 ID',
      dataIndex: 'id',
      key: 'id',
      render: (value: string, item) => (
        <div>
          <div style={{ fontWeight: 600 }}>{value}</div>
          {item.display_name && item.display_name !== value && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              {item.display_name}
            </Text>
          )}
        </div>
      ),
    },
    {
      title: 'owned_by',
      dataIndex: 'owned_by',
      key: 'owned_by',
      width: 130,
      render: (value: string | null) => value || '—',
    },
    {
      title: '上下文',
      key: 'context',
      width: 150,
      render: (_, item) =>
        item.context_window ? (
          <Space size={4}>
            <span>{formatTokens(item.context_window)}</span>
            <Tag color="green">{contextSourceLabel(item.context_source)}</Tag>
          </Space>
        ) : (
          <Text type="secondary">未提供，使用默认值</Text>
        ),
    },
    {
      title: '状态',
      key: 'status',
      width: 90,
      render: (_, item) =>
        item.already_added ? <Tag color="blue">已添加</Tag> : <Tag>可添加</Tag>,
    },
  ]

  const selectedCount = selectedIds.length
  const fetchAvailable = useMemo(
    () => fetchResult?.models.filter((item) => !item.already_added) ?? [],
    [fetchResult],
  )

  return (
    <>
      <Modal
        className="settings-modal"
        open={open}
        onCancel={closeAll}
        width={1120}
        title={
          <span>
            模型目录 · {provider?.name || ''}
            <Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>
              {provider?.base_url}
            </Text>
          </span>
        }
        footer={
          <Space>
            <Button onClick={closeAll}>关闭</Button>
            <Button
              type="primary"
              icon={<ReloadOutlined />}
              loading={fetching}
              onClick={() => void openFetch()}
            >
              获取模型
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {loading ? (
            <div className="settings-loading">
              <Spin />
            </div>
          ) : models.length === 0 ? (
            <Empty description="还没有模型，先获取模型列表并添加">
              <Button type="primary" loading={fetching} onClick={() => void openFetch()}>
                获取模型
              </Button>
            </Empty>
          ) : (
            <Table
              rowKey="id"
              size="small"
              pagination={false}
              columns={settingsColumns}
              dataSource={models}
              tableLayout="fixed"
              className="model-config-table"
            />
          )}
        </Space>
      </Modal>

      <Modal
        className="settings-modal"
        open={fetchOpen}
        onCancel={() => setFetchOpen(false)}
        width={860}
        zIndex={1100}
        title={`获取模型 · ${provider?.name || ''}`}
        footer={
          <Space>
            <Button onClick={() => setFetchOpen(false)}>取消</Button>
            <Button
              type="primary"
              loading={adding}
              disabled={selectedCount === 0}
              onClick={() => void addSelected()}
            >
              添加 {selectedCount} 个模型
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Text type="secondary">
            {fetchResult
              ? `从 ${fetchResult.base_url} 获取到 ${fetchResult.models.length} 个模型；未返回上下文的模型会标记为未确认。`
              : '正在获取模型列表'}
          </Text>
          <Space>
            <Text>未识别模型的默认上下文</Text>
            <InputNumber
              min={1000}
              max={2000000}
              step={1024}
              value={defaultContext}
              onChange={(value) => setDefaultContext(Number(value || 32768))}
            />
            <Text type="secondary">tokens</Text>
          </Space>
          <Table
            rowKey="id"
            size="small"
            pagination={false}
            columns={fetchColumns}
            dataSource={fetchResult?.models ?? []}
            rowSelection={{
              selectedRowKeys: selectedIds,
              onChange: (keys) => setSelectedIds(keys),
              getCheckboxProps: (item) => ({ disabled: item.already_added }),
            }}
            locale={{
              emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有可添加的模型" />,
            }}
          />
          {fetchAvailable.length === 0 && fetchResult && (
            <Text type="secondary">列表中的模型都已添加。</Text>
          )}
        </Space>
      </Modal>

      <Modal
        className="settings-modal"
        open={Boolean(editing)}
        onCancel={() => setEditing(null)}
        onOk={() => void saveModel()}
        confirmLoading={savingModel}
        okText="保存"
        cancelText="取消"
        width={760}
        zIndex={1100}
        title={`编辑模型 · ${editing?.model_id || ''}`}
        styles={{ body: { maxHeight: 'calc(100vh - 260px)', overflowY: 'auto' } }}
        forceRender
      >
        <Form form={form} layout="vertical" className="settings-form">
          <div className="settings-form-grid">
            <Form.Item name="display_name" label="显示名称">
              <Input placeholder="模型显示名" />
            </Form.Item>
            <Form.Item name="protocol" label="协议">
              <Select
                options={[
                  { value: 'openai', label: 'OpenAI Chat Completions' },
                  { value: 'anthropic', label: 'Anthropic Messages' },
                ]}
              />
            </Form.Item>
            <Form.Item
              name="context_window"
              label="真实上下文窗口"
              extra="模型真实最大上下文；厂商未提供时请按文档填写，修改会标记为手动"
            >
              <InputNumber min={1000} max={2000000} step={1024} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="max_output_tokens" label="最大输出">
              <InputNumber min={256} max={1000000} step={256} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="context_budget_tokens"
              label="上下文预算（0=全局默认）"
              extra="实际使用预算，不会超过模型的真实上下文窗口"
            >
              <InputNumber min={0} max={2000000} step={1024} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="input_price_per_million" label="输入单价（$/百万）">
              <InputNumber min={0} max={10000} step={0.01} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="output_price_per_million" label="输出单价（$/百万）">
              <InputNumber min={0} max={10000} step={0.01} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="reasoning_mode"
              label="思考方式"
              extra="强度档位发 reasoning_effort；预算模式映射为思考预算（Anthropic 发 thinking.budget_tokens）"
            >
              <Select
                options={[
                  { value: 'none', label: '不发送' },
                  { value: 'effort', label: '强度档位（reasoning_effort）' },
                  { value: 'budget', label: '预算 tokens' },
                  { value: 'switch', label: '开关参数' },
                ]}
              />
            </Form.Item>
            <Form.Item name="reasoning_effort" label="思考强度">
              <Select
                allowClear
                options={[
                  { value: 'low', label: 'low' },
                  { value: 'medium', label: 'medium' },
                  { value: 'high', label: 'high' },
                  { value: 'xhigh', label: 'xhigh' },
                ]}
              />
            </Form.Item>
            <Form.Item name="reasoning_budget_tokens" label="思考预算 tokens">
              <InputNumber min={0} max={200000} step={256} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="supports_tools" label="工具调用">
              <Select
                options={[
                  { value: 'unknown', label: '未知' },
                  { value: 'yes', label: '支持' },
                  { value: 'no', label: '不支持' },
                ]}
              />
            </Form.Item>
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
            <Form.Item
              name="extra_body"
              label="额外请求参数（JSON 对象）"
              style={{ gridColumn: '1 / -1' }}
              extra="用于协议特殊字段，会合并进请求体；留空表示不发送。"
            >
              <Input.TextArea rows={4} placeholder='例如：{"thinking": {"type": "enabled"}}' />
            </Form.Item>
          </div>
        </Form>
      </Modal>

      <Modal
        open={Boolean(testResult)}
        onCancel={() => setTestResult(null)}
        footer={<Button onClick={() => setTestResult(null)}>关闭</Button>}
        title={`模型测试 · ${testResult?.model.display_name || ''}`}
        width={560}
        zIndex={1100}
      >
        {testResult && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={testResult.result.ok ? 'success' : 'error'}
              showIcon
              message={
                testResult.result.ok
                  ? `调用成功（${testResult.result.latency_ms} ms）`
                  : '调用失败'
              }
              description={testResult.result.error || undefined}
            />
            {testResult.result.reply && (
              <Text>
                回复：<span className="settings-mono">{testResult.result.reply}</span>
              </Text>
            )}
          </Space>
        )}
      </Modal>
    </>
  )
}
