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
  Menu,
  Modal,
  Popconfirm,
  Popover,
  Spin,
  Tag,
  Tooltip,
  message,
  type MenuProps,
} from 'antd'
import {
  ApiOutlined,
  ArrowDownOutlined,
  AimOutlined,
  ArrowUpOutlined,
  BarChartOutlined,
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
  DownOutlined,
  EditOutlined,
  EllipsisOutlined,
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
  SafetyCertificateOutlined,
  ScheduleOutlined,
  SettingOutlined,
  SwapOutlined,
  SyncOutlined,
  TeamOutlined,
  UnorderedListOutlined,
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
  type LibraryItemInfo,
  type McpPresetInfo,
  type McpServerInfo,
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
import { getComposerDraft, rememberComposerDraft } from './composerDrafts'
import { buildNextStepSuggestion } from './nextStepSuggestion'
import { ComposerAttachmentItem } from '../components/AttachmentPreview'
import { isImageAttachment } from './attachmentPreview'
import { ContextMeter } from '../components/ContextMeter'
import { InlineRunProcess } from '../components/InlineRunProcess'
import { ModelPicker } from '../components/ModelPicker'
import { RunPlanPill } from '../components/RunPlanPill'
import { presetIcon } from '../components/mcpPresetIcons'

const McpPresetModal = lazy(() =>
  import('../components/McpPresetModal').then((module) => ({
    default: module.McpPresetModal,
  })),
)
import { expertIconOf } from '../components/expertMeta'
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
  getInputWhileRunning,
  subscribeInputWhileRunning,
  type InputWhileRunning,
} from './inputPrefs'
import { groupResourceOptions, resourcePicker } from '../extensions/registry'
import { useExtensionsController } from './useExtensionsController'
import { useAppController, type AppController } from './useAppController'
import { ComposerSlashMenu, type SlashMenuItem } from './ComposerSlashMenu'
import {
  SLASH_TABS,
  extractSlashToken,
  loadRecentSlashItems,
  recordRecentSlashItem,
  stripSlashToken,
  type RecentSlashEntry,
  type SlashTabKey,
  type SlashToken,
} from './slashMenuUtils'
import {
  ContextDrawer,
  SettingsPage,
  EVENT_KINDS,
  CLIENT_TOOL_HANDLERS,
  reportClientToolResult,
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
import { useStreamActivity } from './streamStore'

const PERMISSION_CHOICES = [
  {
    value: 'always_ask',
    title: '每次询问',
    description: '执行命令、修改 Workspace 外文件或访问网络前，始终询问',
    icon: <SafetyCertificateOutlined />,
  },
  {
    value: 'auto',
    title: '自动审批',
    description: '仅在探测到潜在风险时询问',
    icon: <SyncOutlined />,
  },
  {
    value: 'full',
    title: '完全访问',
    description: '不再询问，可自由访问你的文件、终端和网络',
    icon: <WarningOutlined />,
  },
]

const ServerPicker = lazy(() =>
  import('./ServerPicker').then((module) => ({ default: module.ServerPicker })),
)

export function ComposerArea({ c }: { c: AppController }) {

  /**
   * 只读判定：两种来源要区别对待。
   * - 角色只读（viewer）：这台设备本来就没权限写，提示"当前设备只读"
   * - 会话被他人占用：可以点"接管"取得写入权
   * 后端仍会拦截，这里只是让界面提前反映状态。
   */
  const capability = c.deviceCapability
  const lease = c.sessionLease
  const roleReadonly = capability ? !capability.canWrite && !capability.loading : false
  const leasedByOther = Boolean(lease && !lease.mine && lease.holder)
  const composerReadonly = roleReadonly || leasedByOther
  const readonlyHint = roleReadonly
    ? '当前设备为只读，可查看但不能发起任务'
    : leasedByOther
      ? `「${lease?.holder?.name ?? '其他设备'}」正在操作这个会话`
      : ''
  const {
    compactCurrentContext,
    messages,
    question,
    setQuestion,
    busy,
    setContextOpen,
    activeSession,
    activeSessionId,
    sessionContext,
    contextCompacting,
    agents,
    agentId,
    setAgentId,
    models,
    sessionModelId,
    permissionMode,
    projects,
    projectAlias,
    attachments,
    uploadingFiles,
    showScrollToBottom,
    stoppingSession,
    interjectingRunId,
    queuedEditRunId,
    queuedEditDraft,
    setQueuedEditDraft,
    queuedEditSaving,
    deletingQueuedRunId,
    movingQueuedRunId,
    fileInputRef,
    openSettings,
    createSession,
    setWorkshopOpen,
    setWorkshopTab,
    scrollMessagesToBottom,
    startComposerResize,
    updateSessionSettings,
    applyPermissionMode,
    uploadFiles,
    handleComposerPaste,
    removeAttachment,
    send,
    stopCurrentSession,
    interjectQueuedRun,
    startQueuedEdit,
    cancelQueuedEdit,
    saveQueuedEdit,
    deleteQueuedRun,
    moveQueuedRun,
    activeRunInSession,
    activeRunPlan,
    hasSessionActivity,
    showStopAction,
    queuedRuns,
  } = c
  const streamActive = useStreamActivity()
  /* 输入草稿留在组件内：逐字更新根状态会让侧栏和消息列表跟着重渲染 */
  const [draft, setDraft] = useState(question)
  const draftRef = useRef(question)
  const syncedRef = useRef(question)
  const composingRef = useRef(false)
  const [inputWhileRunning, setInputWhileRunningState] =
    useState<InputWhileRunning>(getInputWhileRunning)

  const nextStepSuggestion = useMemo(() => {
    if (busy || activeRunInSession || streamActive) return null
    for (let i = messages.length - 1; i >= 0; i--) {
      const item = messages[i]
      if (item?.role === 'assistant' && item.content?.trim()) {
        return buildNextStepSuggestion(item.content)
      }
      if (item?.role === 'user') break
    }
    return null
  }, [busy, activeRunInSession, streamActive, messages])

  useEffect(() => subscribeInputWhileRunning(setInputWhileRunningState), [])

  useEffect(() => {
    if (question === draftRef.current) return
    // 只接受建议、发送清空、切换会话等外部修改
    syncedRef.current = question
    draftRef.current = question
    setDraft(question)
  }, [question])

  // 切换会话：先存下上一个会话的草稿，再载入目标会话自己的草稿。
  // 记录草稿归属的会话：切换后用户立刻打字时，文字已属于新会话，
  // 不能再把它当成上一个会话的草稿写回去。
  const draftSessionRef = useRef(activeSessionId)
  const draftOwnerRef = useRef(activeSessionId)
  useEffect(() => {
    const previous = draftSessionRef.current
    if (
      previous &&
      previous !== activeSessionId &&
      draftOwnerRef.current === previous
    ) {
      rememberComposerDraft(previous, draftRef.current)
    }
    draftSessionRef.current = activeSessionId
    draftOwnerRef.current = activeSessionId
    const next = activeSessionId ? getComposerDraft(activeSessionId) : ''
    draftRef.current = next
    syncedRef.current = next
    setDraft(next)
  }, [activeSessionId])

  const changeDraft = (value: string) => {
    draftRef.current = value
    draftOwnerRef.current = activeSessionId
    setDraft(value)
    if (activeSessionId) rememberComposerDraft(activeSessionId, value)
  }

  const submit = (mode?: InputWhileRunning) => {
    const text = draftRef.current
    if (!text.trim() || !activeSessionId || uploadingFiles) return
    const sessionId = activeSessionId
    // 控制器里的 question 可能本来就是空串（草稿只在本地），
    // 不能依赖 setQuestion('') 触发回写，这里显式清空本地草稿。
    draftRef.current = ''
    syncedRef.current = ''
    draftOwnerRef.current = activeSessionId
    setDraft('')
    setQuestion('')
    rememberComposerDraft(activeSessionId, '')
    const running = Boolean(activeRunInSession)
    const interject = running && (mode ?? inputWhileRunning) === 'interject'
    void send(text, { interject }).then((sent) => {
      if (sent) return
      // 发送失败：恢复用户原文。已切换会话或用户又开始输入时不覆盖当前内容。
      if (draftSessionRef.current !== sessionId) {
        if (!getComposerDraft(sessionId).trim()) rememberComposerDraft(sessionId, text)
        return
      }
      if (draftRef.current.trim()) return
      draftRef.current = text
      draftOwnerRef.current = sessionId
      setDraft(text)
      setQuestion(text)
      rememberComposerDraft(sessionId, text)
    })
  }

  // 草稿是本地状态，发送按钮的判断也要用本地值，避免 150ms 的同步延迟
  const showStop = Boolean(showStopAction)

  const [permissionOpen, setPermissionOpen] = useState(false)
  const [plusOpen, setPlusOpen] = useState(false)
  const [slashToken, setSlashToken] = useState<SlashToken | null>(null)
  const [slashTab, setSlashTab] = useState<SlashTabKey>('recent')
  const [slashIndex, setSlashIndex] = useState(0)
  const [recentSlash, setRecentSlash] = useState<RecentSlashEntry[]>(loadRecentSlashItems)
  const slashOpen = Boolean(slashToken)
  const [librarySkills, setLibrarySkills] = useState<LibraryItemInfo[]>([])
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([])
  const [mcpPresets, setMcpPresets] = useState<McpPresetInfo[]>([])
  const [presetTarget, setPresetTarget] = useState<McpPresetInfo | null>(null)
  const [mcpBusy, setMcpBusy] = useState<string | null>(null)
  const { enabledIds } = useExtensionsController()
  const serverPicker = resourcePicker('server', enabledIds)
  const permissionChoice =
    PERMISSION_CHOICES.find((choice) => choice.value === permissionMode) ??
    PERMISSION_CHOICES[1]
  const projectAliases = activeSession?.project_aliases?.length
    ? activeSession.project_aliases
    : projectAlias
      ? [projectAlias]
      : []
  const expert = agentId ? agents.find((item) => item.id === agentId) ?? null : null
  const publishedAgents = useMemo(
    () => agents.filter((item) => item.published_version_id),
    [agents],
  )
  /* 技能与 MCP 都是会话级选择：技能为空表示不额外注入，MCP 为 null 表示沿用全局已启用集合 */
  const selectedSkillIds = activeSession?.skill_item_ids ?? []
  /* MCP 作用域：全局条目 + 当前会话工作区的条目 */
  const scopedMcpServers = useMemo(
    () =>
      mcpServers.filter(
        (server) =>
          !server.workspace_id ||
          server.workspace_id === activeSession?.workspace_id,
      ),
    [mcpServers, activeSession?.workspace_id],
  )
  const scopedMcpIds = useMemo(
    () => new Set(scopedMcpServers.map((server) => server.id)),
    [scopedMcpServers],
  )
  const selectedMcpIds = (
    activeSession?.mcp_server_ids ??
    scopedMcpServers
      .filter((server) => server.enabled)
      .map((server) => server.id)
  ).filter((id) => scopedMcpIds.has(id))
  const selectedSkills = selectedSkillIds
    .map((id) => librarySkills.find((item) => item.id === id))
    .filter((item): item is LibraryItemInfo => Boolean(item))
  const orderedSkills = [...librarySkills].sort(
    (left, right) =>
      Number(selectedSkillIds.includes(right.id)) -
      Number(selectedSkillIds.includes(left.id)),
  )
  const orderedMcpServers = [...scopedMcpServers].sort(
    (left, right) =>
      Number(selectedMcpIds.includes(right.id)) -
        Number(selectedMcpIds.includes(left.id)) ||
      Number(right.enabled) - Number(left.enabled),
  )

  /* 技能会在「能力」抽屉里安装/发布，所以除了挂载时取一次，每次打开 + 菜单都重取，
     否则刚装好的技能要整页刷新才会出现在菜单里 */
  const loadLibrarySkills = useCallback(() => {
    let alive = true
    api
      .listLibrary('skill')
      .then((list) => {
        if (alive) {
          setLibrarySkills(list.filter((item) => item.latest_version))
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  useEffect(loadLibrarySkills, [loadLibrarySkills])

  useEffect(() => {
    if (!plusOpen && !slashOpen) return
    return loadLibrarySkills()
  }, [plusOpen, slashOpen, loadLibrarySkills])

  useEffect(() => {
    if (!plusOpen && !slashOpen) return
    let alive = true
    Promise.all([api.listMcpServers(), api.listMcpPresets()])
      .then(([list, presets]) => {
        if (!alive) return
        setMcpServers(
          [...list].sort(
            (left, right) => Number(right.enabled) - Number(left.enabled),
          ),
        )
        setMcpPresets(presets)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [plusOpen, slashOpen])

  useEffect(() => {
    setSlashToken(null)
  }, [activeSessionId])

  const chooseExpert = (nextId: string | undefined) => {
    setAgentId(nextId)
    setPlusOpen(false)
  }

  const toggleSkill = (skillId: string) => {
    if (!activeSession) {
      message.warning('请先新建会话')
      return
    }
    const current = activeSession.skill_item_ids ?? []
    const next = current.includes(skillId)
      ? current.filter((id) => id !== skillId)
      : [...current, skillId]
    void updateSessionSettings({ skill_item_ids: next })
  }

  const toggleSessionMcp = async (server: McpServerInfo) => {
    if (!activeSession) {
      message.warning('请先新建会话')
      return
    }
    if (!server.enabled) {
      message.warning('该 MCP 当前未启用，请先在设置中启用')
      return
    }
    setMcpBusy(server.id)
    const current =
      activeSession.mcp_server_ids ??
      scopedMcpServers.filter((item) => item.enabled).map((item) => item.id)
    const next = current.includes(server.id)
      ? current.filter((id) => id !== server.id)
      : [...current, server.id]
    try {
      await updateSessionSettings({ mcp_server_ids: next })
    } finally {
      setMcpBusy(null)
    }
  }

  const expertMenuItems: MenuProps['items'] = [
    ...publishedAgents.map((item) => ({
      key: `expert:${item.id}`,
      icon: expertIconOf(item),
      label: (
        <span
          title={
            agentId === item.id
              ? `${item.description ?? item.name}（再次点击取消）`
              : item.description ?? item.name
          }
        >
          {item.name}
          {agentId === item.id && (
            <CheckOutlined className="composer-plus-item-check" />
          )}
        </span>
      ),
    })),
  ]

  const skillMenuItems: MenuProps['items'] = librarySkills.length
    ? orderedSkills.map((skill) => {
        const selected = selectedSkillIds.includes(skill.id)
        return {
          key: `skill:${skill.id}`,
          icon: <ReadOutlined />,
          label: (
            <span title={skill.description ?? skill.name}>
              {skill.name}
              {selected && (
                <CheckOutlined className="composer-plus-item-check" />
              )}
            </span>
          ),
        }
      })
    : [{ key: 'skill:empty', label: '暂无已发布技能', disabled: true }]

  const presetById = useMemo(
    () => new Map(mcpPresets.map((preset) => [preset.id, preset])),
    [mcpPresets],
  )
  const installedPresetIds = useMemo(
    () =>
      new Set(
        scopedMcpServers
          .map((server) => server.preset_id)
          .filter((id): id is string => Boolean(id)),
      ),
    [scopedMcpServers],
  )
  const availablePresets = mcpPresets.filter(
    (preset) =>
      !installedPresetIds.has(preset.id) &&
      preset.installed_server_ids.length === 0,
  )

  /* 连接器：已连接的排前面（显示实例名/账号 + 启用状态），未连接的显示「添加」，点进去填参数即可用 */
  const mcpMenuItems: MenuProps['items'] = [
    ...(scopedMcpServers.length > 0
      ? [
          {
            key: 'mcp-group:installed',
            type: 'group' as const,
            label: '已连接',
            children: orderedMcpServers.map((server) => {
              const preset = server.preset_id
                ? presetById.get(server.preset_id)
                : undefined
              const title = preset?.title ?? server.name
              /* 实例名与预设 id 相同时没有信息量，只在用户改过名（如邮箱账号）时作为副标题显示 */
              const account =
                server.name !== title && server.name !== server.preset_id
                  ? server.name
                  : null
              const selected = selectedMcpIds.includes(server.id)
              return {
                key: `mcp:${server.id}`,
                icon: presetIcon(server.preset_id),
                disabled: !server.enabled || mcpBusy === server.id,
                label: (
                  <span
                    className="composer-plus-mcp"
                    title={server.description || server.command}
                  >
                    <span className="composer-plus-mcp-main">
                      <span className="composer-plus-mcp-name">{title}</span>
                      {account && (
                        <span className="composer-plus-mcp-account">{account}</span>
                      )}
                    </span>
                    <span
                      className={`composer-plus-mcp-tag${
                        selected && server.enabled ? ' is-on' : ''
                      }`}
                    >
                      {!server.enabled
                        ? '未启用'
                        : selected
                          ? '本会话'
                          : '添加'}
                    </span>
                  </span>
                ),
              }
            }),
          },
        ]
      : []),
    ...(availablePresets.length > 0
      ? [
          {
            key: 'mcp-group:available',
            type: 'group' as const,
            label: '可添加',
            children: availablePresets.map((preset) => ({
              key: `mcp-preset:${preset.id}`,
              icon: presetIcon(preset.id),
              disabled: !preset.runtime_available,
              label: (
                <span className="composer-plus-mcp" title={preset.description}>
                  <span className="composer-plus-mcp-main">
                    <span className="composer-plus-mcp-name">{preset.title}</span>
                    <span className="composer-plus-mcp-account">
                      {preset.runtime_available ? preset.category : '运行时不可用'}
                    </span>
                  </span>
                  <span className="composer-plus-mcp-tag">
                    {preset.runtime_available ? '添加' : '不可用'}
                  </span>
                </span>
              ),
            })),
          },
        ]
      : []),
    ...(scopedMcpServers.length === 0 && availablePresets.length === 0
      ? [{ key: 'mcp:empty', label: '暂无连接器', disabled: true }]
      : []),
    { key: 'mcp:settings', icon: <SettingOutlined />, label: '管理 MCP 服务' },
  ]

  const plusItems: MenuProps['items'] = [
    {
      key: 'goal',
      icon: <AimOutlined />,
      disabled: !activeSessionId,
      label: (
        <span className="composer-plus-mode-label">
          目标
          {activeSession?.goal_mode && (
            <CheckOutlined className="composer-plus-item-check" />
          )}
        </span>
      ),
    },
    {
      key: 'plan-approval',
      icon: <UnorderedListOutlined />,
      disabled: !activeSessionId,
      label: (
        <span className="composer-plus-mode-label">
          计划
          <span className="composer-plus-shortcut">⇧Tab</span>
          {activeSession?.plan_approval && (
            <CheckOutlined className="composer-plus-item-check" />
          )}
        </span>
      ),
    },
    { type: 'divider' },
    { key: 'file', icon: <PaperClipOutlined />, label: '添加文件' },
    {
      key: 'expert',
      icon: <TeamOutlined />,
      label: '专家',
      children: expertMenuItems,
      popupClassName: 'composer-plus-submenu',
    },
    {
      key: 'skill',
      icon: <ReadOutlined />,
      label: '技能',
      children: skillMenuItems,
      popupClassName: 'composer-plus-submenu',
    },
    {
      key: 'mcp',
      icon: <ApiOutlined />,
      label: '连接器',
      children: mcpMenuItems,
      popupClassName: 'composer-plus-submenu',
    },
  ]

  const allSlashItems = useMemo<SlashMenuItem[]>(() => {
    const expertItems: SlashMenuItem[] = publishedAgents.map((item) => ({
      key: `expert:${item.id}`,
      kind: 'expert',
      id: item.id,
      title: item.name,
      description: item.description || undefined,
      icon: expertIconOf(item),
      selected: agentId === item.id,
      keywords: [item.name, item.description ?? '', 'expert', '专家'],
      onSelect: () => {
        setAgentId(agentId === item.id ? undefined : item.id)
      },
    }))

    const skillItems: SlashMenuItem[] = orderedSkills.map((item) => ({
      key: `skill:${item.id}`,
      kind: 'skill',
      id: item.id,
      title: item.name,
      description: item.description || undefined,
      icon: <ReadOutlined />,
      selected: selectedSkillIds.includes(item.id),
      keywords: [item.name, item.description ?? '', 'skill', '技能'],
      onSelect: () => {
        toggleSkill(item.id)
      },
    }))

    const installedMcpItems: SlashMenuItem[] = orderedMcpServers.map((server) => {
      const preset = server.preset_id ? presetById.get(server.preset_id) : undefined
      const title = preset?.title ?? server.name
      return {
        key: `mcp:${server.id}`,
        kind: 'mcp',
        id: server.id,
        title,
        description: server.description || server.command || undefined,
        icon: presetIcon(server.preset_id),
        selected: selectedMcpIds.includes(server.id),
        disabled: !server.enabled || mcpBusy === server.id,
        badge: !server.enabled ? '未启用' : undefined,
        keywords: [title, server.name, server.description ?? '', 'mcp', '连接器'],
        onSelect: () => {
          void toggleSessionMcp(server)
        },
      }
    })

    const presetMcpItems: SlashMenuItem[] = availablePresets.map((preset) => ({
      key: `mcp-preset:${preset.id}`,
      kind: 'mcp',
      id: `preset:${preset.id}`,
      title: preset.title,
      description: preset.description,
      icon: presetIcon(preset.id),
      disabled: !preset.runtime_available,
      badge: preset.runtime_available ? '添加' : '不可用',
      keywords: [preset.title, preset.category, preset.description, 'mcp', '连接器'],
      onSelect: () => {
        setPresetTarget(preset)
      },
    }))

    const commandItems: SlashMenuItem[] = [
      {
        key: 'command:new',
        kind: 'command',
        id: 'new',
        title: '/new · 新建会话',
        description: '在当前工作区创建一个新的运维会话',
        icon: <PlusOutlined />,
        keywords: ['new', '新建', '会话', 'session'],
        onSelect: () => {
          void createSession()
        },
      },
      {
        key: 'command:goal',
        kind: 'command',
        id: 'goal',
        title: '/goal · 目标模式',
        description: activeSession?.goal_mode ? '当前已开启，点击关闭' : '多轮自主推进直到达成目标',
        icon: <AimOutlined />,
        selected: Boolean(activeSession?.goal_mode),
        disabled: !activeSessionId,
        keywords: ['goal', '目标', '自动'],
        onSelect: () => {
          if (!activeSessionId) return
          void updateSessionSettings({ goal_mode: !activeSession?.goal_mode })
        },
      },
      {
        key: 'command:plan',
        kind: 'command',
        id: 'plan',
        title: '/plan · 计划审批模式',
        description: activeSession?.plan_approval ? '当前已开启，点击关闭' : '执行前先出方案等待人工确认',
        icon: <UnorderedListOutlined />,
        selected: Boolean(activeSession?.plan_approval),
        disabled: !activeSessionId,
        keywords: ['plan', '计划', '审批'],
        onSelect: () => {
          if (!activeSessionId) return
          void updateSessionSettings({ plan_approval: !activeSession?.plan_approval })
        },
      },
      {
        key: 'command:compact',
        kind: 'command',
        id: 'compact',
        title: '/compact · 压缩上下文',
        description: '汇总当前会话历史以释放上下文窗口',
        icon: <SyncOutlined />,
        disabled: !activeSessionId || contextCompacting,
        keywords: ['compact', '压缩', '上下文', 'context'],
        onSelect: () => {
          void compactCurrentContext()
        },
      },
      {
        key: 'command:models',
        kind: 'command',
        id: 'models',
        title: '/models · 模型服务设置',
        description: '打开「设置 → 模型服务」管理端点与模型目录',
        icon: <ApiOutlined />,
        keywords: ['models', 'model', '模型', 'apikey'],
        onSelect: () => {
          openSettings(false, 'model')
        },
      },
      {
        key: 'command:proxy',
        kind: 'command',
        id: 'proxy',
        title: '/proxy · 网络代理设置',
        description: '配置跟随系统代理或手动 HTTP/SOCKS5 代理（含可选账密）',
        icon: <GlobalOutlined />,
        keywords: ['proxy', '代理', '网络', 'clash', 'socks5'],
        onSelect: () => {
          openSettings(false, 'proxy')
        },
      },
      {
        key: 'command:settings',
        kind: 'command',
        id: 'settings',
        title: '/settings · 设置中心',
        description: '打开应用设置（权限、连接与模型配置）',
        icon: <SettingOutlined />,
        keywords: ['settings', '设置', '偏好'],
        onSelect: () => {
          openSettings(false, 'policy')
        },
      },
      {
        key: 'command:clear',
        kind: 'command',
        id: 'clear',
        title: '/clear · 清空输入草稿',
        description: '清空当前输入框中的未发送内容',
        icon: <DeleteOutlined />,
        keywords: ['clear', '清空', '草稿'],
        onSelect: () => {
          changeDraft('')
        },
      },
    ]

    return [
      ...expertItems,
      ...skillItems,
      ...installedMcpItems,
      ...presetMcpItems,
      ...commandItems,
    ]
  }, [
    activeSession?.goal_mode,
    activeSession?.plan_approval,
    activeSessionId,
    agentId,
    availablePresets,
    compactCurrentContext,
    contextCompacting,
    createSession,
    mcpBusy,
    openSettings,
    orderedMcpServers,
    orderedSkills,
    presetById,
    publishedAgents,
    selectedMcpIds,
    selectedSkillIds,
    setAgentId,
    updateSessionSettings,
  ])

  const slashQuery = (slashToken?.query ?? '').trim().toLowerCase()
  const crossCategorySearch = Boolean(slashQuery)

  const slashVisibleItems = useMemo(() => {
    const matchesQuery = (item: SlashMenuItem) => {
      if (!slashQuery) return true
      const haystack = [item.title, item.description ?? '', ...(item.keywords ?? [])]
        .join(' ')
        .toLowerCase()
      return haystack.includes(slashQuery)
    }

    if (crossCategorySearch) {
      const matched = allSlashItems.filter(matchesQuery)
      if (slashTab === 'recent') return matched
      // 当前激活分类的命中项置顶，其余分类命中项紧随其后
      return [
        ...matched.filter((item) => item.kind === slashTab),
        ...matched.filter((item) => item.kind !== slashTab),
      ]
    }
    if (slashTab === 'recent') {
      const byKey = new Map(allSlashItems.map((item) => [`${item.kind}:${item.id}`, item]))
      return recentSlash
        .map((entry) => byKey.get(`${entry.kind}:${entry.id}`))
        .filter((item): item is SlashMenuItem => Boolean(item))
    }
    return allSlashItems.filter((item) => item.kind === slashTab)
  }, [allSlashItems, crossCategorySearch, recentSlash, slashQuery, slashTab])

  useEffect(() => {
    setSlashIndex(0)
  }, [slashTab, slashQuery, slashOpen])

  useEffect(() => {
    if (slashIndex >= slashVisibleItems.length && slashVisibleItems.length > 0) {
      setSlashIndex(0)
    }
  }, [slashIndex, slashVisibleItems.length])

  const syncSlashFromInput = (value: string, cursor: number) => {
    const token = extractSlashToken(value, cursor)
    if (!token) {
      setSlashToken(null)
      return
    }
    setSlashToken(token)
    if (!slashToken) {
      // 首次呼出：有最近使用就默认停在「最近使用」，没有则直接落到「专家」方便立刻回车选
      setSlashTab(recentSlash.length > 0 ? 'recent' : 'expert')
      setSlashIndex(0)
    }
  }

  const handleSlashSelect = (item: SlashMenuItem) => {
    const token = slashToken
    setSlashToken(null)
    if (token && item.id !== 'clear') {
      const stripped = stripSlashToken(draftRef.current, token)
      changeDraft(stripped.text)
      window.requestAnimationFrame(() => {
        const el = document.getElementById('composer-input') as HTMLTextAreaElement | null
        if (el) {
          el.focus()
          el.setSelectionRange(stripped.cursor, stripped.cursor)
        }
      })
    } else if (item.id !== 'clear') {
      window.requestAnimationFrame(() => {
        const el = document.getElementById('composer-input') as HTMLTextAreaElement | null
        el?.focus()
      })
    }
    setRecentSlash(recordRecentSlashItem({ kind: item.kind, id: item.id }))
    item.onSelect()
  }

  const handlePlusClick: MenuProps['onClick'] = ({ key }) => {
    if (key === 'goal') {
      if (!activeSessionId) {
        message.warning('请先新建会话')
        return
      }
      setPlusOpen(false)
      void updateSessionSettings({ goal_mode: !activeSession?.goal_mode })
      return
    }
    if (key === 'plan-approval') {
      if (!activeSessionId) {
        message.warning('请先新建会话')
        return
      }
      setPlusOpen(false)
      void updateSessionSettings({
        plan_approval: !activeSession?.plan_approval,
      })
      return
    }
    if (key === 'file') {
      setPlusOpen(false)
      fileInputRef.current?.click()
      return
    }
    /* 再点一次已选中的专家 = 取消选择，省掉单独一条「不使用专家」 */
    if (key.startsWith('expert:')) {
      const nextId = key.slice('expert:'.length)
      chooseExpert(nextId === agentId ? undefined : nextId)
      return
    }
    if (key.startsWith('skill:')) {
      toggleSkill(key.slice('skill:'.length))
      return
    }
    if (key === 'mcp:settings') {
      setPlusOpen(false)
      setWorkshopTab('mcp')
      setWorkshopOpen(true)
      return
    }
    if (key.startsWith('mcp-preset:')) {
      const presetId = key.slice('mcp-preset:'.length)
      const preset = mcpPresets.find((item) => item.id === presetId)
      if (preset) {
        setPlusOpen(false)
        setPresetTarget(preset)
      }
      return
    }
    if (key.startsWith('mcp:')) {
      const serverId = key.slice('mcp:'.length)
      const server = scopedMcpServers.find((item) => item.id === serverId)
      if (server) void toggleSessionMcp(server)
    }
  }

  return (
              <div className="composer-area">
                {showScrollToBottom &&
                  (messages.length > 0 || streamActive) && (
                    <button
                      type="button"
                      className="scroll-bottom-btn"
                      onClick={() => scrollMessagesToBottom()}
                      title="滚动到最新消息"
                      aria-label="滚动到最新消息"
                    >
                      <ArrowDownOutlined />
                    </button>
                  )}
                {queuedRuns.length > 0 && (
                  <div className="queued-messages">
                    {queuedRuns.map((run, queuedIndex) => {
                      const editingQueued = queuedEditRunId === run.id
                      return (
                        <div
                          className={`queued-message${editingQueued ? ' is-editing' : ''}`}
                          key={run.id}
                        >
                          {editingQueued ? (
                            <div className="queued-message-editor">
                              {run.attachment_ids.length > 0 && (
                                <span className="queued-message-attachments">
                                  <PaperClipOutlined />
                                  {run.attachment_ids.length} 个附件
                                </span>
                              )}
                              <Input.TextArea
                                className="queued-message-textarea"
                                variant="borderless"
                                autoSize={{ minRows: 2, maxRows: 8 }}
                                value={queuedEditDraft}
                                onChange={(event) =>
                                  setQueuedEditDraft(event.target.value)
                                }
                                onPressEnter={(event) => {
                                  if (event.shiftKey) return
                                  event.preventDefault()
                                  void saveQueuedEdit()
                                }}
                                disabled={queuedEditSaving}
                                autoFocus
                                placeholder="编辑排队中的消息"
                              />
                              <div className="queued-message-editor-foot">
                                <span className="queued-message-editor-hint">
                                  Enter 保存 · Shift+Enter 换行
                                </span>
                                <div className="queued-message-edit-actions">
                                  <Button
                                    size="small"
                                    type="text"
                                    disabled={queuedEditSaving}
                                    onClick={cancelQueuedEdit}
                                  >
                                    取消
                                  </Button>
                                  <Button
                                    size="small"
                                    type="primary"
                                    loading={queuedEditSaving}
                                    disabled={!queuedEditDraft.trim()}
                                    onClick={() => void saveQueuedEdit()}
                                  >
                                    保存
                                  </Button>
                                </div>
                              </div>
                            </div>
                          ) : (
                            <>
                              <EnterOutlined className="queued-message-icon" />
                              <span
                                className="queued-message-text"
                                title={run.question}
                              >
                                {run.question}
                              </span>
                              {run.attachment_ids.length > 0 && (
                                <span className="queued-message-attachments">
                                  <PaperClipOutlined />
                                  {run.attachment_ids.length}
                                </span>
                              )}
                              <div className="queued-message-actions">
                                {queuedIndex > 0 ? (
                                  <button
                                    type="button"
                                    className="queued-action-icon"
                                    title="上移"
                                    disabled={movingQueuedRunId === run.id}
                                    onClick={() => void moveQueuedRun(run.id, 'up')}
                                  >
                                    <ArrowUpOutlined />
                                  </button>
                                ) : null}
                                {queuedIndex < queuedRuns.length - 1 ? (
                                  <button
                                    type="button"
                                    className="queued-action-icon"
                                    title="下移"
                                    disabled={movingQueuedRunId === run.id}
                                    onClick={() => void moveQueuedRun(run.id, 'down')}
                                  >
                                    <ArrowDownOutlined />
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="queued-action is-interject"
                                  disabled={
                                    !activeRunInSession ||
                                    interjectingRunId === run.id
                                  }
                                  title={
                                    activeRunInSession
                                      ? '插入当前运行'
                                      : '等待当前任务开始'
                                  }
                                  onClick={() =>
                                    void interjectQueuedRun(run.id)
                                  }
                                >
                                  {interjectingRunId === run.id ? (
                                    <LoadingOutlined spin />
                                  ) : (
                                    <SwapOutlined />
                                  )}
                                  插话
                                </button>
                                <button
                                  type="button"
                                  className="queued-action-icon"
                                  title="编辑等待消息"
                                  onClick={() => startQueuedEdit(run)}
                                >
                                  <EditOutlined />
                                </button>
                                <Popconfirm
                                  title="删除这条等待消息？"
                                  description={run.question}
                                  okText="删除"
                                  cancelText="取消"
                                  okButtonProps={{ danger: true }}
                                  onConfirm={() => void deleteQueuedRun(run)}
                                >
                                  <button
                                    type="button"
                                    className="queued-action-icon is-danger"
                                    title="删除等待消息"
                                    disabled={deletingQueuedRunId === run.id}
                                  >
                                    {deletingQueuedRunId === run.id ? (
                                      <LoadingOutlined spin />
                                    ) : (
                                      <DeleteOutlined />
                                    )}
                                  </button>
                                </Popconfirm>
                              </div>
                            </>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
                <div className="composer-inner">
                  <ComposerSlashMenu
                    open={slashOpen}
                    activeTab={slashTab}
                    onTabChange={(nextTab) => {
                      setSlashTab(nextTab)
                      setSlashIndex(0)
                    }}
                    items={slashVisibleItems}
                    activeIndex={slashIndex}
                    onActiveIndexChange={setSlashIndex}
                    query={slashToken?.query ?? ''}
                    crossCategorySearch={crossCategorySearch}
                    onSelect={handleSlashSelect}
                  />
                  <div className="composer-card">
                    <div
                      className="composer-resize-handle"
                      role="separator"
                      aria-orientation="horizontal"
                      title="拖动调整输入框高度"
                      onPointerDown={startComposerResize}
                    >
                      <span className="composer-resize-grip" />
                    </div>
                    {attachments.length > 0 && (
                      <div className="composer-attachments">
                        {attachments.map((attachment, index) => (
                          <ComposerAttachmentItem
                            key={attachment.id}
                            attachment={attachment}
                            imageIndex={
                              isImageAttachment(attachment)
                                ? attachments
                                    .slice(0, index + 1)
                                    .filter((item) => isImageAttachment(item)).length
                                : undefined
                            }
                            onRemove={(attachmentId) => void removeAttachment(attachmentId)}
                          />
                        ))}
                      </div>
                    )}
                    {selectedSkills.length > 0 && (
                      <div className="composer-skill-chips" aria-label="会话技能">
                        {selectedSkills.map((skill) => (
                          <span
                            className="composer-skill-chip"
                            key={skill.id}
                            title={skill.description ?? skill.name}
                          >
                            <ReadOutlined />
                            <span>{skill.name}</span>
                            <button
                              type="button"
                              className="composer-skill-remove"
                              title={`移除技能 ${skill.name}`}
                              aria-label={`移除技能 ${skill.name}`}
                              onClick={() => toggleSkill(skill.id)}
                            >
                              <CloseOutlined />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="composer-input-wrap">
                      <Input.TextArea
                        id="composer-input"
                        className="composer-input"
                        value={draft}
                        onChange={(event) => {
                          const nextVal = event.target.value
                          const cursor = event.target.selectionStart ?? nextVal.length
                          changeDraft(nextVal)
                          syncSlashFromInput(nextVal, cursor)
                        }}
                        disabled={composerReadonly}
                        placeholder={
                          composerReadonly
                            ? readonlyHint
                            : busy || activeRunInSession
                              ? inputWhileRunning === 'interject'
                                ? '当前任务执行中，Enter 插话，Shift+Enter 换行'
                                : '当前任务执行中，Enter 排队；⌘/Ctrl+Enter 直接插话'
                              : nextStepSuggestion?.placeholder ||
                                '描述你的运维问题，输入 / 快速选择专家、技能或命令，也可拖入附件'
                        }
                        autoSize={false}
                        style={{
                          height: 'var(--composer-input-height, 78px)',
                        }}
                        variant="borderless"
                        onPaste={handleComposerPaste}
                        onCompositionStart={() => {
                          composingRef.current = true
                        }}
                        onCompositionEnd={(event) => {
                          composingRef.current = false
                          const el = event.currentTarget
                          syncSlashFromInput(el.value, el.selectionStart ?? el.value.length)
                        }}
                        onBlur={() => {
                          composingRef.current = false
                          setSlashToken(null)
                        }}
                        onKeyDown={(event) => {
                          const isIme =
                            event.nativeEvent.isComposing ||
                            composingRef.current ||
                            event.nativeEvent.keyCode === 229
                          if (slashOpen && !isIme) {
                            if (event.key === 'Escape') {
                              event.preventDefault()
                              setSlashToken(null)
                              return
                            }
                            if (event.key === 'ArrowDown') {
                              event.preventDefault()
                              if (slashVisibleItems.length > 0) {
                                setSlashIndex((prev) => (prev + 1) % slashVisibleItems.length)
                              }
                              return
                            }
                            if (event.key === 'ArrowUp') {
                              event.preventDefault()
                              if (slashVisibleItems.length > 0) {
                                setSlashIndex(
                                  (prev) =>
                                    (prev - 1 + slashVisibleItems.length) %
                                    slashVisibleItems.length,
                                )
                              }
                              return
                            }
                            if (
                              (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
                              !slashToken?.query
                            ) {
                              event.preventDefault()
                              const currentPos = SLASH_TABS.findIndex(
                                (tab) => tab.key === slashTab,
                              )
                              const delta = event.key === 'ArrowRight' ? 1 : -1
                              const nextPos =
                                (currentPos + delta + SLASH_TABS.length) % SLASH_TABS.length
                              setSlashTab(SLASH_TABS[nextPos]!.key)
                              setSlashIndex(0)
                              return
                            }
                            if (event.key === 'Tab' && !event.shiftKey) {
                              event.preventDefault()
                              const target = slashVisibleItems[slashIndex]
                              if (target && !target.disabled) handleSlashSelect(target)
                              return
                            }
                          }
                          if (
                            event.key === 'Tab' &&
                            !event.shiftKey &&
                            !isIme &&
                            !draft.trim() &&
                            nextStepSuggestion &&
                            !busy &&
                            !activeRunInSession
                          ) {
                            event.preventDefault()
                            const text = nextStepSuggestion.fillText
                            changeDraft(text)
                            const el = event.currentTarget
                            requestAnimationFrame(() => {
                              el.setSelectionRange(text.length, text.length)
                            })
                            return
                          }
                          if (
                            event.key === 'Tab' &&
                            event.shiftKey &&
                            !isIme
                          ) {
                            event.preventDefault()
                            if (!activeSessionId) {
                              message.warning('请先新建会话')
                              return
                            }
                            void updateSessionSettings({
                              plan_approval: !activeSession?.plan_approval,
                            })
                          }
                        }}
                        onPressEnter={(event) => {
                          if (event.shiftKey) return
                          // 输入法确认候选词的 Enter 不能当作发送；
                          // 部分浏览器 isComposing 不可靠，配合 keyCode 229 兜底。
                          if (
                            event.nativeEvent.isComposing ||
                            composingRef.current ||
                            event.nativeEvent.keyCode === 229
                          ) {
                            return
                          }
                          if (slashOpen) {
                            event.preventDefault()
                            const target = slashVisibleItems[slashIndex]
                            if (target && !target.disabled) handleSlashSelect(target)
                            return
                          }
                          event.preventDefault()
                          submit(event.metaKey || event.ctrlKey ? 'interject' : undefined)
                        }}
                      />
                      {!draft && !slashOpen && nextStepSuggestion && (
                        <button
                          type="button"
                          className="composer-tab-hint"
                          title="按 Tab 回填下一步建议"
                          onClick={() => {
                            const text = nextStepSuggestion.fillText
                            changeDraft(text)
                            const el = document.getElementById('composer-input')
                            if (el instanceof HTMLTextAreaElement) {
                              el.focus()
                              requestAnimationFrame(() => {
                                el.setSelectionRange(text.length, text.length)
                              })
                            }
                          }}
                        >
                          Tab
                        </button>
                      )}
                    </div>
                    {composerReadonly && (
                      <div className="composer-readonly-hint">
                        <span>{readonlyHint}</span>
                        {leasedByOther && (
                          <Button
                            size="small"
                            type="link"
                            onClick={() => void lease?.takeover()}
                          >
                            接管
                          </Button>
                        )}
                      </div>
                    )}
                    <div className="composer-toolbar">
                      <div className="composer-controls">
                        <input
                          ref={fileInputRef}
                          type="file"
                          multiple
                          hidden
                          onChange={(event) => void uploadFiles(event.target.files)}
                        />
                        <Popover
                          open={plusOpen}
                          onOpenChange={setPlusOpen}
                          trigger="click"
                          placement="topLeft"
                          arrow={false}
                          overlayClassName="composer-plus-popover"
                          content={
                            <Menu
                              className="composer-plus-menu"
                              mode="vertical"
                              selectable={false}
                              items={plusItems}
                              onClick={handlePlusClick}
                            />
                          }
                        >
                          <button
                            type="button"
                            className="composer-icon-button"
                            title="添加附件、专家、技能或工具"
                            aria-label="添加附件、专家、技能或工具"
                          >
                            <PlusOutlined />
                          </button>
                        </Popover>
                        {expert && (
                          <span
                            className="composer-expert-tag"
                            title={expert.description ?? expert.name}
                          >
                            {expertIconOf(expert)}
                            <span>{expert.name}</span>
                            <button
                              type="button"
                              className="composer-expert-remove"
                              title="移除专家"
                              aria-label={`移除专家 ${expert.name}`}
                              onClick={() => setAgentId(undefined)}
                            >
                              <CloseOutlined />
                            </button>
                          </span>
                        )}
                        {serverPicker ? (
                          <span
                            className="composer-lockable"
                            title={busy ? '任务执行中暂不可切换服务器' : undefined}
                          >
                            <Suspense
                              fallback={
                                <span className="composer-control composer-server is-static">
                                  <CloudServerOutlined
                                    className="composer-server-icon"
                                    aria-hidden="true"
                                  />
                                  <span className="composer-server-value">
                                    {serverPicker.label}
                                  </span>
                                </span>
                              }
                            >
                              <ServerPicker
                                value={projectAliases}
                                disabled={busy}
                                options={groupResourceOptions(
                                  serverPicker.options(
                                    projects,
                                    projectAliases[0] ?? projectAlias,
                                  ),
                                )}
                                onChange={(values) => {
                                  const selected = values.filter(Boolean)
                                  void updateSessionSettings({
                                    project_aliases: selected,
                                    project_alias: selected[0] ?? null,
                                  })
                                }}
                              />
                            </Suspense>
                          </span>
                        ) : (
                          <span className="composer-control composer-server is-static">
                            <CloudServerOutlined
                              className="composer-server-icon"
                              aria-hidden="true"
                            />
                            <span className="composer-server-value">
                              未选择服务器
                            </span>
                          </span>
                        )}
                        <Popover
                          open={permissionOpen}
                          onOpenChange={setPermissionOpen}
                          trigger="click"
                          placement="topLeft"
                          arrow={false}
                          overlayClassName="permission-menu-popover"
                          content={
                            <div className="permission-menu" role="menu">
                              {PERMISSION_CHOICES.map((choice) => (
                                <button
                                  key={choice.value}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={permissionMode === choice.value}
                                  className={`permission-option${
                                    permissionMode === choice.value ? ' is-active' : ''
                                  }${choice.value === 'full' ? ' is-danger' : ''}`}
                                  onClick={() => {
                                    void applyPermissionMode(choice.value)
                                    setPermissionOpen(false)
                                  }}
                                >
                                  <span className="permission-option-icon">
                                    {choice.icon}
                                  </span>
                                  <span className="permission-option-body">
                                    <span className="permission-option-title">
                                      {choice.title}
                                    </span>
                                    <span className="permission-option-desc">
                                      {choice.description}
                                    </span>
                                  </span>
                                  {permissionMode === choice.value && (
                                    <CheckOutlined className="permission-option-check" />
                                  )}
                                </button>
                              ))}
                            </div>
                          }
                        >
                          <button
                            type="button"
                            className={`composer-control composer-permission${
                              permissionMode === 'full'
                                ? ' composer-control-danger is-danger'
                                : ''
                            }`}
                            disabled={busy}
                            title={
                              busy
                                ? '任务执行中暂不可切换权限模式'
                                : permissionChoice.description
                            }
                          >
                            {permissionChoice.icon}
                            <span>{permissionChoice.title}</span>
                            <DownOutlined className="composer-permission-caret" />
                          </button>
                        </Popover>
                        <RunPlanPill plan={activeRunPlan} />
                        {activeSession?.goal_mode && (
                          <button
                            type="button"
                            className="composer-goal-chip"
                            title="目标模式已开启，点击关闭"
                            onClick={() =>
                              void updateSessionSettings({ goal_mode: false })
                            }
                          >
                            <AimOutlined />
                            <span>目标</span>
                          </button>
                        )}
                      </div>
                      <div className="composer-actions">
                        {sessionContext && (
                          <ContextMeter
                            info={sessionContext}
                            compacting={contextCompacting}
                            onCompact={compactCurrentContext}
                            onOpenDetails={() => setContextOpen(true)}
                            variant="inline"
                          />
                        )}
                        <div
                          className="composer-control composer-control-model"
                          title={busy ? '任务执行中暂不可切换模型' : undefined}
                        >
                          <ModelPicker
                            models={models}
                            value={sessionModelId}
                            onChange={(entryId) =>
                              void updateSessionSettings({
                                model_entry_id: entryId,
                              })
                            }
                            onManage={() => openSettings(false)}
                            disabled={busy}
                          />
                        </div>
                        {activeRunInSession &&
                        draft.trim() &&
                        inputWhileRunning !== 'interject' ? (
                          <button
                            type="button"
                            className="composer-interject-btn"
                            disabled={uploadingFiles}
                            title="直接插话（⌘/Ctrl+Enter）"
                            aria-label="直接插话"
                            onClick={() => submit('interject')}
                          >
                            <SwapOutlined />
                            <span>插话</span>
                          </button>
                        ) : null}
                        {showStop ? (
                          <Button
                            shape="circle"
                            className="send-button is-stop stop-button"
                            icon={<span className="send-stop-glyph" />}
                            loading={stoppingSession}
                            disabled={stoppingSession}
                            title="停止当前任务（⌘.）"
                            aria-label="停止当前任务"
                            onClick={() => void stopCurrentSession()}
                          />
                        ) : null}
                        {(!showStop || draft.trim()) ? (
                          <Button
                            type="primary"
                            shape="circle"
                            className="send-button"
                            icon={<ArrowUpOutlined />}
                            disabled={!draft.trim() || uploadingFiles}
                            title={
                              activeRunInSession
                                ? inputWhileRunning === 'interject'
                                  ? 'Enter 插话；Shift+Enter 换行'
                                  : 'Enter 排队；⌘/Ctrl+Enter 直接插话'
                                : 'Enter 发送，Shift + Enter 换行'
                            }
                            aria-label={
                              activeRunInSession
                                ? inputWhileRunning === 'interject'
                                  ? '发送插话'
                                  : '加入排队'
                                : '发送消息'
                            }
                            onClick={() => submit()}
                          />
                        ) : null}
                      </div>
                    </div>
                  </div>
                  {permissionMode === 'always_ask' && (
                    <div className="composer-footnote">
                      每次调用审批：每个工具调用都会先请求你的确认。
                    </div>
                  )}
                </div>
                {presetTarget ? (
                  <Suspense fallback={null}>
                  <McpPresetModal
                    preset={presetTarget}
                    onClose={() => setPresetTarget(null)}
                    onInstalled={(server) => {
                      setPresetTarget(null)
                      setMcpServers((prev) => {
                        const next = prev.some((item) => item.id === server.id)
                          ? prev.map((item) =>
                              item.id === server.id ? server : item,
                            )
                          : [...prev, server]
                        return next.sort(
                          (left, right) =>
                            Number(right.enabled) - Number(left.enabled),
                        )
                      })
                    }}
                  />
                  </Suspense>
                ) : null}
              </div>
  )
}
