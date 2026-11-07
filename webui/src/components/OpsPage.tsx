import {
  Fragment,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from 'react'
import {
  Button,
  Empty,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tooltip,
  message,
} from 'antd'
import {
  ApiOutlined,
  BookOutlined,
  CloudServerOutlined,
  DatabaseOutlined,
  FileTextOutlined,
  HddOutlined,
  LineChartOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  ScheduleOutlined,
  SettingOutlined,
  SwapOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'

import { fetchText } from './ops/shared'

const loadWikiSection = () => import('./WikiDocsPanel')
const loadDataSourceSection = () => import('./DataSourceSection')
const loadChangeSection = () => import('./ChangeSection')
const loadRemediationSection = () => import('./RemediationSection')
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
const RemediationSection = lazy(() =>
  loadRemediationSection().then((module) => ({
    default: module.RemediationSection,
  })),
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
  reports: loadReportsSection,
  changes: loadChangeSection,
  'auto-remediation': loadRemediationSection,
  'data-sources': loadDataSourceSection,
  agent: loadAgentSection,
  jobs: loadJobsSection,
  backups: loadBackupsSection,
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
    title: '资产',
    items: [
      {
        key: 'servers',
        label: '服务器',
        icon: <CloudServerOutlined />,
        hint: '工作区纳管的主机，以及还没纳入的主机',
      },
      {
        key: 'wiki',
        label: 'Wiki',
        icon: <BookOutlined />,
        hint: '按主机沉淀的运维档案与历史变更',
      },
    ],
  },
  {
    title: '观测',
    items: [
      {
        key: 'monitoring',
        label: '监控',
        icon: <LineChartOutlined />,
        hint: 'CPU/内存/磁盘的采样与告警',
      },
      {
        key: 'checks',
        label: '巡检',
        icon: <SafetyCertificateOutlined />,
        hint: '安全基线与故障征兆的规则检查',
      },
      {
        key: 'reports',
        label: '报表',
        icon: <FileTextOutlined />,
        hint: '按周期的运行报告与容量预测',
      },
    ],
  },
  {
    title: '处置',
    items: [
      {
        key: 'changes',
        label: '变更',
        icon: <SwapOutlined />,
        hint: '经审批执行的命令与配置改动',
      },
      {
        key: 'auto-remediation',
        label: '自动处置',
        icon: <ThunderboltOutlined />,
        hint: '告警触发后的自动修复策略',
      },
      {
        key: 'backups',
        label: '备份版本',
        icon: <HddOutlined />,
        hint: '文件备份、版本对比与回滚',
      },
    ],
  },
  {
    title: '接入',
    items: [
      {
        key: 'data-sources',
        label: '数据源',
        icon: <DatabaseOutlined />,
        hint: 'Prometheus / Zabbix 等外部监控接入',
      },
      {
        key: 'agent',
        label: 'Agent 接入',
        icon: <ApiOutlined />,
        hint: '供外部系统调用的 Agent 接口',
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
  const [note, setNote] = useState('')
  const [jobs, setJobs] = useState<OpsJobInfo[]>([])
  const [monitoringSummary, setMonitoringSummary] = useState<{
    alerts: number
    critical: boolean
  } | null>(null)

  useEffect(() => {
    setMonitoringSummary(null)
  }, [workspaceId])
  const [wikiSearch, setWikiSearch] = useState('')
  const [wikiResults, setWikiResults] = useState<OpsWikiPageInfo[] | null>(null)
  const [versionOpen, setVersionOpen] = useState(false)
  const [versionContent, setVersionContent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [jobLoading, setJobLoading] = useState(false)
  const [aiGenerating, setAiGenerating] = useState(false)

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



  useEffect(() => {
    if (!selectedPage) {
      setPageDetail(null)
      return
    }
    let alive = true
    api
      .getWikiPage(selectedPage)
      .then((detail) => {
        if (alive) {
          setPageDetail(detail)
          setNote(detail.note_md || '')
        }
      })
      .catch((error) => message.error(`读取 Wiki 页面失败：${String(error)}`))
    return () => {
      alive = false
    }
  }, [selectedPage])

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
        onSectionChange('jobs')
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

  const openJobs = useCallback(
    () => onSectionChange('jobs'),
    [onSectionChange],
  )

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

  const generateAiManual = () => {
    if (!workspaceId) return
    Modal.confirm({
      title: '生成 AI 运维手册？',
      content:
        '将调用当前默认模型，基于已采集事实生成项目级和每台服务器的 AI 手册。内容会标注证据与推断，并消耗模型额度。',
      okText: '开始生成',
      cancelText: '取消',
      onOk: async () => {
        setAiGenerating(true)
        try {
          const job = await api.generateAiWiki(workspaceId, { servers: [] })
          message.success('已提交 AI 手册生成任务')
          let finished = false
          for (let attempt = 0; attempt < 60; attempt += 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 3000))
            try {
              const jobs = await api.listJobs(workspaceId, 20)
              const current = jobs.find((item) => item.id === job.id)
              if (
                current &&
                ['succeeded', 'partial', 'failed'].includes(current.status)
              ) {
                finished = true
                if (current.status === 'failed') {
                  message.error(`AI 手册生成失败：${current.error || '未知错误'}`)
                } else if (current.status === 'partial') {
                  message.warning('AI 手册部分生成完成，请在任务页查看失败项')
                } else {
                  message.success('AI 运维手册已生成')
                }
                break
              }
            } catch {
              // 单次轮询失败不影响生成任务，继续等待
            }
          }
          if (!finished) {
            message.info('AI 手册仍在生成，稍后可在任务页查看结果')
          }
          await loadWorkspace()
        } catch (error) {
          message.error(`提交 AI 手册任务失败：${String(error)}`)
        } finally {
          setAiGenerating(false)
        }
      },
    })
  }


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
      const content = await fetchText(
        `/api/ops/wiki/pages/${encodeURIComponent(pageDetail.id)}/export`,
      )
      const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${pageDetail.title.replace(/[\\/:*?"<>|]/g, ' ')}.md`
      link.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      message.error(`导出失败：${String(error)}`)
    }
  }

  const reloadPageDetail = async () => {
    if (!pageDetail) return
    try {
      setPageDetail(await api.getWikiPage(pageDetail.id))
    } catch (error) {
      message.error(`刷新 Wiki 页面失败：${String(error)}`)
    }
  }

  const viewVersion = async (version: number) => {
    if (!pageDetail) return
    try {
      const detail = await api.getWikiVersion(pageDetail.id, version)
      setVersionContent(detail.content_md)
    } catch (error) {
      message.error(`读取版本失败：${String(error)}`)
    }
  }

  const rollbackVersion = async (version: number) => {
    if (!pageDetail) return
    try {
      await api.rollbackWikiVersion(pageDetail.id, version)
      message.success(`已恢复到 v${version}`)
      setVersionContent(null)
      await reloadPageDetail()
      await loadWorkspace()
    } catch (error) {
      message.error(`恢复版本失败：${String(error)}`)
    }
  }

  const pinVersion = async (version: number, pinned: boolean) => {
    if (!pageDetail) return
    try {
      await api.pinWikiVersion(pageDetail.id, version, pinned)
      await reloadPageDetail()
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
      note={note}
      searchValue={wikiSearch}
      searchResults={wikiResults}
      refreshing={loading}
      aiGenerating={aiGenerating}
      onSearchValue={setWikiSearch}
      onSearch={() => void searchWiki()}
      onClearSearch={() => setWikiResults(null)}
      onSelectPage={setSelectedPage}
      onNoteChange={setNote}
      onSaveNote={() => void saveNote()}
      onExport={() => void exportWiki()}
      onOpenVersions={() => setVersionOpen(true)}
      onReload={() => void loadWorkspace()}
      onGenerateAi={generateAiManual}
    />
  )









  const currentWorkspace = workspaces.find((item) => item.id === workspaceId)

  const sectionContent: Record<OpsSection, ReactNode> = {
    servers: (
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
    ),
    wiki: wikiContent,
    monitoring: workspaceId ? (
      <MonitoringSection
        workspaceId={workspaceId}
        resources={resources}
        onOpenSession={onOpenSession}
        onClose={onClose}
        onSummaryChange={handleMonitoringSummary}
      />
    ) : null,
    checks: workspaceId ? (
      <ChecksSection
        workspaceId={workspaceId}
        resources={resources}
        onOpenServers={openServers}
      />
    ) : null,
    reports: workspaceId ? <ReportsSection workspaceId={workspaceId} /> : null,
    changes: workspaceId ? (
      <ChangeSection
        workspaceId={workspaceId}
        servers={resources.map((item) => item.resource_id)}
      />
    ) : null,
    'auto-remediation': workspaceId ? (
      <RemediationSection
        workspaceId={workspaceId}
        servers={resources.map((item) => item.resource_id)}
      />
    ) : null,
    backups: workspaceId ? (
      <BackupsSection workspaceId={workspaceId} resources={resources} />
    ) : null,
    'data-sources': workspaceId ? (
      <DataSourceSection
        workspaceId={workspaceId}
        servers={resources.map((item) => item.resource_id)}
      />
    ) : null,
    agent: workspaceId ? (
      <AgentSection
        workspaceId={workspaceId}
        servers={resources.map((item) => item.resource_id)}
      />
    ) : null,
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
              const active = section === item.key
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
        <span className="ops-tab-divider" aria-hidden="true" />
        <button
          type="button"
          className={`ops-tab${section === 'jobs' ? ' is-active' : ''}`}
          aria-current={section === 'jobs' ? 'page' : undefined}
          title="采集、巡检、备份等后台任务的执行状态"
          onMouseEnter={() => void SECTION_PRELOAD.jobs?.()}
          onFocus={() => void SECTION_PRELOAD.jobs?.()}
          onClick={() => onSectionChange('jobs')}
        >
          <span className="ops-tab-icon" aria-hidden="true">
            <ScheduleOutlined />
          </span>
          <span className="ops-tab-label">任务</span>
          {runningJobs > 0 ? (
            <span className="ops-tab-badge is-warn" aria-label="进行中的任务">
              {runningJobs}
            </span>
          ) : null}
        </button>
      </nav>
      <div className="ops-page-body">
        <div
          className={`ops-page-content${section === 'wiki' ? ' is-fill' : ''}`}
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
              {sectionContent[section]}
            </Suspense>
          </Spin>
        )}
        </div>
      </div>
      <Modal
        title="Wiki 版本历史"
        open={versionOpen}
        onCancel={() => {
          setVersionOpen(false)
          setVersionContent(null)
        }}
        footer={null}
        width={900}
      >
        <Table
          size="small"
          rowKey="version"
          dataSource={pageDetail?.versions || []}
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
    </div>
  )
}
