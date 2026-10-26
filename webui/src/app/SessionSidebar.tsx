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
  BookOutlined,
  CloseOutlined,
  CloudServerOutlined,
  CodeOutlined,
  EnterOutlined,
  DeleteOutlined,
  DislikeFilled,
  DislikeOutlined,
  DownloadOutlined,
  DownOutlined,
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
  RightOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  ScheduleOutlined,
  SendOutlined,
  SettingOutlined,
  SwapOutlined,
  ThunderboltFilled,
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
  formatSessionTime,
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

export function SessionSidebar({ c }: { c: AppController }) {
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
    sessionStatusFilter,
    setSessionStatusFilter,
    collapsedGroups,
    setCollapsedGroups,
    openSettings,
    setOpsOpen,
    startColumnResize,
    openSession,
    createSession,
    startRename,
    togglePin,
    exportSession,
    requestDelete,
    sessionCounts,
    filteredSessions,
    sessionGroups,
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
    const statusLabel = status ? SESSION_STATUS_TEXT[status] ?? status : ''
    const tone = sessionStatusTone(status)
    const running = status === 'running'
    const isActiveRun = Boolean(status && ACTIVE_STATUSES.has(status))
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
          <span className="session-icon">
            <MessageOutlined />
          </span>
          <span className="session-text">
            <span className="session-title-row">
              {item.pinned && (
                <PushpinFilled className="session-pin" aria-label="已置顶" />
              )}
              <span className="session-title">
                {item.title || '未命名会话'}
              </span>
              {item.unread && <span className="session-unread-dot" />}
            </span>
            <span className="session-meta">
              <span className="session-time">
                {formatSessionTime(item.last_run_at || item.created_at)}
              </span>
              {statusLabel && (
                <span className={`session-status is-${tone}`}>
                  {running && (
                    <LoadingOutlined
                      spin
                      className="session-status-icon"
                    />
                  )}
                  {statusLabel}
                </span>
              )}
              {item.unread && (
                <span className="session-unread-label">未读</span>
              )}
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
                  <span className="brand-subtitle">运维智能体工作台</span>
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
            <Button
              type="primary"
              className="new-session-btn"
              icon={<PlusOutlined />}
              title={`在「${activeWorkspaceLabel}」新建会话`}
              onClick={() => void createSession(contextWorkspaceId)}
            >
              新建会话
            </Button>
            <div className="session-filters" role="group" aria-label="会话筛选">
              <button
                type="button"
                className={`session-filter ${
                  sessionStatusFilter === 'all' ? 'is-active' : ''
                }`}
                aria-pressed={sessionStatusFilter === 'all'}
                onClick={() => setSessionStatusFilter('all')}
              >
                全部
                <span>{sessionCounts.all}</span>
              </button>
              <button
                type="button"
                className={`session-filter ${
                  sessionStatusFilter === 'active' ? 'is-active' : ''
                } ${sessionCounts.active > 0 ? 'has-running' : ''}`}
                aria-pressed={sessionStatusFilter === 'active'}
                onClick={() => setSessionStatusFilter('active')}
              >
                进行中
                <span>{sessionCounts.active}</span>
              </button>
              <button
                type="button"
                className={`session-filter ${
                  sessionStatusFilter === 'unread' ? 'is-active' : ''
                } ${sessionCounts.unread > 0 ? 'has-unread' : ''}`}
                aria-pressed={sessionStatusFilter === 'unread'}
                onClick={() => setSessionStatusFilter('unread')}
              >
                未读
                <span>{sessionCounts.unread}</span>
              </button>
            </div>
            <div className="pane-section-head">
              <span>工作区会话</span>
              <span className="pane-section-tools">
                <span className="side-count">{filteredSessions.length}</span>
                <button
                  type="button"
                  className="pane-section-action"
                  title="管理工作区"
                  aria-label="管理工作区"
                  onClick={() => setWorkspaceOpen(true)}
                >
                  <SettingOutlined />
                </button>
              </span>
            </div>
            <div className="session-list">
              {filteredSessions.length === 0 ? (
                <div className="session-empty">
                  {sessions.length === 0
                    ? '暂无会话'
                    : sessionStatusFilter === 'active'
                      ? '没有执行中的会话'
                      : sessionStatusFilter === 'unread'
                        ? '没有未读会话'
                        : '没有匹配的会话'}
                </div>
              ) : (
                <div className="session-groups">
                  {sessionGroups.map((group) => {
                    const collapsed = collapsedGroups.has(group.key)
                    const activeStatus =
                      group.sessions.find(
                        (session) => session.last_run_status === 'running',
                      )?.last_run_status ??
                      group.sessions.find(
                        (session) =>
                          session.last_run_status === 'waiting_approval',
                      )?.last_run_status ??
                      group.sessions.find(
                        (session) =>
                          session.last_run_status === 'waiting_client_tool',
                      )?.last_run_status ??
                      group.sessions.find(
                        (session) => session.last_run_status === 'queued',
                      )?.last_run_status ??
                      null
                    const unreadCount = group.sessions.filter(
                      (session) => session.unread,
                    ).length
                    const failedCount = group.sessions.filter(
                      (session) => session.last_run_status === 'failed',
                    ).length
                    const latestSession = group.sessions.reduce<SessionInfo | null>(
                      (latest, session) => {
                        if (!latest) return session
                        const time = (item: SessionInfo) =>
                          new Date(
                            item.last_run_at || item.created_at || 0,
                          ).getTime()
                        return time(session) > time(latest)
                          ? session
                          : latest
                      },
                      null,
                    )
                    const latestStatus = latestSession?.last_run_status ?? null
                    const showCompleted =
                      !activeStatus &&
                      unreadCount === 0 &&
                      failedCount === 0 &&
                      latestStatus === 'succeeded'
                    const showCancelled =
                      !activeStatus &&
                      unreadCount === 0 &&
                      failedCount === 0 &&
                      latestStatus === 'cancelled'
                    const canCreate = group.workspaceId
                      ? Boolean(group.workspace?.enabled)
                      : true
                    const createTitle = group.workspaceId
                      ? `在「${group.name}」新建会话`
                      : '新建未归类会话'
                    return (
                      <section className="session-group" key={group.key}>
                        <div className="session-group-head">
                          <button
                            type="button"
                            className="session-group-toggle"
                            aria-expanded={!collapsed}
                            onClick={() =>
                              setCollapsedGroups((prev) => {
                                const next = new Set(prev)
                                if (next.has(group.key)) next.delete(group.key)
                                else next.add(group.key)
                                return next
                              })
                            }
                          >
                            {collapsed ? (
                              <RightOutlined className="session-group-chevron" />
                            ) : (
                              <DownOutlined className="session-group-chevron" />
                            )}
                            <span className="session-group-icon">
                              {collapsed ? (
                                <FolderOutlined />
                              ) : (
                                <FolderOpenOutlined />
                              )}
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
                            {activeStatus && (
                              <span
                                className={`session-group-status is-${sessionStatusTone(activeStatus)}`}
                              >
                                {activeStatus === 'running' && (
                                  <LoadingOutlined spin />
                                )}
                                {SESSION_STATUS_TEXT[activeStatus] ?? activeStatus}
                              </span>
                            )}
                            {unreadCount > 0 && (
                              <span className="session-group-unread">
                                {unreadCount} 未读
                              </span>
                            )}
                            {!activeStatus &&
                              unreadCount === 0 &&
                              failedCount > 0 && (
                                <span className="session-group-status is-failed">
                                  {failedCount} 失败
                                </span>
                              )}
                            {showCompleted && (
                              <span className="session-group-status is-succeeded">
                                已完成
                              </span>
                            )}
                            {showCancelled && (
                              <span className="session-group-status is-muted">
                                已取消
                              </span>
                            )}
                            <span className="session-group-count">
                              {group.sessions.length}
                            </span>
                            {canCreate && (
                              <button
                                type="button"
                                className="session-group-add"
                                title={createTitle}
                                aria-label={createTitle}
                                onClick={() =>
                                  void createSession(group.workspaceId)
                                }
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
                </div>
              )}
            </div>
            <nav className="workspace-nav" aria-label="工作台导航">
              <Dropdown
                trigger={['click']}
                placement="topLeft"
                menu={{
                  selectedKeys: activeWorkspaceTool
                    ? [activeWorkspaceTool]
                    : [],
                  items: [
                    {
                      key: 'workshop',
                      icon: <AppstoreOutlined />,
                      label: '专家库',
                    },
                    {
                      key: 'knowledge',
                      icon: <BookOutlined />,
                      label: '知识库',
                    },
                    {
                      key: 'automation',
                      icon: <ScheduleOutlined />,
                      label: '自动化',
                    },
                    {
                      key: 'monitor',
                      icon: <BarChartOutlined />,
                      label: '监控',
                    },
                    ...extensionNav.map((entry) => ({
                      key: entry.id,
                      icon: <AppstoreOutlined />,
                      label: entry.label,
                    })),
                  ],
                  onClick: ({ key }) => {
                    const extensionEntry = extensionNav.find(
                      (entry) => entry.id === key,
                    )
                    if (extensionEntry?.page === 'ops') {
                      setOpsOpen(true)
                    } else if (extensionEntry?.settingsSection) {
                      openSettings(
                        false,
                        extensionEntry.settingsSection as SectionKey,
                      )
                    } else if (key === 'workshop') setWorkshopOpen(true)
                    else if (key === 'knowledge') setKnowledgeOpen(true)
                    else if (key === 'automation') setAutomationOpen(true)
                    else if (key === 'monitor') setDashboardOpen(true)
                  },
                }}
              >
                <button
                  type="button"
                  title="工作台工具"
                  className={activeWorkspaceTool ? 'is-active' : undefined}
                >
                  <AppstoreOutlined />
                  <span>{workspaceToolLabel}</span>
                  <DownOutlined className="workspace-nav-caret" />
                </button>
              </Dropdown>
              <button
                type="button"
                title="设置"
                className={settingsOpen ? 'is-active' : undefined}
                onClick={() => openSettings(false)}
              >
                <SettingOutlined /><span>设置</span>
                {setupStatus?.needs_setup && <i className="rail-dot" />}
              </button>
            </nav>
          </div>
          {!sidebarCollapsed && (
            <div
              className="column-resizer sidebar-resizer"
              role="separator"
              aria-orientation="vertical"
              title="拖动调整左栏宽度"
              onPointerDown={(event) => startColumnResize(event, 'sidebar')}
            />
          )}
        </Sider>
  )
}
