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
  theme as antdTheme,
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
} from './api'
import type { SectionKey } from './components/SettingsPage'
import { ContextMeter } from './components/ContextMeter'
import { InlineRunProcess } from './components/InlineRunProcess'
import { MarkdownPre } from './components/MarkdownCodeBlock'
import { ModelPicker } from './components/ModelPicker'
import { RunPlanPill } from './components/RunPlanPill'
import {
  WorkbenchPanel,
  type WorkbenchPanelTab,
} from './components/WorkbenchPanel'
import { buildRunPlan } from './runPlan'
import {
  ACTIVE_STATUSES,
  SESSION_STATUS_TEXT,
  STATUS_COLOR,
  STATUS_TEXT,
  TERMINAL_STATUSES,
  formatMessageTime,
  formatSessionTime,
  formatTime,
} from './status'
import { AppDrawers } from './app/AppDrawers'
import { ComposerArea } from './app/ComposerArea'
import { SessionSidebar } from './app/SessionSidebar'
import { useAppController } from './app/useAppController'
import { useTheme } from './app/useTheme'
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
} from './app/shared'

export default function App() {
  const c = useAppController()
  const { mode: themeMode, setMode: setThemeMode, resolved: resolvedTheme } = useTheme()
  const darkTheme = resolvedTheme === 'dark'
  const {
    handleUseExpert,
    compactCurrentContext,
    applySuggestion,
    defaultEditor,
    defaultSftp,
    defaultTerminal,
    activeEnvironmentLabel,
    showRunPanel,
    sessions,
    setSessions,
    activeSessionId,
    setActiveSessionId,
    messages,
    setMessages,
    runs,
    setRuns,
    activeRun,
    setActiveRun,
    events,
    setEvents,
    runEventHistory,
    setRunEventHistory,
    selectedRunId,
    setSelectedRunId,
    streamText,
    setStreamText,
    thinkingText,
    setThinkingText,
    question,
    setQuestion,
    busy,
    setBusy,
    deciding,
    setDeciding,
    leases,
    setLeases,
    knowledgeOpen,
    setKnowledgeOpen,
    knowledgeTab,
    setKnowledgeTab,
    workshopOpen,
    setWorkshopOpen,
    automationOpen,
    setAutomationOpen,
    workspaceOpen,
    setWorkspaceOpen,
    contextOpen,
    setContextOpen,
    sessionContext,
    setSessionContext,
    contextCompacting,
    setContextCompacting,
    dashboardOpen,
    setDashboardOpen,
    externalTools,
    setExternalTools,
    launchingExternal,
    setLaunchingExternal,
    panelOpen,
    setPanelOpen,
    panelTab,
    setPanelTab,
    sidebarWidth,
    setSidebarWidth,
    panelWidth,
    setPanelWidth,
    sidebarCollapsed,
    setSidebarCollapsed,
    continuingBudget,
    setContinuingBudget,
    workspaces,
    setWorkspaces,
    workspaceId,
    setWorkspaceId,
    settingsOpen,
    setSettingsOpen,
    settingsFirstRun,
    setSettingsFirstRun,
    settingsSection,
    setSettingsSection,
    setupStatus,
    setSetupStatus,
    agents,
    setAgents,
    agentId,
    setAgentId,
    models,
    setModels,
    sessionModelId,
    setSessionModelId,
    permissionMode,
    setPermissionMode,
    fullAccessConfirmOpen,
    setFullAccessConfirmOpen,
    pendingPermissionMode,
    projects,
    setProjects,
    projectAlias,
    setProjectAlias,
    attachments,
    setAttachments,
    uploadingFiles,
    setUploadingFiles,
    sessionStatusFilter,
    setSessionStatusFilter,
    collapsedGroups,
    setCollapsedGroups,
    renameTarget,
    setRenameTarget,
    renameValue,
    setRenameValue,
    renaming,
    setRenaming,
    deleteTarget,
    setDeleteTarget,
    deleting,
    setDeleting,
    composerHeight,
    setComposerHeight,
    showScrollToBottom,
    setShowScrollToBottom,
    historyActiveId,
    setHistoryActiveId,
    historyLocatedId,
    setHistoryLocatedId,
    historyPreviewId,
    setHistoryPreviewId,
    stoppingSession,
    setStoppingSession,
    interjectingRunId,
    setInterjectingRunId,
    queuedEditRunId,
    setQueuedEditRunId,
    queuedEditDraft,
    setQueuedEditDraft,
    queuedEditSaving,
    setQueuedEditSaving,
    deletingQueuedRunId,
    setDeletingQueuedRunId,
    editingMessageId,
    setEditingMessageId,
    editDraft,
    setEditDraft,
    editSaving,
    setEditSaving,
    esRef,
    activeSessionIdRef,
    sessionsRef,
    autoExpandedSessionRef,
    messagesScrollRef,
    lastMessagesScrollRef,
    stickToBottomRef,
    historyLocateTimerRef,
    historyTurnCountRef,
    fileInputRef,
    handledClientCalls,
    bootstrapped,
    loadLeases,
    openSettings,
    refreshSetupStatus,
    refreshSessions,
    markSessionRead,
    handleMessagesScroll,
    scrollMessagesToBottom,
    jumpToHistoryTurn,
    startComposerResize,
    startColumnResize,
    refreshSessionContext,
    refreshAgents,
    refreshProjects,
    refreshExternalTools,
    refreshWorkspaces,
    refreshModels,
    showRun,
    openSession,
    createSession,
    selectWorkspace,
    defaultEntryForProvider,
    updateSessionSettings,
    startRename,
    submitRename,
    togglePin,
    exportSession,
    requestDelete,
    confirmDelete,
    applyPermissionMode,
    cancelFullAccess,
    confirmFullAccess,
    uploadFiles,
    handleComposerPaste,
    removeAttachment,
    send,
    cancelActiveRun,
    stopCurrentSession,
    interjectQueuedRun,
    startQueuedEdit,
    cancelQueuedEdit,
    saveQueuedEdit,
    deleteQueuedRun,
    startEditMessage,
    cancelEditMessage,
    submitEditMessage,
    updateMessageFeedback,
    clearMessageFeedback,
    handleDecide,
    revokeLease,
    activeSession,
    activeRunInSession,
    hasActiveOrQueuedRuns,
    activeRunPlan,
    lastUserMessageId,
    lastUserRun,
    canEditLastMessage,
    hasSessionActivity,
    showStopAction,
    queuedRuns,
    queuedMessageIds,
    conversationTurns,
    historyTurns,
    sessionCounts,
    filteredSessions,
    sessionGroups,
    contextWorkspaceId,
    activeWorkspace,
    activeWorkspaceLabel,
    activeEnvironment,
    sessionAttachments,
    inspectedRun,
    inspectedEvents,
    openWorkbenchPanel,
    selectInspectedRun,
    launchExternal,
    continueAfterBudget,
  } = c


  return (
    <ConfigProvider
      locale={zhCN}
      button={{ autoInsertSpace: false }}
      theme={{
        algorithm: darkTheme ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          borderRadius: 8,
          colorPrimary: darkTheme ? '#6b82ff' : '#4f6bff',
          colorPrimaryHover: darkTheme ? '#8aa0ff' : '#3f59e8',
          colorPrimaryActive: darkTheme ? '#5871e8' : '#3348cf',
          colorInfo: darkTheme ? '#6b82ff' : '#4f6bff',
          colorLink: darkTheme ? '#8aa0ff' : '#4f6bff',
          ...(darkTheme
            ? {
                colorBgBase: '#141416',
                colorBgLayout: '#141416',
                colorBgContainer: '#1e1e22',
                colorBgElevated: '#26262c',
                colorText: '#ececef',
                colorTextSecondary: '#c9c9d0',
                colorTextTertiary: '#8e8e98',
                colorBorder: '#3a3a42',
                colorBorderSecondary: '#2c2c33',
                colorFillTertiary: '#2a2a30',
              }
            : {
                colorBgLayout: '#f7f7f8',
                colorBgContainer: '#ffffff',
                colorBgElevated: '#ffffff',
                colorText: '#1f2329',
                colorTextSecondary: '#43464b',
                colorTextTertiary: '#a1a1a6',
                colorBorder: '#ececef',
                colorBorderSecondary: '#f2f2f4',
                colorFillTertiary: '#f2f2f4',
              }),
          controlHeight: 34,
          fontSize: 14,
          boxShadowSecondary: darkTheme
            ? '0 8px 24px rgba(0, 0, 0, 0.45)'
            : '0 8px 24px rgba(16, 24, 40, 0.08)',
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif',
        },
        components: {
          Button: {
            fontWeight: 500,
            primaryShadow: 'none',
            defaultShadow: 'none',
          },
          Input: {
            activeShadow: darkTheme
              ? '0 0 0 3px rgba(107, 130, 255, 0.2)'
              : '0 0 0 3px rgba(16, 24, 40, 0.05)',
          },
          Select: {
            optionSelectedBg: darkTheme ? '#2a2a31' : '#ececef',
          },
          Modal: {
            borderRadiusLG: 8,
            titleFontSize: 15,
          },
          Drawer: {
            paddingLG: 24,
          },
          Tabs: {
            inkBarColor: darkTheme ? '#6b82ff' : '#4f6bff',
            itemSelectedColor: darkTheme ? '#ececef' : '#1f2329',
            itemColor: darkTheme ? '#c9c9d0' : '#43464b',
            horizontalItemPadding: '0 0 10px',
          },
        },
      }}
    >
      {settingsOpen ? (
        <Suspense
          fallback={
            <div className="page-loading">
              <Spin />
            </div>
          }
        >
          <SettingsPage
            firstRun={settingsFirstRun}
            initialSection={settingsSection}
            themeMode={themeMode}
            onThemeModeChange={setThemeMode}
            onClose={() => {
              setSettingsOpen(false)
              void refreshSetupStatus()
              void refreshModels()
              void refreshProjects()
              void refreshExternalTools()
            }}
            onChanged={() => void refreshSetupStatus()}
            onOpenMonitoring={() => {
              setSettingsOpen(false)
              setDashboardOpen(true)
            }}
            onOpenKnowledge={() => {
              setSettingsOpen(false)
              setKnowledgeOpen(true)
            }}
          />
        </Suspense>
      ) : (
      <Layout className="app">
        <SessionSidebar
          c={c}
          themeMode={themeMode}
          onThemeModeChange={setThemeMode}
        />
        <Content className="content">
          {!sidebarCollapsed && (
            <div
              className="column-resizer content-resizer"
              role="separator"
              aria-orientation="vertical"
              title="拖动调整左栏宽度"
              onPointerDown={(event) => startColumnResize(event, 'sidebar')}
            />
          )}
          <header className="topbar">
            <div className="topbar-left">
              <div className="topbar-title-row">
                <span className="topbar-title">
                  {activeSession?.title || '运维会话'}
                </span>
              </div>
              <div className="topbar-meta">
                {activeRun ? (
                  <Tag color={STATUS_COLOR[activeRun.status]}>
                    {STATUS_TEXT[activeRun.status] ?? activeRun.status}
                  </Tag>
                ) : (
                  <span className="topbar-ready">
                    <span className="status-dot ok" />
                    就绪
                  </span>
                )}
                <Dropdown
                  trigger={['click']}
                  menu={{
                    items: [
                      {
                        key: 'open',
                        label: `用 ${defaultEditor?.name || '默认应用'} 打开目录`,
                        disabled: !activeWorkspace,
                      },
                      { key: 'knowledge', label: '打开项目知识库与记忆', disabled: !activeWorkspace },
                      { key: 'workspace', label: '管理工作区' },
                    ],
                    onClick: ({ key }) => {
                      if (key === 'open') void launchExternal('open_workspace')
                      else if (key === 'knowledge') setKnowledgeOpen(true)
                      else if (key === 'workspace') setWorkspaceOpen(true)
                    },
                  }}
                >
                  <button type="button" className="topbar-context-button">
                    <FolderOpenOutlined />
                    <span>{activeWorkspaceLabel}</span>
                    <DownOutlined />
                  </button>
                </Dropdown>
                <Dropdown
                  trigger={['click']}
                  menu={{
                    items: [
                      {
                        key: 'ssh',
                        label: `用 ${defaultTerminal?.name || '默认终端'} 打开 SSH`,
                        disabled: !activeEnvironment,
                      },
                      {
                        key: 'sftp',
                        label: `用 ${defaultSftp?.name || '默认客户端'} 打开 SFTP`,
                        disabled: !activeEnvironment,
                      },
                      { key: 'external-settings', label: '配置外部应用' },
                    ],
                    onClick: ({ key }) => {
                      if (key === 'ssh') void launchExternal('ssh')
                      else if (key === 'sftp') void launchExternal('sftp')
                      else openSettings(false, 'external')
                    },
                  }}
                >
                  <button type="button" className="topbar-context-button">
                    <CloudServerOutlined />
                    <span>{activeEnvironmentLabel}</span>
                    <DownOutlined />
                  </button>
                </Dropdown>
                {permissionMode === 'full' && (
                  <Tag color="red" icon={<WarningOutlined />}>
                    完全访问
                  </Tag>
                )}
              </div>
            </div>
            <div className="topbar-actions">
              <Dropdown.Button
                className="topbar-open-button"
                size="small"
                icon={<DownOutlined />}
                loading={launchingExternal}
                disabled={!activeEnvironment && !activeWorkspace}
                onClick={() =>
                  void launchExternal(
                    activeEnvironment ? 'ssh' : 'open_workspace',
                  )
                }
                menu={{
                  items: [
                    {
                      key: 'ssh',
                      label: `${defaultTerminal?.name || '终端'} · SSH`,
                      disabled: !activeEnvironment,
                    },
                    {
                      key: 'sftp',
                      label: `${defaultSftp?.name || 'SFTP'} · SFTP`,
                      disabled: !activeEnvironment,
                    },
                    {
                      key: 'workspace',
                      label: `${defaultEditor?.name || '默认应用'} · 工作区目录`,
                      disabled: !activeWorkspace,
                    },
                    { type: 'divider' },
                    { key: 'settings', label: '配置打开方式…' },
                  ],
                  onClick: ({ key }) => {
                    if (key === 'ssh' || key === 'sftp') void launchExternal(key)
                    else if (key === 'workspace') void launchExternal('open_workspace')
                    else openSettings(false, 'external')
                  },
                }}
              >
                <CodeOutlined />
                {activeEnvironment
                  ? defaultTerminal?.name || '打开终端'
                  : defaultEditor?.name || '打开目录'}
              </Dropdown.Button>
              <Button
                className={`topbar-panel-toggle ${panelOpen ? 'is-active' : ''}`}
                size="small"
                icon={panelOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
                title={panelOpen ? '收起面板（⌘J）' : '展开面板（⌘J）'}
                aria-label={panelOpen ? '收起面板' : '展开面板'}
                aria-expanded={panelOpen}
                onClick={() => setPanelOpen((value) => !value)}
              />
            </div>
          </header>
          <div
            className={`main ${showRunPanel ? 'with-run-panel' : ''}`}
            style={{ '--workbench-panel-width': `${panelWidth}px` } as CSSProperties}
          >
            <div className="conversation-column">
              <div className="messages-viewport">
              <div
                className="messages-scroll"
                ref={messagesScrollRef}
                onScroll={handleMessagesScroll}
              >
                <div className="messages-inner">
                  {setupStatus?.needs_setup && (
                    <div className="setup-banner">
                      <div className="setup-banner-left">
                        <span className="setup-banner-icon">
                          <ThunderboltFilled />
                        </span>
                        <div>
                          <strong>配置未完成</strong>
                          <span>完成模型与服务器配置后，智能体才能执行任务。</span>
                        </div>
                      </div>
                      <Button
                        size="small"
                        type="primary"
                        onClick={() => openSettings(false)}
                      >
                        去设置
                      </Button>
                    </div>
                  )}
                  {messages.length === 0 && !streamText && !thinkingText ? (
                    <div className="welcome">
                      <div className="welcome-eyebrow">OPS COPILOT</div>
                      <div className="welcome-mark">
                        <ThunderboltFilled />
                      </div>
                      <h1>今天需要检查什么？</h1>
                      <p>
                        连接真实服务器、检索运维手册，写操作会在执行前请求你的审批。
                      </p>
                      <div className="welcome-section-label">
                        从这些任务开始
                      </div>
                      <div className="suggestion-grid">
                        {SUGGESTIONS.map((item) => (
                          <button
                            key={item.title}
                            type="button"
                            className="suggestion-card"
                            onClick={() => applySuggestion(item.prompt)}
                          >
                            <span className="suggestion-icon">{item.icon}</span>
                            <span className="suggestion-title">{item.title}</span>
                            <span className="suggestion-desc">{item.description}</span>
                          </button>
                        ))}
                      </div>
                      <div className="welcome-footnote">
                        Enter 发送 · Shift + Enter 换行 · 支持上传日志与配置文件
                      </div>
                    </div>
                  ) : (
                    <>
                      {conversationTurns.map((turn) => (
                        <Fragment key={turn.userId}>
                          <MessageRow
                            item={turn.user}
                            editable={
                              canEditLastMessage &&
                              turn.user.id === lastUserMessageId
                            }
                            editing={editingMessageId === turn.user.id}
                            editValue={editDraft}
                            editSaving={editSaving}
                            located={historyLocatedId === turn.user.id}
                            onStartEdit={() => startEditMessage(turn.user)}
                            onEditChange={setEditDraft}
                            onCancelEdit={cancelEditMessage}
                            onSubmitEdit={() => void submitEditMessage()}
                            onFeedback={updateMessageFeedback}
                            onClearFeedback={clearMessageFeedback}
                          />
                          {turn.runs.map(({ run, assistants }) => (
                            <Fragment key={run.id}>
                              <InlineRunProcess
                                run={run}
                                events={
                                  run.id === activeRun?.id
                                    ? events
                                    : runEventHistory[run.id] || []
                                }
                                deciding={deciding}
                                continuing={continuingBudget}
                                canContinue={
                                  run.id === runs[0]?.id && !hasSessionActivity
                                }
                                onDecide={handleDecide}
                                onOpenDetails={() =>
                                  openWorkbenchPanel('run', run.id)
                                }
                                onContinue={(compact) => void continueAfterBudget(compact)}
                                onOpenBudgetSettings={() =>
                                  openSettings(false, 'approval')
                                }
                              />
                              {assistants.map((item) => (
                                <MessageRow
                                  key={item.id}
                                  item={item}
                                  onFeedback={updateMessageFeedback}
                                  onClearFeedback={clearMessageFeedback}
                                />
                              ))}
                            </Fragment>
                          ))}
                          {turn.assistants.map((item) => (
                            <MessageRow
                              key={item.id}
                              item={item}
                              onFeedback={updateMessageFeedback}
                              onClearFeedback={clearMessageFeedback}
                            />
                          ))}
                        </Fragment>
                      ))}
                      {activeRun &&
                        activeRun.question_message_id == null &&
                        !conversationTurns.some((turn) =>
                          turn.runs.some(
                            (entry) => entry.run.id === activeRun.id,
                          ),
                        ) && (
                          <InlineRunProcess
                            run={activeRun}
                            events={events}
                            deciding={deciding}
                            continuing={continuingBudget}
                            canContinue={
                              activeRun.id === runs[0]?.id &&
                              !hasSessionActivity
                            }
                            onDecide={handleDecide}
                            onOpenDetails={() =>
                              openWorkbenchPanel('run', activeRun.id)
                            }
                            onContinue={() => void continueAfterBudget()}
                            onOpenBudgetSettings={() =>
                              openSettings(false, 'approval')
                            }
                          />
                        )}
                      {(streamText || thinkingText) && (
                        <div className="message-row assistant streaming-message">
                          <div className="message-body">
                            {thinkingText && (
                              <details className="thinking-block" open={!streamText}>
                                <summary>思考过程</summary>
                                <div className="thinking-content">{thinkingText}</div>
                              </details>
                            )}
                            {streamText && (
                              <div className="message-content streaming-content markdown-body">
                                <ReactMarkdown
                                  remarkPlugins={[remarkGfm]}
                                  components={{ pre: MarkdownPre }}
                                >
                                  {streamText}
                                </ReactMarkdown>
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
              {historyTurns.length > 1 && (
                <nav className="message-history" aria-label="对话历史">
                  {historyTurns.map((turn, index) => {
                    const active = historyActiveId === turn.userId
                    const assistantPreview = turn.assistant
                      ? plainPreview(turn.assistant.content, 220)
                      : ''
                    const preview = (
                      <div className="message-history-card">
                        <div className="message-history-card-head">
                          <span>第 {index + 1} 轮</span>
                          <span>{formatMessageTime(turn.user.created_at)}</span>
                        </div>
                        <div className="message-history-question">
                          {plainPreview(turn.user.content, 260) || '（无文本内容）'}
                        </div>
                        {turn.assistant ? (
                          <div className="message-history-answer">
                            <span>回答</span>
                            <p>{assistantPreview || '暂无回答内容'}</p>
                          </div>
                        ) : (
                          <div className="message-history-pending">等待回答…</div>
                        )}
                        <div className="message-history-hint">
                          点击定位到这一轮
                        </div>
                      </div>
                    )
                    return (
                      <Popover
                        key={turn.userId}
                        content={preview}
                        placement="left"
                        trigger={['hover', 'focus']}
                        mouseEnterDelay={0.1}
                        open={historyPreviewId === turn.userId}
                        onOpenChange={(open) => {
                          if (!open) {
                            setHistoryPreviewId((prev) =>
                              prev === turn.userId ? null : prev,
                            )
                          }
                        }}
                        overlayClassName="message-history-popover"
                      >
                        <button
                          type="button"
                          className={`message-history-item${
                            active ? ' is-active' : ''
                          }`}
                          aria-label={`定位到第 ${index + 1} 轮对话：${plainPreview(
                            turn.user.content,
                            32,
                          )}`}
                          aria-current={active ? 'location' : undefined}
                          onMouseEnter={() => setHistoryPreviewId(turn.userId)}
                          onMouseLeave={() =>
                            setHistoryPreviewId((prev) =>
                              prev === turn.userId ? null : prev,
                            )
                          }
                          onFocus={() => setHistoryPreviewId(turn.userId)}
                          onBlur={() =>
                            setHistoryPreviewId((prev) =>
                              prev === turn.userId ? null : prev,
                            )
                          }
                          onClick={() => {
                            setHistoryPreviewId(null)
                            jumpToHistoryTurn(turn.userId)
                          }}
                        >
                          <span className="message-history-dash" />
                        </button>
                      </Popover>
                    )
                  })}
                </nav>
              )}
              </div>
              <ComposerArea c={c} />
            </div>
            {showRunPanel && (
              <>
                <div
                  className="column-resizer panel-resizer"
                  role="separator"
                  aria-orientation="vertical"
                  title="拖动调整右栏宽度"
                  onPointerDown={(event) => startColumnResize(event, 'panel')}
                />
                <WorkbenchPanel
                  tab={panelTab}
                  onTabChange={setPanelTab}
                  workspace={activeWorkspace}
                  environment={activeEnvironment}
                  runs={runs}
                  activeRun={inspectedRun}
                  events={inspectedEvents}
                  attachments={sessionAttachments}
                  deciding={deciding}
                  onDecide={handleDecide}
                  onSelectRun={(run) => void selectInspectedRun(run)}
                  onLaunchWorkspace={(folderIndex) =>
                    void launchExternal('open_workspace', folderIndex)
                  }
                  onLaunchEnvironment={(action) => void launchExternal(action)}
                  onOpenKnowledge={(tab = 'documents') => { setKnowledgeTab(tab); setKnowledgeOpen(true) }}
                  onOpenWorkspace={() => setWorkspaceOpen(true)}
                  onExport={() => {
                    if (activeSession) void exportSession(activeSession)
                  }}
                  onClose={() => setPanelOpen(false)}
                />
              </>
            )}
          </div>
        </Content>
        <AppDrawers c={c} />
      <Modal
        open={fullAccessConfirmOpen}
        onCancel={cancelFullAccess}
        onOk={() => void confirmFullAccess()}
        okText="确认开启"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        width={560}
        destroyOnHidden
        title={
          <span className="full-access-title">
            <WarningOutlined />
            允许 Ops Agent 使用完全访问？
          </span>
        }
      >
        <div className="full-access-modal">
          <p className="full-access-lead">
            开启后，Agent 可以在 <strong>{projectAlias || '全部已授权环境'}</strong>{' '}
            上直接执行高权限操作，不再逐项审批：
          </p>
          <div className="full-access-option">
            <FolderOpenOutlined className="full-access-option-icon" />
            <div>
              <div className="full-access-option-title">文件和目录</div>
              <div className="full-access-option-desc">
                读取、创建、修改、上传和删除主机文件（受 SSH 用户权限限制）
              </div>
            </div>
          </div>
          <div className="full-access-option">
            <CodeOutlined className="full-access-option-icon" />
            <div>
              <div className="full-access-option-title">终端命令</div>
              <div className="full-access-option-desc">
                任意 Shell、管道、重定向、后台服务操作和 sudo -n
              </div>
            </div>
          </div>
          <div className="full-access-option">
            <GlobalOutlined className="full-access-option-icon" />
            <div>
              <div className="full-access-option-title">互联网和已连接的应用</div>
              <div className="full-access-option-desc">
                联网命令和已启用的扩展；MCP 工具和第三方写操作仍会请求审批
              </div>
            </div>
          </div>
          <div className="full-access-warning">
            仅在你信任当前任务、主机和上下文时开启。该权限可能增加敏感数据暴露、误操作或提示注入风险。
            灾难性命令（如 rm -rf /、格式化磁盘、关机）仍会二次确认；未审核的 MCP 工具、第三方写操作和提权命令仍会请求审批。
          </div>
        </div>
      </Modal>
      <Modal
        open={Boolean(renameTarget)}
        onCancel={() => setRenameTarget(null)}
        onOk={() => void submitRename()}
        okText="保存"
        cancelText="取消"
        confirmLoading={renaming}
        title="重命名会话"
        destroyOnHidden
      >
        <Input
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          onPressEnter={() => void submitRename()}
          maxLength={200}
          showCount
          autoFocus
          placeholder="例如：MySQL 3306 暴露排查"
        />
      </Modal>
      <Modal
        open={Boolean(deleteTarget)}
        onCancel={() => setDeleteTarget(null)}
        onOk={() => void confirmDelete()}
        okText="永久删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        confirmLoading={deleting}
        title="删除会话"
        destroyOnHidden
      >
        <div className="session-delete-modal">
          <p>
            确定永久删除「
            <strong>{deleteTarget?.title || '未命名会话'}</strong>
            」吗？
          </p>
          <div className="session-delete-warning">
            该会话的消息、运行记录、工具执行结果和附件将一并删除，且无法恢复。
          </div>
        </div>
      </Modal>
      </Layout>
      )}
    </ConfigProvider>
  )
}
