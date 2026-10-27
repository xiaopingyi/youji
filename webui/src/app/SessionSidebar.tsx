import {
  Fragment,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  Button,
  ConfigProvider,
  Dropdown,
  Input,
  Layout,
  Modal,
  Popconfirm,
  Popover,
  Select,
  Spin,
  Tag,
  Tooltip,
  message,
} from 'antd'
import {
  AppstoreOutlined,
  ArrowDownOutlined,
  BarChartOutlined,
  BgColorsOutlined,
  BookOutlined,
  CheckOutlined,
  CloseOutlined,
  CloudServerOutlined,
  CodeOutlined,
  EnterOutlined,
  DeleteOutlined,
  DislikeFilled,
  DislikeOutlined,
  DownloadOutlined,
  EditOutlined,
  EllipsisOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  GlobalOutlined,
  HddOutlined,
  LikeFilled,
  LikeOutlined,
  LoadingOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MessageOutlined,
  PaperClipOutlined,
  PlusOutlined,
  PushpinFilled,
  PushpinOutlined,
  ReadOutlined,
  RightOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  ScheduleOutlined,
  SendOutlined,
  SettingOutlined,
  SwapOutlined,
  TeamOutlined,
  ThunderboltFilled,
  ToolOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import zhCN from 'antd/locale/zh_CN'

import {
  api,
  type AgentInfo,
  type AttachmentInfo,
  type AvailableModelInfo,
  type ExternalToolsConfig,
  type LeaseInfo,
  type MessageFeedbackInput,
  type MessageInfo,
  type RunEventInfo,
  type RunInfo,
  type ServerTargetInfo,
  type SessionContextInfo,
  type SessionInfo,
  type SettingsStatus,
  type WorkspaceInfo,
} from '../api'
import type { SectionKey } from '../components/SettingsPage'
import type { ThemeMode } from './useTheme'
import { ContextMeter } from '../components/ContextMeter'
import { InlineRunProcess } from '../components/InlineRunProcess'
import { ModelPicker } from '../components/ModelPicker'
import { RunPlanPill } from '../components/RunPlanPill'
import {
  WorkbenchPanel,
  type WorkbenchPanelTab,
} from '../components/WorkbenchPanel'
import { buildRunPlan } from '../runPlan'
import {
  ACTIVE_STATUSES,
  SESSION_STATUS_TEXT,
  STATUS_COLOR,
  STATUS_TEXT,
  TERMINAL_STATUSES,
  formatMessageTime,
  formatRelativeTime,
  formatTime,
} from '../status'
import { navEntries } from '../extensions/registry'
import { useExtensionsController } from './useExtensionsController'
import { useAppController, type AppController } from './useAppController'
import {
  KnowledgeDrawer,
  WorkshopDrawer,
  DashboardDrawer,
  AutomationDrawer,
  WorkspaceDrawer,
  ContextDrawer,
  SettingsPage,
  EVENT_KINDS,
  CLIENT_TOOL_HANDLERS,
  PERMISSION_OPTIONS,
  reportClientToolResult,
  formatFileSize,
  formatTokenCount,
  formatReadableTokens,
  FEEDBACK_REASONS,
  plainPreview,
  MessageHistoryTurn,
  ConversationRunGroup,
  ConversationTurn,
  readFileAsBase64,
  MessageRowProps,
  MessageRow,
  SUGGESTIONS,
  sanitizeFilename,
  apiErrorMessage,
  sessionStatusTone,
  MIN_COMPOSER_HEIGHT,
  DEFAULT_COMPOSER_HEIGHT,
  MAX_COMPOSER_HEIGHT,
  SCROLL_BOTTOM_THRESHOLD,
  MIN_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_PANEL_WIDTH,
  MAX_PANEL_WIDTH,
  storedNumber,
  Sider,
  Content,
} from './shared'

const TASK_PREVIEW_LIMIT = 5

const THEME_OPTIONS: { value: ThemeMode; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
]

export function SessionSidebar({
  c,
  themeMode,
  onThemeModeChange,
}: {
  c: AppController
  themeMode: ThemeMode
  onThemeModeChange: (mode: ThemeMode) => void
}) {
  const {
    sessions,
    activeSessionId,
    setQuestion,
    knowledgeOpen,
    setKnowledgeOpen,
    workshopOpen,
    setWorkshopOpen,
    automationOpen,
    setAutomationOpen,
    setWorkspaceOpen,
    setSessionContext,
    setContextCompacting,
    dashboardOpen,
    setDashboardOpen,
    externalTools,
    panelOpen,
    sidebarWidth,
    sidebarCollapsed,
    setSidebarCollapsed,
    workspaceId,
    settingsOpen,
    setupStatus,
    setAgentId,
    models,
    sessionModelId,
    permissionMode,
    projectAlias,
    collapsedGroups,
    setCollapsedGroups,
    openSettings,
    setOpsOpen,
    openSession,
    createSession,
    startRename,
    togglePin,
    exportSession,
    requestDelete,
    sessionGroups,
    refreshWorkspaces,
    contextWorkspaceId,
    activeWorkspaceLabel,
    activeEnvironment,
  } = c
  const { enabledIds } = useExtensionsController()
  const extensionNav = navEntries(enabledIds)
  const activeWorkspaceTool = workshopOpen
    ? 'workshop'
    : knowledgeOpen
      ? 'knowledge'
      : automationOpen
        ? 'automation'
        : dashboardOpen
          ? 'monitor'
          : null
  const workspaceToolLabel =
    activeWorkspaceTool === 'workshop'
      ? '专家库'
      : activeWorkspaceTool === 'knowledge'
        ? '知识库'
        : activeWorkspaceTool === 'automation'
          ? '自动化'
          : activeWorkspaceTool === 'monitor'
            ? '监控'
            : '工作台'
  const renderSessionItem = (item: SessionInfo) => {

    const status = item.last_run_status
    const tone = sessionStatusTone(status)
    const running = status === 'running'
    const isActiveRun = Boolean(status && ACTIVE_STATUSES.has(status))
    const showStatus =
      Boolean(status) && status !== 'succeeded' && status !== 'cancelled'
    return (
      <div
        key={item.id}
        className={`session-item ${
          item.id === activeSessionId ? 'active' : ''
        } ${item.unread ? 'is-unread' : ''}`}
      >
        <button
          type="button"
          className="session-main"
          onClick={() => void openSession(item.id, item.workspace_id)}
        >
          <span className="session-text">
            <span className="session-title-row">
              {item.pinned && (
                <PushpinFilled className="session-pin" aria-label="已置顶" />
              )}
              <span className="session-title">
                {item.title || '未命名会话'}
              </span>
            </span>
          </span>
          {/* 单行右侧信息：运行中转圈，其余显示相对时间 */}
          <span className="session-tail">
            {running ? (
              <LoadingOutlined spin className="session-tail-spin" />
            ) : item.unread ? (
              <i className="session-tail-dot is-unread" />
            ) : (
              showStatus && <i className={`session-tail-dot is-${tone}`} />
            )}
            <span className="session-time">
              {formatRelativeTime(item.last_run_at || item.created_at)}
            </span>
          </span>
        </button>
        <Dropdown
          trigger={['click']}
          placement="bottomRight"
          menu={{
            items: [
              {
                key: 'pin',
                icon: item.pinned ? (
                  <PushpinOutlined />
                ) : (
                  <PushpinFilled />
                ),
                label: item.pinned ? '取消置顶' : '置顶',
              },
              {
                key: 'rename',
                icon: <EditOutlined />,
                label: '重命名',
              },
              {
                key: 'export',
                icon: <DownloadOutlined />,
                label: '导出记录',
              },
              { type: 'divider' },
              {
                key: 'delete',
                icon: <DeleteOutlined />,
                label: '删除',
                danger: true,
                disabled: isActiveRun,
              },
            ],
            onClick: ({ domEvent, key }) => {
              domEvent.stopPropagation()
              if (key === 'pin') void togglePin(item)
              else if (key === 'rename') startRename(item)
              else if (key === 'export') void exportSession(item)
              else if (key === 'delete') requestDelete(item)
            },
          }}
        >
          <button
            type="button"
            className="session-more"
            aria-label="会话操作"
            title="会话操作"
          >
            <EllipsisOutlined />
          </button>
        </Dropdown>
      </div>
    )
  }

  /* 未绑定工作区的会话归到「任务」，其余按工作区分成「空间」 */
  const [tasksExpanded, setTasksExpanded] = useState(false)
  const [spacesCollapsed, setSpacesCollapsed] = useState(false)
  const [workbenchMenuOpen, setWorkbenchMenuOpen] = useState(false)
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false)
  const [themeMenuOpen, setThemeMenuOpen] = useState(false)
  const themeCloseTimer = useRef<number | null>(null)

  const openThemeMenu = () => {
    if (themeCloseTimer.current) {
      window.clearTimeout(themeCloseTimer.current)
      themeCloseTimer.current = null
    }
    setThemeMenuOpen(true)
  }

  const scheduleCloseThemeMenu = () => {
    if (themeCloseTimer.current) window.clearTimeout(themeCloseTimer.current)
    themeCloseTimer.current = window.setTimeout(() => {
      themeCloseTimer.current = null
      setThemeMenuOpen(false)
    }, 140)
  }

  useEffect(
    () => () => {
      if (themeCloseTimer.current) window.clearTimeout(themeCloseTimer.current)
    },
    [],
  )
  const taskGroup = sessionGroups.find((group) => !group.workspaceId) ?? null
  const workspaceGroups = sessionGroups.filter((group) => group.workspaceId)
  const taskSessions = taskGroup?.sessions ?? []
  const visibleTaskSessions = tasksExpanded
    ? taskSessions
    : taskSessions.slice(0, TASK_PREVIEW_LIMIT)
  const hiddenTaskCount = taskSessions.length - visibleTaskSessions.length
  /* 任务分组（key 为 '__unassigned__'）复用同一套折叠状态 */
  const tasksCollapsed = taskGroup ? collapsedGroups.has(taskGroup.key) : false

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const handleWorkspaceAction = (
    key: string,
    group: (typeof sessionGroups)[number],
  ) => {
    const workspaceId = group.workspaceId
    if (!workspaceId) return
    if (key === 'open') {
      void (async () => {
        try {
          const result = await api.launchExternalTool({
            action: 'open_workspace',
            workspace_id: workspaceId,
            folder_index: 0,
          })
          message.success(`已打开 ${result.display_target}`)
        } catch (error) {
          message.error(apiErrorMessage(error))
        }
      })()
      return
    }
    if (key === 'rename') {
      let nextName = group.name
      Modal.confirm({
        title: '重命名工作区',
        content: (
          <Input
            defaultValue={group.name}
            onChange={(event) => {
              nextName = event.target.value
            }}
          />
        ),
        okText: '保存',
        cancelText: '取消',
        onOk: async () => {
          const name = nextName.trim()
          if (!name || name === group.name) return
          try {
            await api.updateWorkspace(workspaceId, { name })
            await refreshWorkspaces()
          } catch (error) {
            message.error(apiErrorMessage(error))
          }
        },
      })
      return
    }
    if (key === 'remove') {
      Modal.confirm({
        title: `从列表中移除「${group.name}」？`,
        content: '只会从侧栏移除这个工作区，不会删除磁盘上的文件。',
        okText: '移除',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: async () => {
          try {
            await api.deleteWorkspace(workspaceId)
            await refreshWorkspaces()
          } catch (error) {
            message.error(apiErrorMessage(error))
          }
        },
      })
    }
  }

  /* 高频运维入口放在工作台卡片顶部，低频工具与设置收在下面 */
  const quickActions = [
    {
      key: 'monitor',
      label: '监控',
      icon: <BarChartOutlined />,
      open: () => setDashboardOpen(true),
    },
    {
      key: 'automation',
      label: '自动化',
      icon: <ScheduleOutlined />,
      open: () => setAutomationOpen(true),
    },
    {
      key: 'knowledge',
      label: '知识库',
      icon: <BookOutlined />,
      open: () => setKnowledgeOpen(true),
    },
  ]
  const extensionTools = extensionNav.map((entry) => ({
    key: entry.id,
    label: entry.label,
    icon:
      entry.settingsSection === 'connections' ? (
        <CloudServerOutlined />
      ) : entry.settingsSection === 'policy' ? (
        <SafetyCertificateOutlined />
      ) : entry.page === 'ops' ? (
        <ReadOutlined />
      ) : (
        <ToolOutlined />
      ),
    open: () => {
      if (entry.page === 'ops') setOpsOpen(true)
      else if (entry.settingsSection) {
        openSettings(false, entry.settingsSection as SectionKey)
      }
    },
  }))

  return (
        <Sider
          width={sidebarCollapsed ? 64 : sidebarWidth}
          theme="light"
          className={`sider single-sider ${sidebarCollapsed ? 'is-collapsed' : ''}`}
        >
          <div className="session-pane">
            <div className="pane-brand">
              <span className="pane-brand-mark"><ThunderboltFilled /></span>
              {!sidebarCollapsed && (
                <span className="pane-brand-copy">
                  <span className="brand-name">Ops Agent</span>
                </span>
              )}
              <button
                type="button"
                className="sidebar-collapse"
                title={sidebarCollapsed ? '展开侧栏（⌘B）' : '收起侧栏（⌘B）'}
                aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
                onClick={() => setSidebarCollapsed((value) => !value)}
              >
                {sidebarCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              </button>
            </div>
            {sidebarCollapsed && (
              <>
                <button
                  type="button"
                  className="collapsed-new-session"
                  title={`在「${activeWorkspaceLabel}」新建会话`}
                  aria-label="新建会话"
                  onClick={() => void createSession(contextWorkspaceId)}
                >
                  <PlusOutlined />
                </button>
                <div className="collapsed-sessions" aria-label="会话列表">
                  {sessions.map((item) => {
                    const status = item.last_run_status
                    const showStatus =
                      item.unread ||
                      Boolean(
                        status &&
                          status !== 'succeeded' &&
                          status !== 'cancelled',
                      )
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`collapsed-session ${
                          item.id === activeSessionId ? 'is-active' : ''
                        }`}
                        title={item.title || '未命名会话'}
                        aria-label={item.title || '未命名会话'}
                        onClick={() =>
                          void openSession(item.id, item.workspace_id)
                        }
                      >
                        <MessageOutlined />
                        {showStatus && (
                          <i
                            className={`collapsed-session-dot ${
                              item.unread
                                ? 'is-unread'
                                : `is-${sessionStatusTone(status)}`
                            }`}
                          />
                        )}
                      </button>
                    )
                  })}
                </div>
              </>
            )}
            {/* 任务：未绑定工作区的会话 */}
            <section
              className={`side-section${tasksCollapsed ? ' is-collapsed' : ''}`}
            >
              <div className="side-section-head">
                <button
                  type="button"
                  className="side-section-toggle"
                  aria-expanded={!tasksCollapsed}
                  title={tasksCollapsed ? '展开任务' : '折叠任务'}
                  onClick={() => taskGroup && toggleGroup(taskGroup.key)}
                >
                  <span className="side-section-title">任务</span>
                  <span className="side-section-count">
                    ({taskGroup?.sessions.length ?? 0})
                  </span>
                </button>
                <button
                  type="button"
                  className="side-section-add"
                  title="新建未归类会话"
                  aria-label="新建未归类会话"
                  onClick={() => void createSession(null)}
                >
                  <PlusOutlined />
                </button>
              </div>
              {tasksCollapsed ? null : taskSessions.length > 0 ? (
                <>
                  <div className="session-list">
                    {visibleTaskSessions.map(renderSessionItem)}
                  </div>
                  {taskSessions.length > TASK_PREVIEW_LIMIT && (
                    <button
                      type="button"
                      className="session-show-more"
                      onClick={() => setTasksExpanded((value) => !value)}
                    >
                      {tasksExpanded ? '收起' : `查看更多 (${hiddenTaskCount})`}
                    </button>
                  )}
                </>
              ) : (
                <div className="session-empty">暂无任务</div>
              )}
            </section>

            {/* 空间：按工作区分组的会话 */}
            <section
              className={`side-section${spacesCollapsed ? ' is-collapsed' : ''}`}
            >
              <div className="side-section-head">
                <button
                  type="button"
                  className="side-section-toggle"
                  aria-expanded={!spacesCollapsed}
                  title={spacesCollapsed ? '展开空间' : '折叠空间'}
                  onClick={() => setSpacesCollapsed((value) => !value)}
                >
                  <span className="side-section-title">空间</span>
                  <span className="side-section-count">
                    ({workspaceGroups.length})
                  </span>
                </button>
                <button
                  type="button"
                  className="side-section-add"
                  title="新建工作区"
                  aria-label="新建工作区"
                  onClick={() => setWorkspaceOpen(true)}
                >
                  <PlusOutlined />
                </button>
              </div>
              <div className="session-groups">
                {workspaceGroups.map((group) => {
                  const collapsed = collapsedGroups.has(group.key)
                  const canCreate = group.workspaceId
                    ? Boolean(group.workspace?.enabled)
                    : true
                  const createTitle = `在「${group.name}」新建会话`
                  return (
                    <section className="session-group" key={group.key}>
                      <div className="session-group-head">
                        <button
                          type="button"
                          className="session-group-toggle"
                          aria-expanded={!collapsed}
                          onClick={() => toggleGroup(group.key)}
                        >
                          <span className="session-group-icon">
                            {collapsed ? <FolderOutlined /> : <FolderOpenOutlined />}
                          </span>
                          <span
                            className="session-group-title"
                            title={group.name}
                          >
                            {group.name}
                          </span>
                          {group.workspace && !group.workspace.enabled && (
                            <Tag>已停用</Tag>
                          )}
                        </button>
                        <span className="session-group-tools">
                          <Dropdown
                            trigger={['click']}
                            placement="bottomRight"
                            menu={{
                              items: [
                                {
                                  key: 'open',
                                  icon: <FolderOpenOutlined />,
                                  label: '打开文件夹',
                                },
                                {
                                  key: 'rename',
                                  icon: <EditOutlined />,
                                  label: '重命名',
                                },
                                { type: 'divider' as const },
                                {
                                  key: 'remove',
                                  icon: <DeleteOutlined />,
                                  label: '从列表中移除',
                                  danger: true,
                                },
                              ],
                              onClick: ({ key, domEvent }) => {
                                domEvent.stopPropagation()
                                handleWorkspaceAction(key, group)
                              },
                            }}
                          >
                            <button
                              type="button"
                              className="session-group-more"
                              title="工作区操作"
                              aria-label="工作区操作"
                            >
                              <EllipsisOutlined />
                            </button>
                          </Dropdown>
                          {canCreate && (
                            <button
                              type="button"
                              className="session-group-add"
                              title={createTitle}
                              aria-label={createTitle}
                              onClick={() => void createSession(group.workspaceId)}
                            >
                              <PlusOutlined />
                            </button>
                          )}
                        </span>
                      </div>
                      {!collapsed && (
                        <div className="session-group-list">
                          {group.sessions.map(renderSessionItem)}
                        </div>
                      )}
                    </section>
                  )
                })}
                {workspaceGroups.length === 0 && (
                  <div className="session-empty">还没有工作区</div>
                )}
              </div>
            </section>
            <nav className="workspace-nav" aria-label="工作台导航">
              <Popover
                open={workbenchMenuOpen}
                onOpenChange={(open) => {
                  setWorkbenchMenuOpen(open)
                  if (open) setSettingsMenuOpen(false)
                }}
                trigger="click"
                placement="topLeft"
                arrow={false}
                overlayClassName="workbench-menu-popover"
                content={
                  <div className="workbench-menu" role="menu">
                    <div className="workbench-menu-group">
                      <div className="workbench-menu-label">快捷操作</div>
                      {quickActions.map((item) => (
                        <button
                          key={item.key}
                          type="button"
                          role="menuitem"
                          className={`workbench-menu-row ${
                            activeWorkspaceTool === item.key ? 'is-active' : ''
                          }`}
                          onClick={() => {
                            item.open()
                            setWorkbenchMenuOpen(false)
                          }}
                        >
                          <span className="workbench-menu-icon">{item.icon}</span>
                          <span className="workbench-menu-text">{item.label}</span>
                        </button>
                      ))}
                    </div>
                    <div className="workbench-menu-group">
                      <div className="workbench-menu-label">更多工具</div>
                      <button
                        type="button"
                        role="menuitem"
                        className={`workbench-menu-row ${
                          activeWorkspaceTool === 'workshop' ? 'is-active' : ''
                        }`}
                        onClick={() => {
                          setWorkshopOpen(true)
                          setWorkbenchMenuOpen(false)
                        }}
                      >
                        <span className="workbench-menu-icon">
                          <TeamOutlined />
                        </span>
                        <span className="workbench-menu-text">专家库</span>
                      </button>
                      {extensionTools.map((item) => (
                        <button
                          key={item.key}
                          type="button"
                          role="menuitem"
                          className="workbench-menu-row"
                          onClick={() => {
                            item.open()
                            setWorkbenchMenuOpen(false)
                          }}
                        >
                          <span className="workbench-menu-icon">{item.icon}</span>
                          <span className="workbench-menu-text">{item.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                }
              >
                <button
                  type="button"
                  title="工作台工具"
                  aria-haspopup="menu"
                  aria-expanded={workbenchMenuOpen}
                  className={activeWorkspaceTool ? 'is-active' : undefined}
                >
                  <AppstoreOutlined />
                  <span>{workspaceToolLabel}</span>
                </button>
              </Popover>
              <Popover
                open={settingsMenuOpen}
                onOpenChange={(open) => {
                  setSettingsMenuOpen(open)
                  if (open) setWorkbenchMenuOpen(false)
                  else setThemeMenuOpen(false)
                }}
                trigger="click"
                placement="topRight"
                arrow={false}
                overlayClassName="workbench-menu-popover"
                content={
                  <div className="workbench-menu settings-menu" role="menu">
                    <div className="workbench-menu-group">
                      <button
                        type="button"
                        role="menuitem"
                        className="workbench-menu-row"
                        onClick={() => {
                          setSettingsMenuOpen(false)
                          openSettings(false)
                        }}
                      >
                        <span className="workbench-menu-icon">
                          <SettingOutlined />
                        </span>
                        <span className="workbench-menu-text">设置中心</span>
                      </button>
                    </div>
                    <div
                      className={`workbench-menu-group workbench-menu-theme ${
                        themeMenuOpen ? 'is-open' : ''
                      }`}
                      onMouseEnter={openThemeMenu}
                      onMouseLeave={scheduleCloseThemeMenu}
                    >
                      <button
                        type="button"
                        role="menuitem"
                        className="workbench-menu-row"
                        aria-haspopup="menu"
                        aria-expanded={themeMenuOpen}
                        onClick={() =>
                          themeMenuOpen ? setThemeMenuOpen(false) : openThemeMenu()
                        }
                      >
                        <span className="workbench-menu-icon">
                          <BgColorsOutlined />
                        </span>
                        <span className="workbench-menu-text">外观</span>
                        <RightOutlined className="workbench-menu-chevron" />
                      </button>
                      {themeMenuOpen && (
                        <div
                          className="workbench-theme-list"
                          role="menu"
                          aria-label="外观"
                          onMouseEnter={openThemeMenu}
                          onMouseLeave={scheduleCloseThemeMenu}
                        >
                          <div className="workbench-menu-label">明暗模式</div>
                          {THEME_OPTIONS.map((option) => (
                            <button
                              key={option.value}
                              type="button"
                              role="menuitemradio"
                              aria-checked={themeMode === option.value}
                              className={`workbench-theme-item ${
                                themeMode === option.value ? 'is-active' : ''
                              }`}
                              onClick={() => onThemeModeChange(option.value)}
                            >
                              <span>{option.label}</span>
                              {themeMode === option.value && <CheckOutlined />}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                }
              >
                <button
                  type="button"
                  title="设置"
                  aria-label="设置"
                  aria-haspopup="menu"
                  aria-expanded={settingsMenuOpen}
                  className={`nav-icon-btn ${
                    settingsOpen || settingsMenuOpen ? 'is-active' : ''
                  }`}
                >
                  <SettingOutlined />
                  {setupStatus?.needs_setup && <i className="rail-dot" />}
                </button>
              </Popover>
            </nav>
          </div>
        </Sider>
  )
}
