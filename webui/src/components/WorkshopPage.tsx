import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button,
  Divider,
  Empty,
  Input,
  InputNumber,
  List,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  CloudUploadOutlined,
  DeleteOutlined,
  EditOutlined,
  FileTextOutlined,
  MenuFoldOutlined,
  PlusOutlined,
  SearchOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'

import type { SelectProps } from 'antd'

import {
  api,
  type AgentInfo,
  type LibraryItemInfo,
  type SkillPresetInfo,
  type ToolCatalogItem,
} from '../api'
import { CustomToolsPanel, McpPanel } from './CapabilityPanels'
import {
  CATEGORY_ICON_KEYS,
  expertIcon,
  expertIconFor,
  readExpertMeta as readMeta,
  type ExpertMeta,
} from './expertMeta'

const { Text, Title } = Typography

const FALLBACK_TOOL_OPTIONS = [
  { value: 'check_disk_usage', label: '[内置] 磁盘使用率（只读）' },
  { value: 'check_service_status', label: '[内置] 服务状态（只读）' },
  { value: 'list_running_services', label: '[内置] 运行中服务（只读）' },
  { value: 'search_knowledge', label: '[内置] 知识库检索（只读）' },
  { value: 'restart_service', label: '[内置] 重启服务（需审批）' },
]

const TOOL_SOURCE_LABELS: Record<string, string> = {
  builtin: '内置',
  mcp: 'MCP',
  custom_http: '自定义',
}

const CATEGORY_OPTIONS = [
  '巡检',
  '故障诊断',
  '日志分析',
  '容器运维',
  '网络',
  '安全',
  '知识问答',
  '变更操作',
  '自定义',
]

function toolOption(tool: ToolCatalogItem) {
  const source = TOOL_SOURCE_LABELS[tool.source] ?? '其他'
  return {
    value: tool.name,
    label: `[${source}] ${tool.name}${tool.requires_approval ? '（需审批）' : ''}`,
  }
}

type TabKey = 'experts' | 'skills' | 'mcp' | 'custom'

interface Props {
  onClose: () => void
  sidebarCollapsed?: boolean
  onExpandSidebar?: () => void
  onChanged: () => void
  onUseAgent: (agentId: string, agentName: string, prompt?: string) => void
  defaultTab?: TabKey
}

export function WorkshopPage({
  onClose,
  sidebarCollapsed,
  onExpandSidebar,
  onChanged,
  onUseAgent,
  defaultTab = 'experts',
}: Props) {
  const [items, setItems] = useState<LibraryItemInfo[]>([])
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [skillPresets, setSkillPresets] = useState<SkillPresetInfo[]>([])
  const [installingPresetId, setInstallingPresetId] = useState<string | null>(null)
  const [uninstallingPresetId, setUninstallingPresetId] = useState<string | null>(null)
  const [toolCatalog, setToolCatalog] = useState<ToolCatalogItem[]>([])
  const [toolsLoading, setToolsLoading] = useState(false)

  const [tab, setTab] = useState<TabKey>(defaultTab)
  const [agentFormOpen, setAgentFormOpen] = useState(false)
  const [itemModalOpen, setItemModalOpen] = useState(false)
  const [categoryFilter, setCategoryFilter] = useState('全部')
  const [keyword, setKeyword] = useState('')
  const [detailAgent, setDetailAgent] = useState<AgentInfo | null>(null)

  const [kind, setKind] = useState<'prompt' | 'skill'>('skill')
  const [skillCatalogFilter, setSkillCatalogFilter] = useState<
    'all' | 'installed' | 'available'
  >('all')
  const [itemName, setItemName] = useState('')
  const [itemContent, setItemContent] = useState('')
  const [editingItemId, setEditingItemId] = useState<string | null>(null)

  const [agentName, setAgentName] = useState('')
  const [agentDescription, setAgentDescription] = useState('')
  const [category, setCategory] = useState('自定义')
  const [tags, setTags] = useState<string[]>([])
  const [suggestedPrompts, setSuggestedPrompts] = useState('')
  const [basePrompt, setBasePrompt] = useState('')
  const [promptItemId, setPromptItemId] = useState<string | undefined>(undefined)
  const [skillIds, setSkillIds] = useState<string[]>([])
  const [toolNames, setToolNames] = useState<string[]>([])
  const [model, setModel] = useState('')
  const [maxIterations, setMaxIterations] = useState<number>(12)
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null)
  const [editingMeta, setEditingMeta] = useState<ExpertMeta | null>(null)
  const [saving, setSaving] = useState(false)

  const refresh = useCallback(async () => {
    const [library, agentList, presets] = await Promise.all([
      api.listLibrary(),
      api.listAgents(),
      api.listSkillPresets().catch(() => [] as SkillPresetInfo[]),
    ])
    setItems(library)
    setAgents(agentList)
    setSkillPresets(presets)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    setToolsLoading(true)
    api
      .getToolCatalog()
      .then((data) => setToolCatalog(data.tools))
      .catch((error) => {
        console.error(error)
        setToolCatalog([])
        message.warning('工具目录加载失败，暂显示内置工具')
      })
      .finally(() => setToolsLoading(false))
  }, [])

  /* 从全局搜索 / 侧栏进入时，直接落到目标 tab */
  useEffect(() => {
    setTab(defaultTab)
    if (defaultTab === 'skills') setKind('skill')
  }, [defaultTab])

  const resetItemForm = () => {
    setEditingItemId(null)
    setItemName('')
    setItemContent('')
    setItemModalOpen(false)
  }

  const resetAgentForm = () => {
    setEditingAgentId(null)
    setEditingMeta(null)
    setAgentName('')
    setAgentDescription('')
    setCategory('自定义')
    setTags([])
    setSuggestedPrompts('')
    setBasePrompt('')
    setPromptItemId(undefined)
    setSkillIds([])
    setToolNames([])
    setModel('')
    setMaxIterations(12)
    setAgentFormOpen(false)
  }

  const submitItem = useCallback(async () => {
    if (!itemName.trim() || !itemContent.trim()) return
    setSaving(true)
    try {
      if (editingItemId) {
        await api.updateLibraryItem(editingItemId, {
          name: itemName.trim(),
          content: itemContent,
        })
      } else {
        await api.createLibraryItem({ kind, name: itemName.trim(), content: itemContent })
      }
      resetItemForm()
      await refresh()
      onChanged()
      message.success('草稿已保存')
    } catch (error) {
      console.error(error)
      message.error('保存失败')
    } finally {
      setSaving(false)
    }
  }, [editingItemId, itemName, itemContent, kind, refresh, onChanged])

  const publishItem = useCallback(
    async (itemId: string) => {
      try {
        const version = await api.publishLibraryItem(itemId)
        await refresh()
        onChanged()
        message.success(`已发布 v${version.version}`)
      } catch (error) {
        console.error(error)
        message.error('发布失败')
      }
    },
    [refresh, onChanged],
  )

  const removeItem = useCallback(
    async (itemId: string) => {
      try {
        await api.deleteLibraryItem(itemId)
        await refresh()
        onChanged()
      } catch (error) {
        console.error(error)
        message.error('删除失败')
      }
    },
    [refresh, onChanged],
  )

  const installSkillPreset = useCallback(
    async (preset: SkillPresetInfo) => {
      setInstallingPresetId(preset.id)
      try {
        const result = await api.installSkillPreset(preset.id)
        await refresh()
        onChanged()
        message.success(
          result.created
            ? `已安装「${preset.title}」，可直接挂到专家上`
            : `「${preset.title}」已经安装过了`,
        )
      } catch (error) {
        console.error(error)
        message.error('安装失败')
      } finally {
        setInstallingPresetId(null)
      }
    },
    [refresh, onChanged],
  )

  const uninstallSkillPreset = useCallback(
    async (preset: SkillPresetInfo) => {
      if (!preset.item_id) return
      setUninstallingPresetId(preset.id)
      try {
        await api.deleteLibraryItem(preset.item_id)
        await refresh()
        onChanged()
        message.success(`已卸载「${preset.title}」`)
      } catch (error) {
        console.error(error)
        message.error('卸载失败')
      } finally {
        setUninstallingPresetId(null)
      }
    },
    [refresh, onChanged],
  )

  const editItem = (item: LibraryItemInfo) => {
    setEditingItemId(item.id)
    setKind(item.kind === 'skill' ? 'skill' : 'prompt')
    setItemName(item.name)
    setItemContent(item.draft_content)
    setItemModalOpen(true)
  }

  const submitAgent = useCallback(async () => {
    if (!agentName.trim()) return
    setSaving(true)
    const draftConfig = {
      ...(editingMeta
        ? {
            catalog_key: editingMeta.catalogKey,
            builtin: editingMeta.builtin,
            knowledge_scope: editingMeta.knowledgeScope,
          }
        : { knowledge_scope: 'public' }),
      base_prompt: basePrompt,
      prompt_item_id: promptItemId ?? null,
      skill_item_ids: skillIds,
      tools: toolNames,
      model,
      max_iterations: maxIterations,
      category,
      tags,
      icon: CATEGORY_ICON_KEYS[category] ?? 'robot',
      suggested_prompts: suggestedPrompts
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 4),
    }
    try {
      if (editingAgentId) {
        await api.updateAgent(editingAgentId, {
          name: agentName.trim(),
          description: agentDescription.trim() || undefined,
          draft_config: draftConfig,
        })
        message.success('专家配置已保存，发布后生效')
      } else {
        await api.createAgent({
          name: agentName.trim(),
          description: agentDescription.trim() || undefined,
          draft_config: draftConfig,
        })
        message.success('专家草稿已创建，发布后即可使用')
      }
      resetAgentForm()
      await refresh()
      onChanged()
    } catch (error) {
      console.error(error)
      message.error('保存失败')
    } finally {
      setSaving(false)
    }
  }, [
    agentName,
    agentDescription,
    category,
    tags,
    suggestedPrompts,
    basePrompt,
    promptItemId,
    skillIds,
    toolNames,
    model,
    maxIterations,
    editingAgentId,
    editingMeta,
    refresh,
    onChanged,
  ])

  const publishAgent = useCallback(
    async (agentId: string) => {
      try {
        const version = await api.publishAgent(agentId)
        await refresh()
        onChanged()
        message.success(`已发布 v${version.version}`)
      } catch (error) {
        console.error(error)
        message.error('发布失败：请确认引用的提示词/Skill 已发布')
      }
    },
    [refresh, onChanged],
  )

  const removeAgent = useCallback(
    async (agentId: string) => {
      try {
        await api.deleteAgent(agentId)
        if (detailAgent?.id === agentId) setDetailAgent(null)
        if (editingAgentId === agentId) resetAgentForm()
        await refresh()
        onChanged()
        message.success('专家已删除')
      } catch (error) {
        console.error(error)
        message.error('删除失败')
      }
    },
    [detailAgent, editingAgentId, refresh, onChanged],
  )

  const editAgent = (agent: AgentInfo) => {
    const config = (agent.draft_config || {}) as Record<string, unknown>
    setEditingAgentId(agent.id)
    setEditingMeta(readMeta(agent))
    setAgentName(agent.name)
    setAgentDescription(agent.description ?? '')
    setCategory(String(config.category ?? '自定义'))
    setTags(Array.isArray(config.tags) ? config.tags.map(String) : [])
    setSuggestedPrompts(
      Array.isArray(config.suggested_prompts)
        ? config.suggested_prompts.map(String).join('\n')
        : '',
    )
    setBasePrompt(String(config.base_prompt ?? ''))
    setPromptItemId(
      typeof config.prompt_item_id === 'string' ? config.prompt_item_id : undefined,
    )
    setSkillIds(Array.isArray(config.skill_item_ids) ? config.skill_item_ids.map(String) : [])
    setToolNames(Array.isArray(config.tools) ? config.tools.map(String) : [])
    setModel(String(config.model ?? ''))
    setMaxIterations(Number(config.max_iterations ?? 12))
    setDetailAgent(null)
    setAgentFormOpen(true)
  }

  const useExpert = (agent: AgentInfo, prompt?: string) => {
    if (!agent.published_version_id) {
      message.warning('该专家尚未发布，发布后才能使用')
      return
    }
    onUseAgent(agent.id, agent.name, prompt)
    setDetailAgent(null)
    onClose()
  }

  const promptOptions = items
    .filter((item) => item.kind === 'prompt' && item.latest_version)
    .map((item) => ({ value: item.id, label: `${item.name}（v${item.latest_version}）` }))
  const skillOptions = items
    .filter((item) => item.kind === 'skill' && item.latest_version)
    .map((item) => ({ value: item.id, label: `${item.name}（v${item.latest_version}）` }))
  const toolOptions: SelectProps['options'] = toolCatalog.length
    ? toolCatalog.map(toolOption)
    : FALLBACK_TOOL_OPTIONS

  const skillItems = useMemo(
    () => items.filter((item) => item.kind === 'skill'),
    [items],
  )
  const promptItems = useMemo(
    () => items.filter((item) => item.kind === 'prompt'),
    [items],
  )
  const visibleItems = kind === 'skill' ? skillItems : promptItems

  /* 与 MCP 目录一致：全部 / 已安装 / 未安装，已安装排在前面 */
  const installedSkillCount = skillPresets.filter((item) => item.installed).length
  const visibleSkillPresets = useMemo(() => {
    const list = skillPresets.filter((item) =>
      skillCatalogFilter === 'installed'
        ? item.installed
        : skillCatalogFilter === 'available'
          ? !item.installed
          : true,
    )
    return [...list].sort(
      (left, right) => Number(right.installed) - Number(left.installed),
    )
  }, [skillPresets, skillCatalogFilter])

  /* 目录安装来源的库记录已经由上方「已安装」卡片代表，下方只列自建项，避免同一技能出现两次 */
  const catalogSkillItems = useMemo(() => {
    const map = new Map<string, LibraryItemInfo>()
    items.forEach((item) => {
      if (item.catalog_key) map.set(item.catalog_key, item)
    })
    return map
  }, [items])
  const customItems = useMemo(
    () => visibleItems.filter((item) => !item.catalog_key),
    [visibleItems],
  )

  const categories = useMemo(() => {
    const known = new Set(agents.map((agent) => readMeta(agent).category))
    const ordered = CATEGORY_OPTIONS.filter((item) => known.has(item))
    const extra = [...known].filter(
      (item) => item && !CATEGORY_OPTIONS.includes(item),
    )
    return [...ordered, ...extra]
  }, [agents])

  const filteredExperts = useMemo(() => {
    const query = keyword.trim().toLowerCase()
    return agents.filter((agent) => {
      const meta = readMeta(agent)
      if (categoryFilter !== '全部' && meta.category !== categoryFilter) return false
      if (!query) return true
      return [agent.name, agent.description ?? '', meta.category, ...meta.tags]
        .join(' ')
        .toLowerCase()
        .includes(query)
    })
  }, [agents, categoryFilter, keyword])

  const detailMeta = detailAgent ? readMeta(detailAgent) : null
  const detailConfig = (detailAgent?.draft_config || {}) as Record<string, unknown>
  const detailPrompt = String(detailConfig.base_prompt ?? '')
  const detailTools = Array.isArray(detailConfig.tools)
    ? detailConfig.tools.map(String)
    : []

  return (
    <div className="ops-page">
      <header className="ops-page-head">
        <div className="ops-page-head-main">
          {sidebarCollapsed && onExpandSidebar && (
            <Button
              className="topbar-sidebar-reveal"
              type="text"
              size="small"
              icon={<MenuFoldOutlined />}
              title="展开侧栏（⌘B）"
              onClick={onExpandSidebar}
            />
          )}
          <div className="ops-page-head-copy">
            <h1 className="ops-page-title">专家·技能·MCP</h1>
            <span className="ops-page-sub">
              专家、技能、MCP 与自定义工具都在这里，Agent 能做什么由这一层决定
            </span>
          </div>
        </div>
        {sidebarCollapsed ? (
          <Space wrap size={8}>
            <Button onClick={onClose}>返回会话</Button>
          </Space>
        ) : null}
      </header>
      <nav className="ops-tabs" aria-label="专家·技能·MCP 功能">
        <button
          type="button"
          className={`ops-tab${tab === 'experts' ? ' is-active' : ''}`}
          aria-current={tab === 'experts' ? 'page' : undefined}
          onClick={() => {
            setTab('experts')
          }}
        >
          <span className="ops-tab-label">专家（{agents.length}）</span>
        </button>
        <button
          type="button"
          className={`ops-tab${tab === 'skills' ? ' is-active' : ''}`}
          aria-current={tab === 'skills' ? 'page' : undefined}
          onClick={() => {
            /* 技能页默认落在「技能」，不继承上次看提示词的状态 */
            setKind('skill')
            setTab('skills')
          }}
        >
          <span className="ops-tab-label">技能（{skillItems.length}）</span>
        </button>
        <button
          type="button"
          className={`ops-tab${tab === 'mcp' ? ' is-active' : ''}`}
          aria-current={tab === 'mcp' ? 'page' : undefined}
          onClick={() => {
            setTab('mcp')
          }}
        >
          <span className="ops-tab-label">MCP</span>
        </button>
        <button
          type="button"
          className={`ops-tab${tab === 'custom' ? ' is-active' : ''}`}
          aria-current={tab === 'custom' ? 'page' : undefined}
          onClick={() => {
            setTab('custom')
          }}
        >
          <span className="ops-tab-label">自定义工具</span>
        </button>
      </nav>
      <div className="ops-page-body">
        <div className="ops-page-content">
          {[
            {
              key: 'experts',
              label: `专家（${agents.length}）`,
              children: (
                <Space direction="vertical" size={14} style={{ width: '100%' }}>
                  <div className="expert-toolbar">
                    <Input
                      prefix={<SearchOutlined />}
                      allowClear
                      placeholder="搜索专家、标签或能力"
                      value={keyword}
                      onChange={(event) => setKeyword(event.target.value)}
                      style={{ maxWidth: 320 }}
                    />
                    <Button
                      type="primary"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        resetAgentForm()
                        setAgentFormOpen(true)
                      }}
                    >
                      创建自定义专家
                    </Button>
                  </div>
                  <div className="expert-category-tags">
                    {['全部', ...categories].map((item) => (
                      <Tag.CheckableTag
                        key={item}
                        checked={categoryFilter === item}
                        onChange={() => setCategoryFilter(item)}
                      >
                        {item}
                      </Tag.CheckableTag>
                    ))}
                  </div>
                  {filteredExperts.length === 0 ? (
                    <Empty description="没有匹配的专家" />
                  ) : (
                    <div className="expert-grid">
                      {filteredExperts.map((agent) => {
                        const meta = readMeta(agent)
                        return (
                          <div
                            key={agent.id}
                            className="expert-card"
                            role="button"
                            tabIndex={0}
                            onClick={() => setDetailAgent(agent)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') setDetailAgent(agent)
                            }}
                          >
                            <div className="expert-card-head">
                              <span className="expert-icon">{expertIcon(meta, agent.id)}</span>
                              <div className="expert-card-title">
                                <strong>{agent.name}</strong>
                                <span>
                                  {meta.category || '未分类'}
                                  {meta.builtin ? ' · 内置' : ''}
                                </span>
                              </div>
                            </div>
                            <p className="expert-card-desc">
                              {agent.description || '暂无说明'}
                            </p>
                            <div className="expert-card-tags">
                              {meta.tags.slice(0, 3).map((tag) => (
                                <Tag key={tag}>{tag}</Tag>
                              ))}
                            </div>
                            <div className="expert-card-foot">
                              <Text type="secondary">
                                {agent.published_version_id ? '已发布' : '草稿'}
                              </Text>
                              <Space size={4}>
                                <Button
                                  size="small"
                                  type="text"
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    setDetailAgent(agent)
                                  }}
                                >
                                  详情
                                </Button>
                                {agent.published_version_id ? (
                                  <Button
                                    size="small"
                                    type="primary"
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      useExpert(agent)
                                    }}
                                  >
                                    使用
                                  </Button>
                                ) : (
                                  <Button
                                    size="small"
                                    type="primary"
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      void publishAgent(agent.id)
                                    }}
                                  >
                                    发布
                                  </Button>
                                )}
                              </Space>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </Space>
              ),
            },
            {
              key: 'skills',
              label: `技能（${skillItems.length}）`,
              children: (
                <div className="kb-tab">
                  <div className="kb-head">
                    <div className="kb-head-main">
                      <span className="kb-head-title">技能与提示词</span>
                      <span className="kb-head-sub">
                        技能 {skillItems.length} 个 · 提示词 {promptItems.length} 个
                        · 发布后可挂到专家上被会话调用
                      </span>
                    </div>
                    <Space size={8} wrap>
                      <Segmented
                        size="middle"
                        value={kind}
                        onChange={(value) => setKind(value as 'skill' | 'prompt')}
                        options={[
                          { value: 'skill', label: '技能' },
                          { value: 'prompt', label: '提示词' },
                        ]}
                      />
                      <Button
                        type="primary"
                        icon={<PlusOutlined />}
                        onClick={() => {
                          resetItemForm()
                          setItemModalOpen(true)
                        }}
                      >
                        新增{kind === 'skill' ? '技能' : '提示词'}
                      </Button>
                    </Space>
                  </div>
                  {kind === 'skill' && skillPresets.length > 0 && (
                    <div className="cap-section">
                      <div className="cap-section-head">
                        <span className="cap-section-title">技能目录</span>
                        <Segmented
                          size="small"
                          value={skillCatalogFilter}
                          onChange={(value) =>
                            setSkillCatalogFilter(
                              value as 'all' | 'installed' | 'available',
                            )
                          }
                          options={[
                            { value: 'all', label: `全部 ${skillPresets.length}` },
                            {
                              value: 'installed',
                              label: `已安装 ${installedSkillCount}`,
                            },
                            {
                              value: 'available',
                              label: `未安装 ${skillPresets.length - installedSkillCount}`,
                            },
                          ]}
                        />
                      </div>
                      {visibleSkillPresets.length === 0 ? (
                        <Empty
                          image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={
                            skillCatalogFilter === 'installed'
                              ? '还没有安装技能，可从「未安装」里挑一个'
                              : skillCatalogFilter === 'available'
                                ? '技能目录里的技能都已安装'
                                : '技能目录暂时为空'
                          }
                        />
                      ) : (
                        <div className="cap-grid">
                          {visibleSkillPresets.map((preset) => {
                            const catalogItem = catalogSkillItems.get(preset.id)
                            return (
                            <div
                              key={preset.id}
                              className={`cap-tile${preset.installed ? ' is-installed' : ''}`}
                            >
                              <div className="cap-tile-top">
                                <span className="cap-tile-icon">
                                  {expertIconFor(preset.icon, preset.category)}
                                </span>
                                <span className="cap-tile-title">{preset.title}</span>
                                {preset.installed ? (
                                  <Tag color="green" className="kb-tag">
                                    已安装
                                  </Tag>
                                ) : (
                                  <Button
                                    size="small"
                                    type="text"
                                    className="cap-tile-add"
                                    icon={<PlusOutlined />}
                                    loading={installingPresetId === preset.id}
                                    aria-label={`安装 ${preset.title}`}
                                    onClick={() => void installSkillPreset(preset)}
                                  />
                                )}
                              </div>
                              <div className="cap-tile-desc">{preset.description}</div>
                              <div className="cap-tile-foot">
                                <span className="cap-tile-cat">{preset.category}</span>
                                <span className="cap-tile-foot-right">
                                  <span className="cap-tile-meta">
                                    {!preset.installed
                                      ? preset.tags.slice(0, 2).join(' · ')
                                      : preset.used_by > 0
                                        ? `被 ${preset.used_by} 个专家引用`
                                        : catalogItem?.latest_version
                                          ? `已发布 v${catalogItem.latest_version}`
                                          : `已发布 v${preset.version ?? 1}`}
                                  </span>
                                  {preset.installed && catalogItem ? (
                                    <>
                                      <Tooltip title="编辑内容">
                                        <Button
                                          type="text"
                                          size="small"
                                          icon={<EditOutlined />}
                                          aria-label={`编辑 ${preset.title}`}
                                          onClick={() => editItem(catalogItem)}
                                        />
                                      </Tooltip>
                                      <Tooltip title="发布当前草稿">
                                        <Button
                                          type="text"
                                          size="small"
                                          icon={<CloudUploadOutlined />}
                                          aria-label={`发布 ${preset.title}`}
                                          onClick={() => void publishItem(catalogItem.id)}
                                        />
                                      </Tooltip>
                                    </>
                                  ) : null}
                                  {preset.installed ? (
                                    <Popconfirm
                                      title="卸载技能"
                                      description={
                                        preset.used_by > 0
                                          ? `「${preset.title}」已被 ${preset.used_by} 个专家引用，卸载后引用会失效。`
                                          : `删除「${preset.title}」的本地副本？`
                                      }
                                      okText="卸载"
                                      cancelText="取消"
                                      okButtonProps={{ danger: true }}
                                      onConfirm={() => void uninstallSkillPreset(preset)}
                                    >
                                      <Button
                                        type="text"
                                        size="small"
                                        className="cap-tile-remove"
                                        icon={<DeleteOutlined />}
                                        title={`卸载 ${preset.title}`}
                                        aria-label={`卸载 ${preset.title}`}
                                        loading={uninstallingPresetId === preset.id}
                                      />
                                    </Popconfirm>
                                  ) : null}
                                </span>
                              </div>
                            </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                  {customItems.length > 0 ? (
                    <div className="cap-section">
                      <div className="cap-section-head">
                        <span className="cap-section-title">
                          {kind === 'skill' ? '自建技能' : '自建提示词'}
                        </span>
                        <span className="cap-tile-meta">{customItems.length} 个</span>
                      </div>
                      <div className="cap-grid">
                        {customItems.map((item) => (
                        <div className="cap-tile" key={item.id}>
                          <div className="cap-tile-top">
                            <span className="cap-tile-icon">
                              {item.kind === 'skill' ? (
                                <ThunderboltOutlined />
                              ) : (
                                <FileTextOutlined />
                              )}
                            </span>
                            <span className="cap-tile-title">{item.name}</span>
                            <span className="cap-tile-tags">
                              {item.latest_version ? (
                                <Tag color="green" className="kb-tag">
                                  v{item.latest_version}
                                </Tag>
                              ) : (
                                <Tag className="kb-tag">未发布</Tag>
                              )}
                            </span>
                          </div>
                          <div className="cap-tile-desc">
                            {item.draft_content || '（空内容）'}
                          </div>
                          <div className="cap-tile-foot">
                            <Tag
                              color={item.kind === 'skill' ? 'purple' : 'blue'}
                              className="kb-tag"
                            >
                              {item.kind === 'skill' ? '技能' : '提示词'}
                            </Tag>
                            <div className="cap-tile-actions">
                              <Button
                                type="text"
                                size="small"
                                icon={<EditOutlined />}
                                onClick={() => editItem(item)}
                                aria-label={`编辑 ${item.name}`}
                              />
                              <Button
                                type="text"
                                size="small"
                                className="cap-tile-text-btn"
                                onClick={() => void publishItem(item.id)}
                              >
                                发布
                              </Button>
                              <Popconfirm
                                title="删除资源"
                                description={`确定删除「${item.name}」？`}
                                okText="删除"
                                cancelText="取消"
                                okButtonProps={{ danger: true }}
                                onConfirm={() => void removeItem(item.id)}
                              >
                                <Button
                                  type="text"
                                  danger
                                  size="small"
                                  className="kb-quiet-danger"
                                  icon={<DeleteOutlined />}
                                  aria-label={`删除 ${item.name}`}
                                />
                              </Popconfirm>
                            </div>
                          </div>
                        </div>
                        ))}
                      </div>
                    </div>
                  ) : kind === 'prompt' ? (
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description="还没有提示词：把常用的角色设定或问答模板沉淀下来"
                    >
                      <Button
                        type="primary"
                        icon={<PlusOutlined />}
                        onClick={() => {
                          resetItemForm()
                          setItemModalOpen(true)
                        }}
                      >
                        新增提示词
                      </Button>
                    </Empty>
                  ) : null}
                </div>
              ),
            },
            {
              key: 'mcp',
              label: 'MCP',
              children: <McpPanel />,
            },
            {
              key: 'custom',
              label: '自定义工具',
              children: <CustomToolsPanel />,
            },
          ].find((item) => item.key === tab)?.children}
        </div>
      </div>

      <Modal
        open={agentFormOpen}
        onCancel={resetAgentForm}
        width={760}
        title={editingAgentId ? '编辑专家配置' : '创建自定义专家'}
        footer={null}
        destroyOnClose
      >
        <div className="kb-form">
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
                <Input
                  placeholder="专家名称，例如：数据库慢查询专家"
                  value={agentName}
                  onChange={(event) => setAgentName(event.target.value)}
                />
                <Input.TextArea
                  rows={2}
                  placeholder="一句话说明这位专家擅长什么"
                  value={agentDescription}
                  onChange={(event) => setAgentDescription(event.target.value)}
                />
                <Space wrap>
                  <Select
                    placeholder="分类"
                    style={{ width: 160 }}
                    value={category}
                    onChange={(value) => setCategory(value)}
                    options={CATEGORY_OPTIONS.map((item) => ({
                      value: item,
                      label: item,
                    }))}
                  />
                  <Select
                    mode="tags"
                    placeholder="标签（回车添加）"
                    style={{ minWidth: 280 }}
                    value={tags}
                    onChange={(value) => setTags(value)}
                    tokenSeparators={[',', '，']}
                  />
                </Space>
                <Input.TextArea
                  rows={4}
                  placeholder="基础提示词：角色、工作方式与硬性约束"
                  value={basePrompt}
                  onChange={(event) => setBasePrompt(event.target.value)}
                />
                <Input.TextArea
                  rows={2}
                  placeholder="推荐提问，每行一条（最多 4 条）"
                  value={suggestedPrompts}
                  onChange={(event) => setSuggestedPrompts(event.target.value)}
                />
                <Space wrap>
                  <Select
                    placeholder="引用提示词（已发布）"
                    style={{ width: 260 }}
                    allowClear
                    value={promptItemId}
                    onChange={(value) => setPromptItemId(value)}
                    options={promptOptions}
                  />
                  <Select
                    mode="multiple"
                    placeholder="引用 Skill（已发布）"
                    style={{ minWidth: 260 }}
                    value={skillIds}
                    onChange={(value) => setSkillIds(value)}
                    options={skillOptions}
                  />
                </Space>
                <Space wrap>
                  <Select
                    mode="multiple"
                    showSearch
                    optionFilterProp="label"
                    loading={toolsLoading}
                    placeholder="允许的工具"
                    style={{ minWidth: 320 }}
                    value={toolNames}
                    onChange={(value) => setToolNames(value)}
                    options={toolOptions}
                  />
                  <Input
                    placeholder="模型（留空用全局配置）"
                    style={{ width: 190 }}
                    value={model}
                    onChange={(event) => setModel(event.target.value)}
                  />
                  <span>
                    <Text type="secondary">最大轮次 </Text>
                    <InputNumber
                      min={1}
                      max={20}
                      value={maxIterations}
                      onChange={(value) => setMaxIterations(value ?? 8)}
                    />
                  </span>
                </Space>
                <Space>
                  <Button type="primary" loading={saving} onClick={() => void submitAgent()}>
                    {editingAgentId ? '保存配置' : '创建专家'}
                  </Button>
                  {editingAgentId && <Button onClick={resetAgentForm}>取消编辑</Button>}
                </Space>
          </Space>
        </div>
      </Modal>

      <Modal
        open={itemModalOpen}
        onCancel={resetItemForm}
        width={680}
        title={
          editingItemId
            ? `编辑${kind === 'skill' ? '技能' : '提示词'}`
            : `新增${kind === 'skill' ? '技能' : '提示词'}`
        }
        okText={editingItemId ? '保存草稿' : '创建草稿'}
        cancelText="取消"
        confirmLoading={saving}
        okButtonProps={{
          disabled: !itemName.trim() || !itemContent.trim(),
        }}
        onOk={() => void submitItem()}
      >
        <div className="kb-form">
          <div className="kb-form-grid">
            <div className="kb-field">
              <span className="kb-field-label">类型</span>
              <Segmented
                block
                value={kind}
                disabled={Boolean(editingItemId)}
                onChange={(value) => setKind(value as 'skill' | 'prompt')}
                options={[
                  { value: 'skill', label: '技能' },
                  { value: 'prompt', label: '提示词' },
                ]}
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">名称</span>
              <Input
                autoFocus
                placeholder={
                  kind === 'skill' ? '例如：磁盘清理标准流程' : '例如：SRE 排障语气'
                }
                value={itemName}
                onChange={(event) => setItemName(event.target.value)}
              />
            </div>
          </div>
          <div className="kb-field">
            <span className="kb-field-label">
              内容（{kind === 'skill' ? '操作步骤 / 判定标准' : '角色设定 / 问答模板'}，
              Markdown 或纯文本）
            </span>
            <Input.TextArea
              rows={12}
              placeholder={
                kind === 'skill'
                  ? '1. 先用 du -sh 定位大目录\n2. 检查日志轮转策略\n3. 清理超过 7 天的归档'
                  : '你是一个严谨的 SRE，先给结论，再给证据…'
              }
              value={itemContent}
              onChange={(event) => setItemContent(event.target.value)}
            />
          </div>
          <Text type="secondary" className="kb-hint">
            保存后是草稿；在列表里点「发布」生成版本，专家配置时才能选到这一版。
          </Text>
        </div>
      </Modal>

      <Modal
        open={Boolean(detailAgent)}
        onCancel={() => setDetailAgent(null)}
        width={720}
        title={
          detailAgent && detailMeta ? (
            <div className="expert-detail-title">
              <span className="expert-icon">{expertIcon(detailMeta, detailAgent?.id)}</span>
              <div>
                <div>{detailAgent.name}</div>
                <span className="expert-detail-sub">
                  {detailMeta.category || '未分类'}
                  {detailMeta.builtin ? ' · 内置专家' : ' · 自定义专家'}
                </span>
              </div>
            </div>
          ) : (
            '专家详情'
          )
        }
        footer={
          detailAgent ? (
            <Space>
              <Button onClick={() => editAgent(detailAgent)}>编辑配置</Button>
              <Button type="primary" onClick={() => useExpert(detailAgent)}>
                使用该专家
              </Button>
            </Space>
          ) : null
        }
      >
        {detailAgent && detailMeta && (
          <div className="expert-detail">
            <p className="expert-detail-desc">
              {detailAgent.description || '暂无说明'}
            </p>
            <div className="expert-card-tags">
              {detailMeta.tags.map((tag) => (
                <Tag key={tag}>{tag}</Tag>
              ))}
            </div>
            {detailMeta.suggestedPrompts.length > 0 && (
              <>
                <Divider orientation="left" plain>
                  推荐提问
                </Divider>
                <div className="expert-prompt-list">
                  {detailMeta.suggestedPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="expert-prompt-item"
                      onClick={() => useExpert(detailAgent, prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </>
            )}
            <Divider orientation="left" plain>
              工作方式
            </Divider>
            <pre className="expert-prompt-preview">
              {detailPrompt || '该专家暂未配置基础提示词。'}
            </pre>
            <Divider orientation="left" plain>
              可用工具（{detailTools.length}）
            </Divider>
            <div className="expert-card-tags">
              {detailTools.length > 0 ? (
                detailTools.map((tool) => <Tag key={tool}>{tool}</Tag>)
              ) : (
                <Text type="secondary">未限定工具，使用全局工具目录</Text>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
