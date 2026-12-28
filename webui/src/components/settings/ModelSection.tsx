import { useEffect, useMemo, useState } from 'react'
import { Button, Dropdown, Input, Modal, Segmented, Tag, Tooltip, message } from 'antd'
import {
  ApiOutlined,
  DeleteOutlined,
  DeploymentUnitOutlined,
  EditOutlined,
  ImportOutlined,
  MoreOutlined,
  PlusOutlined,
  PlayCircleOutlined,
  SearchOutlined,
  StarFilled,
} from '@ant-design/icons'

import {
  api,
  type ModelProviderInfo,
  type ProviderModelInfo,
  type ProviderProxyMode,
} from '../../api'
import { isRemoteConnection } from '../../api/client'
import { HoverScrollArea } from '../HoverScrollArea'
import {
  SettingsEmpty,
  SettingsPanel,
  contextSourceLabel,
  errorText,
  formatContextSize,
  formatTestedAt,
} from './shared'
import { useSettingsController, type SettingsController } from './useSettingsController'

function priceLabel(value: number | null | undefined) {
  return value && value > 0 ? `$${value}` : '—'
}

function proxyModeLabel(mode: ProviderProxyMode | null | undefined) {
  if (mode === 'direct') return '直连'
  if (mode === 'proxy') return '走代理'
  return '跟随全局'
}

function modelCapability(model: ProviderModelInfo) {
  const parts: string[] = []
  if (model.reasoning_mode && model.reasoning_mode !== 'none') parts.push('Reasoning')
  if (model.supports_tools) parts.push('工具')
  return parts.length ? parts.join(' · ') : '对话'
}

function providerTestState(provider: ModelProviderInfo) {
  const tested = provider.models.filter((model) => model.last_tested_at)
  if (!tested.length) return { label: '未检测', ok: null as boolean | null, at: null as string | null }
  const latest = tested.reduce((best, model) =>
    Date.parse(model.last_tested_at || '') > Date.parse(best.last_tested_at || '')
      ? model
      : best,
  )
  return {
    label: latest.last_test_ok === false ? '检测失败' : '检测正常',
    ok: latest.last_test_ok,
    at: latest.last_tested_at,
  }
}

export function ModelSection({ c }: { c: SettingsController }) {
  const {
    providers,
    testingProviderId,
    reloadAfterChange,
    openProviderModels,
    openProviderModal,
    openModelImport,
    modelImportLoading,
    testProvider,
  } = c
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [savingProxyMode, setSavingProxyMode] = useState<string | null>(null)

  const filteredProviders = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (!keyword) return providers
    return providers.filter((provider) =>
      `${provider.name}${provider.base_url}${provider.models
        .map((model) => `${model.display_name}${model.model_id}`)
        .join('')}`
        .toLowerCase()
        .includes(keyword),
    )
  }, [providers, query])

  useEffect(() => {
    if (!providers.length) {
      setSelectedId(null)
      return
    }
    if (!providers.some((provider) => provider.id === selectedId)) {
      const next = providers.find((provider) => provider.is_default) ?? providers[0]
      setSelectedId(next.id)
    }
  }, [providers, selectedId])

  const selected =
    providers.find((provider) => provider.id === selectedId) ??
    filteredProviders[0] ??
    providers[0] ??
    null

  const totalModels = providers.reduce((sum, provider) => sum + provider.model_count, 0)

  const updateProxyMode = async (provider: ModelProviderInfo, mode: ProviderProxyMode) => {
    if ((provider.proxy_mode ?? 'inherit') === mode) return
    setSavingProxyMode(provider.id)
    try {
      await api.updateModelProvider(provider.id, { proxy_mode: mode })
      message.success(`已将 ${provider.name} 的网络代理设为「${proxyModeLabel(mode)}」`)
      await reloadAfterChange()
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSavingProxyMode(null)
    }
  }

  const setDefault = async (provider: ModelProviderInfo) => {
    try {
      await api.setDefaultModelProvider(provider.id)
      message.success(`已将 ${provider.name} 设为默认`)
      await reloadAfterChange()
    } catch (error) {
      message.error(`设置失败：${errorText(error)}`)
    }
  }

  const confirmDelete = (provider: ModelProviderInfo) => {
    Modal.confirm({
      title: `删除模型服务「${provider.name}」？`,
      content: '引用该服务的运行会回退到其他默认配置。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await api.deleteModelProvider(provider.id)
          message.success('已删除')
          await reloadAfterChange()
        } catch (error) {
          message.error(`删除失败：${errorText(error)}`)
        }
      },
    })
  }

  if (!providers.length) {
    return (
      <SettingsPanel
        icon={<ApiOutlined />}
        title="模型连接"
        description="对话服务是智能体运行的基础，可配置多个 OpenAI 兼容端点。"
      >
        <SettingsEmpty
          icon={<ApiOutlined />}
          title="还没有模型服务"
          description={
            isRemoteConnection()
              ? '使用右上角「添加模型服务」手动创建。'
              : '可以从本机已登录的 Qoder、WorkBuddy、OpenCode、Claude Code 或 Codex 导入自定义端点；也可以使用右上角「添加模型服务」手动创建。'
          }
          action={
            window.opsDesktop?.isDesktop && !isRemoteConnection() ? (
              <Button
                type="primary"
                icon={<ImportOutlined />}
                loading={modelImportLoading}
                onClick={openModelImport}
              >
                从其他客户端导入
              </Button>
            ) : undefined
          }
        />
      </SettingsPanel>
    )
  }

  const testState = selected ? providerTestState(selected) : null
  const menuItems = selected
    ? [
        {
          key: 'models',
          icon: <DeploymentUnitOutlined />,
          label: '模型目录',
        },
        {
          key: 'default',
          icon: <StarFilled />,
          label: selected.is_default ? '已是默认服务' : '设为默认',
          disabled: selected.is_default,
        },
        { type: 'divider' as const },
        {
          key: 'delete',
          icon: <DeleteOutlined />,
          label: '删除服务',
          danger: true,
        },
      ]
    : []

  return (
    <div className="settings-workbench">
      <aside className="settings-list-pane">
        <div className="settings-list-head">
          <Input
            allowClear
            aria-label="搜索模型服务"
            className="settings-list-search"
            placeholder="搜索服务商或模型"
            prefix={<SearchOutlined />}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <Tooltip title="添加模型服务">
            <Button
              type="text"
              className="settings-list-add"
              aria-label="添加模型服务"
              icon={<PlusOutlined />}
              onClick={() => openProviderModal()}
            />
          </Tooltip>
        </div>
        <HoverScrollArea className="settings-list-scroll">
          <div className="settings-list-label">
            <span>服务商</span>
            <span>{filteredProviders.length}</span>
          </div>
          {filteredProviders.map((provider) => {
            const state = providerTestState(provider)
            const statusClass =
              !provider.has_api_key
                ? 'is-warn'
                : state.ok === false
                  ? 'is-error'
                  : state.ok === true
                    ? 'is-ok'
                    : ''
            return (
              <button
                key={provider.id}
                type="button"
                className={`settings-list-item ${
                  selected?.id === provider.id ? 'active' : ''
                }`}
                onClick={() => setSelectedId(provider.id)}
              >
                <span className="settings-list-icon">
                  <ApiOutlined />
                </span>
                <span className="settings-list-main">
                  <b>
                    {provider.name}
                    {provider.is_default && <Tag color="blue">默认</Tag>}
                    {provider.proxy_mode === 'direct' && <Tag>直连</Tag>}
                    {provider.proxy_mode === 'proxy' && <Tag color="purple">代理</Tag>}
                  </b>
                  <small>
                    {provider.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI'} ·{' '}
                    {provider.model_count} 个模型
                  </small>
                  <small className="mono">{provider.base_url}</small>
                </span>
                <span className={`settings-list-status ${statusClass}`} />
              </button>
            )
          })}
          {filteredProviders.length === 0 && (
            <div className="settings-detail-empty" style={{ minHeight: 180 }}>
              <b>没有匹配的服务商</b>
              <p>换一个关键词，或清空搜索。</p>
            </div>
          )}
        </HoverScrollArea>
        <div className="settings-list-foot">
          <span>
            {providers.length} 个服务商 · {totalModels} 个模型
          </span>
          <span>{providers.filter((provider) => provider.is_default).length} 个默认</span>
        </div>
      </aside>

      <section className="settings-detail-pane">
        {selected ? (
          <>
            <div className="settings-detail-head">
              <span className="settings-detail-icon">
                <ApiOutlined />
              </span>
              <div className="settings-detail-title">
                <h2>
                  {selected.name}
                  {selected.is_default && <Tag color="blue">默认</Tag>}
                  {!selected.enabled && <Tag>未启用</Tag>}
                  <Tag>{selected.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI'}</Tag>
                </h2>
                <p>{selected.base_url}</p>
              </div>
              <div className="settings-detail-actions">
                <Button
                  icon={<PlayCircleOutlined />}
                  loading={testingProviderId === selected.id}
                  disabled={selected.model_count === 0}
                  onClick={() => void testProvider(selected)}
                >
                  测试连接
                </Button>
                <Button onClick={() => openProviderModal(selected)}>编辑</Button>
                <Dropdown
                  trigger={['click']}
                  menu={{
                    items: menuItems,
                    onClick: ({ key }) => {
                      if (key === 'models') openProviderModels(selected)
                      else if (key === 'default') void setDefault(selected)
                      else if (key === 'delete') confirmDelete(selected)
                    },
                  }}
                >
                  <Button
                    type="text"
                    aria-label="更多操作"
                    icon={<MoreOutlined />}
                  />
                </Dropdown>
              </div>
            </div>

            <div className="settings-detail-body">
              <div className="settings-detail-section">
                <div className="settings-detail-section-head">
                  <b>连接</b>
                  <Tag color={selected.has_api_key ? 'green' : 'orange'}>
                    {selected.has_api_key ? 'Key 已配置' : 'Key 未配置'}
                  </Tag>
                </div>
                <div className="settings-kv-grid">
                  <div className="settings-kv-row">
                    <span>Base URL</span>
                    <b className="mono" title={selected.base_url}>
                      {selected.base_url}
                    </b>
                  </div>
                  <div className="settings-kv-row">
                    <span>协议</span>
                    <b className="sans">
                      {selected.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI 兼容'}
                    </b>
                  </div>
                  <div className="settings-kv-row">
                    <span>API Key</span>
                    <b className="sans">
                      {selected.has_api_key ? '已加密保存' : '未配置'}
                    </b>
                  </div>
                  <div className="settings-kv-row">
                    <span>网络代理</span>
                    <b className="sans">
                      <Segmented<ProviderProxyMode>
                        size="small"
                        value={selected.proxy_mode ?? 'inherit'}
                        disabled={savingProxyMode === selected.id}
                        onChange={(value) => void updateProxyMode(selected, value)}
                        options={[
                          { value: 'inherit', label: '跟随全局' },
                          { value: 'direct', label: '直连' },
                          { value: 'proxy', label: '走代理' },
                        ]}
                      />
                    </b>
                  </div>
                  <div className="settings-kv-row">
                    <span>最近检测</span>
                    <b className="sans">
                      {testState?.at
                        ? `${testState.label} · ${formatTestedAt(testState.at)}`
                        : '未检测'}
                    </b>
                  </div>
                  <div className="settings-kv-row">
                    <span>默认上下文</span>
                    <b className="sans">
                      {formatContextSize(selected.context_window)} ·{' '}
                      {contextSourceLabel(selected.context_source)}
                    </b>
                  </div>
                  <div className="settings-kv-row">
                    <span>最大输出</span>
                    <b className="sans">{formatContextSize(selected.max_output_tokens)}</b>
                  </div>
                </div>
                <div className="settings-detail-note">
                  内网/本机地址自动直连；「走代理」强制使用全局代理地址，保存后立即生效。
                </div>
              </div>

              <div className="settings-detail-section">
                <div className="settings-detail-section-head">
                  <b>模型目录</b>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span>{selected.models.length} 个模型</span>
                    <Button
                      size="small"
                      onClick={() => openProviderModels(selected)}
                    >
                      管理模型
                    </Button>
                  </div>
                </div>
                {selected.models.length ? (
                  <table className="settings-detail-table">
                    <thead>
                      <tr>
                        <th>模型</th>
                        <th>上下文</th>
                        <th>能力</th>
                        <th className="num">输入 / 输出</th>
                        <th>状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selected.models.map((model) => (
                        <tr key={model.id}>
                          <td>
                            <span className="model-name">
                              {model.display_name || model.model_id}
                            </span>
                            {model.display_name && model.display_name !== model.model_id && (
                              <span className="model-id">{model.model_id}</span>
                            )}
                          </td>
                          <td>{formatContextSize(model.context_window)}</td>
                          <td>{modelCapability(model)}</td>
                          <td className="num">
                            {priceLabel(model.input_price_per_million)} /{' '}
                            {priceLabel(model.output_price_per_million)}
                          </td>
                          <td>
                            {model.is_default ? (
                              <Tag color="blue">默认</Tag>
                            ) : !model.enabled ? (
                              <Tag>停用</Tag>
                            ) : model.last_test_ok === false ? (
                              <Tag color="red">测试失败</Tag>
                            ) : (
                              <Tag>可用</Tag>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <div className="settings-detail-empty" style={{ minHeight: 140 }}>
                    <b>还没有模型</b>
                    <p>从服务商拉取模型目录，或手动添加模型。</p>
                    <Button
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => openProviderModels(selected)}
                    >
                      添加模型
                    </Button>
                  </div>
                )}
              </div>

              <div className="settings-detail-section">
                <div className="settings-detail-section-head">
                  <b>默认与计费</b>
                  <span>影响新任务</span>
                </div>
                <div className="settings-kv-grid">
                  <div className="settings-kv-row">
                    <span>默认模型</span>
                    <b className="sans">
                      {selected.default_model_name || selected.model || '未设置'}
                    </b>
                  </div>
                  <div className="settings-kv-row">
                    <span>Reasoning</span>
                    <b className="sans">{selected.reasoning_effort || '不发送'}</b>
                  </div>
                  <div className="settings-kv-row">
                    <span>输入单价</span>
                    <b className="sans">
                      {priceLabel(selected.input_price_per_million)} / 百万 tokens
                    </b>
                  </div>
                  <div className="settings-kv-row">
                    <span>输出单价</span>
                    <b className="sans">
                      {priceLabel(selected.output_price_per_million)} / 百万 tokens
                    </b>
                  </div>
                </div>
                <div className="settings-detail-note">
                  未配置单价的模型仍可使用，但费用不会计入统计。
                </div>
              </div>
            </div>

            <div className="settings-detail-foot">
              <span>
                {selected.updated_at
                  ? `更新于 ${formatTestedAt(selected.updated_at)}`
                  : '配置保存后立即生效'}
              </span>
              <span>{selected.is_default ? '新任务默认使用此服务' : '可设为默认服务'}</span>
            </div>
          </>
        ) : (
          <div className="settings-detail-empty">
            <ApiOutlined />
            <b>选择一个服务商</b>
            <p>从左侧选择服务商，查看连接、模型目录和计费。</p>
          </div>
        )}
      </section>
    </div>
  )
}
