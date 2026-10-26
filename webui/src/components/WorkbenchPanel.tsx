import { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Empty, Input, Modal, Spin, Tag } from 'antd'
import {
  BookOutlined,
  CloudServerOutlined,
  CloseOutlined,
  DownloadOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  LoadingOutlined,
  ReadOutlined,
  RightOutlined,
  SearchOutlined,
  ThunderboltFilled,
  WarningOutlined,
} from '@ant-design/icons'

import {
  api,
  type AttachmentInfo,
  type KnowledgeHit,
  type MemoryInfo,
  type RunEventInfo,
  type RunInfo,
  type ServerTargetInfo,
  type WorkspaceInfo,
} from '../api'
import { STATUS_COLOR, STATUS_TEXT, formatTime } from '../status'
import { ContextRefButton, Timeline } from './Timeline'

export type WorkbenchPanelTab = 'project' | 'run' | 'files'

interface WorkbenchPanelProps {
  tab: WorkbenchPanelTab
  onTabChange: (tab: WorkbenchPanelTab) => void
  workspace: WorkspaceInfo | null
  environment: ServerTargetInfo | null
  runs: RunInfo[]
  activeRun: RunInfo | null
  events: RunEventInfo[]
  attachments: AttachmentInfo[]
  deciding: string | null
  onDecide: (
    approvalId: string,
    decision: 'approved' | 'rejected',
    leaseMinutes?: number,
  ) => void
  onSelectRun: (run: RunInfo) => void
  onLaunchWorkspace: (folderIndex?: number) => void
  onLaunchEnvironment: (action: 'ssh' | 'sftp') => void
  onOpenKnowledge: (tab?: 'documents' | 'search' | 'memory') => void
  onOpenWorkspace: () => void
  onExport: () => void
  onClose: () => void
}

export function WorkbenchPanel({
  tab,
  onTabChange,
  workspace,
  environment,
  runs,
  activeRun,
  events,
  attachments,
  deciding,
  onDecide,
  onSelectRun,
  onLaunchWorkspace,
  onLaunchEnvironment,
  onOpenKnowledge,
  onOpenWorkspace,
  onExport,
  onClose,
}: WorkbenchPanelProps) {
  const [documents, setDocuments] = useState<
    Array<{ id: string; title: string; workspace_id: string | null }>
  >([])
  const [memories, setMemories] = useState<MemoryInfo[]>([])
  const [loadingProject, setLoadingProject] = useState(false)
  const [projectError, setProjectError] = useState('')
  const [memoryCounts, setMemoryCounts] = useState<Record<string, number>>({})
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [hits, setHits] = useState<KnowledgeHit[]>([])
  const [preview, setPreview] = useState<{ title: string; content: string } | null>(null)

  useEffect(() => { setQuery(''); setHits([]); setPreview(null) }, [workspace?.id])

  const search = async () => {
    if (!workspace || !query.trim()) return
    setSearching(true)
    setProjectError('')
    try {
      setHits(await api.searchKnowledge(query.trim(), 5, workspace.id))
    } catch (error) {
      setProjectError(`检索失败：${String(error)}`)
    } finally {
      setSearching(false)
    }
  }

  useEffect(() => {
    if (tab !== 'project' || !workspace) {
      setDocuments([])
      setMemories([])
      return
    }
    let cancelled = false
    setLoadingProject(true)
    setProjectError('')
    void Promise.all([
      api.listDocuments(),
      api.listMemories(workspace.id),
    ])
      .then(([allDocuments, memoryResult]) => {
        if (cancelled) return
        setDocuments(
          allDocuments.filter(
            (item) => !item.archived_at && item.workspace_id === workspace.id,
          ),
        )
        setMemories(memoryResult.items.filter((item) => item.status !== 'forgotten'))
        setMemoryCounts(memoryResult.status_counts)
      })
      .catch((error) => {
        if (!cancelled) setProjectError(`项目知识读取失败：${String(error)}`)
      })
      .finally(() => {
        if (!cancelled) setLoadingProject(false)
      })
    return () => {
      cancelled = true
    }
  }, [tab, workspace])

  const activeMemoryCount = Number(memoryCounts.active || 0)
  const conflictCount = Number(memoryCounts.conflict || 0)
  const memoryTotal = activeMemoryCount + conflictCount

  const refs = useMemo(
    () =>
      events
        .filter((event) => event.kind === 'tool_result' && event.payload.ref)
        .map((event) => ({
          id: String(event.payload.ref),
          tool: String(event.payload.tool ?? event.payload.name ?? '工具输出'),
          size: Number(event.payload.size_bytes) || 0,
        })),
    [events],
  )

  return (
    <aside className="workbench-panel">
      <div className="workbench-panel-tabs" role="tablist">
        {([
          ['project', '项目'],
          ['run', '运行'],
          ['files', '文件'],
        ] as const).map(([key, label]) => (
          <button
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={tab === key ? 'is-active' : ''}
            key={key}
            onClick={() => onTabChange(key)}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          className="workbench-panel-close"
          title="收起面板（⌘J）"
          aria-label="收起面板"
          onClick={onClose}
        >
          <CloseOutlined />
        </button>
      </div>

      <div className="workbench-panel-body">
        {tab === 'project' && (
          <>
            <section className="workbench-section">
              <header>
                <span><FolderOpenOutlined /> 工作区目录</span>
                <Button type="link" size="small" onClick={onOpenWorkspace}>管理</Button>
              </header>
              {workspace ? (
                workspace.folders.map((folder, index) => (
                  <div className="workbench-resource" key={folder}>
                    <div className="workbench-resource-main">
                      <strong>{folder.split('/').filter(Boolean).pop() || folder}</strong>
                      <span title={folder}>{folder}</span>
                    </div>
                    <Button size="small" onClick={() => onLaunchWorkspace(index)}>打开</Button>
                  </div>
                ))
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前会话未绑定工作区" />
              )}
            </section>

            <section className="workbench-section">
              <header><span><CloudServerOutlined /> 当前环境</span></header>
              {environment ? (
                <div className="workbench-resource">
                  <div className="workbench-resource-main">
                    <strong>{environment.name || environment.alias}</strong>
                    <span>
                      {environment.ssh_user ? `${environment.ssh_user}@` : ''}
                      {environment.address || environment.alias}:{environment.ssh_port}
                    </span>
                  </div>
                  <div className="workbench-resource-actions">
                    <Button size="small" onClick={() => onLaunchEnvironment('ssh')}>SSH</Button>
                    <Button size="small" onClick={() => onLaunchEnvironment('sftp')}>SFTP</Button>
                  </div>
                </div>
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前会话未选择环境" />
              )}
            </section>

            <section className="workbench-section workbench-knowledge-section">
              <header>
                <span className="workbench-knowledge-heading">
                  <BookOutlined /> 项目知识
                  {workspace && !loadingProject && (
                    <span className="workbench-knowledge-count">
                      {documents.length} 文档
                      <i />
                      {memoryTotal} 记忆
                    </span>
                  )}
                </span>
                <Button type="link" size="small" onClick={() => onOpenKnowledge('documents')}>全部文档</Button>
              </header>
              {loadingProject ? (
                <div className="workbench-loading"><Spin size="small" /></div>
              ) : workspace ? (
                <>
                  <div className="workbench-knowledge-search">
                    <Input
                      allowClear
                      value={query}
                      onChange={(event) => {
                        setQuery(event.target.value)
                        if (!event.target.value.trim()) setHits([])
                      }}
                      onPressEnter={() => void search()}
                      placeholder="搜索项目及全局知识…"
                      suffix={
                        <button
                          type="button"
                          className="workbench-knowledge-search-btn"
                          aria-label="搜索项目知识"
                          disabled={!query.trim() || searching}
                          onClick={() => void search()}
                        >
                          {searching ? <LoadingOutlined spin /> : <SearchOutlined />}
                        </button>
                      }
                    />
                  </div>
                  {projectError && <Alert type="error" showIcon message={projectError} />}
                  {hits.map((hit) => (
                    <button type="button" className="workbench-list-item" key={hit.chunk_id} onClick={() => setPreview({ title: hit.title, content: hit.content })}>
                      <FileTextOutlined /><span>{hit.title}</span><small>查看片段</small>
                    </button>
                  ))}
                  {documents.slice(0, 3).map((item) => (
                    <button className="workbench-list-item" type="button" key={item.id} onClick={() => onOpenKnowledge('documents')}>
                      <FileTextOutlined /> <span>{item.title}</span>
                    </button>
                  ))}
                  {activeMemoryCount > 0 && (
                    <button className="workbench-knowledge-entry" type="button" onClick={() => onOpenKnowledge('memory')}>
                      <span className="workbench-knowledge-entry-icon"><ReadOutlined /></span>
                      <span className="workbench-knowledge-entry-title">项目记忆</span>
                      <RightOutlined className="workbench-knowledge-entry-chevron" />
                    </button>
                  )}
                  {conflictCount > 0 && (
                    <button className="workbench-knowledge-entry is-warning" type="button" onClick={() => onOpenKnowledge('memory')}>
                      <span className="workbench-knowledge-entry-icon"><WarningOutlined /></span>
                      <span className="workbench-knowledge-entry-title">{conflictCount} 条冲突待确认</span>
                      <RightOutlined className="workbench-knowledge-entry-chevron" />
                    </button>
                  )}
                  {documents.length === 0 && activeMemoryCount === 0 && conflictCount === 0 && (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无项目知识" />
                  )}
                </>
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="绑定工作区后查看项目知识" />
              )}
            </section>
          </>
        )}

        {tab === 'run' && (
          <>
            <section className="workbench-section run-list-section">
              <header><span><ThunderboltFilled /> 本会话运行</span><Tag>{runs.length}</Tag></header>
              <div className="workbench-run-list">
                {runs.map((run, index) => (
                  <button
                    type="button"
                    className={`workbench-run-item ${activeRun?.id === run.id ? 'is-active' : ''}`}
                    key={run.id}
                    onClick={() => onSelectRun(run)}
                  >
                    <span className="workbench-run-index">#{runs.length - index}</span>
                    <span className="workbench-run-question">{run.question || '自动续跑'}</span>
                    <Tag color={STATUS_COLOR[run.status]}>{STATUS_TEXT[run.status] || run.status}</Tag>
                    <small>{formatTime(run.started_at || run.created_at)}</small>
                  </button>
                ))}
              </div>
            </section>
            <section className="workbench-section run-detail-section">
              <header>
                <span>运行详情</span>
                {activeRun && <Tag color={STATUS_COLOR[activeRun.status]}>{STATUS_TEXT[activeRun.status] || activeRun.status}</Tag>}
              </header>
              {activeRun ? (
                <Timeline events={events} onDecide={onDecide} deciding={deciding} />
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无运行" />
              )}
            </section>
          </>
        )}

        {tab === 'files' && (
          <>
            <section className="workbench-section">
              <header><span><FileTextOutlined /> 会话附件</span><Tag>{attachments.length}</Tag></header>
              {attachments.map((attachment) => (
                <a
                  className="workbench-list-item"
                  key={attachment.id}
                  href={api.attachmentDownloadUrl(attachment.id)}
                  download={attachment.filename}
                >
                  <FileTextOutlined /><span>{attachment.filename}</span>
                  <small>{(attachment.size / 1024).toFixed(1)} KB</small>
                </a>
              ))}
              {attachments.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无附件" />}
            </section>
            <section className="workbench-section">
              <header><span>大输出引用</span><Tag>{refs.length}</Tag></header>
              {refs.map((ref) => (
                <div className="workbench-resource" key={ref.id}>
                  <ContextRefButton refId={ref.id} sizeBytes={ref.size} />
                </div>
              ))}
              {refs.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前运行暂无大输出" />}
            </section>
            <Button block icon={<DownloadOutlined />} onClick={onExport}>导出本会话 Markdown</Button>
          </>
        )}
      </div>
      {preview && (
        <Modal open title={preview.title} onCancel={() => setPreview(null)} footer={null} width={700}>
          <pre className="code" style={{ maxHeight: 400, overflow: 'auto' }}>{preview.content || '（无内容）'}</pre>
        </Modal>
      )}
    </aside>
  )
}
