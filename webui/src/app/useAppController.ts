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
import { useLayoutController } from './useLayoutController'
import { useAttachmentsController } from './useAttachmentsController'
import { useComposerQueueController } from './useComposerQueueController'
import { useComposerSendController } from './useComposerSendController'
import { usePermissionController } from './usePermissionController'
import { useSessionActionsController } from './useSessionActionsController'
import { useRunStreamController } from './useRunStreamController'
import { useFeedbackController } from './useFeedbackController'
import { useLeasesController } from './useLeasesController'
import { useSessionViews } from './useSessionViews'
import { useScrollController } from './useScrollController'

export function useAppController() {
  const layout = useLayoutController()
  const {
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
    composerHeight,
    setComposerHeight,
    startComposerResize,
    startColumnResize,
  } = layout

  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<MessageInfo[]>([])
  const [runs, setRuns] = useState<RunInfo[]>([])
  const [activeRun, setActiveRun] = useState<RunInfo | null>(null)
  const [events, setEvents] = useState<RunEventInfo[]>([])
  const [runEventHistory, setRunEventHistory] = useState<Record<string, RunEventInfo[]>>({})
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [streamText, setStreamText] = useState('')
  const [thinkingText, setThinkingText] = useState('')
  const [question, setQuestion] = useState('')
  const [busy, setBusy] = useState(false)
  const [deciding, setDeciding] = useState<string | null>(null)
  const [knowledgeOpen, setKnowledgeOpen] = useState(false)
  const [knowledgeTab, setKnowledgeTab] = useState<'documents' | 'search' | 'memory'>('documents')
  const [workshopOpen, setWorkshopOpen] = useState(false)
  const [automationOpen, setAutomationOpen] = useState(false)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const [sessionContext, setSessionContext] = useState<SessionContextInfo | null>(null)
  const [contextCompacting, setContextCompacting] = useState(false)
  const [dashboardOpen, setDashboardOpen] = useState(false)
  const [opsOpen, setOpsOpen] = useState(false)
  const [externalTools, setExternalTools] = useState<ExternalToolsConfig | null>(null)
  const [launchingExternal, setLaunchingExternal] = useState(false)
  const [continuingBudget, setContinuingBudget] = useState(false)
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([])
  const [workspaceId, setWorkspaceId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null
    return window.localStorage.getItem('ops-agent.workspace') || null
  })
  const [settingsOpen, setSettingsOpen] = useState(
    () => typeof window !== 'undefined' && window.location.hash === '#settings',
  )
  const [settingsFirstRun, setSettingsFirstRun] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SectionKey>('model')
  const [setupStatus, setSetupStatus] = useState<SettingsStatus | null>(null)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentId, setAgentId] = useState<string | undefined>(undefined)
  const [models, setModels] = useState<AvailableModelInfo[]>([])
  const [sessionModelId, setSessionModelId] = useState('')
  const [permissionMode, setPermissionMode] = useState('auto')
  const [projects, setProjects] = useState<ServerTargetInfo[]>([])
  const [projectAlias, setProjectAlias] = useState('')
  const [sessionStatusFilter, setSessionStatusFilter] = useState<
    'all' | 'active' | 'unread'
  >('all')
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set(),
  )
  const esRef = useRef<EventSource | null>(null)
  const activeSessionIdRef = useRef<string | null>(null)
  const sessionsRef = useRef<SessionInfo[]>([])
  const autoExpandedSessionRef = useRef<string | null>(null)
  const handledClientCalls = useRef<Set<string>>(new Set())
  const bootstrapped = useRef(false)

  const scroll = useScrollController({
    activeSessionId,
    settingsOpen,
    composerHeight,
    messages,
    streamText,
    thinkingText,
  })
  const {
    showScrollToBottom,
    setShowScrollToBottom,
    historyActiveId,
    setHistoryActiveId,
    historyLocatedId,
    setHistoryLocatedId,
    historyPreviewId,
    setHistoryPreviewId,
    messagesScrollRef,
    lastMessagesScrollRef,
    stickToBottomRef,
    historyLocateTimerRef,
    historyTurnCountRef,
    handleMessagesScroll,
    scrollMessagesToBottom,
    jumpToHistoryTurn,
  } = scroll


  const leasesState = useLeasesController(activeSessionId)
  const { leases, setLeases, loadLeases, revokeLease } = leasesState

  const openSettings = useCallback((firstRun = false, section: SectionKey = 'model') => {
    setSettingsFirstRun(firstRun)
    setSettingsSection(section)
    setSettingsOpen(true)
  }, [])

  const refreshSetupStatus = useCallback(async () => {
    try {
      const status = await api.getSettingsStatus()
      setSetupStatus(status)
      return status
    } catch (error) {
      console.error(error)
      return null
    }
  }, [])

  useEffect(() => {
    try {
      if (settingsOpen) {
        if (window.location.hash !== '#settings') {
          window.history.replaceState(null, '', '#settings')
        }
      } else if (window.location.hash === '#settings') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search)
      }
    } catch {
      // file:// 下部分环境不允许改历史记录，不影响设置页本身
    }
  }, [settingsOpen])

  const refreshSessions = useCallback(async () => {
    const list = await api.listSessions()
    setSessions(list)
    return list
  }, [])

  const markSessionRead = useCallback(async (sessionId: string) => {
    try {
      const updated = await api.markSessionRead(sessionId)
      setSessions((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      )
    } catch (error) {
      console.error(error)
    }
  }, [])




  useEffect(() => {
    activeSessionIdRef.current = activeSessionId
    sessionsRef.current = sessions
  }, [activeSessionId, sessions])

  useEffect(() => {
    setCollapsedGroups(new Set())
  }, [sessionStatusFilter])

  useEffect(() => {
    setEditingMessageId(null)
    setEditDraft('')
  }, [activeSessionId])

  useEffect(() => {
    if (!activeSessionId || autoExpandedSessionRef.current === activeSessionId) {
      return
    }
    const session = sessions.find((item) => item.id === activeSessionId)
    if (!session) return
    autoExpandedSessionRef.current = activeSessionId
    const key = session.workspace_id || '__unassigned__'
    setCollapsedGroups((prev) => {
      if (!prev.has(key)) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
  }, [activeSessionId, sessions])

  useEffect(() => {
    if (!activeSessionId || document.visibilityState !== 'visible') return
    const current = sessions.find((session) => session.id === activeSessionId)
    if (current?.unread) void markSessionRead(activeSessionId)
  }, [activeSessionId, markSessionRead, sessions])

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshSessions()
    }, 4000)
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void refreshSessions()
      const sessionId = activeSessionIdRef.current
      if (sessionId) void markSessionRead(sessionId)
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [markSessionRead, refreshSessions])

  const refreshSessionContext = useCallback(async (sessionId: string) => {
    try {
      setSessionContext(await api.getSessionContext(sessionId))
    } catch (error) {
      console.error(error)
      setSessionContext(null)
    }
  }, [])

  const refreshAgents = useCallback(async () => {
    setAgents(await api.listAgents())
  }, [])

  const refreshProjects = useCallback(async () => {
    try {
      setProjects(await api.listServerTargets())
    } catch (error) {
      console.error(error)
    }
  }, [])

  const refreshExternalTools = useCallback(async () => {
    try {
      setExternalTools(await api.getExternalToolsConfig())
    } catch (error) {
      console.error(error)
      setExternalTools(null)
    }
  }, [])

  const refreshWorkspaces = useCallback(async () => {
    try {
      const list = await api.listWorkspaces()
      setWorkspaces(list)
      return list
    } catch (error) {
      console.error(error)
      setWorkspaces([])
      return []
    }
  }, [])

  const refreshModels = useCallback(async () => {
    try {
      setModels(await api.listAvailableModels())
    } catch (error) {
      console.error(error)
    }
  }, [])


  const runStream = useRunStreamController({
    esRef,
    handledClientCalls,
    activeSessionIdRef,
    setActiveRun,
    setEvents,
    setStreamText,
    setThinkingText,
    setBusy,
    setRuns,
    setMessages,
    markSessionRead,
    refreshSessionContext,
    refreshSessions,
  })
  const { showRun } = runStream

  useEffect(() => {
    if (!activeSessionId) return
    const session = sessions.find((item) => item.id === activeSessionId)
    if (!session?.last_run_at) return
    const runAt = Date.parse(session.last_run_at)
    const activeFinishedAt = activeRun?.finished_at
      ? Date.parse(activeRun.finished_at)
      : Number.NaN
    const activeStartedAt = activeRun?.started_at
      ? Date.parse(activeRun.started_at)
      : activeRun?.created_at
        ? Date.parse(activeRun.created_at)
        : Number.NaN
    const activeIsLatestStart =
      !Number.isFinite(activeStartedAt) ||
      !Number.isFinite(runAt) ||
      activeStartedAt >= runAt - 1500
    const activeOwnsLatest =
      activeRun?.session_id === activeSessionId &&
      (ACTIVE_STATUSES.has(activeRun.status)
        ? activeIsLatestStart
        : Number.isFinite(runAt) &&
          Number.isFinite(activeFinishedAt) &&
          activeFinishedAt >= runAt - 1500)
    if (activeOwnsLatest) return
    void api
      .listRuns(activeSessionId)
      .then((list) => {
        setRuns(list)
        const latest = list[0]
        if (!latest || latest.id === activeRun?.id) return
        showRun(latest)
        void api.listMessages(activeSessionId).then(setMessages)
      })
      .catch((error) => console.error(error))
  }, [activeRun, activeSessionId, sessions, showRun])

  useEffect(() => {
    if (!activeRun) return
    const current = runs.find((item) => item.id === activeRun.id)
    if (
      !current ||
      current.status === activeRun.status ||
      !TERMINAL_STATUSES.has(current.status)
    ) {
      return
    }
    setActiveRun(current)
    setBusy(false)
    setStreamText('')
    setThinkingText('')
    void api.listMessages(activeRun.session_id).then(setMessages)
  }, [activeRun, runs])

  const openSession = useCallback(
    async (sessionId: string, workspaceHint?: string | null) => {
      if (workspaceHint !== undefined) {
        setWorkspaceId(workspaceHint)
      } else {
        const target = sessionsRef.current.find((item) => item.id === sessionId)
        if (target) setWorkspaceId(target.workspace_id ?? null)
      }
      setActiveSessionId(sessionId)
      void markSessionRead(sessionId)
      setContextOpen(false)
      setSessionContext(null)
      setAttachments([])
      setSelectedRunId(null)
      setRunEventHistory({})
      setStreamText('')
      setThinkingText('')
      const [messageList, runList] = await Promise.all([
        api.listMessages(sessionId),
        api.listRuns(sessionId),
      ])
      setMessages(messageList)
      setRuns(runList)
      void refreshSessionContext(sessionId)
      const current = runList.find((run) => ACTIVE_STATUSES.has(run.status)) ?? runList[0] ?? null
      if (current) {
        showRun(current)
      } else {
        esRef.current?.close()
        setActiveRun(null)
        setEvents([])
        setBusy(false)
      }
    },
    [markSessionRead, refreshSessionContext, showRun],
  )

  const createSession = useCallback(
    async (targetWorkspaceId?: string | null) => {
      const target =
        targetWorkspaceId === undefined ? workspaceId : targetWorkspaceId
      const created = await api.createSession(
        '新的运维会话',
        undefined,
        undefined,
        target || null,
      )
      await refreshSessions()
      await openSession(created.id, created.workspace_id)
    },
    [openSession, refreshSessions, workspaceId],
  )

  const selectWorkspace = useCallback(
    async (nextWorkspaceId: string) => {
      const next = nextWorkspaceId || null
      setWorkspaceId(next)
      try {
        window.localStorage.setItem('ops-agent.workspace', next || '')
      } catch {
        // 忽略隐私模式下的 localStorage 限制
      }
      const list = await refreshSessions()
      const scoped = next
        ? list.filter((session) => session.workspace_id === next)
        : list
      if (scoped.length > 0) {
        await openSession(scoped[0].id, next)
      } else {
        await createSession(next)
      }
    },
    [createSession, openSession, refreshSessions],
  )

  const defaultEntryForProvider = useCallback(
    (providerId: string | null | undefined) =>
      providerId
        ? models.find(
            (model) => model.provider_id === providerId && model.is_default,
          ) || models.find((model) => model.provider_id === providerId) || null
        : null,
    [models],
  )

  useEffect(() => {
    const session = sessions.find((item) => item.id === activeSessionId)
    if (session) {
      setSessionModelId(
        session.model_entry_id ||
          defaultEntryForProvider(session.model_provider_id)?.id ||
          '',
      )
      setPermissionMode(session.permission_mode ?? 'auto')
      setProjectAlias(session.project_alias ?? '')
    }
  }, [activeSessionId, defaultEntryForProvider, sessions])

  const updateSessionSettings = useCallback(
    async (patch: {
      model_provider_id?: string | null
      model_entry_id?: string | null
      project_alias?: string | null
      permission_mode?: string
      share_memory?: boolean
    }) => {
      if (!activeSessionId) return
      try {
        const updated = await api.updateSession(activeSessionId, patch)
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        )
        setSessionModelId(
          updated.model_entry_id ||
            defaultEntryForProvider(updated.model_provider_id)?.id ||
            '',
        )
        setPermissionMode(updated.permission_mode ?? 'auto')
        setProjectAlias(updated.project_alias ?? '')
      } catch (error) {
        console.error(error)
        message.error('会话设置保存失败')
      }
    },
    [activeSessionId, defaultEntryForProvider],
  )

  const sessionActions = useSessionActionsController({
    sessions,
    setSessions,
    activeSessionId,
    setActiveSessionId,
    activeSessionIdRef,
    openSession,
    createSession,
    refreshSessions,
  })
  const {
    renameTarget,
    renameValue,
    setRenameValue,
    renaming,
    deleteTarget,
    deleting,
    startRename,
    submitRename,
    togglePin,
    exportSession,
    requestDelete,
    confirmDelete,
    setRenameTarget,
    setRenaming,
    setDeleteTarget,
    setDeleting,
  } = sessionActions

  useEffect(() => {
    if (bootstrapped.current) return
    bootstrapped.current = true
    void refreshSetupStatus().then((status) => {
      if (status?.needs_setup) {
        setSettingsFirstRun(true)
        setSettingsOpen(true)
      }
    })
    void refreshAgents()
    void refreshModels()
    void refreshProjects()
    void refreshExternalTools()
    void refreshWorkspaces().then(async (workspaceList) => {
      const stored =
        workspaceId &&
        workspaceList.some(
          (item) => item.id === workspaceId && item.enabled,
        )
          ? workspaceId
          : null
      if (stored !== workspaceId) setWorkspaceId(stored)
      const list = await refreshSessions()
      if (list.length > 0) {
        void openSession(list[0].id, list[0].workspace_id)
      } else {
        void createSession(stored)
      }
    })
    return () => esRef.current?.close()
  }, [
    createSession,
    openSession,
    refreshAgents,
    refreshExternalTools,
    refreshModels,
    refreshProjects,
    refreshSessions,
    refreshSetupStatus,
    refreshWorkspaces,
    workspaceId,
  ])



  const permission = usePermissionController({
    permissionMode,
    activeSessionId,
    setPermissionMode,
    updateSessionSettings,
  })
  const {
    fullAccessConfirmOpen,
    setFullAccessConfirmOpen,
    pendingPermissionMode,
    applyPermissionMode,
    cancelFullAccess,
    confirmFullAccess,
  } = permission

  const attachmentsState = useAttachmentsController(activeSessionId)
  const {
    attachments,
    setAttachments,
    uploadingFiles,
    setUploadingFiles,
    fileInputRef,
    uploadFiles,
    handleComposerPaste,
    removeAttachment,
  } = attachmentsState




  const composerSend = useComposerSendController({
    question,
    activeSessionId,
    uploadingFiles,
    agentId,
    attachments,
    busy,
    activeRun,
    stickToBottomRef,
    setShowScrollToBottom,
    setQuestion,
    setAttachments,
    setRuns,
    setMessages,
    setActiveRun,
    setBusy,
    showRun,
    refreshSessionContext,
    refreshSessions,
  })
  const { stoppingSession, setStoppingSession, send, cancelActiveRun, stopCurrentSession } =
    composerSend

  const queue = useComposerQueueController({
    activeSessionId,
    setRuns,
    setMessages,
    refreshSessions,
    refreshSessionContext,
    showRun,
    stickToBottomRef,
  })
  const {
    interjectingRunId,
    queuedEditRunId,
    queuedEditDraft,
    setQueuedEditDraft,
    queuedEditSaving,
    deletingQueuedRunId,
    editingMessageId,
    editDraft,
    setEditDraft,
    editSaving,
    interjectQueuedRun,
    startQueuedEdit,
    cancelQueuedEdit,
    saveQueuedEdit,
    deleteQueuedRun,
    startEditMessage,
    cancelEditMessage,
    submitEditMessage,
    setInterjectingRunId,
    setQueuedEditRunId,
    setQueuedEditSaving,
    setDeletingQueuedRunId,
    setEditingMessageId,
    setEditSaving,
  } = queue

  const feedback = useFeedbackController(activeSessionId, setMessages)
  const { updateMessageFeedback, clearMessageFeedback } = feedback

  const handleDecide = useCallback(
    async (
      approvalId: string,
      decision: 'approved' | 'rejected',
      leaseMinutes = 0,
    ) => {
      setDeciding(approvalId)
      try {
        await api.decideApproval(approvalId, decision, leaseMinutes)
        if (activeSessionId) void loadLeases(activeSessionId)
      } catch (error) {
        console.error(error)
        message.error(`审批提交失败：${apiErrorMessage(error)}`)
        if (activeSessionId) {
          void api.listRuns(activeSessionId).then(setRuns)
          void api.listMessages(activeSessionId).then(setMessages)
          void refreshSessions()
        }
      } finally {
        setDeciding(null)
      }
    },
    [activeSessionId, loadLeases, refreshSessions],
  )


  useEffect(() => {
    const sessionId = activeSessionId
    const missing = runs.filter(
      (run) => run.id !== activeRun?.id && !runEventHistory[run.id] && TERMINAL_STATUSES.has(run.status),
    )
    if (!sessionId || missing.length === 0) return
    let cancelled = false
    void Promise.all(
      missing.map(async (run) => [run.id, await api.getRunEvents(run.id)] as const),
    ).then((results) => {
      if (!cancelled && activeSessionIdRef.current === sessionId) {
        setRunEventHistory((current) => ({ ...current, ...Object.fromEntries(results) }))
      }
    }).catch((error) => console.error(error))
    return () => { cancelled = true }
  }, [activeSessionId, activeRun?.id, runEventHistory, runs])

  const views = useSessionViews({
    sessions,
    activeSessionId,
    runs,
    activeRun,
    events,
    messages,
    busy,
    question,
    sessionStatusFilter,
    workspaces,
    workspaceId,
    projectAlias,
    projects,
    attachments,
    selectedRunId,
    sessionModelId,
    models,
    setupStatus,
    externalTools,
    permissionMode,
    runEventHistory,
  })
  const {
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
  } = views

  useEffect(() => {
    const lastId = historyTurns[historyTurns.length - 1]?.userId ?? null
    setHistoryActiveId((prev) => {
      if (
        historyTurnCountRef.current !== historyTurns.length ||
        prev === null ||
        !historyTurns.some((turn) => turn.userId === prev)
      ) {
        return lastId
      }
      return prev
    })
    historyTurnCountRef.current = historyTurns.length
    setHistoryPreviewId((prev) =>
      prev !== null && !historyTurns.some((turn) => turn.userId === prev)
        ? null
        : prev,
    )
  }, [historyTurns])
  useEffect(() => {
    return () => {
      if (historyLocateTimerRef.current) {
        window.clearTimeout(historyLocateTimerRef.current)
      }
    }
  }, [])
  useEffect(() => {
    if (!activeSessionId || queuedRuns.length === 0) return
    const timer = window.setInterval(() => {
      void api.listRuns(activeSessionId).then(setRuns)
    }, 1500)
    return () => window.clearInterval(timer)
  }, [activeSessionId, queuedRuns.length])
  const openWorkbenchPanel = (tab: WorkbenchPanelTab, runId?: string) => {
    if (runId) setSelectedRunId(runId)
    setPanelTab(tab)
    setPanelOpen(true)
  }

  const selectInspectedRun = async (run: RunInfo) => {
    setSelectedRunId(run.id)
    setPanelTab('run')
    if (run.id === activeRun?.id) return
    try {
      const history = await api.getRunEvents(run.id)
      if (activeSessionIdRef.current === run.session_id) {
        setRunEventHistory((current) => ({ ...current, [run.id]: history }))
      }
    } catch (error) {
      message.error(`读取运行记录失败：${apiErrorMessage(error)}`)
    }
  }

  const launchExternal = async (
    action: 'open_workspace' | 'ssh' | 'sftp',
    folderIndex = 0,
  ) => {
    if (action === 'open_workspace' && !activeWorkspace) {
      message.warning('当前会话未绑定工作区')
      return
    }
    if (action !== 'open_workspace' && !activeEnvironment) {
      message.warning('当前会话未选择环境')
      return
    }
    setLaunchingExternal(true)
    try {
      if (action === 'ssh') {
        const spec = await api.connectServerTarget(activeEnvironment!.id, {
          launch: true,
        })
        message.success(
          spec.agent_managed
            ? `已启动 Agent 托管连接：${spec.display_target}`
            : `已在默认终端打开 ${spec.display_target}`,
        )
        return
      }
      const result = await api.launchExternalTool(
        action === 'open_workspace'
          ? {
              action,
              workspace_id: activeWorkspace!.id,
              folder_index: folderIndex,
            }
          : {
              action,
              server_target_id: activeEnvironment!.id,
            },
      )
      const tool = externalTools?.tools.find((item) => item.id === result.tool_id)
      message.success(`已用 ${tool?.name || result.tool_id} 打开 ${result.display_target}`)
    } catch (error) {
      message.error(`打开失败：${apiErrorMessage(error)}`)
    } finally {
      setLaunchingExternal(false)
    }
  }

  const continueAfterBudget = async (compact = true) => {
    if (!activeSessionId) return
    setContinuingBudget(true)
    try {
      if (compact) {
        await api.compactSessionContext(activeSessionId)
      }
      const run = await api.createRun(
        activeSessionId,
        '请基于上一轮已有结果继续完成任务，不要重复已经完成的检查。',
        agentId,
      )
      setRuns((items) => [run, ...items])
      showRun(run)
      message.success(compact ? '上下文已压缩，正在继续运行' : '正在继续运行')
    } catch (error) {
      message.error(`继续运行失败：${apiErrorMessage(error)}`)
    } finally {
      setContinuingBudget(false)
    }
  }


  const showRunPanel = panelOpen
  const activeModelLabel =
    models.find((model) => model.id === sessionModelId)?.display_name ||
    models.find((model) => model.id === sessionModelId)?.model ||
    setupStatus?.default_model ||
    '默认模型'
  const activeEnvironmentLabel = activeEnvironment?.name || projectAlias || '全部环境'
  const defaultTerminal = externalTools?.tools.find(
    (tool) => tool.id === externalTools.defaults.terminal,
  )
  const defaultSftp = externalTools?.tools.find(
    (tool) => tool.id === externalTools.defaults.sftp,
  )
  const defaultEditor = externalTools?.tools.find(
    (tool) => tool.id === externalTools.defaults.editor,
  )
  const permissionLabel =
    PERMISSION_OPTIONS.find((option) => option.value === permissionMode)?.label ||
    '自动审批'

  const applySuggestion = (prompt: string) => {
    setQuestion(prompt)
    window.requestAnimationFrame(() => document.getElementById('composer-input')?.focus())
  }

  const compactCurrentContext = useCallback(async () => {
    if (!activeSessionId) return
    setContextCompacting(true)
    try {
      const result = await api.compactSessionContext(activeSessionId)
      setSessionContext(result.context)
      message.success(
        `上下文已压缩：${formatTokenCount(result.before_tokens)} → ${formatTokenCount(result.after_tokens)}`,
      )
    } catch (error) {
      console.error(error)
      message.error(`压缩失败：${String(error)}`)
    } finally {
      setContextCompacting(false)
    }
  }, [activeSessionId])

  const handleUseExpert = useCallback(
    (expertId: string, expertName: string, prompt?: string) => {
      setAgentId(expertId)
      if (prompt) setQuestion(prompt)
      setWorkshopOpen(false)
      message.success(`已启用专家「${expertName}」，发送消息后生效`)
      window.requestAnimationFrame(() =>
        document.getElementById('composer-input')?.focus(),
      )
    },
    [],
  )

  return {
    ...layout,
    ...permission,
    ...sessionActions,
    ...composerSend,
    ...queue,
    ...runStream,
    ...feedback,
    ...attachmentsState,
    ...views,
    ...leasesState,
    ...scroll,
    showRunPanel,
    activeModelLabel,
    activeEnvironmentLabel,
    defaultTerminal,
    defaultSftp,
    defaultEditor,
    permissionLabel,
    applySuggestion,
    compactCurrentContext,
    handleUseExpert,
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
    opsOpen,
    setOpsOpen,
    externalTools,
    setExternalTools,
    launchingExternal,
    setLaunchingExternal,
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
    projects,
    setProjects,
    projectAlias,
    setProjectAlias,
    sessionStatusFilter,
    setSessionStatusFilter,
    collapsedGroups,
    setCollapsedGroups,
    esRef,
    activeSessionIdRef,
    sessionsRef,
    autoExpandedSessionRef,
    handledClientCalls,
    bootstrapped,
    loadLeases,
    openSettings,
    refreshSetupStatus,
    refreshSessions,
    markSessionRead,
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
    updateMessageFeedback,
    clearMessageFeedback,
    handleDecide,
    revokeLease,
    openWorkbenchPanel,
    selectInspectedRun,
    launchExternal,
    continueAfterBudget,
  }
}

export type AppController = ReturnType<typeof useAppController>
