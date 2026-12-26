import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  Input,
  Modal,
  Popconfirm,
  Spin,
  Switch,
  Tag,
  message,
  type InputRef,
} from 'antd'
import {
  BookOutlined,
  CloseOutlined,
  DownloadOutlined,
  FileTextOutlined,
  HistoryOutlined,
  LinkOutlined,
  LoadingOutlined,
  ReadOutlined,
  SearchOutlined,
  WarningOutlined,
} from '@ant-design/icons'

import {
  api,
  type DocumentInfo,
  type FileCheckpointInfo,
  type KnowledgeHit,
  type LeaseInfo,
  type MemoryInfo,
  type OpsRunArtifacts,
  type RunEventInfo,
  type RunInfo,
  type TaskStateInfo,
  type TaskStateItem,
  type WorkspaceInfo,
} from '../api'
import type { KnowledgeSection } from './KnowledgePage'

const COVERAGE_LAYERS = [
  { id: 'L0', label: '控制面/云 API' },
  { id: 'L1', label: '网络路径/端口' },
  { id: 'L2', label: '主机可达/身份' },
  { id: 'L3', label: '主机防火墙/安全' },
  { id: 'L4', label: '服务/容器/编排' },
  { id: 'L5', label: '应用/数据' },
] as const

const ARTIFACT_TYPES: Record<string, string> = {
  file: '文件',
  file_delete: '删除',
  backup: '备份',
  backup_restore: '恢复',
  backup_delete: '清理',
  change: '变更',
  wiki: 'Wiki',
  config: '配置',
  tool_output: '输出',
}

interface WorkbenchPanelProps {
  workspace: WorkspaceInfo | null
  activeRun: RunInfo | null
  events: RunEventInfo[]
  activeSessionId: string | null
  shareMemory: boolean
  onToggleShareMemory: (value: boolean) => void
  leases: LeaseInfo[]
  onRevokeLease: (leaseId: string) => void
  searchOpen: boolean
  onSearchClose: () => void
  onOpenKnowledge: (tab?: KnowledgeSection) => void
  onExport: () => void
  onClose: () => void
}

interface PreviewState {
  title: string
  content: string
}

function itemText(item: TaskStateItem | string): string {
  if (typeof item === 'string') return item
  return String(item.text || item.label || item.summary || '')
}

function artifactLabel(item: TaskStateItem): string {
  return String(item.label || item.path || item.ref || item.type || '产物')
}

function artifactType(item: TaskStateItem): string {
  const type = String(item.type || '')
  return ARTIFACT_TYPES[type] || type || '产物'
}

export function WorkbenchPanel({
  workspace,
  activeRun,
  events,
  activeSessionId,
  shareMemory,
  onToggleShareMemory,
  leases,
  onRevokeLease,
  searchOpen,
  onSearchClose,
  onOpenKnowledge,
  onExport,
  onClose,
}: WorkbenchPanelProps) {
  const [taskState, setTaskState] = useState<TaskStateInfo | null>(null)
  const [taskError, setTaskError] = useState('')
  const [errorOpen, setErrorOpen] = useState(false)
  const [documents, setDocuments] = useState<DocumentInfo[]>([])
  const [memories, setMemories] = useState<MemoryInfo[]>([])
  const [loadingProject, setLoadingProject] = useState(false)
  const [artifacts, setArtifacts] = useState<OpsRunArtifacts | null>(null)
  const [checkpoints, setCheckpoints] = useState<FileCheckpointInfo[]>([])
  const [runEvidence, setRunEvidence] = useState<RunEventInfo[]>([])
  const [filter, setFilter] = useState('')
  const searchRef = useRef<InputRef>(null)
  const [knowledgeQuery, setKnowledgeQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [hits, setHits] = useState<KnowledgeHit[]>([])
  const [preview, setPreview] = useState<PreviewState | null>(null)

  useEffect(() => {
    if (!searchOpen) {
      setFilter('')
      return
    }
    searchRef.current?.focus()
  }, [searchOpen])

  useEffect(() => {
    setTaskState(null)
    setTaskError('')
    setArtifacts(null)
    setCheckpoints([])
    setRunEvidence([])
    setKnowledgeQuery('')
    setHits([])
    setFilter('')
    setPreview(null)
  }, [activeSessionId])

  useEffect(() => {
    if (!activeSessionId) {
      setTaskState(null)
      return
    }
    let cancelled = false
    setTaskError('')
    void api
      .getTaskState(activeSessionId)
      .then((value) => {
        if (!cancelled) setTaskState(value)
      })
      .catch((error) => {
        if (!cancelled) setTaskError(`任务状态读取失败：${String(error)}`)
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, activeRun?.status, events.length])

  useEffect(() => {
    if (!activeSessionId) {
      setCheckpoints([])
      return
    }
    let cancelled = false
    void api
      .listFileCheckpoints(activeSessionId)
      .then((items) => {
        if (!cancelled) setCheckpoints(items)
      })
      .catch(() => {
        if (!cancelled) setCheckpoints([])
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, activeRun?.status, events.length])

  useEffect(() => {
    if (!activeRun) {
      setArtifacts(null)
      return
    }
    let cancelled = false
    void api
      .getRunArtifacts(activeRun.id)
      .then((value) => {
        if (!cancelled) setArtifacts(value)
      })
      .catch(() => {
        if (!cancelled) setArtifacts(null)
      })
    return () => {
      cancelled = true
    }
  }, [activeRun?.id, activeRun?.status])

  useEffect(() => {
    if (!activeRun) {
      setRunEvidence([])
      return
    }
    if (events.length > 0) {
      setRunEvidence(events)
      return
    }
    let cancelled = false
    void api
      .getRunEvents(activeRun.id)
      .then((value) => {
        if (!cancelled) setRunEvidence(value)
      })
      .catch(() => {
        if (!cancelled) setRunEvidence([])
      })
    return () => {
      cancelled = true
    }
  }, [activeRun?.id, events])

  useEffect(() => {
    if (!workspace) {
      setDocuments([])
      setMemories([])
      return
    }
    let cancelled = false
    setLoadingProject(true)
    void Promise.all([api.listDocuments(), api.listMemories(workspace.id)])
      .then(([allDocuments, memoryResult]) => {
        if (cancelled) return
        setDocuments(
          allDocuments.filter(
            (item) => !item.archived_at && item.workspace_id === workspace.id,
          ),
        )
        setMemories(memoryResult.items.filter((item) => item.status !== 'forgotten'))
      })
      .catch((error) => {
        if (!cancelled) setTaskError(`项目资料读取失败：${String(error)}`)
      })
      .finally(() => {
        if (!cancelled) setLoadingProject(false)
      })
    return () => {
      cancelled = true
    }
  }, [workspace])

  const searchKnowledge = async () => {
    if (!workspace || !knowledgeQuery.trim()) return
    setSearching(true)
    setTaskError('')
    try {
      setHits(await api.searchKnowledge(knowledgeQuery.trim(), 5, workspace.id))
    } catch (error) {
      setTaskError(`检索失败：${String(error)}`)
    } finally {
      setSearching(false)
    }
  }

  const closeSearch = () => {
    setFilter('')
    onSearchClose()
  }

  const openCheckpointDiff = async (checkpoint: FileCheckpointInfo) => {
    try {
      const result = await api.fileCheckpointDiff(checkpoint.id)
      setPreview({
        title: `Diff · ${checkpoint.path}`,
        content: result.diff || '（无差异）',
      })
    } catch (error) {
      message.error(`读取 diff 失败：${String(error)}`)
    }
  }

  const restoreCheckpoint = async (checkpoint: FileCheckpointInfo) => {
    try {
      await api.restoreFileCheckpoint(checkpoint.id)
      const items = await api.listFileCheckpoints(checkpoint.session_id)
      setCheckpoints(items)
      message.success('文件已回滚到检查点')
    } catch (error) {
      message.error(`回滚失败：${String(error)}`)
    }
  }

  const restoreBackup = async (backup: OpsRunArtifacts['backups'][number]) => {
    if (!workspace) return
    try {
      await api.requestOpsAction({
        workspace_id: workspace.id,
        server_id: backup.server_id,
        action: 'restore',
        backup_id: backup.id,
      })
      message.success('已提交恢复审批，请在审批卡中确认')
    } catch (error) {
      message.error(`提交恢复失败：${String(error)}`)
    }
  }

  const openRef = async (ref: string) => {
    try {
      const info = await api.getContextRef(ref)
      setPreview({ title: `输出原文 · ${ref}`, content: info.content || '（无内容）' })
    } catch (error) {
      message.error(`读取输出失败：${String(error)}`)
    }
  }

  const keyword = filter.trim().toLowerCase()
  const matches = (value: unknown) =>
    !keyword || String(value || '').toLowerCase().includes(keyword)

  const activeDecisions = useMemo(
    () =>
      (taskState?.decisions || []).filter(
        (item) => item.status !== 'superseded' && matches(item.text),
      ),
    [taskState?.decisions, keyword],
  )
  const activeConstraints = useMemo(
    () =>
      (taskState?.constraints || []).filter((item) => matches(itemText(item))),
    [taskState?.constraints, keyword],
  )
  const taskArtifacts = useMemo(
    () =>
      (taskState?.artifacts || []).filter(
        (item) =>
          matches(item.label) || matches(item.path) || matches(item.type),
      ),
    [taskState?.artifacts, keyword],
  )
  const coverage = useMemo(() => {
    const layers = new Map<string, { status: string; evidence: number; reason?: string }>()
    const gaps: Array<{ layer: string; reason: string }> = []
    for (const event of runEvidence) {
      const payload = event.payload || {}
      if (event.kind === 'investigation_layer') {
        const layer = String(payload.layer ?? '')
        if (!layer) continue
        layers.set(layer, {
          status: String(payload.status ?? 'unknown'),
          evidence: Number(payload.evidence ?? 0),
          ...(payload.reason ? { reason: String(payload.reason) } : {}),
        })
      } else if (event.kind === 'capability_gap') {
        const gap = {
          layer: String(payload.layer ?? ''),
          reason: String(payload.reason ?? ''),
        }
        if (gap.reason && !gaps.some((item) => item.layer === gap.layer && item.reason === gap.reason)) {
          gaps.push(gap)
        }
      }
    }
    return { layers, gaps }
  }, [runEvidence])
  const verifiedLayers = COVERAGE_LAYERS.filter(
    (layer) => coverage.layers.get(layer.id)?.status === 'verified',
  ).length
  const evidence = useMemo(() => {
    return runEvidence
      .filter(
        (event) => event.kind === 'tool_result' || event.kind === 'task_state_error',
      )
      .map((event, index) => {
        const payload = event.payload || {}
        const error = event.kind === 'task_state_error'
        const name = error
          ? 'TaskState 异常'
          : String(payload.name || payload.tool_name || '工具输出')
        const content = error
          ? String(payload.error || '')
          : String(payload.content || '')
        return {
          key: `${event.seq}-${index}`,
          name,
          ok: error ? false : Boolean(payload.ok ?? true),
          content,
          ref: payload.ref ? String(payload.ref) : '',
          size: Number(payload.size_bytes || 0),
          errorClass: String(payload.error_class || ''),
        }
      })
      .filter(
        (item) =>
          matches(item.name) || matches(item.content) || matches(item.errorClass),
      )
  }, [runEvidence, keyword])
  const visibleDocuments = useMemo(
    () => documents.filter((item) => matches(item.title)).slice(0, 6),
    [documents, keyword],
  )
  const visibleMemories = useMemo(
    () => memories.filter((item) => matches(item.content)).slice(0, 6),
    [memories, keyword],
  )

  const artifactCount =
    taskArtifacts.length +
    (artifacts?.backups.length ?? 0) +
    (artifacts?.changes.length ?? 0) +
    (artifacts?.files.length ?? 0) +
    checkpoints.length
  const factCount =
    activeDecisions.length + activeConstraints.length + documents.length + memories.length
  const evidenceCount = evidence.length

  return (
    <aside className="workbench-panel">
      <div className="workbench-panel-head">
        <span className="workbench-panel-title">任务资料</span>
        <span className="workbench-shortcut-hint" title="搜索任务资料">
          ⌘⇧F
        </span>
        <span className="workbench-panel-head-actions">
          <button
            type="button"
            className="workbench-panel-close"
            title="导出本会话 Markdown"
            aria-label="导出本会话"
            onClick={onExport}
          >
            <DownloadOutlined />
          </button>
          <button
            type="button"
            className="workbench-panel-close"
            title="收起面板（⌘J）"
            aria-label="收起面板"
            onClick={onClose}
          >
            <CloseOutlined />
          </button>
        </span>
      </div>

      <div className="workbench-panel-body">
        {searchOpen && (
          <div className="workbench-search-bar">
            <Input
              ref={searchRef}
              autoFocus
              allowClear
              size="small"
              className="workbench-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') closeSearch()
              }}
              placeholder="搜索任务资料…"
              prefix={<SearchOutlined />}
              suffix={
                <button
                  type="button"
                  className="workbench-search-close"
                  aria-label="关闭任务资料搜索"
                  onClick={closeSearch}
                >
                  <CloseOutlined />
                </button>
              }
            />
          </div>
        )}

        {taskError && (
          <div className={`workbench-issue${errorOpen ? ' is-open' : ''}`}>
            <button
              type="button"
              className="workbench-issue-line"
              onClick={() => setErrorOpen((value) => !value)}
            >
              <WarningOutlined />
              <span className="workbench-issue-label">
                {taskError.split('：')[0] || '资料读取异常'}
              </span>
              <span className="workbench-issue-more">
                {errorOpen ? '收起' : '详情'}
              </span>
            </button>
            {errorOpen && (
              <div className="workbench-issue-detail">{taskError}</div>
            )}
          </div>
        )}

        {!activeSessionId ? (
          <div className="workbench-empty">选择一个任务后查看资料</div>
        ) : (
          <>
            <section className="workbench-section workbench-stack-section">
              <div className="workbench-subhead">
                <span><HistoryOutlined /> 产物</span>
                <span>{artifactCount}</span>
              </div>
              <div className="workbench-subsection">
                <div className="workbench-subsection-scroll">
                  {taskArtifacts.length === 0 ? (
                    <div className="workbench-empty">暂无任务产物</div>
                  ) : (
                    taskArtifacts.map((item) => (
                      <div className="artifact-row" key={item.id || artifactLabel(item)}>
                        <Tag>{artifactType(item)}</Tag>
                        <span className="artifact-main" title={artifactLabel(item)}>
                          {artifactLabel(item)}
                        </span>
                        {item.server ? <small>{item.server}</small> : null}
                        <Button
                          type="link"
                          size="small"
                          onClick={() =>
                            setPreview({
                              title: artifactLabel(item),
                              content: JSON.stringify(item, null, 2),
                            })
                          }
                        >
                          查看
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {artifacts?.backups.length ? (
                <div className="workbench-subsection">
                  <div className="workbench-subhead">
                    <span>本次备份</span>
                    <span>{artifacts.backups.length}</span>
                  </div>
                  <div className="workbench-subsection-scroll">
                    {artifacts.backups.map((backup) => (
                      <div className="artifact-row" key={backup.id}>
                        <span className="artifact-main" title={backup.source_path}>
                          {backup.server_id} · {backup.source_path}
                        </span>
                        <small>
                          v{backup.version} · {(backup.size_bytes / 1024).toFixed(1)} KB
                        </small>
                        <Button
                          type="link"
                          size="small"
                          onClick={() => void restoreBackup(backup)}
                        >
                          恢复
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {artifacts?.changes.length ? (
                <div className="workbench-subsection">
                  <div className="workbench-subhead">
                    <span>本次变更</span>
                    <span>{artifacts.changes.length}</span>
                  </div>
                  <div className="workbench-subsection-scroll">
                    {artifacts.changes.map((change) => (
                      <div className="artifact-row" key={change.id}>
                        <span className="artifact-main" title={change.title}>
                          {change.title}
                        </span>
                        <Tag color={change.status === 'completed' ? 'green' : 'blue'}>
                          {change.status}
                        </Tag>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {artifacts?.files.length ? (
                <div className="workbench-subsection">
                  <div className="workbench-subhead">
                    <span>文件操作</span>
                    <span>{artifacts.files.length}</span>
                  </div>
                  <div className="workbench-subsection-scroll">
                    {artifacts.files.map((file) => (
                      <div className="artifact-row" key={file.id}>
                        <span className="artifact-main" title={file.path}>
                          {file.server_id} · {file.operation} · {file.path}
                        </span>
                        <small>{file.status}</small>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="workbench-subsection">
                <div className="workbench-subhead">
                  <span>文件检查点</span>
                  <span>{checkpoints.length}</span>
                </div>
                <div className="workbench-subsection-scroll">
                  {checkpoints.length === 0 ? (
                    <div className="workbench-empty">暂无文件检查点</div>
                  ) : (
                    checkpoints.map((checkpoint) => (
                      <div className="artifact-row" key={checkpoint.id}>
                        <Tag color={checkpoint.status === 'restored' ? 'default' : 'blue'}>
                          {checkpoint.operation}
                        </Tag>
                        <span className="artifact-main" title={checkpoint.path}>
                          {checkpoint.path}
                        </span>
                        <small>{checkpoint.status === 'restored' ? '已回滚' : ''}</small>
                        <Button
                          type="link"
                          size="small"
                          onClick={() => void openCheckpointDiff(checkpoint)}
                        >
                          查看 diff
                        </Button>
                        {checkpoint.status === 'available' ? (
                          <Popconfirm
                            title="回滚到写入前的文件内容？"
                            description="如果文件已被后续修改，回滚会被拒绝。"
                            okText="回滚"
                            cancelText="取消"
                            onConfirm={() => void restoreCheckpoint(checkpoint)}
                          >
                            <Button type="link" size="small" danger>
                              回滚
                            </Button>
                          </Popconfirm>
                        ) : null}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </section>

            <section className="workbench-section workbench-stack-section">
              <div className="workbench-subhead">
                <span><ReadOutlined /> 事实</span>
                <span>{factCount}</span>
              </div>

              <div className="workbench-subsection">
                <div className="workbench-subsection-scroll">
                  {activeDecisions.length === 0 && activeConstraints.length === 0 ? (
                    <div className="workbench-empty">暂无已确认事实</div>
                  ) : (
                    <>
                      {activeConstraints.map((item, index) => (
                        <div className="artifact-row" key={`constraint-${index}`}>
                          <Tag color="orange">约束</Tag>
                          <span className="artifact-main">{itemText(item)}</span>
                        </div>
                      ))}
                      {activeDecisions.map((item) => (
                        <div className="artifact-row" key={item.id || item.text}>
                          <Tag color={item.kind === 'approval' ? 'blue' : 'purple'}>
                            {item.kind === 'approval' ? '审批' : '决策'}
                          </Tag>
                          <span className="artifact-main">{item.text}</span>
                          <small>{item.source === 'manual' ? '手动' : '自动'}</small>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              </div>

              {leases.length > 0 && (
                <div className="workbench-subsection">
                  <div className="workbench-subhead">
                    <span>当前授权</span>
                    <span>{leases.length}</span>
                  </div>
                  <div className="workbench-subsection-scroll">
                    {leases.map((lease) => (
                      <div className="artifact-row" key={lease.id}>
                        <Tag color="blue">授权</Tag>
                        <span className="artifact-main" title={lease.label}>
                          {lease.label}
                        </span>
                        <small>{lease.expires_at ? `至 ${lease.expires_at}` : ''}</small>
                        <Button
                          type="link"
                          size="small"
                          danger
                          onClick={() => onRevokeLease(lease.id)}
                        >
                          撤销
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="workbench-share-memory">
                <Switch
                  size="small"
                  checked={shareMemory}
                  onChange={onToggleShareMemory}
                />
                <span>本会话参与项目记忆</span>
              </div>
              <div className="workbench-subsection">
                <div className="workbench-subhead">
                  <span><BookOutlined /> 项目知识</span>
                  <Button
                    type="link"
                    size="small"
                    onClick={() => onOpenKnowledge('documents')}
                  >
                    全部文档
                  </Button>
                </div>
                <div className="workbench-knowledge-search">
                  <Input
                    allowClear
                    value={knowledgeQuery}
                    onChange={(event) => {
                      setKnowledgeQuery(event.target.value)
                      if (!event.target.value.trim()) setHits([])
                    }}
                    onPressEnter={() => void searchKnowledge()}
                    placeholder="搜索项目及全局知识…"
                    suffix={
                      <button
                        type="button"
                        className="workbench-knowledge-search-btn"
                        aria-label="搜索项目知识"
                        disabled={!knowledgeQuery.trim() || searching}
                        onClick={() => void searchKnowledge()}
                      >
                        {searching ? <LoadingOutlined spin /> : <SearchOutlined />}
                      </button>
                    }
                  />
                </div>
                <div className="workbench-subsection-scroll">
                  {hits.map((hit) => (
                    <button
                      type="button"
                      className="workbench-list-item"
                      key={hit.chunk_id}
                      onClick={() => setPreview({ title: hit.title, content: hit.content })}
                    >
                      <FileTextOutlined /> <span>{hit.title}</span>
                      <small>查看片段</small>
                    </button>
                  ))}
                  {loadingProject ? (
                    <div className="workbench-loading"><Spin size="small" /></div>
                  ) : (
                    <>
                      {visibleDocuments.map((item) => (
                        <button
                          className="workbench-list-item"
                          type="button"
                          key={item.id}
                          onClick={() => onOpenKnowledge('documents')}
                        >
                          <FileTextOutlined /> <span>{item.title}</span>
                        </button>
                      ))}
                      {visibleMemories.map((item) => (
                        <button
                          className="workbench-list-item"
                          type="button"
                          key={item.id}
                          onClick={() => onOpenKnowledge('memory')}
                        >
                          <ReadOutlined /> <span>{item.content}</span>
                        </button>
                      ))}
                      {visibleDocuments.length === 0 && visibleMemories.length === 0 && (
                        <div className="workbench-empty">
                          {workspace ? '暂无项目知识' : '绑定工作区后查看项目知识'}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            </section>

            <section className="workbench-section workbench-stack-section">
              <div className="workbench-subhead">
                <span><LinkOutlined /> 证据</span>
                <span>{evidenceCount}</span>
              </div>
              <div className="workbench-section-scroll">
                {coverage.layers.size > 0 || coverage.gaps.length > 0 ? (
                  <div className="workbench-coverage">
                    <div className="workbench-subhead">
                      <span>层覆盖</span>
                      <span>{verifiedLayers}/6</span>
                    </div>
                    {COVERAGE_LAYERS.map((layer) => {
                      const entry = coverage.layers.get(layer.id)
                      const status = entry?.status ?? 'missing'
                      const color =
                        status === 'verified'
                          ? 'green'
                          : status === 'unknown'
                            ? 'orange'
                            : 'default'
                      const label =
                        status === 'verified'
                          ? '已验证'
                          : status === 'unknown'
                            ? '未知'
                            : status === 'not_applicable'
                              ? '不适用'
                              : '未覆盖'
                      return (
                        <div className="artifact-row" key={layer.id}>
                          <Tag color={color}>{label}</Tag>
                          <span className="artifact-main">
                            {layer.id} {layer.label}
                          </span>
                          {entry ? <small>{entry.evidence} 条证据</small> : null}
                        </div>
                      )
                    })}
                    {coverage.gaps.map((gap, index) => (
                      <div className="artifact-row" key={`gap-${index}`}>
                        <Tag color="red">能力缺口</Tag>
                        <span className="artifact-main" title={gap.reason}>
                          {gap.reason.slice(0, 160)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
                {evidence.length === 0 ? (
                  <div className="workbench-empty">当前运行暂无工具证据</div>
                ) : (
                  evidence.map((item) => (
                    <div className="artifact-row" key={item.key}>
                      <Tag color={item.ok ? 'green' : 'red'}>{item.name}</Tag>
                      <span className="artifact-main" title={item.content}>
                        {item.content
                          ? item.content.slice(0, 180)
                          : item.ref
                            ? `输出引用 ${item.ref}`
                            : '（无输出）'}
                      </span>
                      {item.size > 0 ? (
                        <small>{(item.size / 1024).toFixed(1)} KB</small>
                      ) : null}
                      {item.ref ? (
                        <Button
                          type="link"
                          size="small"
                          onClick={() => void openRef(item.ref)}
                        >
                          完整输出
                        </Button>
                      ) : item.content ? (
                        <Button
                          type="link"
                          size="small"
                          onClick={() =>
                            setPreview({ title: item.name, content: item.content })
                          }
                        >
                          查看
                        </Button>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            </section>
          </>
        )}
      </div>

      {preview && (
        <Modal
          open
          title={preview.title}
          onCancel={() => setPreview(null)}
          footer={null}
          width={700}
        >
          <pre className="code" style={{ maxHeight: 400, overflow: 'auto' }}>
            {preview.content || '（无内容）'}
          </pre>
        </Modal>
      )}
    </aside>
  )
}
