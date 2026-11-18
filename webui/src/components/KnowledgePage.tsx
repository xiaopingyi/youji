import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  Collapse,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  BookOutlined,
  BulbOutlined,
  CloudServerOutlined,
  CloudUploadOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  EyeOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  GlobalOutlined,
  MenuUnfoldOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  SearchOutlined,
} from '@ant-design/icons'

import { LazyMarkdown } from './LazyMarkdown'
import { EmbeddingSettings } from './settings/EmbeddingSettings'
import {
  api,
  type DocumentDetailInfo,
  type DocumentInfo,
  type KnowledgeHit,
  type MemoryInfo,
  type MemoryIntentTarget,
  type ProjectContextResult,
  type WorkspaceInfo,
} from '../api'

const { Text } = Typography

export type KnowledgeSection = 'documents' | 'memory'

const MEMORY_KIND_LABELS: Record<string, string> = {
  fact: '事实',
  preference: '偏好',
  convention: '约定',
  experience: '经验',
  goal: '目标',
  relationship: '关系',
  procedure: '流程',
  decision: '决策',
}

const MAX_IMPORT_BYTES = 512 * 1024

const MEMORY_CATEGORY_ORDER = [
  '服务与运行',
  '定时任务',
  '脚本与配置',
  '服务器与网络',
  '访问与权限',
  '其他事实',
]

function normalizeMemoryEntity(entity: string): string {
  return entity
    .replace(/\s+/g, '')
    .replace(/\.(service|timer|socket|target|path)$/i, '')
}

function memoryCategoryOf(item: MemoryInfo): string {
  const text = `${item.entity} ${item.predicate}`.toLowerCase()
  if (/\.timer|定时|触发时间|cron|计划任务|每天|schedule|timer/.test(text)) {
    return '定时任务'
  }
  if (/\.service|服务|进程|部署|运行方式|运行状态|签到任务|容器|docker|systemd/.test(text)) {
    return '服务与运行'
  }
  if (/cookie|脚本|配置|路径|文件|目录|端口|域名|user-agent|版本|安装|通知/.test(text)) {
    return '脚本与配置'
  }
  if (/出口\s*ip|区域|profile|网络|机房|品牌|系统|内存|磁盘|cpu/.test(text)) {
    return '服务器与网络'
  }
  if (/账号|用户|密码|token|api\s*key|登录|权限|凭据/.test(text)) {
    return '访问与权限'
  }
  return '其他事实'
}

function buildMemoryDocument(doc: {
  title: string
  items: MemoryInfo[]
  sections: Array<[string, MemoryInfo[]]>
  latest: number
}): string {
  const categories = new Map<
    string,
    Map<string, { label: string; items: MemoryInfo[] }>
  >()
  for (const item of doc.items) {
    const category = memoryCategoryOf(item)
    const key = normalizeMemoryEntity(item.entity) || '未分类'
    const label =
      item.entity.replace(/\.(service|timer|socket|target|path)$/i, '').trim() || key
    const byEntity =
      categories.get(category) ?? new Map<string, { label: string; items: MemoryInfo[] }>()
    const current = byEntity.get(key)
    if (!current) {
      byEntity.set(key, { label, items: [item] })
    } else {
      const duplicate = current.items.some(
        (existing) =>
          existing.predicate === item.predicate && existing.content === item.content,
      )
      if (!duplicate) current.items.push(item)
    }
    categories.set(category, byEntity)
  }

  const lines: string[] = []
  for (const category of MEMORY_CATEGORY_ORDER) {
    const byEntity = categories.get(category)
    if (!byEntity || byEntity.size === 0) continue
    lines.push(`## ${category}`)
    const entities = [...byEntity.values()].sort((left, right) =>
      left.label.localeCompare(right.label, 'zh-CN'),
    )
    for (const { label, items } of entities) {
      lines.push(`### ${label}`)
      const sorted = [...items].sort((left, right) =>
        left.predicate.localeCompare(right.predicate, 'zh-CN'),
      )
      for (const item of sorted) {
        const flags = [
          item.status === 'conflict' ? '待确认' : null,
          item.needs_verification ? '需核实' : null,
        ].filter(Boolean)
        lines.push(
          `- **${item.predicate}**：${item.content}${flags.length ? `（${flags.join(' · ')}）` : ''}`,
        )
      }
    }
    lines.push('')
  }
  return lines.join('\n')
}

function formatShortTime(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

interface Props {
  open: boolean
  section: KnowledgeSection
  onSectionChange: (section: KnowledgeSection) => void
  onClose: () => void
  workspaces: WorkspaceInfo[]
  defaultWorkspaceId: string | null
  initialQuery?: string
  sidebarCollapsed?: boolean
  onExpandSidebar?: () => void
}

export function KnowledgePage({
  open,
  section,
  onSectionChange,
  onClose,
  workspaces,
  defaultWorkspaceId,
  initialQuery,
  sidebarCollapsed,
  onExpandSidebar,
}: Props) {
  const [scope, setScope] = useState(defaultWorkspaceId ?? '__global__')
  const [documents, setDocuments] = useState<DocumentInfo[]>([])
  const [workspaceList, setWorkspaceList] = useState<WorkspaceInfo[]>(workspaces)

  const [docModalOpen, setDocModalOpen] = useState(false)
  const [docEditId, setDocEditId] = useState<string | null>(null)
  const [docPreview, setDocPreview] = useState<DocumentDetailInfo | null>(null)
  const [docPreviewLoading, setDocPreviewLoading] = useState(false)
  const [embeddingOpen, setEmbeddingOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [visibility, setVisibility] = useState<'public' | 'restricted'>('public')
  const [saving, setSaving] = useState(false)
  const [importing, setImporting] = useState(false)
  const [dragging, setDragging] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<KnowledgeHit[]>([])
  const [searched, setSearched] = useState(false)
  const [searching, setSearching] = useState(false)

  const [memoryItems, setMemoryItems] = useState<MemoryInfo[]>([])
  const [memoryLoading, setMemoryLoading] = useState(false)
  const [memoryIndex, setMemoryIndex] = useState<'project' | 'global'>('project')
  const [memoryQuery, setMemoryQuery] = useState('')
  const [memoryKindFilter, setMemoryKindFilter] = useState('')
  const [memoryDocOpen, setMemoryDocOpen] = useState<string | null>(null)
  const [intentModalOpen, setIntentModalOpen] = useState(false)
  const [intentText, setIntentText] = useState('')
  const [intentBusy, setIntentBusy] = useState(false)
  const [intentPreviewOpen, setIntentPreviewOpen] = useState(false)
  const [intentTargets, setIntentTargets] = useState<MemoryIntentTarget[]>([])

  const [projectModalOpen, setProjectModalOpen] = useState(false)
  const [projectQuery, setProjectQuery] = useState('')
  const [projectResult, setProjectResult] = useState<ProjectContextResult | null>(null)
  const [projectSearching, setProjectSearching] = useState(false)

  const workspaceId = scope === '__global__' ? null : scope
  const memoryScopeId = memoryIndex === 'global' ? 'global' : workspaceId

  const scopeOptions = [
    { value: '__global__', label: '仅全局' },
    ...workspaceList
      .filter((workspace) => workspace.enabled && !workspace.archived_at)
      .map((workspace) => ({ value: workspace.id, label: workspace.name })),
  ]

  const scopeLabel = useCallback(
    (id: string | null) => {
      if (!id) return '全局'
      return workspaceList.find((item) => item.id === id)?.name || id
    },
    [workspaceList],
  )

  const refreshDocuments = useCallback(async () => {
    setDocuments(await api.listDocuments())
  }, [])

  const refreshMemory = useCallback(async () => {
    if (!memoryScopeId) {
      setMemoryItems([])
      return
    }
    setMemoryLoading(true)
    try {
      const list = await api.listMemories(memoryScopeId, {
        ...(memoryKindFilter ? { kind: memoryKindFilter } : {}),
        ...(memoryQuery.trim() ? { query: memoryQuery.trim() } : {}),
        include_global: false,
      })
      setMemoryItems(list.items)
    } catch (error) {
      console.error(error)
      message.error(memoryIndex === 'global' ? '全局记忆加载失败' : '项目记忆加载失败')
      setMemoryItems([])
    } finally {
      setMemoryLoading(false)
    }
  }, [memoryIndex, memoryKindFilter, memoryQuery, memoryScopeId])

  useEffect(() => {
    if (!open) return
    setWorkspaceList(workspaces)
    api
      .listWorkspaces()
      .then((list) => setWorkspaceList(list))
      .catch((error) => console.error(error))
    void refreshDocuments()
  }, [open, refreshDocuments, workspaces])

  useEffect(() => {
    if (!open) return
    if (
      defaultWorkspaceId &&
      workspaceList.some((item) => item.id === defaultWorkspaceId)
    ) {
      setScope((current) =>
        current === '__global__' ? defaultWorkspaceId : current,
      )
    }
  }, [defaultWorkspaceId, open, workspaceList])

  useEffect(() => {
    if (!open) return
    if (section === 'memory') void refreshMemory()
  }, [open, refreshMemory, section, workspaceId, memoryIndex])

  useEffect(() => {
    if (!open) return
    const keyword = (initialQuery || '').trim()
    if (!keyword) return
    onSectionChange('documents')
    setQuery(keyword)
    setSearched(true)
    setSearching(true)
    let alive = true
    api
      .searchKnowledge(keyword, 8, workspaceId)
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
  }, [initialQuery, open, onSectionChange, workspaceId])

  const memoryDocs = useMemo(() => {
    const docs = new Map<string, MemoryInfo[]>()
    for (const item of memoryItems) {
      const key =
        memoryIndex === 'global'
          ? item.entity?.trim() || '未分类'
          : item.environment_alias?.trim() || '项目通用'
      const bucket = docs.get(key)
      if (bucket) bucket.push(item)
      else docs.set(key, [item])
    }
    return [...docs.entries()]
      .map(([title, items]) => {
        const sections = new Map<string, MemoryInfo[]>()
        for (const item of items) {
          const key = item.entity?.trim() || '未分类'
          const bucket = sections.get(key)
          if (bucket) bucket.push(item)
          else sections.set(key, [item])
        }
        const latest = items.reduce((max, item) => {
          const time = item.updated_at
            ? new Date(item.updated_at.replace(' ', 'T')).getTime()
            : 0
          return Number.isFinite(time) ? Math.max(max, time) : max
        }, 0)
        return {
          title,
          items,
          latest,
          sections: [...sections.entries()].sort((left, right) =>
            left[0].localeCompare(right[0], 'zh-CN'),
          ),
        }
      })
      .sort((left, right) => right.latest - left.latest)
  }, [memoryIndex, memoryItems])

  const visibleDocuments = useMemo(() => {
    if (!workspaceId) return documents.filter((item) => !item.workspace_id)
    return documents.filter(
      (item) => !item.workspace_id || item.workspace_id === workspaceId,
    )
  }, [documents, workspaceId])

  const documentStats = useMemo(() => {
    const globalCount = documents.filter((item) => !item.workspace_id).length
    return { total: documents.length, global: globalCount }
  }, [documents])

  const clearSearch = () => {
    setHits([])
    setSearched(false)
    setQuery('')
  }

  const search = useCallback(async () => {
    if (!query.trim()) return
    setSearching(true)
    setSearched(true)
    try {
      setHits(await api.searchKnowledge(query.trim(), 5, workspaceId))
    } catch (error) {
      console.error(error)
      message.error('检索失败')
      setHits([])
    } finally {
      setSearching(false)
    }
  }, [query, workspaceId])

  const resetDocForm = () => {
    setTitle('')
    setContent('')
    setVisibility('public')
    setDocEditId(null)
  }

  const submitDocument = async () => {
    if (!title.trim() || !content.trim()) return
    setSaving(true)
    try {
      if (docEditId) {
        await api.updateDocument(docEditId, {
          title: title.trim(),
          content,
          visibility,
        })
      } else {
        await api.createDocument({
          title: title.trim(),
          content,
          visibility,
          workspace_id: workspaceId,
        })
      }
      setDocModalOpen(false)
      resetDocForm()
      await refreshDocuments()
      message.success(
        docEditId ? '文档已更新并重建索引' : `文档已入库：${scopeLabel(workspaceId)}`,
      )
    } catch (error) {
      console.error(error)
      message.error(docEditId ? '更新失败，请检查后端日志' : '入库失败，请检查语义检索配置或后端日志')
    } finally {
      setSaving(false)
    }
  }

  const openDocPreview = async (document: DocumentInfo) => {
    setDocPreviewLoading(true)
    try {
      setDocPreview(await api.getDocument(document.id))
    } catch (error) {
      console.error(error)
      message.error('读取文档正文失败')
    } finally {
      setDocPreviewLoading(false)
    }
  }

  const openDocEditor = async (document: DocumentInfo) => {
    try {
      const detail = await api.getDocument(document.id)
      setDocEditId(detail.id)
      setTitle(detail.title)
      setContent(detail.content)
      setVisibility(detail.visibility === 'restricted' ? 'restricted' : 'public')
      setDocModalOpen(true)
    } catch (error) {
      console.error(error)
      message.error('读取文档正文失败')
    }
  }

  const removeDocument = async (documentId: string) => {
    try {
      await api.deleteDocument(documentId)
      await refreshDocuments()
      message.success('文档已删除')
    } catch (error) {
      console.error(error)
      message.error('删除失败')
    }
  }

  const importFiles = async (files: FileList | File[]) => {
    const accepted = Array.from(files).filter((file) =>
      /\.(md|markdown|txt)$/i.test(file.name),
    )
    if (accepted.length === 0) {
      message.warning('只支持 .md、.markdown、.txt 文本文件')
      return
    }
    const oversized = accepted.filter((file) => file.size > MAX_IMPORT_BYTES)
    if (oversized.length > 0) {
      message.warning(`文件超过 512KB，已跳过：${oversized.map((file) => file.name).join('、')}`)
    }
    const usable = accepted.filter((file) => file.size <= MAX_IMPORT_BYTES)
    if (usable.length === 0) return
    setImporting(true)
    let imported = 0
    try {
      for (const file of usable) {
        const text = await file.text()
        if (!text.trim()) continue
        await api.createDocument({
          title: file.name.replace(/\.(md|markdown|txt)$/i, '') || file.name,
          content: text,
          visibility,
          workspace_id: workspaceId,
        })
        imported += 1
      }
      await refreshDocuments()
      if (imported > 0) message.success(`已导入 ${imported} 篇文档到${scopeLabel(workspaceId)}`)
    } catch (error) {
      console.error(error)
      message.error('导入失败，请检查文件内容或后端日志')
    } finally {
      setImporting(false)
    }
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(false)
    if (event.dataTransfer.files.length > 0) void importFiles(event.dataTransfer.files)
  }

  const executeMemoryIntent = async () => {
    const text = intentText.trim()
    if (!text || !memoryScopeId) return
    setIntentBusy(true)
    try {
      const result = await api.resolveMemoryIntent({
        scope_id: memoryScopeId,
        text,
      })
      if (result.status === 'preview') {
        setIntentTargets(result.targets ?? [])
        setIntentPreviewOpen(true)
        setIntentModalOpen(false)
        return
      }
      if (result.status === 'clarify') {
        message.info(result.question || '请补充要处理的服务器或具体事实')
        return
      }
      setIntentText('')
      setIntentModalOpen(false)
      message.success(result.summary || '记忆已处理')
      await refreshMemory()
    } catch (error) {
      console.error(error)
      message.error(`记忆操作失败：${String(error)}`)
    } finally {
      setIntentBusy(false)
    }
  }

  const confirmMemoryIntent = async () => {
    if (!memoryScopeId || intentTargets.length === 0) return
    setIntentBusy(true)
    try {
      const result = await api.resolveMemoryIntent({
        scope_id: memoryScopeId,
        text: intentText.trim(),
        confirm: true,
        target_ids: intentTargets.map((item) => item.id),
      })
      setIntentPreviewOpen(false)
      setIntentTargets([])
      setIntentText('')
      message.success(result.summary || '记忆已删除')
      await refreshMemory()
    } catch (error) {
      console.error(error)
      message.error(`删除记忆失败：${String(error)}`)
    } finally {
      setIntentBusy(false)
    }
  }

  const searchProject = async () => {
    if (!workspaceId) {
      message.info('先在页头选择工作区')
      return
    }
    if (!projectQuery.trim()) return
    setProjectSearching(true)
    setProjectResult(null)
    try {
      setProjectResult(
        await api.searchProjectContext(workspaceId, {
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
  }

  const header = (
    <header className="ops-page-head">
      <div className="ops-page-head-main">
        {sidebarCollapsed && (
          <Button
            className="topbar-sidebar-reveal"
            size="small"
            type="text"
            icon={<MenuUnfoldOutlined />}
            title="展开侧栏（⌘B）"
            aria-label="展开侧栏"
            onClick={onExpandSidebar}
          />
        )}
        <div className="ops-page-head-copy">
          <h1 className="ops-page-title">知识·记忆</h1>
          <span className="ops-page-sub">
            {section === 'memory'
              ? `${memoryDocs.length} 份记忆文档 · ${memoryItems.length} 条事实`
              : `文档 ${documentStats.total} 篇 · 全局 ${documentStats.global}${
                  workspaceId ? ` · ${scopeLabel(workspaceId)}` : ' · 仅全局'
                }`}
          </span>
        </div>
      </div>
      <div className="ops-page-head-actions">
        <label className="ops-head-field">
          <span className="ops-head-field-label">工作区</span>
          <Select
            variant="borderless"
            className="ops-head-workspace"
            value={scope}
            onChange={setScope}
            popupMatchSelectWidth={220}
            options={scopeOptions}
          />
        </label>
        <span className="ops-head-divider" aria-hidden="true" />
        <Button
          type="text"
          icon={<DatabaseOutlined />}
          title="语义检索与嵌入配置"
          onClick={() => setEmbeddingOpen(true)}
        >
          语义检索
        </Button>
        <Button
          type="text"
          icon={<ReloadOutlined />}
          aria-label="刷新"
          title="刷新文档与记忆"
          onClick={() => {
            void refreshDocuments()
            if (section === 'memory') void refreshMemory()
          }}
        />
        {sidebarCollapsed && (
          <Button type="text" onClick={onClose}>
            返回会话
          </Button>
        )}
      </div>
    </header>
  )

  const nav = (
    <nav className="ops-tabs ops-tabs-module" aria-label="知识功能">
      {(
        [
          { key: 'memory', label: '记忆', icon: <BulbOutlined />, badge: 0 },
          { key: 'documents', label: '知识文档', icon: <BookOutlined />, badge: 0 },
        ] as Array<{
          key: KnowledgeSection
          label: string
          icon: ReactNode
          badge: number
        }>
      ).map((item) => {
        const active = section === item.key
        return (
          <button
            key={item.key}
            type="button"
            className={`ops-tab${active ? ' is-active' : ''}`}
            aria-current={active ? 'page' : undefined}
            onClick={() => onSectionChange(item.key)}
          >
            <span className="ops-tab-icon" aria-hidden="true">
              {item.icon}
            </span>
            <span className="ops-tab-label">{item.label}</span>
            {item.badge > 0 ? (
              <span className="ops-tab-badge is-warn" aria-label={`${item.badge} 项待处理`}>
                {item.badge > 99 ? '99+' : item.badge}
              </span>
            ) : null}
          </button>
        )
      })}
    </nav>
  )

  const documentsSection = (
    <div className="kb-tab">
      <div className="kb-toolbar-row">
        <Input
          className="kb-search"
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
        <Button loading={searching} onClick={() => void search()}>
          检索
        </Button>
        <span className="kb-toolbar-spacer" />
        <span className="kb-drop-hint">拖入 .md / .txt 可批量导入</span>
        <Button
          icon={<CloudUploadOutlined />}
          loading={importing}
          onClick={() => fileInputRef.current?.click()}
        >
          导入 .md / .txt
        </Button>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setDocModalOpen(true)}>
          新增文档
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
            <div className="kb-doc-empty">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="没有命中的文档片段，换个问法试试"
              />
            </div>
          ) : (
            <div className="kb-list">
              {hits.map((hit) => (
                <div className="kb-hit-card" key={hit.chunk_id}>
                  <div className="kb-hit-head">
                    <span className="kb-card-title">{hit.title}</span>
                    <Tag color="blue" className="kb-tag">
                      相关度 {hit.score.toFixed(3)}
                    </Tag>
                    <Tag
                      color={hit.workspace_id ? 'cyan' : 'default'}
                      className="kb-tag"
                    >
                      {hit.workspace_id ? `工作区 · ${scopeLabel(hit.workspace_id)}` : '全局'}
                    </Tag>
                  </div>
                  <div className="kb-hit-body">{hit.content}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div
          className={`kb-doc-grid-wrap kb-dropzone${dragging ? ' is-dragging' : ''}`}
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          <div className="kb-section-head kb-doc-grid-head">
            <span className="kb-section-title">
              已导入文档<span className="kb-count">{visibleDocuments.length}</span>
            </span>
            <span className="kb-drop-hint">
              {workspaceId
                ? `范围：${scopeLabel(workspaceId)} + 全局`
                : '范围：全局文档'}
            </span>
          </div>
          {visibleDocuments.length === 0 ? (
            <div className="kb-doc-empty">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  documents.length === 0
                    ? '还没有知识文档，导入运维手册或直接新建'
                    : '当前范围下没有文档，换个范围看看'
                }
              >
                <Space>
                  <Button
                    icon={<CloudUploadOutlined />}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    导入文件
                  </Button>
                  <Button
                    type="primary"
                    icon={<PlusOutlined />}
                    onClick={() => setDocModalOpen(true)}
                  >
                    新增文档
                  </Button>
                </Space>
              </Empty>
            </div>
          ) : (
            <div className="kb-doc-grid">
              {visibleDocuments.map((document) => (
                <article className="kb-doc-card" key={document.id}>
                  <div className="kb-doc-card-head">
                    <span className="kb-doc-card-icon">
                      <FileTextOutlined />
                    </span>
                    <div className="kb-doc-card-main">
                      <button
                        type="button"
                        className="kb-doc-card-title"
                        onClick={() => void openDocPreview(document)}
                      >
                        {document.title}
                      </button>
                      <div className="kb-doc-card-tags">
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
                    </div>
                    <div className="kb-doc-card-actions">
                      <Tooltip title="预览">
                        <Button
                          type="text"
                          size="small"
                          aria-label={`预览 ${document.title}`}
                          icon={<EyeOutlined />}
                          onClick={() => void openDocPreview(document)}
                        />
                      </Tooltip>
                      <Tooltip title="编辑">
                        <Button
                          type="text"
                          size="small"
                          aria-label={`编辑 ${document.title}`}
                          icon={<EditOutlined />}
                          onClick={() => void openDocEditor(document)}
                        />
                      </Tooltip>
                      <Popconfirm
                        title="删除文档"
                        description={`确定删除「${document.title}」？索引片段会一并删除。`}
                        okText="删除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void removeDocument(document.id)}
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
                  </div>
                  <div className="kb-doc-card-meta">
                    <span>{document.chunk_count} 个片段</span>
                    {document.created_at && (
                      <>
                        <span className="kb-dot">·</span>
                        <span>导入于 {formatShortTime(document.created_at)}</span>
                      </>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept=".md,.markdown,.txt,text/markdown,text/plain"
        multiple
        hidden
        onChange={(event) => {
          if (event.target.files) void importFiles(event.target.files)
          event.target.value = ''
        }}
      />
    </div>
  )

  const selectedMemoryDoc =
    memoryDocs.find((doc) => doc.title === memoryDocOpen) ?? memoryDocs[0] ?? null

  const memorySection = (
    <div className="kb-tab">
      <div className="kb-toolbar-row">
        <Segmented
          size="small"
          className="kb-index-switch"
          value={memoryIndex}
          onChange={(value) => {
            setMemoryIndex(value as 'project' | 'global')
            setMemoryDocOpen(null)
          }}
          options={[
            {
              value: 'project',
              label: workspaceId ? `项目记忆 · ${scopeLabel(workspaceId)}` : '项目记忆',
            },
            { value: 'global', label: '全局记忆' },
          ]}
        />
        <span className="kb-head-sub">
          {memoryDocs.length} 份文档 · {memoryItems.length} 条事实
        </span>
        <span className="kb-toolbar-spacer" />
        <Input
          className="kb-search kb-search--sm"
          allowClear
          prefix={<SearchOutlined />}
          placeholder="搜索标题 / 正文 / 关键词"
          value={memoryQuery}
          onChange={(event) => setMemoryQuery(event.target.value)}
        />
        <Select
          size="small"
          allowClear
          placeholder="全部类型"
          value={memoryKindFilter || undefined}
          onChange={(value) => setMemoryKindFilter(value ?? '')}
          style={{ width: 120 }}
          options={Object.entries(MEMORY_KIND_LABELS).map(([value, label]) => ({
            value,
            label,
          }))}
        />
        <Tooltip title="跨记忆、文档与会话统一检索">
          <Button
            type="text"
            size="small"
            icon={<GlobalOutlined />}
            disabled={!workspaceId}
            aria-label="统一检索"
            onClick={() => {
              setProjectResult(null)
              setProjectModalOpen(true)
            }}
          />
        </Tooltip>
        <Button
          type="primary"
          icon={<EditOutlined />}
          onClick={() => setIntentModalOpen(true)}
        >
          记住 / 忘掉
        </Button>
      </div>

      {memoryIndex === 'project' && !workspaceId ? (
        <div className="kb-memory-empty">
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="项目记忆按工作区隔离，先在页头选择工作区"
          />
        </div>
      ) : memoryLoading && memoryItems.length === 0 ? (
        <div className="kb-memory-empty">
          <Spin size="small" />
          <span>正在加载记忆文档…</span>
        </div>
      ) : memoryDocs.length === 0 ? (
        <div className="kb-memory-empty">
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              memoryIndex === 'global'
                ? '还没有全局记忆；跨工作区的约定可以写在这里'
                : '这个工作区还没有沉淀记忆'
            }
          >
            <Button
              type="primary"
              icon={<EditOutlined />}
              onClick={() => setIntentModalOpen(true)}
            >
              记住一条
            </Button>
          </Empty>
        </div>
      ) : (
        <div className="kb-memory-layout">
          <aside className="kb-memory-side" aria-label="记忆文档列表">
            {memoryDocs.map((doc) => {
              const active = selectedMemoryDoc?.title === doc.title
              return (
                <button
                  key={doc.title}
                  type="button"
                  className={`kb-memory-item${active ? ' is-active' : ''}`}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => setMemoryDocOpen(doc.title)}
                >
                  <span className="kb-memory-item-icon">
                    {memoryIndex === 'global' ? (
                      <BulbOutlined />
                    ) : doc.title === '项目通用' ? (
                      <FolderOpenOutlined />
                    ) : (
                      <CloudServerOutlined />
                    )}
                  </span>
                  <span className="kb-memory-item-main">
                    <span className="kb-memory-item-title">{doc.title}</span>
                    <span className="kb-memory-item-meta">
                      {doc.items.length} 条事实 · {doc.sections.length} 个主题
                    </span>
                  </span>
                </button>
              )
            })}
          </aside>

          <section className="kb-memory-reader">
            {selectedMemoryDoc ? (
              <>
                <header className="kb-memory-reader-head">
                  <div className="kb-memory-reader-heading">
                    <span className="kb-memory-reader-title">
                      {selectedMemoryDoc.title}
                    </span>
                    <span className="kb-memory-reader-meta">
                      更新{' '}
                      {formatShortTime(
                        selectedMemoryDoc.latest
                          ? new Date(selectedMemoryDoc.latest).toISOString()
                          : null,
                      )}
                    </span>
                  </div>
                  <Tag className="kb-tag">自动维护</Tag>
                </header>
                <div className="kb-memory-reader-body">
                  <LazyMarkdown>{buildMemoryDocument(selectedMemoryDoc)}</LazyMarkdown>
                </div>
              </>
            ) : (
              <div className="kb-memory-empty">
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="选择左侧的服务器查看记忆文档"
                />
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  )

  return (
    <div className="ops-page">
      {header}
      {nav}
      <div className="ops-page-body">
        <div className="ops-page-content knowledge-content">
          {section === 'documents' ? documentsSection : memorySection}
        </div>
      </div>

      <Modal
        open={intentModalOpen}
        title="记住 / 忘掉"
        width={680}
        onCancel={() => setIntentModalOpen(false)}
        footer={[
          <Button key="cancel" onClick={() => setIntentModalOpen(false)}>
            取消
          </Button>,
          <Button
            key="ok"
            type="primary"
            loading={intentBusy}
            disabled={!intentText.trim() || !memoryScopeId}
            onClick={() => void executeMemoryIntent()}
          >
            执行
          </Button>,
        ]}
      >
        <div className="kb-intent">
          <Input.TextArea
            value={intentText}
            onChange={(event) => setIntentText(event.target.value)}
            rows={3}
            placeholder="例如：记住 xinjiapo 上 Docker 的数据目录在 /opt/docker；忘掉 nas 上关于 glados 的旧版本"
          />
          <Text type="secondary">
            模型会判断写入哪个范围、服务器和主题；删除会先列出匹配的记忆再确认。
          </Text>
        </div>
      </Modal>

      <Modal
        open={Boolean(docPreview) || docPreviewLoading}
        title={docPreview?.title ?? '文档预览'}
        width={820}
        footer={null}
        onCancel={() => setDocPreview(null)}
      >
        {docPreviewLoading ? (
          <div className="kb-loading">
            <Spin size="small" />
            <span>正在读取文档…</span>
          </div>
        ) : docPreview ? (
          <div className="kb-doc-preview">
            <LazyMarkdown>{docPreview.content}</LazyMarkdown>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={intentPreviewOpen}
        title="确认删除记忆"
        width={680}
        onCancel={() => {
          setIntentPreviewOpen(false)
          setIntentTargets([])
        }}
        footer={[
          <Button
            key="cancel"
            onClick={() => {
              setIntentPreviewOpen(false)
              setIntentTargets([])
            }}
          >
            取消
          </Button>,
          <Button
            key="ok"
            type="primary"
            danger
            loading={intentBusy}
            onClick={() => void confirmMemoryIntent()}
          >
            确认删除
          </Button>,
        ]}
      >
        <Text type="secondary">
          模型判断要删除以下 {intentTargets.length} 条记忆；确认后不会再被召回。
        </Text>
        <div className="kb-intent-targets">
          {intentTargets.map((target) => (
            <div className="kb-intent-target" key={target.id}>
              <div className="kb-card-meta">
                <Tag className="kb-tag">{target.environment || '项目通用'}</Tag>
                <span>
                  {target.entity} · {target.predicate}
                </span>
              </div>
              <div className="kb-hit-body">{target.content}</div>
            </div>
          ))}
        </div>
      </Modal>

      <Modal
        open={embeddingOpen}
        onCancel={() => setEmbeddingOpen(false)}
        title="语义检索"
        width={760}
        footer={null}
        destroyOnHidden
      >
        <EmbeddingSettings />
      </Modal>

      <Modal
        open={docModalOpen}
        onCancel={() => {
          setDocModalOpen(false)
          resetDocForm()
        }}
        title={docEditId ? '编辑知识文档' : '新增知识文档'}
        width={720}
        okText={docEditId ? '保存并重建索引' : '入库并建立索引'}
        cancelText="取消"
        confirmLoading={saving}
        okButtonProps={{ disabled: !title.trim() || !content.trim() }}
        onOk={() => void submitDocument()}
      >
        <div className="kb-form">
          <Text type="secondary" className="kb-hint">
            {docEditId
              ? '归属不变；保存后会用新正文重建检索片段。'
              : `归属：${workspaceId ? `工作区「${scopeLabel(workspaceId)}」+ 全局可见` : '全局文档'}`}
          </Text>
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
          <div className="kb-field">
            <span className="kb-field-label">文档内容</span>
            <Input.TextArea
              rows={10}
              placeholder="粘贴 Markdown 或纯文本内容，入库后会切分为语义检索片段…"
              value={content}
              onChange={(event) => setContent(event.target.value)}
            />
          </div>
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
            <Button type="primary" loading={projectSearching} onClick={() => void searchProject()}>
              检索
            </Button>
          </Space.Compact>
          <Text type="secondary" className="kb-hint">
            在
            {workspaceId ? `工作区「${scopeLabel(workspaceId)}」` : '当前工作区'}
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
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到匹配内容" />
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
    </div>
  )
}
