import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ComponentType } from 'react'
import {
  Button,
  Divider,
  Drawer,
  Empty,
  Input,
  InputNumber,
  List,
  Modal,
  Popconfirm,
  Select,
  Space,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  AlertOutlined,
  BugOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  FileSearchOutlined,
  ReadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  ToolOutlined,
  WifiOutlined,
} from '@ant-design/icons'

import type { SelectProps } from 'antd'

import { api, type AgentInfo, type LibraryItemInfo, type ToolCatalogItem } from '../api'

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

const CATEGORY_ICON_KEYS: Record<string, string> = {
  巡检: 'monitor',
  故障诊断: 'bug',
  日志分析: 'log',
  容器运维: 'container',
  网络: 'network',
  安全: 'shield',
  知识问答: 'book',
  变更操作: 'wrench',
}

const EXPERT_ICONS: Record<string, ComponentType> = {
  monitor: DashboardOutlined,
  disk: DatabaseOutlined,
  bug: BugOutlined,
  log: FileSearchOutlined,
  container: DeploymentUnitOutlined,
  network: WifiOutlined,
  shield: SafetyCertificateOutlined,
  wrench: ToolOutlined,
  book: ReadOutlined,
  alert: AlertOutlined,
  robot: RobotOutlined,
}

interface ExpertMeta {
  category: string
  tags: string[]
  icon: string
  suggestedPrompts: string[]
  builtin: boolean
  catalogKey: string
  knowledgeScope: string
}

function readMeta(agent: AgentInfo): ExpertMeta {
  const config = (agent.draft_config || {}) as Record<string, unknown>
  return {
    category: typeof config.category === 'string' ? config.category : '',
    tags: Array.isArray(config.tags) ? config.tags.map(String) : [],
    icon: typeof config.icon === 'string' ? config.icon : '',
    suggestedPrompts: Array.isArray(config.suggested_prompts)
      ? config.suggested_prompts.map(String)
      : [],
    builtin: Boolean(config.builtin),
    catalogKey: typeof config.catalog_key === 'string' ? config.catalog_key : '',
    knowledgeScope:
      typeof config.knowledge_scope === 'string' ? config.knowledge_scope : 'public',
  }
}

function expertIcon(meta: ExpertMeta) {
  const key = meta.icon || CATEGORY_ICON_KEYS[meta.category] || 'robot'
  const Icon = EXPERT_ICONS[key] ?? RobotOutlined
  return <Icon />
}

function toolOption(tool: ToolCatalogItem) {
  const source = TOOL_SOURCE_LABELS[tool.source] ?? '其他'
  return {
    value: tool.name,
    label: `[${source}] ${tool.name}${tool.requires_approval ? '（需审批）' : ''}`,
  }
}

type TabKey = 'experts' | 'agents' | 'resources'

interface Props {
  open: boolean
  onClose: () => void
  onChanged: () => void
  onUseAgent: (agentId: string, agentName: string, prompt?: string) => void
}

export function WorkshopDrawer({ open, onClose, onChanged, onUseAgent }: Props) {
  const [items, setItems] = useState<LibraryItemInfo[]>([])
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [toolCatalog, setToolCatalog] = useState<ToolCatalogItem[]>([])
  const [toolsLoading, setToolsLoading] = useState(false)

  const [tab, setTab] = useState<TabKey>('experts')
  const [categoryFilter, setCategoryFilter] = useState('全部')
  const [keyword, setKeyword] = useState('')
  const [detailAgent, setDetailAgent] = useState<AgentInfo | null>(null)

  const [kind, setKind] = useState<'prompt' | 'skill'>('prompt')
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
    const [library, agentList] = await Promise.all([api.listLibrary(), api.listAgents()])
    setItems(library)
    setAgents(agentList)
  }, [])

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  useEffect(() => {
    if (!open) return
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
  }, [open])

  const resetItemForm = () => {
    setEditingItemId(null)
    setItemName('')
    setItemContent('')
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

  const editItem = (item: LibraryItemInfo) => {
    setEditingItemId(item.id)
    setKind(item.kind === 'skill' ? 'skill' : 'prompt')
    setItemName(item.name)
    setItemContent(item.draft_content)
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
    setTab('agents')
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

  const publishedExperts = useMemo(
    () => agents.filter((agent) => agent.published_version_id),
    [agents],
  )

  const categories = useMemo(() => {
    const known = new Set(publishedExperts.map((agent) => readMeta(agent).category))
    const ordered = CATEGORY_OPTIONS.filter((item) => known.has(item))
    const extra = [...known].filter(
      (item) => item && !CATEGORY_OPTIONS.includes(item),
    )
    return [...ordered, ...extra]
  }, [publishedExperts])

  const filteredExperts = useMemo(() => {
    const query = keyword.trim().toLowerCase()
    return publishedExperts.filter((agent) => {
      const meta = readMeta(agent)
      if (categoryFilter !== '全部' && meta.category !== categoryFilter) return false
      if (!query) return true
      return [agent.name, agent.description ?? '', meta.category, ...meta.tags]
        .join(' ')
        .toLowerCase()
        .includes(query)
    })
  }, [publishedExperts, categoryFilter, keyword])

  const detailMeta = detailAgent ? readMeta(detailAgent) : null
  const detailConfig = (detailAgent?.draft_config || {}) as Record<string, unknown>
  const detailPrompt = String(detailConfig.base_prompt ?? '')
  const detailTools = Array.isArray(detailConfig.tools)
    ? detailConfig.tools.map(String)
    : []

  return (
    <Drawer
      width={860}
      open={open}
      onClose={onClose}
      title={
        <div className="drawer-title-block">
          <span className="drawer-title-main">专家库</span>
          <span className="drawer-title-sub">
            选择一位专家直接开始，或组合提示词与工具打造自己的专家
          </span>
        </div>
      }
    >
      <Tabs
        activeKey={tab}
        onChange={(key) => setTab(key as TabKey)}
        items={[
          {
            key: 'experts',
            label: `专家库（${publishedExperts.length}）`,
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
                    onClick={() => {
                      resetAgentForm()
                      setTab('agents')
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
                            <span className="expert-icon">{expertIcon(meta)}</span>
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
                            <Text type="secondary">已发布</Text>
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
            key: 'agents',
            label: '我的专家',
            children: (
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                <Title level={5} style={{ margin: 0 }}>
                  {editingAgentId ? '编辑专家配置' : '创建自定义专家'}
                </Title>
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

                <Divider />
                <Title level={5}>全部专家（{agents.length}）</Title>
                <List
                  size="small"
                  dataSource={agents}
                  locale={{ emptyText: '暂无专家' }}
                  renderItem={(agent) => {
                    const meta = readMeta(agent)
                    return (
                      <List.Item
                        actions={[
                          agent.published_version_id ? (
                            <Button
                              key="use"
                              size="small"
                              type="link"
                              onClick={() => useExpert(agent)}
                            >
                              使用
                            </Button>
                          ) : null,
                          <Button
                            key="edit"
                            size="small"
                            type="link"
                            onClick={() => editAgent(agent)}
                          >
                            编辑
                          </Button>,
                          <Button
                            key="publish"
                            size="small"
                            type="link"
                            onClick={() => void publishAgent(agent.id)}
                          >
                            发布
                          </Button>,
                          <Popconfirm
                            key="delete"
                            title="删除专家"
                            description={`确定删除「${agent.name}」？已发布版本将一并删除。`}
                            okText="删除"
                            cancelText="取消"
                            okButtonProps={{ danger: true }}
                            onConfirm={() => void removeAgent(agent.id)}
                          >
                            <Button size="small" type="link" danger>
                              删除
                            </Button>
                          </Popconfirm>,
                        ].filter(Boolean)}
                      >
                        <List.Item.Meta
                          title={
                            <Space wrap size={4}>
                              <Text strong>{agent.name}</Text>
                              <Tag color={meta.builtin ? 'gold' : 'blue'}>
                                {meta.builtin ? '内置' : '自定义'}
                              </Tag>
                              {meta.category && <Tag>{meta.category}</Tag>}
                              {agent.published_version_id ? (
                                <Tag color="green">已发布</Tag>
                              ) : (
                                <Tag>未发布</Tag>
                              )}
                            </Space>
                          }
                          description={agent.description || '暂无说明'}
                        />
                      </List.Item>
                    )
                  }}
                />
              </Space>
            ),
          },
          {
            key: 'resources',
            label: '提示词 / Skill',
            children: (
              <Space direction="vertical" style={{ width: '100%' }}>
                <Title level={5} style={{ margin: 0 }}>
                  {editingItemId ? '编辑草稿' : '新建提示词 / Skill'}
                </Title>
                <Space.Compact style={{ width: '100%' }}>
                  <Select
                    value={kind}
                    disabled={Boolean(editingItemId)}
                    onChange={(value) => setKind(value === 'skill' ? 'skill' : 'prompt')}
                    style={{ width: 160 }}
                    options={[
                      { value: 'prompt', label: '提示词' },
                      { value: 'skill', label: 'Skill' },
                    ]}
                  />
                  <Input
                    placeholder="名称"
                    value={itemName}
                    onChange={(event) => setItemName(event.target.value)}
                  />
                </Space.Compact>
                <Input.TextArea
                  rows={5}
                  placeholder="内容（Markdown / 纯文本）"
                  value={itemContent}
                  onChange={(event) => setItemContent(event.target.value)}
                />
                <Space>
                  <Button type="primary" loading={saving} onClick={() => void submitItem()}>
                    {editingItemId ? '保存草稿' : '创建'}
                  </Button>
                  {editingItemId && <Button onClick={resetItemForm}>取消编辑</Button>}
                </Space>

                <Divider />
                <Title level={5}>资源列表（{items.length}）</Title>
                <List
                  size="small"
                  dataSource={items}
                  locale={{ emptyText: '暂无资源' }}
                  renderItem={(item) => (
                    <List.Item
                      actions={[
                        <Button key="edit" size="small" type="link" onClick={() => editItem(item)}>
                          编辑
                        </Button>,
                        <Button
                          key="publish"
                          size="small"
                          type="link"
                          onClick={() => void publishItem(item.id)}
                        >
                          发布
                        </Button>,
                        <Popconfirm
                          key="delete"
                          title="删除资源"
                          description={`确定删除「${item.name}」？`}
                          okText="删除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void removeItem(item.id)}
                        >
                          <Button size="small" type="link" danger>
                            删除
                          </Button>
                        </Popconfirm>,
                      ]}
                    >
                      <Space>
                        <Tag color={item.kind === 'prompt' ? 'blue' : 'purple'}>
                          {item.kind === 'prompt' ? '提示词' : 'Skill'}
                        </Tag>
                        <Text strong>{item.name}</Text>
                        <Text type="secondary">
                          {item.latest_version ? `最新 v${item.latest_version}` : '未发布'}
                        </Text>
                      </Space>
                    </List.Item>
                  )}
                />
              </Space>
            ),
          },
        ]}
      />

      <Modal
        open={Boolean(detailAgent)}
        onCancel={() => setDetailAgent(null)}
        width={720}
        title={
          detailAgent && detailMeta ? (
            <div className="expert-detail-title">
              <span className="expert-icon">{expertIcon(detailMeta)}</span>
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
    </Drawer>
  )
}
