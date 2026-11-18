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
import type { SseHandle } from '../api/sse'
import type { SectionKey } from '../components/SettingsPage'
import { ContextMeter } from '../components/ContextMeter'
import { InlineRunProcess } from '../components/InlineRunProcess'
import { ModelPicker } from '../components/ModelPicker'
import { RunPlanPill } from '../components/RunPlanPill'
import {
  WorkbenchPanel,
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
import { setStreamText, setThinkingText } from './streamStore'
import { useFeedbackController } from './useFeedbackController'
import { useLeasesController } from './useLeasesController'
import { useSessionViews } from './useSessionViews'
import { useScrollController } from './useScrollController'
import {
  loadKeepAlive,
  KEEP_ALIVE_LIMIT,
  isKeepAliveEligible,
  saveKeepAlive,
  type KeepAliveSession,
} from './sessionKeepAlive'
import type { OpsSection } from '../components/OpsPage'
import type { KnowledgeSection } from '../components/KnowledgePage'

// 会话快照缓存：切回最近看过的会话时直接同步渲染，避免“清空 → 加载 → 补滚动”
const SESSION_SNAPSHOT_LIMIT = 20
// 启动后预热多少个保活会话（不含当前会话）：切过去时视图已经挂好
const KEEP_ALIVE_PREWARM_LIMIT = 4

type SessionSnapshot = {
  messages: MessageInfo[]
  runs: RunInfo[]
  runEventHistory: Record<string, RunEventInfo[]>
  runHistoryStatus: Record<string, string>
}

export function useAppController() {
  const layout = useLayoutController()
  const {
    panelOpen,
    setPanelOpen,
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
  // 保活会话：最近查看过的会话继续持有渲染中的视图，切换时不再重建列表
  const [keepAliveSessions, setKeepAliveSessions] = useState<KeepAliveSession[]>(
    () => loadKeepAlive().sessions,
  )
  const [keepAliveSnapshots, setKeepAliveSnapshots] = useState<
    Record<string, SessionSnapshot>
  >({})
  const keepAliveRef = useRef(keepAliveSessions)
  keepAliveRef.current = keepAliveSessions
  const [messages, setMessages] = useState<MessageInfo[]>([])
  const [runs, setRuns] = useState<RunInfo[]>([])
  const [activeRun, setActiveRun] = useState<RunInfo | null>(null)
  const [events, setEvents] = useState<RunEventInfo[]>([])
  const [runEventHistory, setRunEventHistory] = useState<Record<string, RunEventInfo[]>>({})
  const runHistoryStatusRef = useRef<Record<string, string>>({})
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  // 流式文本放在组件树外，避免每次快照更新都让整个 App 重渲染；
  // 只有需要正文的叶子和需要“空/非空”布尔值的组件订阅。
  const [question, setQuestion] = useState('')
  const [busy, setBusy] = useState(false)
  // 切换会话的请求态：点击后立刻盖住旧内容，避免短暂看到上一个会话
  const [sessionSwitching, setSessionSwitching] = useState(false)
  const [deciding, setDeciding] = useState<string | null>(null)
  const [knowledgeOpen, setKnowledgeOpenState] = useState(false)
  const [knowledgeTab, setKnowledgeTab] = useState<KnowledgeSection>('memory')
  const [knowledgeQuery, setKnowledgeQuery] = useState('')
  const [workshopOpen, setWorkshopOpen] = useState(false)
  const [workshopTab, setWorkshopTab] = useState<
    'experts' | 'skills' | 'mcp' | 'custom'
  >('experts')
  const [automationOpen, setAutomationOpen] = useState(false)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [workspaceEditingId, setWorkspaceEditingId] = useState<string | null>(null)
  const openWorkspaceModal = useCallback(
    (workspaceId: string | null = null) => {
      setWorkspaceEditingId(workspaceId)
      setWorkspaceOpen(true)
    },
    [],
  )
  const [contextOpen, setContextOpen] = useState(false)
  const [sessionContext, setSessionContext] = useState<SessionContextInfo | null>(null)
  const [contextCompacting, setContextCompacting] = useState(false)
  const [opsOpen, setOpsOpen] = useState(false)
  /* 运维页当前分组：侧栏「服务器」与页内二级导航共用同一份状态 */
  const [opsSection, setOpsSection] = useState<OpsSection>('monitoring')
  const openOps = useCallback((section: OpsSection) => {
    setOpsSection(section)
    setOpsOpen(true)
    /* 运维 / 自动化 / 专家·技能·MCP / 知识四个整页视图互斥 */
    setWorkshopOpen(false)
    setAutomationOpen(false)
    setKnowledgeOpenState(false)
  }, [])
  /* 对外暴露的 setter 在「打开」时顺手清掉其它整页视图，调用方无需感知互斥 */
  const setWorkshopOpenExclusive = useCallback((next: boolean) => {
    setWorkshopOpen(next)
    if (next) {
      setOpsOpen(false)
      setAutomationOpen(false)
      setKnowledgeOpenState(false)
    }
  }, [])
  const setAutomationOpenExclusive = useCallback((next: boolean) => {
    setAutomationOpen(next)
    if (next) {
      setOpsOpen(false)
      setWorkshopOpen(false)
      setKnowledgeOpenState(false)
    }
  }, [])
  const setKnowledgeOpen = useCallback((next: boolean) => {
    setKnowledgeOpenState(next)
    if (next) {
      setOpsOpen(false)
      setAutomationOpen(false)
      setWorkshopOpen(false)
    }
  }, [])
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
  const esRef = useRef<SseHandle | null>(null)
  const activeSessionIdRef = useRef<string | null>(null)
  const sessionsRef = useRef<SessionInfo[]>([])
  const autoExpandedSessionRef = useRef<string | null>(null)
  const handledClientCalls = useRef<Set<string>>(new Set())
  const bootstrapped = useRef(false)

  const scroll = useScrollController({
    activeSessionId,
    settingsOpen,
    composerHeight,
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

  const sessionsSignatureRef = useRef('')
  const openSessionRequestRef = useRef(0)
  const sessionSnapshotRef = useRef(new Map<string, SessionSnapshot>())

  useEffect(() => {
    if (!activeSessionId) return
    const cache = sessionSnapshotRef.current
    cache.delete(activeSessionId)
    cache.set(activeSessionId, {
      messages,
      runs,
      runEventHistory,
      runHistoryStatus: { ...runHistoryStatusRef.current },
    })
    while (cache.size > SESSION_SNAPSHOT_LIMIT) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }, [activeSessionId, messages, runs, runEventHistory])

  // 启动后把最近用过的保活会话预热成隐藏面板：切过去直接是热切换
  const prewarmedRef = useRef(false)
  useEffect(() => {
    if (prewarmedRef.current || !activeSessionId) return
    const targets = keepAliveSessions
      .filter((item) => item.id !== activeSessionId)
      .slice(-KEEP_ALIVE_PREWARM_LIMIT)
    if (targets.length === 0) return
    prewarmedRef.current = true
    let cancelled = false

    const prewarm = async () => {
      for (const target of targets) {
        if (cancelled) return
        // 逐个小间隔加载，避免启动瞬间抢当前会话的请求
        await new Promise((resolve) => setTimeout(resolve, 250))
        try {
          const snapshot = await api.getSessionSnapshot(target.id)
          if (cancelled) return
          const pane: SessionSnapshot = {
            messages: snapshot.messages,
            runs: snapshot.runs,
            runEventHistory: snapshot.run_events,
            runHistoryStatus: Object.fromEntries(
              snapshot.runs.map((run) => [run.id, run.status]),
            ),
          }
          if (!isKeepAliveEligible(pane)) continue
          const cache = sessionSnapshotRef.current
          cache.delete(target.id)
          cache.set(target.id, pane)
          while (cache.size > SESSION_SNAPSHOT_LIMIT) {
            const oldest = cache.keys().next().value
            if (oldest === undefined || oldest === activeSessionIdRef.current) break
            cache.delete(oldest)
          }
          setKeepAliveSnapshots((prev) =>
            prev[target.id] === pane ? prev : { ...prev, [target.id]: pane },
          )
        } catch (error) {
          console.warn('[keep-alive] 预热失败', target.id, error)
        }
      }
    }
    void prewarm()
    return () => {
      cancelled = true
    }
  }, [activeSessionId, keepAliveSessions])
  const refreshSessions = useCallback(async () => {
    const list = await api.listSessions()
    // 4 秒轮询大多数时候内容没变，避免用新数组触发整页重渲染
    const signature = JSON.stringify(list)
    if (signature !== sessionsSignatureRef.current) {
      sessionsSignatureRef.current = signature
      setSessions(list)
    }
    return list
  }, [])

  useEffect(() => {
    saveKeepAlive(keepAliveSessions, activeSessionId)
  }, [keepAliveSessions, activeSessionId])

  // 标题跟随侧栏同步；会话被删除时丢掉它的保活视图与快照
  useEffect(() => {
    if (sessions.length === 0) return
    const byId = new Map(sessions.map((item) => [item.id, item]))
    setKeepAliveSessions((prev) => {
      const alive = prev.filter((item) => byId.has(item.id))
      const next = alive.map((item) => {
        const title = byId.get(item.id)?.title
        return title && title !== item.title ? { ...item, title } : item
      })
      const same =
        next.length === prev.length &&
        next.every((item, index) => item === prev[index])
      return same ? prev : next
    })
    setKeepAliveSnapshots((prev) => {
      const stale = Object.keys(prev).filter((id) => !byId.has(id))
      if (stale.length === 0) return prev
      const next = { ...prev }
      for (const id of stale) delete next[id]
      return next
    })
  }, [sessions])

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
      const context = await api.getSessionContext(sessionId)
      if (activeSessionIdRef.current !== sessionId) return
      setSessionContext(context)
    } catch (error) {
      console.error(error)
      if (activeSessionIdRef.current === sessionId) setSessionContext(null)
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
    activeRun,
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
    const sessionId = activeSessionId
    void api
      .listRuns(sessionId)
      .then((list) => {
        if (activeSessionIdRef.current !== sessionId) return
        setRuns(list)
        // 插话后的排队运行状态为 interjected，创建时间更晚但没有执行事件；
        // 必须优先跟随仍在执行的运行，否则会切走并丢失实时过程。
        const next =
          list.find((item) => ACTIVE_STATUSES.has(item.status)) ?? list[0]
        if (!next || next.id === activeRun?.id) return
        showRun(next)
        void api.listMessages(sessionId).then((messages) => {
          if (activeSessionIdRef.current === sessionId) setMessages(messages)
        })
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
    const sessionId = activeRun.session_id
    void api.listMessages(sessionId).then((list) => {
      if (activeSessionIdRef.current === sessionId) setMessages(list)
    })
  }, [activeRun, runs])

  const rememberKeepAlive = useCallback((sessionId: string, title?: string | null) => {
    const prev = keepAliveRef.current
    const existing = prev.find((item) => item.id === sessionId)
    const entry: KeepAliveSession = {
      id: sessionId,
      title: (title || '').trim() || existing?.title || '新会话',
      lastActiveAt: Date.now(),
    }
    let next = existing
      ? prev.map((item) => (item.id === sessionId ? entry : item))
      : [...prev, entry]
    let evicted: string | null = null
    if (next.length > KEEP_ALIVE_LIMIT) {
      // 按最近查看时间淘汰，顺序保持不变
      const victim = next
        .filter((item) => item.id !== sessionId)
        .sort((left, right) => left.lastActiveAt - right.lastActiveAt)[0]
      if (victim) {
        evicted = victim.id
        next = next.filter((item) => item.id !== victim.id)
      }
    }
    keepAliveRef.current = next
    setKeepAliveSessions(next)
    if (evicted) {
      const dropped = evicted
      setKeepAliveSnapshots((snapshots) => {
        if (!(dropped in snapshots)) return snapshots
        const remaining = { ...snapshots }
        delete remaining[dropped]
        return remaining
      })
    }
  }, [])

  const openSession = useCallback(
    async (sessionId: string, workspaceHint?: string | null) => {
      const requestId = openSessionRequestRef.current + 1
      openSessionRequestRef.current = requestId
      rememberKeepAlive(
        sessionId,
        sessionsRef.current.find((item) => item.id === sessionId)?.title,
      )
      // 离开当前会话前保留其数据，供隐藏视图继续渲染
      const previousSessionId = activeSessionIdRef.current
      if (previousSessionId && previousSessionId !== sessionId) {
        const previousSnapshot = sessionSnapshotRef.current.get(previousSessionId)
        const keep = previousSnapshot && isKeepAliveEligible(previousSnapshot)
        setKeepAliveSnapshots((prev) => {
          if (keep) {
            if (prev[previousSessionId] === previousSnapshot) return prev
            return { ...prev, [previousSessionId]: previousSnapshot }
          }
          if (!(previousSessionId in prev)) return prev
          const next = { ...prev }
          delete next[previousSessionId]
          return next
        })
      }
      setSessionSwitching(true)
      // 先同步更新 ref，后续异步回调用它判断会话是否仍然是当前会话
      activeSessionIdRef.current = sessionId
      if (workspaceHint !== undefined) {
        setWorkspaceId(workspaceHint)
      } else {
        const target = sessionsRef.current.find((item) => item.id === sessionId)
        if (target) setWorkspaceId(target.workspace_id ?? null)
      }
      void markSessionRead(sessionId)
      /* 打开会话就回到对话视图，否则点了会话页面还停在运维页 */
      setOpsOpen(false)
      setWorkshopOpen(false)
      setAutomationOpen(false)
      setKnowledgeOpenState(false)
      setContextOpen(false)
      setSessionContext(null)
      setAttachments([])
      setSelectedRunId(null)
      setStreamText('')
      setThinkingText('')

      /* 会话 id 与消息一次性切换，避免中间出现空列表再逐条填充 */
      const applySnapshot = (
        messageList: MessageInfo[],
        runList: RunInfo[],
        histories: Record<string, RunEventInfo[]>,
        statuses: Record<string, string>,
      ) => {
        if (openSessionRequestRef.current !== requestId) return
        // 历史与状态一起就位，异步补拉不会再让列表长高
        runHistoryStatusRef.current = { ...statuses }
        setActiveSessionId(sessionId)
        setMessages(messageList)
        setRuns(runList)
        setRunEventHistory(histories)
        setEvents([])
        setActiveRun(null)
        setSessionSwitching(false)
      }

      // 最近看过的会话直接上缓存，首帧就是完整内容
      const cached = sessionSnapshotRef.current.get(sessionId)
      let cachedCurrent: RunInfo | null = null
      if (cached) {
        applySnapshot(
          cached.messages,
          cached.runs,
          cached.runEventHistory,
          cached.runHistoryStatus,
        )
        cachedCurrent =
          cached.runs.find((run) => ACTIVE_STATUSES.has(run.status)) ??
          cached.runs[0] ??
          null
        if (cachedCurrent) {
          showRun(cachedCurrent, cached.runEventHistory[cachedCurrent.id] || [])
        }
      }

      let messageList: MessageInfo[]
      let runList: RunInfo[]
      const histories: Record<string, RunEventInfo[]> = {}
      try {
        // 一次请求拿齐消息、运行与运行历史，避免串行等待
        const snapshot = await api.getSessionSnapshot(sessionId)
        messageList = snapshot.messages
        runList = snapshot.runs
        Object.assign(histories, snapshot.run_events)
      } catch (error) {
        const reason = String(error)
        // Error.message 会带 "Error: " 前缀，按状态码片段判断
        if (!/\b(404|405)\b/.test(reason)) {
          console.error(error)
          if (openSessionRequestRef.current === requestId) {
            setSessionSwitching(false)
          }
          return
        }
        // 兼容尚未升级的后端：回退到分段请求
        try {
          ;[messageList, runList] = await Promise.all([
            api.listMessages(sessionId),
            api.listRuns(sessionId),
          ])
          const historyPairs = await Promise.all(
            runList.map(async (run) => {
              try {
                return [run.id, await api.getRunEvents(run.id)] as const
              } catch (runError) {
                console.error(runError)
                return null
              }
            }),
          )
          for (const pair of historyPairs) {
            if (pair) histories[pair[0]] = pair[1]
          }
        } catch (fallbackError) {
          console.error(fallbackError)
          if (openSessionRequestRef.current === requestId) {
            setSessionSwitching(false)
          }
          return
        }
      }
      if (openSessionRequestRef.current !== requestId) return
      const statuses: Record<string, string> = {}
      for (const run of runList) statuses[run.id] = run.status

      if (cached) {
        // 有缓存时只做后台校准，列表结构不变就不会出现可见滚动；
        // 切换态与 activeSessionId 仍要收口，否则会一直停在结算遮罩
        runHistoryStatusRef.current = { ...statuses }
        setActiveSessionId(sessionId)
        setMessages(messageList)
        setRuns(runList)
        setRunEventHistory((current) => ({ ...current, ...histories }))
        setSessionSwitching(false)
      } else {
        applySnapshot(messageList, runList, histories, statuses)
      }
      void refreshSessionContext(sessionId)
      if (openSessionRequestRef.current !== requestId) return
      const current = runList.find((run) => ACTIVE_STATUSES.has(run.status)) ?? runList[0] ?? null
      if (current) {
        if (!cachedCurrent || cachedCurrent.id !== current.id) {
          showRun(current, histories[current.id] || [])
        }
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

  const branchSession = useCallback(
    async (session: SessionInfo) => {
      const created = await api.branchSession(session.id)
      await refreshSessions()
      await openSession(created.id, created.workspace_id)
      message.success('已创建任务分支')
    },
    [openSession, refreshSessions],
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
      project_aliases?: string[]
      permission_mode?: string
      plan_approval?: boolean
      goal_mode?: boolean
      goal_max_rounds?: number
      share_memory?: boolean
      skill_item_ids?: string[]
      mcp_server_ids?: string[] | null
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
      const requested = new URLSearchParams(window.location.search).get('session')
      const requestedSession = requested
        ? list.find((item) => item.id === requested) ?? null
        : null
      const storedKeepAlive = loadKeepAlive()
      const resumable = storedKeepAlive.sessions.filter((item) =>
        list.some((session) => session.id === item.id),
      )
      if (resumable.length > 0) setKeepAliveSessions(resumable)
      if (requestedSession) {
        void openSession(requestedSession.id, requestedSession.workspace_id)
      } else if (resumable.length > 0) {
        const target =
          resumable.find((item) => item.id === storedKeepAlive.activeId) ??
          resumable[resumable.length - 1]
        const meta = list.find((item) => item.id === target.id)
        void openSession(target.id, meta?.workspace_id)
      } else if (list.length > 0) {
        void openSession(list[0].id, list[0].workspace_id)
      } else {
        void createSession(stored)
      }
    })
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

  // 只在真正卸载时关闭事件流：bootstrap 依赖会随数据加载变化，
  // 在那里清理会把刚订阅上的运行流关掉（刷新页面后看不到实时输出）
  useEffect(() => () => esRef.current?.close(), [])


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
    activeSessionIdRef,
    uploadingFiles,
    agentId,
    attachments,
    busy,
    activeRun,
    runs,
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
    activeSessionIdRef,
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
    movingQueuedRunId,
    editingMessageId,
    editDraft,
    setEditDraft,
    editSaving,
    interjectQueuedRun,
    startQueuedEdit,
    cancelQueuedEdit,
    saveQueuedEdit,
    deleteQueuedRun,
    moveQueuedRun,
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
      rememberRoots = false,
      grantDirectory = false,
      alwaysAllow = false,
      silent = false,
    ): Promise<'ok' | 'stale' | 'error'> => {
      setDeciding(approvalId)
      try {
        const decided = await api.decideApproval(
          approvalId,
          decision,
          leaseMinutes,
          rememberRoots,
          grantDirectory,
          alwaysAllow,
        )
        if (decided?.always_allow_error) {
          message.warning(
            `本次访问已允许，但保存“始终允许”失败：${decided.always_allow_error}`,
          )
        }
        // 决策接口已同步会话状态，立即刷新侧栏，不等 4s 轮询
        void refreshSessions()
        if (activeSessionId) void loadLeases(activeSessionId)
        return 'ok'
      } catch (error) {
        console.error(error)
        if (!silent) message.error(`审批提交失败：${apiErrorMessage(error)}`)
        // 404/409 说明审批已被处理、过期或服务端已不存在，卡片不能再点
        const text = String(error)
        const stale =
          /^404\b/.test(text) || (/^409\b/.test(text) && /审批/.test(text))
        if (activeSessionId) {
          const sessionId = activeSessionId
          void api.listRuns(sessionId).then((list) => {
            if (activeSessionIdRef.current !== sessionId) return
            setRuns(list)
            const current = activeRun
            if (current) {
              const fresh = list.find((run) => run.id === current.id)
              if (fresh) setActiveRun(fresh)
            }
          })
          void api.listMessages(sessionId).then((list) => {
            if (activeSessionIdRef.current === sessionId) setMessages(list)
          })
          void refreshSessions()
        }
        return stale ? 'stale' : 'error'
      } finally {
        setDeciding(null)
      }
    },
    [activeSessionId, activeRun, loadLeases, refreshSessions],
  )


  // 非当前运行的执行过程也必须有事件回放，否则插话/切换运行后旧过程会整段消失；
  // 记录加载时的状态，状态变化时重新拉一次，避免排队运行一直显示为空
  useEffect(() => {
    const sessionId = activeSessionId
    const missing = runs.filter(
      (run) =>
        run.id !== activeRun?.id &&
        (!runEventHistory[run.id] ||
          runHistoryStatusRef.current[run.id] !== run.status),
    )
    if (!sessionId || missing.length === 0) return
    let cancelled = false
    void Promise.all(
      missing.map(async (run) => [run.id, await api.getRunEvents(run.id)] as const),
    ).then((results) => {
      if (cancelled || activeSessionIdRef.current !== sessionId) return
      for (const [runId] of results) {
        const loaded = runs.find((run) => run.id === runId)
        if (loaded) runHistoryStatusRef.current[runId] = loaded.status
      }
      setRunEventHistory((current) => ({ ...current, ...Object.fromEntries(results) }))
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
    const sessionId = activeSessionId
    const timer = window.setInterval(() => {
      void api.listRuns(sessionId).then((list) => {
        if (activeSessionIdRef.current === sessionId) setRuns(list)
      })
    }, 1500)
    return () => window.clearInterval(timer)
  }, [activeSessionId, queuedRuns.length])
  const openWorkbenchPanel = (runId?: string) => {
    if (runId) setSelectedRunId(runId)
    setPanelOpen(true)
  }

  const selectInspectedRun = async (run: RunInfo) => {
    setSelectedRunId(run.id)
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
  const activeEnvironmentLabel = activeEnvironment?.name || projectAlias || '全部服务器'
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
      setAutomationOpen(false)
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
    setLeases,
    knowledgeOpen,
    setKnowledgeOpen,
    knowledgeTab,
    knowledgeQuery,
    setKnowledgeQuery,
    setKnowledgeTab,
    workshopOpen,
    setWorkshopOpen: setWorkshopOpenExclusive,
    workshopTab,
    setWorkshopTab,
    automationOpen,
    setAutomationOpen: setAutomationOpenExclusive,
    workspaceOpen,
    setWorkspaceOpen,
    workspaceEditingId,
    openWorkspaceModal,
    contextOpen,
    setContextOpen,
    sessionContext,
    setSessionContext,
    contextCompacting,
    setContextCompacting,
    opsOpen,
    setOpsOpen,
    opsSection,
    setOpsSection,
    openOps,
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
    branchSession,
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
