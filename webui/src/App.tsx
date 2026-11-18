import {
  Fragment,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type MutableRefObject,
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
  Tooltip,
  message,
  theme as antdTheme,
} from 'antd'
import {
  ArrowDownOutlined,
  BarChartOutlined,
  BookOutlined,
  CloseOutlined,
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
  RobotOutlined,
  ScheduleOutlined,
  SearchOutlined,
  SendOutlined,
  SettingOutlined,
  SwapOutlined,
  ThunderboltFilled,
  WarningOutlined,
} from '@ant-design/icons'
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
import { ChatSearchBar } from './components/ChatSearchBar'
import { ContextMeter } from './components/ContextMeter'
import { InlineRunProcess } from './components/InlineRunProcess'
import { LazyMarkdown } from './components/LazyMarkdown'
import { ModelPicker } from './components/ModelPicker'
import { RunPlanPill } from './components/RunPlanPill'
import {
  WorkbenchPanel,
} from './components/WorkbenchPanel'
import { buildRunPlan } from './runPlan'
import {
  ACTIVE_STATUSES,
  SESSION_STATUS_TEXT,
  STATUS_TEXT,
  TERMINAL_STATUSES,
  formatMessageTime,
  formatSessionTime,
  formatTime,
} from './status'
import { AppDrawers } from './app/AppDrawers'
import { ComposerArea } from './app/ComposerArea'
import {
  SessionMessageViewport,
  type ViewportApi,
} from './app/SessionMessageViewport'
import {
  buildInterjectionMap,
  type TurnViewData,
} from './app/sessionTurns'
import { SessionSidebar } from './app/SessionSidebar'
import { useAppController } from './app/useAppController'
import {
  useStreamActivity,
  useStreamPresence,
  useStreamText,
} from './app/streamStore'
import { useTheme } from './app/useTheme'
import { useThemeTokens } from './app/palettes'
import {
  WorkshopPage,
  AutomationPage,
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
  WELCOME_TABS,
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
  OpsPage,
  preloadOpsPage,
  KnowledgePage,
  preloadKnowledgePage,
  Sider,
  Content,
} from './app/shared'
import { LazyBoundary } from './app/LazyBoundary'

const loadCommandPalette = () => import('./app/CommandPalette')
const CommandPalette = lazy(() =>
  loadCommandPalette().then((module) => ({
    default: module.CommandPalette,
  })),
)

type ChatSearchMatch = { messageId: number }

function findChatSearchMatches(
  list: MessageInfo[],
  query: string,
): ChatSearchMatch[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const matches: ChatSearchMatch[] = []
  for (const item of list) {
    const content = String(item.content || '').toLowerCase()
    let from = 0
    while (true) {
      const at = content.indexOf(needle, from)
      if (at < 0) break
      matches.push({ messageId: item.id })
      from = at + Math.max(1, needle.length)
    }
  }
  return matches
}

function applyChatSearchHighlight(element: HTMLElement, query: string) {
  try {
    const css = CSS as unknown as { highlights?: Map<string, unknown> }
    const HighlightCtor = (
      window as unknown as {
        Highlight?: new (...ranges: Range[]) => unknown
      }
    ).Highlight
    if (!css?.highlights || !HighlightCtor) return
    const needle = query.trim().toLowerCase()
    if (!needle) return
    const ranges: Range[] = []
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node && ranges.length < 200) {
      const text = node.textContent || ''
      const lower = text.toLowerCase()
      let from = 0
      while (ranges.length < 200) {
        const at = lower.indexOf(needle, from)
        if (at < 0) break
        const range = document.createRange()
        range.setStart(node, at)
        range.setEnd(node, at + needle.length)
        ranges.push(range)
        from = at + Math.max(1, needle.length)
      }
      node = walker.nextNode()
    }
    if (ranges.length > 0) {
      css.highlights.set('chat-search', new HighlightCtor(...ranges))
    } else {
      css.highlights.delete('chat-search')
    }
  } catch {
    // 高亮是增强项，失败时不影响搜索
  }
}

function clearChatSearchHighlight() {
  try {
    const css = CSS as unknown as { highlights?: Map<string, unknown> }
    css?.highlights?.delete('chat-search')
  } catch {
    // ignore
  }
}

/** 流式正文单独订阅快照：0.1s 一次的高频更新只重渲染这一块。 */
function StreamingMessage({
  narration,
  scrollRef,
  stickRef,
  onGrow,
}: {
  narration: string
  scrollRef: MutableRefObject<HTMLDivElement | null>
  stickRef: MutableRefObject<boolean>
  onGrow: () => void
}) {
  const text = useStreamText()
  useLayoutEffect(() => {
    if (!text) return
    const element = scrollRef.current
    if (!element) return
    if (stickRef.current) {
      element.scrollTop = element.scrollHeight
    } else {
      // 未跟随时内容变高，滚动按钮/历史位置也要同步（没有滚动事件）
      onGrow()
    }
  }, [text, onGrow, scrollRef, stickRef])
  // 最近一步旁白已经由执行过程渲染，避免重复
  if (!text || text.trim() === narration) return null
  return (
    <div className="message-row assistant streaming-message">
      <div className="message-body">
        <div className="message-content streaming-content markdown-body">
          <LazyMarkdown>{text}</LazyMarkdown>
        </div>
      </div>
    </div>
  )
}

export default function App() {
  const c = useAppController()
  // 只订阅“有/没有流式内容”，正文快照由 StreamingMessage 自己订阅
  const streamPresent = useStreamPresence()
  const streamActivity = useStreamActivity()

  // 预热 Markdown 分块，避免首次切换会话时先闪出纯文本再替换
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void import('./components/MarkdownBody')
    }, 300)
    return () => window.clearTimeout(timer)
  }, [])
  const {
    mode: themeMode,
    setMode: setThemeMode,
    resolved: resolvedTheme,
    colorPalette,
    setColorPalette,
  } = useTheme()
  /* antd 的种子色跟着 CSS 变量走，配色切换只需要改 palettes.css */
  const themeSeed = useThemeTokens([resolvedTheme, colorPalette])
  const darkTheme = resolvedTheme === 'dark'
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [paletteMounted, setPaletteMounted] = useState(false)
  const [chatSearchOpen, setChatSearchOpen] = useState(false)
  const [chatSearchQuery, setChatSearchQuery] = useState('')
  const [chatSearchIndex, setChatSearchIndex] = useState(0)
  const [chatSearchMatches, setChatSearchMatches] = useState<ChatSearchMatch[]>([])
  const [searchActiveMessageId, setSearchActiveMessageId] = useState<number | null>(null)
  const [welcomeTabKey, setWelcomeTabKey] = useState('inspect')
  const lastSearchQueryRef = useRef('')
  const searchJumpSeqRef = useRef(0)

  // 空闲时预取低频页面，避开首屏关键路径
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void preloadOpsPage()
      void preloadKnowledgePage()
      void loadCommandPalette()
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    if (paletteOpen) setPaletteMounted(true)
  }, [paletteOpen])

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') {
        return
      }
      event.preventDefault()
      setPaletteOpen((value) => !value)
    }
    window.addEventListener('keydown', handleShortcut)
    return () => window.removeEventListener('keydown', handleShortcut)
  }, [])

  const {
    handleUseExpert,
    applySuggestion,
    compactCurrentContext,
    defaultEditor,
    defaultSftp,
    defaultTerminal,
    showRunPanel,
    sessions,
    setSessions,
    activeSessionId,
    setActiveSessionId,
    keepAliveSessions,
    keepAliveSnapshots,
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
    setStreamText,
    setThinkingText,
    question,
    setQuestion,
    busy,
    setBusy,
    sessionSwitching,
    deciding,
    setDeciding,
    leases,
    knowledgeOpen,
    setKnowledgeOpen,
    knowledgeTab,
    setKnowledgeTab,
    knowledgeQuery,
    workshopOpen,
    setWorkshopOpen,
    automationOpen,
    setAutomationOpen,
    openWorkspaceModal,
    contextOpen,
    setContextOpen,
    sessionContext,
    setSessionContext,
    contextCompacting,
    setContextCompacting,
    externalTools,
    setExternalTools,
    launchingExternal,
    setLaunchingExternal,
    panelOpen,
    setPanelOpen,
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
    setPermissionMode,
    fullAccessConfirmOpen,
    setFullAccessConfirmOpen,
    pendingPermissionMode,
    projects,
    setProjects,
    opsOpen,
    setOpsOpen,
    opsSection,
    setOpsSection,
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
    bindScrollIntent,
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
    resourceSearchOpen,
    setResourceSearchOpen,
    openWorkbenchPanel,
    selectInspectedRun,
    launchExternal,
    continueAfterBudget,
  } = c

  // 虚拟列表挂载前就注册定位入口，搜索跳转定义在列表项之前
  const scrollToMessageRef = useRef<(messageId: number) => boolean>(() => false)
  // 每个保活视图注册自己的定位接口，搜索/历史导航只作用在当前会话
  const viewportApisRef = useRef(new Map<string, ViewportApi>())

  const scheduleChatSearchJump = useCallback(
    (messageId: number, query: string) => {
      setSearchActiveMessageId(messageId)
      const seq = searchJumpSeqRef.current + 1
      searchJumpSeqRef.current = seq
      const attempt = (count: number) => {
        if (searchJumpSeqRef.current !== seq) return
        // 虚拟列表只渲染可视区，先滚到目标项再查 DOM
        scrollToMessageRef.current(messageId)
        const element = messagesScrollRef.current?.querySelector<HTMLElement>(
          `[data-message-id="${messageId}"]`,
        )
        if (element) {
          element.scrollIntoView({ block: 'center', behavior: 'smooth' })
          applyChatSearchHighlight(element, query)
          return
        }
        if (count < 6) {
          window.setTimeout(() => attempt(count + 1), 120)
        }
      }
      window.setTimeout(() => attempt(0), 60)
    },
    [messagesScrollRef],
  )

  const openChatSearch = useCallback(() => {
    setChatSearchOpen(true)
    if (chatSearchQuery.trim()) {
      lastSearchQueryRef.current = '\u0000'
    }
  }, [chatSearchQuery])

  const closeChatSearch = useCallback(() => {
    searchJumpSeqRef.current += 1
    setChatSearchOpen(false)
    setSearchActiveMessageId(null)
    clearChatSearchHighlight()
    lastSearchQueryRef.current = ''
  }, [])

  const stepChatSearch = useCallback(
    (delta: number) => {
      if (chatSearchMatches.length === 0) return
      const next =
        (chatSearchIndex + delta + chatSearchMatches.length) %
        chatSearchMatches.length
      setChatSearchIndex(next)
      scheduleChatSearchJump(
        chatSearchMatches[next].messageId,
        chatSearchQuery,
      )
    },
    [
      chatSearchIndex,
      chatSearchMatches,
      chatSearchQuery,
      scheduleChatSearchJump,
    ],
  )

  useEffect(() => {
    if (!chatSearchOpen) return
    const items = findChatSearchMatches(messages, chatSearchQuery)
    setChatSearchMatches(items)
    const query = chatSearchQuery.trim()
    const changed = query !== lastSearchQueryRef.current
    lastSearchQueryRef.current = query
    if (changed) {
      clearChatSearchHighlight()
      setSearchActiveMessageId(null)
      setChatSearchIndex(0)
      if (query && items.length > 0) {
        scheduleChatSearchJump(items[0].messageId, query)
      }
      return
    }
    setChatSearchIndex((prev) =>
      items.length === 0 ? 0 : Math.min(prev, items.length - 1),
    )
  }, [chatSearchOpen, chatSearchQuery, messages, scheduleChatSearchJump])

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && chatSearchOpen) {
        event.preventDefault()
        closeChatSearch()
        return
      }
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.shiftKey ||
        event.key.toLowerCase() !== 'f'
      ) {
        return
      }
      if (!activeSessionId || settingsOpen || opsOpen) return
      event.preventDefault()
      openChatSearch()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [
    activeSessionId,
    chatSearchOpen,
    closeChatSearch,
    openChatSearch,
    opsOpen,
    settingsOpen,
  ])

  useEffect(() => {
    closeChatSearch()
  }, [activeSessionId, closeChatSearch])

  // 保活视图：当前会话 + 已经渲染过并留下快照的历史会话
  const paneSessionIds = useMemo(() => {
    const ids: string[] = []
    for (const item of keepAliveSessions) {
      if (item.id === activeSessionId || item.id in keepAliveSnapshots) {
        ids.push(item.id)
      }
    }
    if (activeSessionId && !ids.includes(activeSessionId)) {
      ids.unshift(activeSessionId)
    }
    return ids
  }, [activeSessionId, keepAliveSessions, keepAliveSnapshots])

  const registerViewportApi = useCallback(
    (sessionId: string, api: ViewportApi | null) => {
      if (api) viewportApisRef.current.set(sessionId, api)
      else viewportApisRef.current.delete(sessionId)
    },
    [],
  )

  // 滚动状态（贴底跟随、回底按钮、历史高亮）只作用于当前会话的滚动容器
  const handleActiveScrollerChange = useCallback(
    (sessionId: string, element: HTMLDivElement | null) => {
      if (!element) {
        // 当前会话已经换人，旧视图的卸载不能把新容器清掉
        if (activeSessionIdRef.current !== sessionId) return
        messagesScrollRef.current = null
        bindScrollIntent(null)
        return
      }
      messagesScrollRef.current = element
      bindScrollIntent(element)
    },
    [activeSessionIdRef, bindScrollIntent, messagesScrollRef],
  )

  const onMessagesScroll = useCallback(() => {
    handleMessagesScroll()
  }, [handleMessagesScroll])

  const scrollToMessage = useCallback((messageId: number) => {
    const api = viewportApisRef.current.get(String(activeSessionIdRef.current))
    return api ? api.scrollToMessage(messageId) : false
  }, [activeSessionIdRef])
  scrollToMessageRef.current = scrollToMessage

  const setupBanner = setupStatus?.needs_setup ? (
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
  ) : null

  const emptyConversation = messages.length === 0 && !hasSessionActivity
  const welcomeTab = WELCOME_TABS.find((tab) => tab.key === welcomeTabKey) ?? WELCOME_TABS[0]

  const welcomeNode = (
                    <div className="welcome">
                      <h1>有迹，我帮你巡检排障</h1>
                      <p>
                        连接真实服务器、检索运维手册，写操作会在执行前请求你的审批。
                      </p>
                      <div className="welcome-tabs" role="tablist" aria-label="常用场景">
                        {WELCOME_TABS.map((tab) => (
                          <button
                            key={tab.key}
                            type="button"
                            role="tab"
                            aria-selected={tab.key === welcomeTab.key}
                            className={`welcome-tab${
                              tab.key === welcomeTab.key ? ' is-active' : ''
                            }`}
                            onClick={() => setWelcomeTabKey(tab.key)}
                          >
                            {tab.icon}
                            <span>{tab.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>
  )

  const welcomeSuggestionsNode = (
                    <div className="welcome-suggest-wrap">
                      <div className="welcome-suggest" role="list">
                        {welcomeTab.items.map((item) => (
                          <button
                            key={item.title}
                            type="button"
                            role="listitem"
                            className="welcome-suggest-row"
                            title={item.description}
                            onClick={() => applySuggestion(item.prompt)}
                          >
                            <span className="welcome-suggest-title">{item.title}</span>
                          </button>
                        ))}
                      </div>
                    </div>
  )

  // 插话消息按来源运行 id 映射，供运行内部按 user_injection 位置渲染
  const interjectionMessageByRun = useMemo(
    () => buildInterjectionMap(messages, runs),
    [runs, messages],
  )

  const turnView = useMemo<TurnViewData>(
    () => ({
      runs,
      activeRun,
      events,
      runEventHistory,
      interjectionMessageByRun,
      hasSessionActivity,
      canEditLastMessage,
      lastUserMessageId,
    }),
    [
      runs,
      activeRun,
      events,
      runEventHistory,
      interjectionMessageByRun,
      hasSessionActivity,
      canEditLastMessage,
      lastUserMessageId,
    ],
  )

  const renderTurnItem = useCallback(
    (turn: ConversationTurn, view: TurnViewData) => {
      const deliveredInterjectionIds = new Set<number>()
      turn.runs.forEach(({ run }) => {
        const runEvents =
          run.id === view.activeRun?.id
            ? view.events
            : view.runEventHistory[run.id] || []
        for (const event of runEvents) {
          if (event.kind !== 'user_injection') continue
          const sourceIds = Array.isArray(event.payload.source_run_ids)
            ? event.payload.source_run_ids
            : []
          for (const sourceId of sourceIds) {
            const message = view.interjectionMessageByRun.get(String(sourceId))
            if (message) deliveredInterjectionIds.add(message.id)
          }
        }
      })
      const remainingInterjections = turn.interjections.filter(
        (item) => !deliveredInterjectionIds.has(item.id),
      )
      const renderInterjectionRow = (item: MessageInfo) => (
        <MessageRow
          key={`interjection-${item.id}`}
          item={item}
          editable={false}
          editing={false}
          editValue=""
          editSaving={false}
          located={false}
          searchHit={searchActiveMessageId === item.id}
          onStartEdit={() => {}}
          onEditChange={() => {}}
          onCancelEdit={() => {}}
          onSubmitEdit={() => {}}
          onFeedback={updateMessageFeedback}
          onClearFeedback={clearMessageFeedback}
        />
      )
      return (
        <Fragment key={turn.userId}>
                          <MessageRow
                            item={turn.user}
                            editable={
                              view.canEditLastMessage &&
                              turn.user.id === view.lastUserMessageId
                            }
                            editing={editingMessageId === turn.user.id}
                            editValue={editDraft}
                            editSaving={editSaving}
                            located={historyLocatedId === turn.user.id}
                            searchHit={searchActiveMessageId === turn.user.id}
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
                                  run.id === view.activeRun?.id
                                    ? view.events
                                    : view.runEventHistory[run.id] || []
                                }
                                renderInterjection={(sourceRunIds) =>
                                  sourceRunIds.map((sourceId) => {
                                    const message =
                                      view.interjectionMessageByRun.get(sourceId)
                                    return message
                                      ? renderInterjectionRow(message)
                                      : null
                                  })
                                }
                                deciding={deciding}
                                continuing={continuingBudget}
                                canContinue={
                                  run.id === view.runs[0]?.id &&
                                  !view.hasSessionActivity
                                }
                                onDecide={handleDecide}
                                onContinue={(compact) => void continueAfterBudget(compact)}
                                onOpenBudgetSettings={() =>
                                  openSettings(false, 'approval')
                                }
                                onSendMessage={(text) => void send(text)}
                              />
                              {assistants.map((item) => (
                                <MessageRow
                                  key={item.id}
                                  item={item}
                                  searchHit={searchActiveMessageId === item.id}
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
                              searchHit={searchActiveMessageId === item.id}
                              onFeedback={updateMessageFeedback}
                              onClearFeedback={clearMessageFeedback}
                            />
                          ))}
                          {remainingInterjections.map(renderInterjectionRow)}
                        </Fragment>
      )
    },
    [
      cancelEditMessage,
      clearMessageFeedback,
      continueAfterBudget,
      continuingBudget,
      deciding,
      editDraft,
      editingMessageId,
      editSaving,
      handleDecide,
      historyLocatedId,
      openSettings,
      openWorkbenchPanel,
      searchActiveMessageId,
      send,
      startEditMessage,
      submitEditMessage,
      updateMessageFeedback,
    ],
  )

  // 流式内容和无归属的运行过程作为临时的列表末项，与普通消息一起按流式布局排布
  // 最近一步的旁白已经作为执行过程的段输出渲染，避免和流式文本重复
  const lastStepNarration = useMemo(() => {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index].kind === 'agent_step') {
        return String(events[index].payload.narration ?? '').trim()
      }
    }
    return ''
  }, [events])

  const showLiveRun =
    activeRun != null &&
    activeRun.question_message_id == null &&
    !conversationTurns.some((turn) =>
      turn.runs.some((entry) => entry.run.id === activeRun.id),
    )
  const showLiveStream = streamPresent

  const liveRunNode =
    showLiveRun && activeRun ? (
      <InlineRunProcess
        run={activeRun}
        events={events}
        deciding={deciding}
        continuing={continuingBudget}
        canContinue={activeRun.id === runs[0]?.id && !hasSessionActivity}
        onDecide={handleDecide}
        onContinue={() => void continueAfterBudget()}
        onOpenBudgetSettings={() => openSettings(false, 'approval')}
        onSendMessage={(text) => void send(text)}
      />
    ) : null

  const liveStreamNode = showLiveStream ? (
    <StreamingMessage
      narration={lastStepNarration}
      scrollRef={messagesScrollRef}
      stickRef={stickToBottomRef}
      onGrow={handleMessagesScroll}
    />
  ) : null

  return (
    <ConfigProvider
      locale={zhCN}
      button={{ autoInsertSpace: false }}
      theme={{
        algorithm: darkTheme ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          borderRadius: 8,
          colorPrimary: themeSeed.accent,
          colorPrimaryHover: themeSeed.accentHover,
          colorPrimaryActive: themeSeed.accentActive,
          colorInfo: themeSeed.accent,
          colorLink: themeSeed.accentLink,
          /* 种子色全部来自 CSS 变量：配色切换只改 palettes.css，antd 自动跟随 */
          ...(darkTheme ? { colorBgBase: themeSeed.canvas } : null),
          colorBgLayout: themeSeed.bgLayout,
          colorBgContainer: themeSeed.surface,
          colorBgElevated: themeSeed.bgElevated,
          colorText: themeSeed.text,
          colorTextSecondary: themeSeed.textSecondary,
          colorTextTertiary: themeSeed.textTertiary,
          colorBorder: themeSeed.border,
          colorBorderSecondary: themeSeed.borderSoft,
          colorFillTertiary: themeSeed.fillTertiary,
          controlHeight: 34,
          fontSize: 13,
          boxShadowSecondary: darkTheme
            ? '0 8px 24px rgba(0, 0, 0, 0.45)'
            : '0 8px 24px rgba(16, 24, 40, 0.08)',
          fontFamily:
            '"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif',
        },
        components: {
          Button: {
            fontWeight: 500,
            primaryShadow: 'none',
            defaultShadow: 'none',
          },
          Input: {
            activeShadow: themeSeed.focusShadow,
          },
          Select: {
            optionSelectedBg: themeSeed.selectedBg,
          },
          Modal: {
            borderRadiusLG: 8,
            titleFontSize: 15,
          },
          Drawer: {
            paddingLG: 24,
          },
          Tabs: {
            inkBarColor: themeSeed.accent,
            itemSelectedColor: themeSeed.text,
            itemColor: themeSeed.textSecondary,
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
            themeResolved={resolvedTheme}
            colorPalette={colorPalette}
            onColorPaletteChange={setColorPalette}
            onClose={() => {
              setSettingsOpen(false)
              void refreshSetupStatus()
              void refreshModels()
              void refreshProjects()
              void refreshExternalTools()
            }}
            onChanged={() => void refreshSetupStatus()}
            onOpenKnowledge={() => {
              setSettingsOpen(false)
              setKnowledgeTab('documents')
              setKnowledgeOpen(true)
            }}
          />
        </Suspense>
      ) : (
      <Layout className="app">
        <SessionSidebar
          c={c}
          onOpenPalette={() => setPaletteOpen(true)}
          themeMode={themeMode}
          onThemeModeChange={setThemeMode}
          themeResolved={resolvedTheme}
          colorPalette={colorPalette}
          onColorPaletteChange={setColorPalette}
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
          {knowledgeOpen ? (
            <LazyBoundary>
              <Suspense
                fallback={
                  <div className="page-loading">
                    <Spin />
                  </div>
                }
              >
                <KnowledgePage
                  open
                  section={knowledgeTab}
                  onSectionChange={setKnowledgeTab}
                  onClose={() => setKnowledgeOpen(false)}
                  workspaces={workspaces}
                  defaultWorkspaceId={contextWorkspaceId}
                  initialQuery={knowledgeQuery}
                  sidebarCollapsed={sidebarCollapsed}
                  onExpandSidebar={() => setSidebarCollapsed(false)}
                />
              </Suspense>
            </LazyBoundary>
          ) : opsOpen ? (
            <LazyBoundary>
              <Suspense
                fallback={
                  <div className="page-loading">
                    <Spin />
                  </div>
                }
              >
                <OpsPage
                  open
                  section={opsSection}
                  onSectionChange={setOpsSection}
                  onClose={() => setOpsOpen(false)}
                  workspaces={workspaces}
                  defaultWorkspaceId={contextWorkspaceId}
                  projects={projects}
                  onOpenSession={openSession}
                  onOpenConnections={() => openSettings(false, 'connections')}
                  sidebarCollapsed={sidebarCollapsed}
                  onExpandSidebar={() => setSidebarCollapsed(false)}
                />
              </Suspense>
            </LazyBoundary>
          ) : automationOpen ? (
            <Suspense fallback={null}>
              <AutomationPage
                onClose={() => setAutomationOpen(false)}
                sidebarCollapsed={sidebarCollapsed}
                onExpandSidebar={() => setSidebarCollapsed(false)}
                agents={agents}
                workspaces={workspaces}
                projects={projects}
                defaultWorkspaceId={contextWorkspaceId}
                defaultProjectAlias={projectAlias || null}
                onOpenSession={openSession}
              />
            </Suspense>
          ) : workshopOpen ? (
            <Suspense fallback={null}>
              <WorkshopPage
                onClose={() => setWorkshopOpen(false)}
                sidebarCollapsed={sidebarCollapsed}
                onExpandSidebar={() => setSidebarCollapsed(false)}
                onChanged={() => void refreshAgents()}
                onUseAgent={handleUseExpert}
                defaultTab={c.workshopTab}
              />
            </Suspense>
          ) : (
          <>
          <header className={`topbar${sidebarCollapsed ? ' is-collapsed' : ''}`}>
            <div className="topbar-left">
              <button
                type="button"
                className="topbar-icon-button topbar-sidebar-toggle"
                title={sidebarCollapsed ? '展开侧栏（⌘B）' : '收起侧栏（⌘B）'}
                aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
                aria-expanded={!sidebarCollapsed}
                onClick={() => setSidebarCollapsed((value) => !value)}
              >
                {sidebarCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              </button>
              {/* 一枚 chip 承载全部语境：工作区图标 + 会话标题 + 运行状态点 + ··· 菜单。
                  服务器与权限在输入框工具栏，顶栏不再重复。 */}
              <div
                className="topbar-context-chip"
                title={`${activeSession?.title || '运维会话'} · 工作区 ${activeWorkspaceLabel}`}
              >
                <FolderOpenOutlined
                  className="topbar-chip-icon"
                  aria-hidden="true"
                />
                <span className="topbar-chip-title">
                  {activeSession?.title || '运维会话'}
                </span>
                {activeRun && ACTIVE_STATUSES.has(activeRun.status) && (
                  <i
                    className={`topbar-chip-dot is-${sessionStatusTone(activeRun.status)}`}
                    title={STATUS_TEXT[activeRun.status] ?? activeRun.status}
                  />
                )}
                <Dropdown
                  trigger={['click']}
                  placement="bottomRight"
                  menu={{
                    items: [
                      {
                        type: 'group',
                        label: `工作区 · ${activeWorkspaceLabel}`,
                        children: [
                          {
                            key: 'open',
                            icon: <FolderOpenOutlined />,
                            label: `用 ${defaultEditor?.name || '默认应用'} 打开目录`,
                            disabled: !activeWorkspace,
                          },
                          {
                            key: 'knowledge',
                            icon: <FileTextOutlined />,
                            label: '知识库与记忆',
                            disabled: !activeWorkspace,
                          },
                          {
                            key: 'workspace',
                            icon: <PlusOutlined />,
                            label: '新建工作区',
                          },
                        ],
                      },
                      { type: 'divider' },
                      {
                        type: 'group',
                        label: '会话',
                        children: [
                          {
                            key: 'rename',
                            icon: <EditOutlined />,
                            label: '重命名',
                            disabled: !activeSession,
                          },
                          {
                            key: 'pin',
                            icon: activeSession?.pinned ? (
                              <PushpinFilled />
                            ) : (
                              <PushpinOutlined />
                            ),
                            label: activeSession?.pinned ? '取消置顶' : '置顶',
                            disabled: !activeSession,
                          },
                          {
                            key: 'export',
                            icon: <DownloadOutlined />,
                            label: '导出记录',
                            disabled: !activeSession,
                          },
                        ],
                      },
                    ],
                    onClick: ({ key }) => {
                      if (key === 'open') void launchExternal('open_workspace')
                      else if (key === 'knowledge') {
                        setKnowledgeTab('memory')
                        setKnowledgeOpen(true)
                      }
                      else if (key === 'workspace') openWorkspaceModal(null)
                      else if (key === 'rename' && activeSession) startRename(activeSession)
                      else if (key === 'pin' && activeSession) void togglePin(activeSession)
                      else if (key === 'export' && activeSession) void exportSession(activeSession)
                    },
                  }}
                >
                  <button
                    type="button"
                    className="topbar-chip-more"
                    aria-label="工作区与会话操作"
                    title="工作区与会话"
                  >
                    <EllipsisOutlined />
                  </button>
                </Dropdown>
              </div>
            </div>
            <div className="topbar-actions">
              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{
                  items: [
                    {
                      key: 'ssh',
                      icon: <CodeOutlined />,
                      label: `${defaultTerminal?.name || '终端'} · SSH`,
                      disabled: !activeEnvironment,
                    },
                    {
                      key: 'sftp',
                      icon: <GlobalOutlined />,
                      label: `${defaultSftp?.name || 'SFTP'} · SFTP`,
                      disabled: !activeEnvironment,
                    },
                    {
                      key: 'workspace',
                      icon: <FolderOpenOutlined />,
                      label: `${defaultEditor?.name || '默认应用'} · 工作区目录`,
                      disabled: !activeWorkspace,
                    },
                    { type: 'divider' },
                    { key: 'settings', icon: <SettingOutlined />, label: '配置打开方式…' },
                  ],
                  onClick: ({ key }) => {
                    if (key === 'ssh' || key === 'sftp') void launchExternal(key)
                    else if (key === 'workspace') void launchExternal('open_workspace')
                    else openSettings(false, 'external')
                  },
                }}
              >
                <button
                  type="button"
                  className="topbar-icon-button"
                  aria-label="打开终端或目录"
                  title={
                    launchingExternal
                      ? '正在打开…'
                      : activeEnvironment
                        ? `用 ${defaultTerminal?.name || '终端'} 打开 SSH`
                        : `用 ${defaultEditor?.name || '默认应用'} 打开目录`
                  }
                  disabled={(!activeEnvironment && !activeWorkspace) || launchingExternal}
                >
                  {launchingExternal ? (
                    <LoadingOutlined />
                  ) : (
                    <CodeOutlined />
                  )}
                  <DownOutlined className="topbar-icon-caret" aria-hidden="true" />
                </button>
              </Dropdown>
              <Button
                className="topbar-search-toggle"
                size="small"
                icon={<SearchOutlined />}
                title="搜索当前对话（⌘F）"
                aria-label="搜索当前对话"
                onClick={openChatSearch}
              />
              <button
                type="button"
                className={`topbar-icon-button topbar-panel-toggle${panelOpen ? ' is-active' : ''}`}
                title={panelOpen ? '收起面板（⌘J）' : '展开面板（⌘J）'}
                aria-label={panelOpen ? '收起面板' : '展开面板'}
                aria-expanded={panelOpen}
                onClick={() => setPanelOpen((value) => !value)}
              >
                {panelOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
              </button>
            </div>
          </header>
          <div
            className={`main ${showRunPanel ? 'with-run-panel' : ''}`}
            style={{ '--workbench-panel-width': `${panelWidth}px` } as CSSProperties}
          >
            <div className={`conversation-column${emptyConversation ? ' is-empty-conversation' : ''}`}>
              <div className="messages-viewport">
                {paneSessionIds.length === 0 ? (
                  <div className="session-view">
                    <div className="messages-scroll">
                      <div className="messages-flow">
                        <div className="messages-inner">
                          {setupBanner}
                          {welcomeNode}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  paneSessionIds.map((sessionId) => (
                    <SessionMessageViewport
                      key={sessionId}
                      sessionId={sessionId}
                      active={sessionId === activeSessionId}
                      settling={sessionSwitching}
                      snapshot={keepAliveSnapshots[sessionId] ?? null}
                      turns={conversationTurns}
                      view={turnView}
                      messagesCount={messages.length}
                      streamActivity={streamActivity}
                      liveRunNode={liveRunNode}
                      liveStreamNode={liveStreamNode}
                      setupBanner={setupBanner}
                      welcomeNode={welcomeNode}
                      renderTurnItem={renderTurnItem}
                      stickToBottomRef={stickToBottomRef}
                      onActiveScrollerChange={handleActiveScrollerChange}
                      onScroll={onMessagesScroll}
                      registerApi={registerViewportApi}
                    />
                  ))
                )}
              {sessionSwitching && (
                <div className="messages-settling" aria-hidden="true">
                  <Spin size="small" />
                </div>
              )}
              <ChatSearchBar
                open={chatSearchOpen}
                query={chatSearchQuery}
                index={chatSearchIndex}
                total={chatSearchMatches.length}
                onQueryChange={setChatSearchQuery}
                onNext={() => stepChatSearch(1)}
                onPrev={() => stepChatSearch(-1)}
                onClose={closeChatSearch}
              />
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
                            scrollToMessage(turn.userId)
                            window.requestAnimationFrame(() =>
                              window.requestAnimationFrame(() =>
                                jumpToHistoryTurn(turn.userId),
                              ),
                            )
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
              {emptyConversation && welcomeSuggestionsNode}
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
                  workspace={activeWorkspace}
                  activeRun={inspectedRun}
                  events={inspectedEvents}
                  activeSessionId={activeSessionId}
                  shareMemory={activeSession?.share_memory !== false}
                  onToggleShareMemory={(value) =>
                    void updateSessionSettings({ share_memory: value })
                  }
                  leases={leases}
                  onRevokeLease={(leaseId) => void revokeLease(leaseId)}
                  searchOpen={resourceSearchOpen}
                  onSearchClose={() => setResourceSearchOpen(false)}
                  onOpenKnowledge={(tab = 'documents') => {
                    setKnowledgeTab(tab)
                    setKnowledgeOpen(true)
                  }}
                  onExport={() => {
                    if (activeSession) void exportSession(activeSession)
                  }}
                  onClose={() => {
                    setPanelOpen(false)
                    setResourceSearchOpen(false)
                  }}
                />
              </>
            )}
          </div>
          </>
          )}
        </Content>
        <AppDrawers c={c} />
        {paletteMounted ? (
          <Suspense fallback={null}>
            <CommandPalette
              open={paletteOpen}
              onClose={() => setPaletteOpen(false)}
              c={c}
            />
          </Suspense>
        ) : null}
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
            允许YOUJI使用完全访问？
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
