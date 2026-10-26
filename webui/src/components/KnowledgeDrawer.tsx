import { useCallback, useEffect, useState } from 'react'
import {
  Button,
  Divider,
  Drawer,
  Input,
  List,
  Popconfirm,
  Select,
  Space,
  Switch,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd'

import {
  api,
  type DocumentInfo,
  type KnowledgeHit,
  type MemoryInfo,
  type MemoryStatusInfo,
  type ProjectContextResult,
  type WorkspaceInfo,
} from '../api'

const { Text, Title } = Typography

interface Props {
  open: boolean
  onClose: () => void
  workspaces: WorkspaceInfo[]
  defaultWorkspaceId?: string | null
  defaultTab?: 'documents' | 'search' | 'memory'
  activeSessionId?: string | null
  activeSessionWorkspaceId?: string | null
  activeSessionShareMemory?: boolean
  onToggleShareMemory?: (value: boolean) => void
}

export function KnowledgeDrawer({
  open,
  onClose,
  workspaces,
  defaultWorkspaceId,
  defaultTab = 'documents',
  activeSessionId,
  activeSessionWorkspaceId,
  activeSessionShareMemory,
  onToggleShareMemory,
}: Props) {
  const [documents, setDocuments] = useState<DocumentInfo[]>([])
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [visibility, setVisibility] = useState<'public' | 'restricted'>('public')
  const [scope, setScope] = useState(defaultWorkspaceId ?? '')
  const [listFilter, setListFilter] = useState(defaultWorkspaceId || 'all')
  const [saving, setSaving] = useState(false)
  const [query, setQuery] = useState('')
  const [searchScope, setSearchScope] = useState(defaultWorkspaceId ?? '')
  const [hits, setHits] = useState<KnowledgeHit[]>([])
  const [searching, setSearching] = useState(false)
  const [activeTab, setActiveTab] = useState<string>(defaultTab)
  const [workspaceList, setWorkspaceList] = useState<WorkspaceInfo[]>(workspaces)
  const [memoryScope, setMemoryScope] = useState(defaultWorkspaceId ?? '')
  const [memoryFilter, setMemoryFilter] = useState('active')
  const [memoryItems, setMemoryItems] = useState<MemoryInfo[]>([])
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatusInfo | null>(null)
  const [memoryLoading, setMemoryLoading] = useState(false)
  const [memorySaving, setMemorySaving] = useState(false)
  const [memoryContent, setMemoryContent] = useState('')
  const [memoryEntity, setMemoryEntity] = useState('项目')
  const [memoryPredicate, setMemoryPredicate] = useState('备注')
  const [memoryKind, setMemoryKind] = useState<'fact' | 'preference' | 'decision'>(
    'fact',
  )
  const [memoryEnvironment, setMemoryEnvironment] = useState('')
  const [projectQuery, setProjectQuery] = useState('')
  const [projectResult, setProjectResult] = useState<ProjectContextResult | null>(
    null,
  )
  const [projectSearching, setProjectSearching] = useState(false)

  const refresh = useCallback(async () => {
    setDocuments(await api.listDocuments())
  }, [])

  const refreshMemory = useCallback(async () => {
    if (!memoryScope) {
      setMemoryItems([])
      setMemoryStatus(null)
      return
    }
    setMemoryLoading(true)
    try {
      const [list, status] = await Promise.all([
        api.listMemories(
          memoryScope,
          memoryFilter === 'all' ? undefined : memoryFilter,
        ),
        api.memoryStatus(memoryScope),
      ])
      setMemoryItems(list.items)
      setMemoryStatus(status)
    } catch (error) {
      console.error(error)
      message.error('项目记忆加载失败')
      setMemoryItems([])
    } finally {
      setMemoryLoading(false)
    }
  }, [memoryFilter, memoryScope])

  useEffect(() => {
    if (!open) return
    void refresh()
    setWorkspaceList(workspaces)
    api
      .listWorkspaces()
      .then((list) => setWorkspaceList(list))
      .catch((error) => console.error(error))
  }, [open, refresh, workspaces])

  useEffect(() => {
    if (open && activeTab === 'memory') void refreshMemory()
  }, [activeTab, open, refreshMemory])

  useEffect(() => {
    setMemoryScope((current) => current || defaultWorkspaceId || '')
  }, [defaultWorkspaceId])

  useEffect(() => {
    if (memoryScope) return
    const enabled = workspaceList.filter(
      (workspace) => workspace.enabled && !workspace.archived_at,
    )
    if (enabled.length === 1) setMemoryScope(enabled[0].id)
  }, [memoryScope, workspaceList])

  const scopeLabel = (workspaceId: string) => {
    const workspace = workspaceList.find((item) => item.id === workspaceId)
    return workspace?.name || workspaceId
  }

  const workspaceOptions = workspaceList
    .filter((workspace) => workspace.enabled && !workspace.archived_at)
    .map((workspace) => ({
      value: workspace.id,
      label: `工作区 · ${scopeLabel(workspace.id)}`,
    }))
  if (scope && !workspaceOptions.some((option) => option.value === scope)) {
    workspaceOptions.push({ value: scope, label: `工作区 · ${scope}` })
  }
  if (
    searchScope &&
    !workspaceOptions.some((option) => option.value === searchScope)
  ) {
    workspaceOptions.push({
      value: searchScope,
      label: `工作区 · ${searchScope}`,
    })
  }

  const uploadScopeOptions = [
    { value: '', label: '全局文档（所有工作区共享）' },
    ...workspaceOptions,
  ]
  const searchScopeOptions = [...uploadScopeOptions]
  const filterOptions = [
    { value: 'all', label: '全部范围' },
    { value: '__global__', label: '全局文档' },
    ...workspaceOptions.map((option) => ({
      value: option.value,
      label: option.label,
    })),
  ]

  const visibleDocuments = documents.filter((document) => {
    if (listFilter === 'all') return true
    if (listFilter === '__global__') return !document.workspace_id
    return document.workspace_id === listFilter
  })

  const submit = useCallback(async () => {
    if (!title.trim() || !content.trim()) return
    setSaving(true)
    try {
      await api.createDocument({
        title: title.trim(),
        content,
        visibility,
        workspace_id: scope || null,
      })
      setTitle('')
      setContent('')
      await refresh()
      message.success(
        scope
          ? `文档已入库，仅工作区 ${scopeLabel(scope)} 可检索`
          : '全局文档已入库并完成索引',
      )
    } catch (error) {
      console.error(error)
      message.error('入库失败，请检查语义检索配置或后端日志')
    } finally {
      setSaving(false)
    }
  }, [content, refresh, scope, title, visibility])

  const remove = useCallback(
    async (documentId: string) => {
      try {
        await api.deleteDocument(documentId)
        await refresh()
        message.success('文档已删除')
      } catch (error) {
        console.error(error)
        message.error('删除失败')
      }
    },
    [refresh],
  )

  const search = useCallback(async () => {
    if (!query.trim()) return
    setSearching(true)
    try {
      setHits(await api.searchKnowledge(query.trim(), 5, searchScope || null))
    } catch (error) {
      console.error(error)
      message.error('检索失败')
    } finally {
      setSearching(false)
    }
  }, [query, searchScope])

  const addMemory = useCallback(async () => {
    if (!memoryScope || !memoryContent.trim()) return
    setMemorySaving(true)
    try {
      await api.createMemory(memoryScope, {
        content: memoryContent.trim(),
        entity: memoryEntity.trim() || '项目',
        predicate: memoryPredicate.trim() || '备注',
        kind: memoryKind,
        environment_alias: memoryEnvironment.trim() || null,
      })
      setMemoryContent('')
      await refreshMemory()
      message.success('已写入项目记忆')
    } catch (error) {
      console.error(error)
      message.error('写入项目记忆失败')
    } finally {
      setMemorySaving(false)
    }
  }, [
    memoryContent,
    memoryEntity,
    memoryEnvironment,
    memoryKind,
    memoryPredicate,
    memoryScope,
    refreshMemory,
  ])

  const confirmMemory = useCallback(
    async (item: MemoryInfo) => {
      if (!memoryScope) return
      try {
        await api.confirmMemory(
          memoryScope,
          item.id,
          item.revisions[0]?.id ?? item.revision_id,
        )
        await refreshMemory()
        message.success('已确认该版本为当前事实')
      } catch (error) {
        console.error(error)
        message.error('确认失败')
      }
    },
    [memoryScope, refreshMemory],
  )

  const forgetMemory = useCallback(
    async (item: MemoryInfo) => {
      if (!memoryScope) return
      try {
        await api.forgetMemory(memoryScope, item.id)
        await refreshMemory()
        message.success('已遗忘该记忆，后续不再作为回答依据')
      } catch (error) {
        console.error(error)
        message.error('遗忘失败')
      }
    },
    [memoryScope, refreshMemory],
  )

  const searchProject = useCallback(async () => {
    if (!memoryScope || !projectQuery.trim()) return
    setProjectSearching(true)
    try {
      setProjectResult(
        await api.searchProjectContext(memoryScope, {
          query: projectQuery.trim(),
          limit: 6,
          environment_alias: memoryEnvironment.trim() || null,
        }),
      )
    } catch (error) {
      console.error(error)
      message.error('项目资料检索失败')
    } finally {
      setProjectSearching(false)
    }
  }, [memoryEnvironment, memoryScope, projectQuery])

  const memoryTab = (
    <div>
      <Title level={5}>项目记忆</Title>
      <Space direction="vertical" style={{ width: '100%' }} size={10}>
        <Space wrap>
          <Select
            value={memoryScope}
            onChange={(value) => setMemoryScope(value)}
            style={{ width: 280 }}
            placeholder="选择工作区"
            options={workspaceOptions}
          />
          <Select
            value={memoryFilter}
            onChange={setMemoryFilter}
            style={{ width: 150 }}
            options={[
              { value: 'active', label: '当前有效' },
              { value: 'conflict', label: '待确认冲突' },
              { value: 'forgotten', label: '已遗忘' },
              { value: 'all', label: '全部' },
            ]}
          />
          <Tag color="blue">有效 {memoryStatus?.active ?? 0}</Tag>
          <Tag color="orange">冲突 {memoryStatus?.conflict ?? 0}</Tag>
          <Tag>待整理 {memoryStatus?.jobs_pending ?? 0}</Tag>
        </Space>
        {memoryScope && activeSessionId && activeSessionWorkspaceId === memoryScope && (
          <Space>
            <Switch
              checked={activeSessionShareMemory !== false}
              onChange={(value) => onToggleShareMemory?.(value)}
            />
            <Text type="secondary">
              当前会话参与项目共享；关闭后其他会话不能检索或整理本会话内容
            </Text>
          </Space>
        )}
        {!memoryScope ? (
          <Text type="secondary">先选择一个工作区，项目记忆按工作区隔离。</Text>
        ) : (
          <>
            <Space wrap style={{ width: '100%' }}>
              <Input
                placeholder="要记住的事实，例如：生产数据库版本是 PG16"
                value={memoryContent}
                onChange={(event) => setMemoryContent(event.target.value)}
                style={{ width: 420 }}
              />
              <Input
                placeholder="对象"
                value={memoryEntity}
                onChange={(event) => setMemoryEntity(event.target.value)}
                style={{ width: 125 }}
              />
              <Input
                placeholder="属性"
                value={memoryPredicate}
                onChange={(event) => setMemoryPredicate(event.target.value)}
                style={{ width: 125 }}
              />
              <Select
                value={memoryKind}
                onChange={setMemoryKind}
                style={{ width: 105 }}
                options={[
                  { value: 'fact', label: '事实' },
                  { value: 'preference', label: '偏好' },
                  { value: 'decision', label: '决策' },
                ]}
              />
              <Input
                placeholder="环境别名（可选）"
                value={memoryEnvironment}
                onChange={(event) => setMemoryEnvironment(event.target.value)}
                style={{ width: 160 }}
              />
              <Button
                type="primary"
                loading={memorySaving}
                disabled={!memoryContent.trim()}
                onClick={() => void addMemory()}
              >
                写入记忆
              </Button>
            </Space>
            <List
              size="small"
              loading={memoryLoading}
              dataSource={memoryItems}
              locale={{ emptyText: '暂无项目记忆' }}
              renderItem={(item) => (
                <List.Item
                  actions={[
                    item.status === 'conflict' ? (
                      <Button
                        key="confirm"
                        size="small"
                        type="link"
                        onClick={() => void confirmMemory(item)}
                      >
                        确认当前
                      </Button>
                    ) : null,
                    <Popconfirm
                      key="forget"
                      title="遗忘这条记忆"
                      description="后续模型不再使用它，原始聊天仍保留；确认？"
                      okText="遗忘"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void forgetMemory(item)}
                    >
                      <Button size="small" danger type="link">
                        遗忘
                      </Button>
                    </Popconfirm>,
                  ]}
                >
                  <div style={{ width: '100%' }}>
                    <Space wrap>
                      <Tag
                        color={
                          item.status === 'active'
                            ? 'green'
                            : item.status === 'conflict'
                              ? 'orange'
                              : 'default'
                        }
                      >
                        {item.status === 'active'
                          ? '有效'
                          : item.status === 'conflict'
                            ? '待确认'
                            : '已遗忘'}
                      </Tag>
                      {item.environment_alias && (
                        <Tag color="blue">{item.environment_alias}</Tag>
                      )}
                      <Text type="secondary">
                        {item.entity} · {item.predicate} · v{item.revision_no}
                      </Text>
                    </Space>
                    <div className="bubble-content" style={{ marginTop: 6 }}>
                      {item.content}
                    </div>
                    {item.revisions.length > 1 && (
                      <details style={{ marginTop: 6 }}>
                        <summary>
                          历史版本（{item.revisions.length}）
                        </summary>
                        {item.revisions.map((revision) => (
                          <div
                            key={revision.id}
                            style={{ marginTop: 4, color: '#6b7280' }}
                          >
                            v{revision.revision_no} · {revision.origin} ·{' '}
                            {revision.content}
                          </div>
                        ))}
                      </details>
                    )}
                  </div>
                </List.Item>
              )}
            />
            <Divider />
            <Title level={5}>统一检索测试</Title>
            <Space.Compact style={{ width: '100%' }}>
              <Input
                placeholder="检索项目记忆、知识库和同项目历史会话"
                value={projectQuery}
                onChange={(event) => setProjectQuery(event.target.value)}
                onPressEnter={() => void searchProject()}
              />
              <Button loading={projectSearching} onClick={() => void searchProject()}>
                检索
              </Button>
            </Space.Compact>
            {projectResult && (
              <div style={{ marginTop: 8 }}>
                <Space wrap>
                  <Tag>{projectResult.items.length} 条证据</Tag>
                  {projectResult.degraded && (
                    <Tag color="orange">
                      降级：{projectResult.degraded_reason || 'unknown'}
                    </Tag>
                  )}
                </Space>
                <pre
                  style={{
                    whiteSpace: 'pre-wrap',
                    marginTop: 6,
                    color: '#374151',
                    fontSize: 12,
                  }}
                >
                  {projectResult.text || '未找到匹配内容'}
                </pre>
              </div>
            )}
          </>
        )}
      </Space>
    </div>
  )

  return (
    <Drawer title="知识库与项目记忆" width={880} open={open} onClose={onClose}>
      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          {
            key: 'documents',
            label: '知识文档',
            children: (
              <>
      <Title level={5}>新增文档</Title>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Input
          placeholder="文档标题"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <Space wrap>
          <Select
            value={scope}
            onChange={(value) => setScope(value)}
            style={{ width: 290 }}
            options={uploadScopeOptions}
          />
          <Select
            value={visibility}
            onChange={(value) =>
              setVisibility(value === 'restricted' ? 'restricted' : 'public')
            }
            style={{ width: 230 }}
            options={[
              { value: 'public', label: '公开（Agent 可检索）' },
              { value: 'restricted', label: '受限（仅面板可检索）' },
            ]}
          />
        </Space>
        <Input.TextArea
          rows={5}
          placeholder="粘贴 Markdown 或纯文本内容…"
          value={content}
          onChange={(event) => setContent(event.target.value)}
        />
        <Space direction="vertical" size={2}>
          <Text type="secondary">
            工作区文档只在该工作区会话中检索；全局文档对所有工作区可见。
          </Text>
          <Button
            type="primary"
            loading={saving}
            disabled={!title.trim() || !content.trim()}
            onClick={() => void submit()}
          >
            入库并建立索引
          </Button>
        </Space>
      </Space>

      <Divider />
      <div className="knowledge-list-head">
        <Title level={5} style={{ margin: 0 }}>
          已导入文档（{visibleDocuments.length}/{documents.length}）
        </Title>
        <Select
          size="small"
          value={listFilter}
          onChange={(value) => setListFilter(value)}
          style={{ width: 190 }}
          options={filterOptions}
        />
      </div>
      <List
        size="small"
        dataSource={visibleDocuments}
        locale={{ emptyText: '暂无文档' }}
        renderItem={(item) => (
          <List.Item
            actions={[
              <Popconfirm
                key="delete"
                title="删除文档"
                description={`确定删除「${item.title}」？索引片段会一并删除。`}
                okText="删除"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                onConfirm={() => void remove(item.id)}
              >
                <Button size="small" danger type="link">
                  删除
                </Button>
              </Popconfirm>,
            ]}
          >
            <Space wrap>
              <Text strong>{item.title}</Text>
              <Tag color={item.workspace_id ? 'cyan' : 'default'}>
                {item.workspace_id
                  ? `工作区 · ${scopeLabel(item.workspace_id)}`
                  : '全局'}
              </Tag>
              <Tag>{item.visibility === 'public' ? '公开' : '受限'}</Tag>
              <Text type="secondary">{item.chunk_count} 个片段</Text>
            </Space>
          </List.Item>
        )}
      />

      <Divider />
      <Title level={5}>检索测试</Title>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Space wrap>
          <Select
            value={searchScope}
            onChange={(value) => setSearchScope(value)}
            style={{ width: 290 }}
            options={searchScopeOptions}
          />
          <Text type="secondary">
            {searchScope ? '范围：该工作区文档 + 全局文档' : '范围：仅全局文档'}
          </Text>
        </Space>
        <Space.Compact style={{ width: '100%' }}>
          <Input
            placeholder="输入问题，例如：磁盘满了怎么排查？"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onPressEnter={() => void search()}
          />
          <Button loading={searching} onClick={() => void search()}>
            检索
          </Button>
        </Space.Compact>
      </Space>
      <List
        size="small"
        style={{ marginTop: 8 }}
        dataSource={hits}
        locale={{ emptyText: '暂无结果' }}
        renderItem={(hit) => (
          <List.Item>
            <div style={{ width: '100%' }}>
              <Space wrap>
                <Text strong>{hit.title}</Text>
                <Tag color="blue">相关度 {hit.score.toFixed(3)}</Tag>
                <Tag color={hit.workspace_id ? 'cyan' : 'default'}>
                  {hit.workspace_id
                    ? `工作区 · ${scopeLabel(hit.workspace_id)}`
                    : '全局'}
                </Tag>
              </Space>
              <div className="bubble-content" style={{ marginTop: 6 }}>
                {hit.content}
              </div>
            </div>
          </List.Item>
        )}
      />
              </>
            ),
          },
          {
            key: 'memory',
            label: '项目记忆',
            children: memoryTab,
          },
        ]}
      />
    </Drawer>
  )
}
