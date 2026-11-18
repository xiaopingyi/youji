import {
  Fragment,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import {
  Button,
  Drawer,
  Empty,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tooltip,
  message,
} from 'antd'
import {
  BookOutlined,
  CloudServerOutlined,
  LineChartOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  ScheduleOutlined,
  SettingOutlined,
  SwapOutlined,
} from '@ant-design/icons'

import { fetchText } from './ops/shared'
import { composeServerMarkdown, isServerSectionCategory, sortServerSections } from './wiki-sections'

const loadWikiSection = () => import('./WikiDocsPanel')
const loadDataSourceSection = () => import('./DataSourceSection')
const loadChangeSection = () => import('./ChangeSection')
const loadAgentSection = () => import('./AgentSection')
const loadChecksSection = () => import('./ops/ChecksSection')
const loadMonitoringSection = () => import('./ops/MonitoringSection')
const loadServersSection = () => import('./ops/ServersSection')
const loadJobsSection = () => import('./ops/JobsSection')
const loadBackupsSection = () => import('./ops/BackupsSection')
const loadReportsSection = () => import('./ops/ReportsSection')

const WikiDocsPanel = lazy(() =>
  loadWikiSection().then((module) => ({ default: module.WikiDocsPanel })),
)
const DataSourceSection = lazy(() =>
  loadDataSourceSection().then((module) => ({
    default: module.DataSourceSection,
  })),
)
const ChangeSection = lazy(() =>
  loadChangeSection().then((module) => ({ default: module.ChangeSection })),
)
const AgentSection = lazy(() =>
  loadAgentSection().then((module) => ({ default: module.AgentSection })),
)
const ChecksSection = lazy(() =>
  loadChecksSection().then((module) => ({ default: module.ChecksSection })),
)
const MonitoringSection = lazy(() =>
  loadMonitoringSection().then((module) => ({
    default: module.MonitoringSection,
  })),
)
const ServersSection = lazy(() =>
  loadServersSection().then((module) => ({ default: module.ServersSection })),
)
const JobsSection = lazy(() =>
  loadJobsSection().then((module) => ({ default: module.JobsSection })),
)
const ReportsSection = lazy(() =>
  loadReportsSection().then((module) => ({ default: module.ReportsSection })),
)
const BackupsSection = lazy(() =>
  loadBackupsSection().then((module) => ({ default: module.BackupsSection })),
)

import {
  api,
  type OpsJobInfo,
  type OpsResourceInfo,
  type OpsWikiPageDetail,
  type OpsWikiPageInfo,
  type ServerTargetInfo,
  type WorkspaceInfo,
} from '../api'
import { formatTime } from '../status'


/* 运维页的二级导航：按「我有什么 / 出了什么 / 我做了什么」三段来分，
   分组名用动词性的「观测」「处置」而不是抽象名词，备份归处置、报表归观测，
   每个组至少两条，避免出现只有一个条目的组标题（标题比内容还重）。
   高频的「任务」是横切的运行日志，不进分组，钉在导航底部。 */
export type OpsSection =
  | 'servers'
  | 'wiki'
  | 'monitoring'
  | 'checks'
  | 'reports'
  | 'changes'
  | 'auto-remediation'
  | 'backups'
  | 'data-sources'
  | 'agent'
  | 'jobs'

/* 悬停导航时预取对应分块，点进去时基本已经就绪 */
const SECTION_PRELOAD: Partial<Record<OpsSection, () => Promise<unknown>>> = {
  servers: loadServersSection,
  wiki: loadWikiSection,
  monitoring: loadMonitoringSection,
  checks: loadChecksSection,
  changes: loadChangeSection,
  jobs: loadJobsSection,
}

interface OpsNavItem {
  key: OpsSection
  label: string
  icon: ReactNode
  /* 一句话说明这一页在回答什么问题，作为 title 与读屏辅助 */
  hint: string
}

const OPS_NAV: Array<{ title: string; items: OpsNavItem[] }> = [
  {
    title: '主要',
    items: [
      {
        key: 'servers',
        label: '服务器',
        icon: <CloudServerOutlined />,
        hint: '主机、数据库与被控端；健康状态一览',
      },
      {
        key: 'wiki',
        label: 'Wiki',
        icon: <BookOutlined />,
        hint: '按主机沉淀的运维档案',
      },
      {
        key: 'monitoring',
        label: '监控',
        icon: <LineChartOutlined />,
        hint: '采样、告警、趋势与报表',
      },
      {
        key: 'checks',
        label: '巡检',
        icon: <SafetyCertificateOutlined />,
        hint: '安全基线与故障征兆的规则检查',
      },
      {
        key: 'changes',
        label: '变更与回滚',
        icon: <SwapOutlined />,
        hint: '文件备份、变更记录与回滚',
      },
    ],
  },
]

interface Props {
  open: boolean
  onClose: () => void
  section: OpsSection
  onSectionChange: (section: OpsSection) => void
  workspaces: WorkspaceInfo[]
  defaultWorkspaceId: string | null
  projects: ServerTargetInfo[]
  onOpenSession?: (sessionId: string) => void | Promise<void>
  /* 配置类动作统一收口到设置中心，页内只留一个入口 */
  onOpenConnections?: () => void
  /* 侧栏收起后，展开入口跟随当前视图的页头，不额外占用内容空间 */
  sidebarCollapsed?: boolean
  onExpandSidebar?: () => void
}

/* ---- 枚举值中文化 ----
 * 后端把状态、级别、任务类型都以下划线英文枚举返回，之前直接 render 到界面上，
 * 于是「监控」页会出现 firing / open、「任务」页出现 scan / failed。
 * 运维同学不需要认识这些内部值，统一在这里翻译成中文，
 * 保留原始值作为 title，排查问题时仍能拿到原始枚举。 */






export function OpsPage({
  open,
  onClose,
  section,
  onSectionChange,
  workspaces,
  defaultWorkspaceId,
  projects,
  onOpenSession,
  onOpenConnections,
  sidebarCollapsed,
  onExpandSidebar,
}: Props) {
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)

  /* 跟随应用当前工作区，避免每次打开都要重新选一遍 */
  useEffect(() => {
    if (open && defaultWorkspaceId) setWorkspaceId(defaultWorkspaceId)
  }, [open, defaultWorkspaceId])

  const [resources, setResources] = useState<OpsResourceInfo[]>([])
  const [pages, setPages] = useState<OpsWikiPageInfo[]>([])
  const [selectedPage, setSelectedPage] = useState<string | null>(null)
  const [pageDetail, setPageDetail] = useState<OpsWikiPageDetail | null>(null)
  const [serverSections, setServerSections] = useState<OpsWikiPageDetail[]>([])
  const [detailNonce, setDetailNonce] = useState(0)
  const [note, setNote] = useState('')
  const [jobs, setJobs] = useState<OpsJobInfo[]>([])
  const [jobsDrawerOpen, setJobsDrawerOpen] = useState(false)
  const [serverTab, setServerTab] = useState<'hosts' | 'databases' | 'agent'>('hosts')
  const [monitoringView, setMonitoringView] = useState<'overview' | 'reports'>('overview')
  const [changeView, setChangeView] = useState<'changes' | 'backups'>('changes')
  const [monitoringSummary, setMonitoringSummary] = useState<{
    alerts: number
    critical: boolean
  } | null>(null)

  useEffect(() => {
    setMonitoringSummary(null)
  }, [workspaceId])
  const [wikiSearch, setWikiSearch] = useState('')
  const [wikiResults, setWikiResults] = useState<OpsWikiPageInfo[] | null>(null)
  const [versionPage, setVersionPage] = useState<OpsWikiPageDetail | null>(null)
  const [versionContent, setVersionContent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [jobLoading, setJobLoading] = useState(false)

  useEffect(() => {
    if (!open) return
    setWorkspaceId((current) => current || defaultWorkspaceId || workspaces[0]?.id || null)
  }, [open, defaultWorkspaceId, workspaces])

  const loadWorkspace = useCallback(async () => {
    if (!workspaceId) {
      setResources([])
      setPages([])
      setJobs([])
      return
    }
    setLoading(true)
    try {
      const [nextResources, nextPages, nextJobs] = await Promise.all([
        api.listProjectResources(workspaceId),
        api.listWikiPages(workspaceId),
        api.listJobs(workspaceId, 20),
      ])
      setResources(nextResources)
      setPages(nextPages)
      setJobs(nextJobs)
      setSelectedPage((current) => {
        if (current && !nextPages.some((item) => item.id === current)) {
          setPageDetail(null)
          return null
        }
        return current
      })
    } catch (error) {
      message.error(`加载运维数据失败：${String(error)}`)
    } finally {
      setLoading(false)
    }
  }, [workspaceId])

  useEffect(() => {
    if (open) void loadWorkspace()
  }, [open, loadWorkspace])



  /* 服务器页由同一台机器的八类页面拼成；只取兄弟页 ID，避免列表刷新时重置未保存的备注 */
  const sectionKey = useMemo(() => {
    const selected = pages.find((item) => item.id === selectedPage)
    if (!selected || selected.scope_type !== 'server' || !isServerSectionCategory(selected.category)) {
      return ''
    }
    return pages
      .filter(
        (item) =>
          item.scope_type === 'server' &&
          item.scope_id === selected.scope_id &&
          item.id !== selected.id &&
          isServerSectionCategory(item.category),
      )
      .map((item) => item.id)
      .sort()
      .join(',')
  }, [pages, selectedPage])

  useEffect(() => {
    if (!selectedPage) {
      setPageDetail(null)
      setServerSections([])
      return
    }
    let alive = true
    const siblingIds = sectionKey ? sectionKey.split(',') : []
    Promise.all([
      api.getWikiPage(selectedPage),
      Promise.all(siblingIds.map((id) => api.getWikiPage(id))),
    ])
      .then(([detail, siblings]) => {
        if (!alive) return
        setPageDetail(detail)
        setNote(detail.note_md || '')
        setServerSections(
          detail.scope_type === 'server' && isServerSectionCategory(detail.category)
            ? sortServerSections([detail, ...siblings])
            : [],
        )
      })
      .catch((error) => message.error(`读取 Wiki 页面失败：${String(error)}`))
    return () => {
      alive = false
    }
  }, [selectedPage, sectionKey, detailNonce])

  const submitScan = useCallback(
    async (serverId?: string) => {
      if (!workspaceId) return
      setJobLoading(true)
      try {
        await api.scanProject(workspaceId, {
          servers: serverId ? [serverId] : [],
          mode: 'quick',
        })
        message.success('已提交只读采集任务')
        await loadWorkspace()
        setJobsDrawerOpen(true)
      } catch (error) {
        message.error(`提交任务失败：${String(error)}`)
      } finally {
        setJobLoading(false)
      }
    },
    [workspaceId, loadWorkspace, onSectionChange],
  )

  /* 分区组件用 memo 隔离渲染，回调必须保持引用稳定 */
  const refreshJobs = useCallback(() => {
    void loadWorkspace()
  }, [loadWorkspace])

  const scanAll = useCallback(() => {
    void submitScan()
  }, [submitScan])

  const openServers = useCallback(
    () => onSectionChange('servers'),
    [onSectionChange],
  )

  const openJobs = useCallback(() => setJobsDrawerOpen(true), [])

  const openWiki = useCallback(
    () => onSectionChange('wiki'),
    [onSectionChange],
  )

  const scanServer = useCallback(
    (serverId: string) => {
      void submitScan(serverId)
    },
    [submitScan],
  )

  const handleMonitoringSummary = useCallback(
    (summary: { alerts: number; critical: boolean } | null) =>
      setMonitoringSummary(summary),
    [],
  )

  const saveNote = async () => {
    if (!pageDetail) return
    try {
      await api.updateWikiNote(pageDetail.id, note)
      message.success('备注已保存')
      const detail = await api.getWikiPage(pageDetail.id)
      setPageDetail(detail)
    } catch (error) {
      message.error(`保存备注失败：${String(error)}`)
    }
  }


  const searchWiki = async () => {
    if (!workspaceId || !wikiSearch.trim()) {
      setWikiResults(null)
      return
    }
    try {
      setWikiResults(await api.searchWiki(workspaceId, wikiSearch.trim()))
    } catch (error) {
      message.error(`搜索 Wiki 失败：${String(error)}`)
    }
  }

  const exportWiki = async () => {
    if (!pageDetail) return
    try {
      const serverView = serverSections.length > 0
      const content = serverView
        ? composeServerMarkdown(pageDetail.scope_id, serverSections, pageDetail.note_md || '')
        : await fetchText(`/api/ops/wiki/pages/${encodeURIComponent(pageDetail.id)}/export`)
      const title = serverView ? pageDetail.scope_id : pageDetail.title
      const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${title.replace(/[\\/:*?"<>|]/g, ' ')}.md`
      link.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      message.error(`导出失败：${String(error)}`)
    }
  }

  const openVersions = async (pageId: string) => {
    try {
      setVersionContent(null)
      setVersionPage(await api.getWikiPage(pageId))
    } catch (error) {
      message.error(`读取版本历史失败：${String(error)}`)
    }
  }

  const reloadVersionPage = async () => {
    if (!versionPage) return
    setVersionPage(await api.getWikiPage(versionPage.id))
    setDetailNonce((value) => value + 1)
  }

  const viewVersion = async (version: number) => {
    if (!versionPage) return
    try {
      const detail = await api.getWikiVersion(versionPage.id, version)
      setVersionContent(detail.content_md)
    } catch (error) {
      message.error(`读取版本失败：${String(error)}`)
    }
  }

  const rollbackVersion = async (version: number) => {
    if (!versionPage) return
    try {
      await api.rollbackWikiVersion(versionPage.id, version)
      message.success(`已恢复到 v${version}`)
      setVersionContent(null)
      await reloadVersionPage()
      await loadWorkspace()
    } catch (error) {
      message.error(`恢复版本失败：${String(error)}`)
    }
  }

  const pinVersion = async (version: number, pinned: boolean) => {
    if (!versionPage) return
    try {
      await api.pinWikiVersion(versionPage.id, version, pinned)
      await reloadVersionPage()
    } catch (error) {
      message.error(`更新版本 pin 失败：${String(error)}`)
    }
  }



  const wikiContent = (
    <WikiDocsPanel
      workspaceId={workspaceId}
      pages={pages}
      resources={resources}
      selectedPageId={selectedPage}
      pageDetail={pageDetail}
      serverSections={serverSections}
      note={note}
      searchValue={wikiSearch}
      searchResults={wikiResults}
      refreshing={loading}
      onSearchValue={setWikiSearch}
      onSearch={() => void searchWiki()}
      onClearSearch={() => setWikiResults(null)}
      onSelectPage={setSelectedPage}
      onNoteChange={setNote}
      onSaveNote={() => void saveNote()}
      onExport={() => void exportWiki()}
      onOpenVersions={(pageId) => void openVersions(pageId)}
      onReload={() => void loadWorkspace()}
    />
  )









  const currentWorkspace = workspaces.find((item) => item.id === workspaceId)

  /* 旧入口保留兼容，但统一落到合并后的五个页面。 */
  const effectiveSection: OpsSection =
    section === 'data-sources' || section === 'agent' || section === 'jobs'
      ? 'servers'
      : section === 'reports'
        ? 'monitoring'
        : section === 'backups' || section === 'auto-remediation'
          ? 'changes'
          : section

  const sectionContent: Record<OpsSection, ReactNode> = {
    servers: workspaceId ? (
      <div className="ops-merged">
        <div className="ops-subtabs">
          <Segmented
            value={serverTab}
            onChange={(value) => setServerTab(value as 'hosts' | 'databases' | 'agent')}
            options={[
              { value: 'hosts', label: '主机' },
              { value: 'databases', label: '数据库' },
              { value: 'agent', label: '被控端' },
            ]}
          />
        </div>
        {serverTab === 'hosts' ? (
          <ServersSection
            workspaceId={workspaceId}
            resources={resources}
            projects={projects}
            onReload={refreshJobs}
            onOpenJobs={openJobs}
            onOpenWiki={openWiki}
            onScan={scanServer}
            onOpenConnections={onOpenConnections}
          />
        ) : serverTab === 'databases' ? (
          <DataSourceSection
            workspaceId={workspaceId}
            servers={resources.map((item) => item.resource_id)}
          />
        ) : (
          <AgentSection
            workspaceId={workspaceId}
            servers={resources.map((item) => item.resource_id)}
          />
        )}
      </div>
    ) : null,
    wiki: wikiContent,
    monitoring: workspaceId ? (
      <div className="ops-merged">
        <div className="ops-subtabs">
          <Segmented
            value={monitoringView}
            onChange={(value) => setMonitoringView(value as 'overview' | 'reports')}
            options={[
              { value: 'overview', label: '实时监控' },
              { value: 'reports', label: '报表' },
            ]}
          />
        </div>
        {monitoringView === 'overview' ? (
          <MonitoringSection
            workspaceId={workspaceId}
            resources={resources}
            onOpenSession={onOpenSession}
            onClose={onClose}
            onSummaryChange={handleMonitoringSummary}
          />
        ) : (
          <ReportsSection workspaceId={workspaceId} />
        )}
      </div>
    ) : null,
    checks: workspaceId ? (
      <ChecksSection
        workspaceId={workspaceId}
        resources={resources}
        onOpenServers={openServers}
      />
    ) : null,
    reports: null,
    changes: workspaceId ? (
      <div className="ops-merged">
        <div className="ops-subtabs">
          <Segmented
            value={changeView}
            onChange={(value) => setChangeView(value as 'changes' | 'backups')}
            options={[
              { value: 'changes', label: '变更记录' },
              { value: 'backups', label: '文件备份' },
            ]}
          />
        </div>
        {changeView === 'changes' ? (
          <ChangeSection
            workspaceId={workspaceId}
            servers={resources.map((item) => item.resource_id)}
          />
        ) : (
          <BackupsSection workspaceId={workspaceId} resources={resources} />
        )}
      </div>
    ) : null,
    'auto-remediation': null,
    backups: null,
    'data-sources': null,
    agent: null,
    jobs: (
      <JobsSection
        jobs={jobs}
        loading={jobLoading}
        onRefresh={refreshJobs}
        onScan={scanAll}
      />
    ),
  }

  const runningJobs = jobs.filter((job) =>
    ['queued', 'running'].includes(job.status),
  ).length

  return (
    <div className="ops-page">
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
            <h1 className="ops-page-title">运维控制台</h1>
            {currentWorkspace ? (
              <span className="ops-page-sub">
                {resources.length} 台服务器
                {monitoringSummary?.alerts
                  ? ` · ${monitoringSummary.alerts} 条告警`
                  : ''}
              </span>
            ) : null}
          </div>
        </div>
        <div className="ops-page-head-actions">
          {/* 工作区是全局语境而不是页面动作，给它一个可见标签，别只靠 placeholder */}
          <label className="ops-head-field">
            <span className="ops-head-field-label">工作区</span>
            <Select
              variant="borderless"
              className="ops-head-workspace"
              value={workspaceId || undefined}
              onChange={setWorkspaceId}
              placeholder="选择工作区"
              popupMatchSelectWidth={240}
              options={workspaces.map((item) => ({
                value: item.id,
                label: item.name,
              }))}
            />
          </label>
          <span className="ops-head-divider" aria-hidden="true" />
          <Button
            type="text"
            icon={<ScheduleOutlined />}
            onClick={() => setJobsDrawerOpen(true)}
            aria-label="后台任务"
          >
            任务{runningJobs > 0 ? ` · ${runningJobs}` : ''}
          </Button>
          <Tooltip title="重新加载当前工作区数据">
            <Button
              type="text"
              icon={<ReloadOutlined />}
              aria-label="刷新"
              onClick={() => void loadWorkspace()}
            />
          </Tooltip>
          {sidebarCollapsed && (
            <Button type="text" onClick={onClose}>
              返回会话
            </Button>
          )}
        </div>
      </header>
      <nav className="ops-tabs ops-tabs-module" aria-label="运维功能">
        {OPS_NAV.map((group, groupIndex) => (
          <Fragment key={group.title}>
            {groupIndex > 0 && (
              <span className="ops-tab-divider" aria-hidden="true" />
            )}
            {group.items.map((item) => {
              const active = effectiveSection === item.key
              /* 只在能给出确定数字的地方挂计数，拿不到数据时不显示 0 冒充结论 */
              const badge =
                item.key === 'monitoring' && monitoringSummary
                  ? monitoringSummary.alerts
                  : null
              const danger =
                item.key === 'monitoring' && Boolean(monitoringSummary?.critical)
              return (
                <button
                  key={item.key}
                  type="button"
                  className={`ops-tab${active ? ' is-active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  title={item.hint}
                  onMouseEnter={() => void SECTION_PRELOAD[item.key]?.()}
                  onFocus={() => void SECTION_PRELOAD[item.key]?.()}
                  onClick={() => onSectionChange(item.key)}
                >
                  <span className="ops-tab-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                  <span className="ops-tab-label">{item.label}</span>
                  {badge ? (
                    <span
                      className={`ops-tab-badge${danger ? ' is-danger' : ''}`}
                      aria-label={`${badge} 项`}
                    >
                      {badge > 99 ? '99+' : badge}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </Fragment>
        ))}
      </nav>
      <div className="ops-page-body">
        <div
          className={`ops-page-content${effectiveSection === 'wiki' ? ' is-fill' : ''}`}
        >
        {!workspaceId ? (
          <div className="ops-workspace-picker">
            <div className="ops-workspace-picker-head">
              <span className="ops-workspace-picker-title">选择一个工作区开始</span>
              <span className="ops-workspace-picker-hint">
                巡检、变更、备份与报表都按工作区隔离
              </span>
            </div>
            {workspaces.length > 0 ? (
              <div className="ops-workspace-picker-grid">
                {workspaces.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="ops-workspace-card"
                    onClick={() => setWorkspaceId(item.id)}
                  >
                    <span className="ops-workspace-card-name">{item.name}</span>
                    <span className="ops-workspace-card-desc">
                      {item.folders.length
                        ? `${item.folders.length} 个目录`
                        : '暂无目录'}
                      {item.session_count
                        ? ` · ${item.session_count} 个会话`
                        : ''}
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <Empty description="还没有工作区，先在左侧「工作区」里创建一个" />
            )}
          </div>
        ) : (
          <Spin spinning={loading}>
            <Suspense
              fallback={
                <div className="ops-section-loading">
                  <Spin />
                </div>
              }
            >
              {sectionContent[effectiveSection]}
            </Suspense>
          </Spin>
        )}
        </div>
      </div>
      <Modal
        title={versionPage ? `版本历史 · ${versionPage.title}` : '版本历史'}
        open={versionPage !== null}
        onCancel={() => {
          setVersionPage(null)
          setVersionContent(null)
        }}
        footer={null}
        width={900}
      >
        <Table
          size="small"
          rowKey="version"
          dataSource={versionPage?.versions || []}
          pagination={false}
          columns={[
            { title: '版本', dataIndex: 'version', width: 80 },
            { title: '变更', dataIndex: 'change_kind', width: 100 },
            {
              title: 'Pin',
              width: 80,
              render: (_, record) => (
                <Switch
                  size="small"
                  checked={record.pinned}
                  onChange={(checked) =>
                    void pinVersion(record.version, checked)
                  }
                />
              ),
            },
            {
              title: '时间',
              dataIndex: 'created_at',
              width: 180,
              render: (value) => (value ? formatTime(value) : '—'),
            },
            {
              title: '操作',
              width: 160,
              render: (_, record) => (
                <Space size={4}>
                  <Button size="small" onClick={() => void viewVersion(record.version)}>
                    查看
                  </Button>
                  <Popconfirm
                    title={`恢复 v${record.version}？`}
                    onConfirm={() => void rollbackVersion(record.version)}
                  >
                    <Button size="small" danger>
                      恢复
                    </Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
        {versionContent !== null && (
          <pre
            style={{
              marginTop: 12,
              maxHeight: 360,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              background: '#fafafa',
              padding: 12,
            }}
          >
            {versionContent}
          </pre>
        )}
      </Modal>
      <Drawer
        title="后台任务"
        open={jobsDrawerOpen}
        onClose={() => setJobsDrawerOpen(false)}
        width={620}
        destroyOnHidden
      >
        <JobsSection
          jobs={jobs}
          loading={jobLoading}
          onRefresh={refreshJobs}
          onScan={scanAll}
        />
      </Drawer>
    </div>
  )
}
