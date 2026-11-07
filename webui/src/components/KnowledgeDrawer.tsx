import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button,
  Drawer,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  DeleteOutlined,
  HistoryOutlined,
  PlusOutlined,
  SearchOutlined,
} from '@ant-design/icons'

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
  /** 外部带进来的检索词（如命令面板搜到的内容），打开后自动执行一次语义检索 */
  initialQuery?: string
  activeSessionId?: string | null
  activeSessionWorkspaceId?: string | null
  activeSessionShareMemory?: boolean
  onToggleShareMemory?: (value: boolean) => void
}

const MEMORY_KIND_LABELS: Record<string, string> = {
  fact: '事实',
  preference: '偏好',
  decision: '决策',
}

const MEMORY_STATUS_META: Record<
  string,
  { text: string; tone: 'active' | 'conflict' | 'forgotten' }
> = {
  active: { text: '有效', tone: 'active' },
  conflict: { text: '待确认', tone: 'conflict' },
  forgotten: { text: '已遗忘', tone: 'forgotten' },
}

function formatShortTime(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function KnowledgeDrawer({
  open,
  onClose,
  workspaces,
  defaultWorkspaceId,
  defaultTab = 'documents',
  initialQuery,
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
  const [docModalOpen, setDocModalOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [searchScope, setSearchScope] = useState(defaultWorkspaceId ?? '')
  const [hits, setHits] = useState<KnowledgeHit[]>([])
  const [searched, setSearched] = useState(false)
  const [searching, setSearching] = useState(false)
  const [activeTab, setActiveTab] = useState<string>(
    defaultTab === 'search' ? 'documents' : defaultTab,
  )
  const [workspaceList, setWorkspaceList] = useState<WorkspaceInfo[]>(workspaces)
  const [memoryScope, setMemoryScope] = useState(defaultWorkspaceId ?? '')
  const [memoryFilter, setMemoryFilter] = useState('active')
  const [memoryItems, setMemoryItems] = useState<MemoryInfo[]>([])
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatusInfo | null>(null)
  const [memoryLoading, setMemoryLoading] = useState(false)
  const [memorySaving, setMemorySaving] = useState(false)
  const [memoryModalOpen, setMemoryModalOpen] = useState(false)
  const [expandedMemoryId, setExpandedMemoryId] = useState<string | null>(null)
  const [memoryContent, setMemoryContent] = useState('')
  const [memoryEntity, setMemoryEntity] = useState('项目')
  const [memoryPredicate, setMemoryPredicate] = useState('备注')
  const [memoryKind, setMemoryKind] = useState<'fact' | 'preference' | 'decision'>(
    'fact',
  )
  const [memoryEnvironment, setMemoryEnvironment] = useState('')
  const [projectQuery, setProjectQuery] = useState('')
  const [projectModalOpen, setProjectModalOpen] = useState(false)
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
    if (enabled.length > 0) setMemoryScope(enabled[0].id)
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
  const searchScopeOptions = [
    { value: '', label: '全局文档' },
    ...workspaceOptions.map((option) => ({
      value: option.value,
      label: option.label,
    })),
  ]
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

  const documentStats = useMemo(() => {
    const globalCount = documents.filter((item) => !item.workspace_id).length
    return {
      total: documents.length,
      global: globalCount,
      scoped: documents.length - globalCount,
    }
  }, [documents])

  const resetDocForm = () => {
    setTitle('')
    setContent('')
    setVisibility('public')
  }

  const openDocModal = () => {
    resetDocForm()
    setDocModalOpen(true)
  }

  const closeDocModal = () => {
    setDocModalOpen(false)
    resetDocForm()
  }

  const resetMemoryForm = () => {
    setMemoryContent('')
    setMemoryEntity('项目')
    setMemoryPredicate('备注')
    setMemoryKind('fact')
    setMemoryEnvironment('')
  }

  const openMemoryModal = () => {
    resetMemoryForm()
    setMemoryModalOpen(true)
  }

  const closeMemoryModal = () => {
    setMemoryModalOpen(false)
    resetMemoryForm()
  }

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
      setDocModalOpen(false)
      resetDocForm()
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
    setSearched(true)
    try {
      setHits(await api.searchKnowledge(query.trim(), 5, searchScope || null))
    } catch (error) {
      console.error(error)
      message.error('检索失败')
      setHits([])
    } finally {
      setSearching(false)
    }
  }, [query, searchScope])

  /* 从命令面板带检索词进来：直接出结果，省一次点击 */
  useEffect(() => {
    if (!open) return
    const keyword = (initialQuery || '').trim()
    if (!keyword) return
    setActiveTab('documents')
    setQuery(keyword)
    setSearching(true)
    setSearched(true)
    let alive = true
    api
      .searchKnowledge(keyword, 8, defaultWorkspaceId ?? null)
      .then((result) => {
        if (alive) setHits(result)
      })
      .catch((error) => {
        console.error(error)
        if (alive) {
          setHits([])
          message.error('检索失败，请检查语义检索配置')
        }
      })
      .finally(() => {
        if (alive) setSearching(false)
      })
    return () => {
      alive = false
    }
  }, [open, initialQuery, defaultWorkspaceId])

  const clearSearch = () => {
    setHits([])
    setSearched(false)
    setQuery('')
  }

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
      setMemoryModalOpen(false)
      resetMemoryForm()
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
    setProjectResult(null)
    try {
      setProjectResult(
        await api.searchProjectContext(memoryScope, {
          query: projectQuery.trim(),
          limit: 6,
          environment_alias: null,
        }),
      )
    } catch (error) {
      console.error(error)
      message.error('项目资料检索失败')
    } finally {
      setProjectSearching(false)
    }
  }, [memoryScope, projectQuery])

  /* ---------------- 知识文档 ---------------- */

  const docForm = (
    <div className="kb-form">
      <div className="kb-field">
        <span className="kb-field-label">文档标题</span>
        <Input
          placeholder="例如：MySQL 慢查询排查手册"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={120}
          autoFocus
        />
      </div>
      <div className="kb-form-grid">
        <div className="kb-field">
          <span className="kb-field-label">归属范围</span>
          <Select
            value={scope}
            onChange={(value) => setScope(value)}
            options={uploadScopeOptions}
          />
        </div>
        <div className="kb-field">
          <span className="kb-field-label">可见性</span>
          <Select
            value={visibility}
            onChange={(value) =>
              setVisibility(value === 'restricted' ? 'restricted' : 'public')
            }
            options={[
              { value: 'public', label: '公开（Agent 可检索）' },
              { value: 'restricted', label: '受限（仅面板可检索）' },
            ]}
          />
        </div>
      </div>
      <div className="kb-field">
        <span className="kb-field-label">文档内容</span>
        <Input.TextArea
          rows={10}
          placeholder="粘贴 Markdown 或纯文本内容，入库后会切分为语义检索片段…"
          value={content}
          onChange={(event) => setContent(event.target.value)}
        />
      </div>
      <Text type="secondary" className="kb-hint">
        工作区文档只在该工作区会话中检索；全局文档对所有工作区可见。
      </Text>
    </div>
  )

  const documentsTab = (
    <div className="kb-tab">
      <div className="kb-head">
        <div className="kb-head-main">
          <Title level={5} className="kb-head-title">
            知识文档
          </Title>
          <span className="kb-head-sub">
            共 {documentStats.total} 篇 · 全局 {documentStats.global} · 工作区{' '}
            {documentStats.scoped}
          </span>
        </div>
        <Space size={8} wrap>
          <Select
            size="middle"
            value={listFilter}
            onChange={(value) => setListFilter(value)}
            style={{ width: 176 }}
            options={filterOptions}
          />
          <Button type="primary" icon={<PlusOutlined />} onClick={openDocModal}>
            新增文档
          </Button>
        </Space>
      </div>

      <div className="kb-toolbar">
        <Input
          allowClear
          prefix={<SearchOutlined />}
          placeholder="语义检索已导入文档，例如：磁盘满了怎么排查？"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            if (!event.target.value) {
              setHits([])
              setSearched(false)
            }
          }}
          onPressEnter={() => void search()}
        />
        <Select
          value={searchScope}
          onChange={(value) => setSearchScope(value)}
          style={{ width: 190 }}
          options={searchScopeOptions}
        />
        <Button loading={searching} onClick={() => void search()}>
          检索
        </Button>
      </div>

      {searched ? (
        <div className="kb-section">
          <div className="kb-section-head">
            <span className="kb-section-title">
              检索结果
              <span className="kb-count">{searching ? '…' : hits.length}</span>
            </span>
            <Button type="link" size="small" onClick={clearSearch}>
              返回文档列表
            </Button>
          </div>
          {searching ? (
            <div className="kb-loading">
              <Spin size="small" />
              <span>正在检索语义索引…</span>
            </div>
          ) : hits.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="没有命中的文档片段，换个问法试试"
            />
          ) : (
            <div className="kb-list">
              {hits.map((hit) => (
                <div className="kb-hit-card" key={`${hit.chunk_id}`}>
                  <div className="kb-hit-head">
                    <span className="kb-card-title">{hit.title}</span>
                    <Tag color="blue" className="kb-tag">
                      相关度 {hit.score.toFixed(3)}
                    </Tag>
                    <Tag
                      color={hit.workspace_id ? 'cyan' : 'default'}
                      className="kb-tag"
                    >
                      {hit.workspace_id
                        ? `工作区 · ${scopeLabel(hit.workspace_id)}`
                        : '全局'}
                    </Tag>
                  </div>
                  <div className="kb-hit-body">{hit.content}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="kb-section">
          <div className="kb-section-head">
            <span className="kb-section-title">
              已导入文档<span className="kb-count">{visibleDocuments.length}</span>
            </span>
          </div>
          {visibleDocuments.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                documents.length === 0
                  ? '还没有知识文档，先导入一份运维手册或排查记录'
                  : '当前范围下没有文档，换个范围看看'
              }
            >
              {documents.length === 0 && (
                <Button type="primary" icon={<PlusOutlined />} onClick={openDocModal}>
                  新增文档
                </Button>
              )}
            </Empty>
          ) : (
            <div className="kb-list">
              {visibleDocuments.map((document) => (
                <div className="kb-card" key={document.id}>
                  <div className="kb-card-main">
                    <div className="kb-card-title-row">
                      <span className="kb-card-title">{document.title}</span>
                      <Tag
                        color={document.workspace_id ? 'cyan' : 'default'}
                        className="kb-tag"
                      >
                        {document.workspace_id
                          ? `工作区 · ${scopeLabel(document.workspace_id)}`
                          : '全局'}
                      </Tag>
                      <Tag
                        color={document.visibility === 'public' ? 'blue' : 'default'}
                        className="kb-tag"
                      >
                        {document.visibility === 'public' ? '公开' : '受限'}
                      </Tag>
                    </div>
                    <div className="kb-card-meta">
                      <span>{document.chunk_count} 个检索片段</span>
                      {document.created_at && (
                        <>
                          <span className="kb-dot">·</span>
                          <span>导入于 {formatShortTime(document.created_at)}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <Popconfirm
                    title="删除文档"
                    description={`确定删除「${document.title}」？索引片段会一并删除。`}
                    okText="删除"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => void remove(document.id)}
                  >
                    <Button
                      type="text"
                      danger
                      size="small"
                      className="kb-quiet-danger"
                      icon={<DeleteOutlined />}
                      aria-label={`删除 ${document.title}`}
                    />
                  </Popconfirm>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )

  /* ---------------- 项目记忆 ---------------- */

  const memoryStatusTone = (status: string) =>
    MEMORY_STATUS_META[status]?.tone ?? 'forgotten'

  const memoryTab = (
    <div className="kb-tab">
      <div className="kb-head">
        <div className="kb-head-main">
          <Title level={5} className="kb-head-title">
            项目记忆
          </Title>
          <span className="kb-head-sub">
            {memoryScope
              ? `工作区 · ${scopeLabel(memoryScope)} · ${memoryItems.length} 条记忆 · 待整理 ${
                  memoryStatus?.jobs_pending ?? 0
                }`
              : '按工作区隔离，选择工作区后查看该项目的记忆'}
          </span>
        </div>
        <Space size={8} wrap>
          <Select
            value={memoryScope || undefined}
            onChange={(value) => setMemoryScope(value)}
            style={{ width: 200 }}
            placeholder="选择工作区"
            options={workspaceOptions}
          />
          <Button
            icon={<SearchOutlined />}
            disabled={!memoryScope}
            onClick={() => {
              setProjectResult(null)
              setProjectModalOpen(true)
            }}
          >
            统一检索
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            disabled={!memoryScope}
            onClick={openMemoryModal}
          >
            新增记忆
          </Button>
        </Space>
      </div>

      {!memoryScope ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="先选择一个工作区，项目记忆按工作区隔离"
        />
      ) : (
        <>
          <div className="kb-memory-toolbar">
            <Segmented
              size="small"
              value={memoryFilter}
              onChange={(value) => setMemoryFilter(String(value))}
              options={[
                { value: 'active', label: `当前有效 ${memoryStatus?.active ?? 0}` },
                {
                  value: 'conflict',
                  label: `待确认冲突 ${memoryStatus?.conflict ?? 0}`,
                },
                {
                  value: 'forgotten',
                  label: `已遗忘 ${memoryStatus?.forgotten ?? 0}`,
                },
                { value: 'all', label: '全部' },
              ]}
            />
            <Button
              type="text"
              size="small"
              icon={<HistoryOutlined />}
              onClick={() => void refreshMemory()}
              loading={memoryLoading}
            >
              刷新
            </Button>
          </div>

          {activeSessionId && activeSessionWorkspaceId === memoryScope && (
            <div className="kb-inline-switch">
              <Switch
                size="small"
                checked={activeSessionShareMemory !== false}
                onChange={(value) => onToggleShareMemory?.(value)}
              />
              <Text type="secondary">
                当前会话参与项目共享；关闭后其他会话不能检索或整理本会话内容
              </Text>
            </div>
          )}

          {memoryLoading && memoryItems.length === 0 ? (
            <div className="kb-loading">
              <Spin size="small" />
              <span>正在加载项目记忆…</span>
            </div>
          ) : !memoryLoading && memoryItems.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                memoryFilter === 'active'
                  ? '这个工作区还没有沉淀记忆，新增一条试试'
                  : '当前筛选下没有记忆'
              }
            >
              <Button type="primary" icon={<PlusOutlined />} onClick={openMemoryModal}>
                新增记忆
              </Button>
            </Empty>
          ) : (
            <div className="kb-list">
              {memoryItems.map((item) => {
                const expanded = expandedMemoryId === item.id
                const tone = memoryStatusTone(item.status)
                return (
                  <div className={`kb-card kb-card--memory is-${tone}`} key={item.id}>
                    <div className="kb-memory-head">
                      <span className={`kb-status-dot is-${tone}`} />
                      <div className="kb-memory-main">
                        <span className="kb-card-title">{item.content}</span>
                        <div className="kb-card-meta">
                          {item.status === 'conflict' && (
                            <Tag color="orange" className="kb-tag">
                              待确认
                            </Tag>
                          )}
                          <Tag className="kb-tag">
                            {MEMORY_KIND_LABELS[item.kind] ?? item.kind}
                          </Tag>
                          {item.environment_alias && (
                            <Tag color="blue" className="kb-tag">
                              {item.environment_alias}
                            </Tag>
                          )}
                          <span>
                            {item.entity} · {item.predicate} · v
                            {item.revision_no ?? 1}
                          </span>
                          {item.updated_at && (
                            <>
                              <span className="kb-dot">·</span>
                              <span>{formatShortTime(item.updated_at)}</span>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="kb-memory-actions">
                        {item.revisions.length > 1 && (
                          <Button
                            type="text"
                            size="small"
                            icon={<HistoryOutlined />}
                            onClick={() =>
                              setExpandedMemoryId(expanded ? null : item.id)
                            }
                          >
                            {item.revisions.length}
                          </Button>
                        )}
                        {item.status === 'conflict' && (
                          <Button
                            size="small"
                            type="primary"
                            ghost
                            onClick={() => void confirmMemory(item)}
                          >
                            确认当前
                          </Button>
                        )}
                        <Popconfirm
                          title="遗忘这条记忆"
                          description="后续模型不再使用它，原始聊天仍保留；确认？"
                          okText="遗忘"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void forgetMemory(item)}
                        >
                          <Button
                            size="small"
                            type="text"
                            danger
                            className="kb-quiet-danger"
                          >
                            遗忘
                          </Button>
                        </Popconfirm>
                      </div>
                    </div>
                    {expanded && (
                      <div className="kb-memory-history">
                        {item.revisions.map((revision) => (
                          <div className="kb-history-row" key={revision.id}>
                            <span className="kb-history-ver">
                              v{revision.revision_no}
                            </span>
                            <span className="kb-history-origin">
                              {revision.origin}
                            </span>
                            <span className="kb-history-text">
                              {revision.content}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )

  return (
    <Drawer
      title="知识库与项目记忆"
      width={880}
      open={open}
      onClose={onClose}
      className="kb-drawer"
    >
      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          { key: 'documents', label: '知识文档', children: documentsTab },
          { key: 'memory', label: '项目记忆', children: memoryTab },
        ]}
      />

      <Modal
        open={docModalOpen}
        onCancel={closeDocModal}
        title="新增知识文档"
        width={720}
        okText="入库并建立索引"
        cancelText="取消"
        confirmLoading={saving}
        okButtonProps={{ disabled: !title.trim() || !content.trim() }}
        onOk={() => void submit()}
      >
        {docForm}
      </Modal>

      <Modal
        open={memoryModalOpen}
        onCancel={closeMemoryModal}
        title="新增项目记忆"
        width={640}
        okText="写入记忆"
        cancelText="取消"
        confirmLoading={memorySaving}
        okButtonProps={{ disabled: !memoryContent.trim() }}
        onOk={() => void addMemory()}
      >
        <div className="kb-form">
          <div className="kb-field">
            <span className="kb-field-label">要记住的内容</span>
            <Input.TextArea
              rows={4}
              autoFocus
              placeholder="例如：生产数据库是 PG16，连接串走内网 172.17.0.2:5432"
              value={memoryContent}
              onChange={(event) => setMemoryContent(event.target.value)}
            />
          </div>
          <div className="kb-form-grid">
            <div className="kb-field">
              <span className="kb-field-label">对象</span>
              <Input
                placeholder="项目"
                value={memoryEntity}
                onChange={(event) => setMemoryEntity(event.target.value)}
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">属性</span>
              <Input
                placeholder="备注"
                value={memoryPredicate}
                onChange={(event) => setMemoryPredicate(event.target.value)}
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">类型</span>
              <Select
                value={memoryKind}
                onChange={setMemoryKind}
                options={[
                  { value: 'fact', label: '事实' },
                  { value: 'preference', label: '偏好' },
                  { value: 'decision', label: '决策' },
                ]}
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">环境别名（可选）</span>
              <Input
                placeholder="例如 prod / staging"
                value={memoryEnvironment}
                onChange={(event) => setMemoryEnvironment(event.target.value)}
              />
            </div>
          </div>
          <Text type="secondary" className="kb-hint">
            写入后立即可被该工作区的会话检索；同一对象与属性再次写入会生成新版本。
          </Text>
        </div>
      </Modal>

      <Modal
        open={projectModalOpen}
        onCancel={() => setProjectModalOpen(false)}
        title="统一检索"
        width={720}
        footer={null}
      >
        <div className="kb-form">
          <Space.Compact style={{ width: '100%' }}>
            <Input
              autoFocus
              allowClear
              prefix={<SearchOutlined />}
              placeholder="例如：生产库连接串、上次排障结论…"
              value={projectQuery}
              onChange={(event) => setProjectQuery(event.target.value)}
              onPressEnter={() => void searchProject()}
            />
            <Button
              type="primary"
              loading={projectSearching}
              onClick={() => void searchProject()}
            >
              检索
            </Button>
          </Space.Compact>
          <Text type="secondary" className="kb-hint">
            在
            {memoryScope ? `工作区「${scopeLabel(memoryScope)}」` : '当前工作区'}
            内一起检索项目记忆、知识文档与同项目历史会话。
          </Text>
          {projectSearching ? (
            <div className="kb-loading">
              <Spin size="small" />
              <span>正在检索记忆、文档与会话…</span>
            </div>
          ) : projectResult ? (
            <div className="kb-project-result">
              <div className="kb-card-meta">
                <span>{projectResult.items.length} 条证据</span>
                {projectResult.degraded && (
                  <>
                    <span className="kb-dot">·</span>
                    <Tag color="orange" className="kb-tag">
                      降级：{projectResult.degraded_reason || 'unknown'}
                    </Tag>
                  </>
                )}
              </div>
              {projectResult.items.length === 0 ? (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="未找到匹配内容"
                />
              ) : (
                <div className="kb-list kb-project-items">
                  {projectResult.items.map((item, index) => (
                    <div
                      className="kb-hit-card"
                      key={`${item.type}-${item.memory_id ?? item.chunk_id ?? item.event_id ?? index}`}
                    >
                      <div className="kb-hit-head">
                        <Tag
                          color={
                            item.type === 'memory'
                              ? 'geekblue'
                              : item.type === 'knowledge'
                                ? 'cyan'
                                : 'purple'
                          }
                          className="kb-tag"
                        >
                          {item.type === 'memory'
                            ? '项目记忆'
                            : item.type === 'knowledge'
                              ? '知识文档'
                              : '历史会话'}
                        </Tag>
                        {item.title && item.type !== 'memory' && (
                          <span className="kb-card-title">{item.title}</span>
                        )}
                        {item.created_at && (
                          <span className="kb-card-meta">
                            {formatShortTime(item.created_at)}
                          </span>
                        )}
                      </div>
                      <div className="kb-hit-body">
                        {item.snippet || item.content || '（无正文）'}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="输入关键词，跨项目记忆 / 知识文档 / 历史会话一起找证据"
            />
          )}
        </div>
      </Modal>
    </Drawer>
  )
}
