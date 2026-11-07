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
import {
  KnowledgeDrawer,
  ContextDrawer,
  SettingsPage,
  EVENT_KINDS,
  CLIENT_TOOL_HANDLERS,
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
  const [inputWhileRunning, setInputWhileRunningState] =
    useState<InputWhileRunning>(getInputWhileRunning)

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
    // 控制器里的 question 可能本来就是空串（草稿只在本地），
    // 不能依赖 setQuestion('') 触发回写，这里显式清空本地草稿。
    draftRef.current = ''
    syncedRef.current = ''
    draftOwnerRef.current = activeSessionId
    setDraft('')
    setQuestion('')
    if (activeSessionId) rememberComposerDraft(activeSessionId, '')
    const running = Boolean(activeRunInSession)
    const interject = running && (mode ?? inputWhileRunning) === 'interject'
    void send(text, { interject })
  }

  // 草稿是本地状态，发送按钮的判断也要用本地值，避免 150ms 的同步延迟
  const showStop = Boolean(showStopAction)

  const [permissionOpen, setPermissionOpen] = useState(false)
  const [plusOpen, setPlusOpen] = useState(false)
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
    if (!plusOpen) return
    return loadLibrarySkills()
  }, [plusOpen, loadLibrarySkills])

  useEffect(() => {
    if (!plusOpen) return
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
  }, [plusOpen])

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
                        {attachments.map((attachment) => (
                          <span className="attachment-chip" key={attachment.id}>
                            <FileTextOutlined />
                            <span>{attachment.filename}</span>
                            <small>{formatFileSize(attachment.size)}</small>
                            <button
                              type="button"
                              className="attachment-remove"
                              onClick={() => void removeAttachment(attachment.id)}
                              title="移除附件"
                            >
                              <CloseOutlined />
                            </button>
                          </span>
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
                    <Input.TextArea
                      id="composer-input"
                      className="composer-input"
                      value={draft}
                      onChange={(event) => changeDraft(event.target.value)}
                      placeholder={
                        busy || activeRunInSession
                          ? inputWhileRunning === 'interject'
                            ? '当前任务执行中，Enter 插话，Shift+Enter 换行'
                            : '当前任务执行中，Enter 排队；⌘/Ctrl+Enter 直接插话'
                          : '描述你的运维问题，可拖入或上传日志、配置等附件'
                      }
                      autoSize={false}
                      style={{
                        height: 'var(--composer-input-height, 78px)',
                      }}
                      variant="borderless"
                      onPaste={handleComposerPaste}
                      onKeyDown={(event) => {
                        if (
                          event.key === 'Tab' &&
                          event.shiftKey &&
                          !event.nativeEvent.isComposing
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
                        event.preventDefault()
                        submit(event.metaKey || event.ctrlKey ? 'interject' : undefined)
                      }}
                    />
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
                            title="添加专家或 MCP"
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
                            title={permissionChoice.description}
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
                        <div className="composer-control composer-control-model">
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
                        {showStop && !draft.trim() ? (
                          <Button
                            shape="circle"
                            className="send-button is-stop stop-button"
                            icon={<span className="send-stop-glyph" />}
                            loading={stoppingSession}
                            disabled={stoppingSession}
                            title="停止当前会话"
                            aria-label="停止当前会话"
                            onClick={() => void stopCurrentSession()}
                          />
                        ) : (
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
                            aria-label="发送消息"
                            onClick={() => submit()}
                          />
                        )}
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
