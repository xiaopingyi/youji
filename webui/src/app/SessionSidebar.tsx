import {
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
  type ReactNode,
} from 'react'
import {
  Button,
  ConfigProvider,
  Dropdown,
  Input,
  Layout,
  Modal,
  Popconfirm,
  Select,
  Spin,
  Tag,
  Tooltip,
  message,
} from 'antd'
import {
  ArrowDownOutlined,
  SunOutlined,
  BgColorsOutlined,
  ColumnWidthOutlined,
  FontColorsOutlined,
  FontSizeOutlined,
  HighlightOutlined,
  MenuOutlined,
  BookOutlined,
  CloseOutlined,
  CloudServerOutlined,
  CopyOutlined,
  CodeOutlined,
  EnterOutlined,
  DeleteOutlined,
  DislikeFilled,
  DislikeOutlined,
  DownloadOutlined,
  EditOutlined,
  ExportOutlined,
  EllipsisOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  GlobalOutlined,
  LikeFilled,
  LikeOutlined,
  LoadingOutlined,
  PaperClipOutlined,
  PlusOutlined,
  PushpinFilled,
  PushpinOutlined,
  RobotOutlined,
  ScheduleOutlined,
  ClockCircleOutlined,
  SearchOutlined,
  SendOutlined,
  SettingOutlined,
  SwapOutlined,
  TeamOutlined,
  ToolOutlined,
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
} from '../api'
import {
  resolveWorkspaceColor,
  resolveWorkspaceIcon,
} from './workspaceIcons'
import type { SectionKey } from '../components/SettingsPage'
import { useDisplayPrefs } from './displayPrefs'
import { PALETTES, type PaletteId } from './palettes'
import type { ResolvedTheme, ThemeMode } from './useTheme'
import { ContextMeter } from '../components/ContextMeter'
import { HoverScrollArea } from '../components/HoverScrollArea'
import { InlineRunProcess } from '../components/InlineRunProcess'
import { ModelPicker } from '../components/ModelPicker'
import { RunPlanPill } from '../components/RunPlanPill'
import { buildRunPlan } from '../runPlan'
import {
  ACTIVE_STATUSES,
  SESSION_STATUS_TEXT,
  TERMINAL_STATUSES,
  formatMessageTime,
  formatTime,
} from '../status'
import { navEntries } from '../extensions/registry'
import { useExtensionsController } from './useExtensionsController'
import { useAppController, type AppController } from './useAppController'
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

const TASK_PREVIEW_LIMIT = 5

interface SideNavItem {
  key: string
  label: string
  icon: ReactNode
  active: boolean
  open: () => void
}

const CONTENT_FONT_OPTIONS = [
  { label: '小 13px', value: 'small' },
  { label: '中 14px', value: 'medium' },
  { label: '大 16px', value: 'large' },
] as const

const CONTENT_FONT_STYLE_OPTIONS = [
  { label: '无衬线', value: 'sans' },
  { label: '衬线', value: 'serif' },
] as const

const MENU_FONT_OPTIONS = [
  { label: '小', value: 12 },
  { label: '标准', value: 13 },
  { label: '大', value: 15 },
  { label: '特大', value: 17 },
]

const CONTENT_WIDTH_OPTIONS = [
  { label: '窄', value: 800 },
  { label: '标准', value: 950 },
  { label: '宽', value: 1100 },
  { label: '超宽', value: 1200 },
]

export function SessionSidebar({
  c,
  onOpenPalette,
  themeMode,
  onThemeModeChange,
  themeResolved,
  colorPalette,
  onColorPaletteChange,
}: {
  c: AppController
  onOpenPalette: () => void
  themeMode: ThemeMode
  onThemeModeChange: (mode: ThemeMode) => void
  themeResolved: ResolvedTheme
  colorPalette: PaletteId
  onColorPaletteChange: (palette: PaletteId) => void
}) {
  const { prefs, update } = useDisplayPrefs()
  /* 受控打开：选完配色/字号后必须整体收起，否则 rc-menu 的子菜单浮层会留着旧的对勾 */
  const [utilMenuOpen, setUtilMenuOpen] = useState(false)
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
    openWorkspaceModal,
    setSessionContext,
    setContextCompacting,
    opsOpen,
    opsSection,
    openOps,
    externalTools,
    workspaces,
    panelOpen,
    sidebarWidth,
    sidebarCollapsed,
    setSidebarCollapsed,
    workspaceId,
    settingsOpen,
    settingsSection,
    setupStatus,
    setAgentId,
    models,
    sessionModelId,
    permissionMode,
    collapsedGroups,
    setCollapsedGroups,
    openSettings,
    openSession,
    createSession,
    branchSession,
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
  /* 菜单只在打开时挂载：64 个会话常驻 Dropdown 会拖慢每次 App 渲染 */
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null)

  const openSessionInWindow = (item: SessionInfo) => {
    if (window.opsDesktop?.openSessionWindow) {
      void window.opsDesktop.openSessionWindow(item.id)
      return
    }
    const url = new URL(window.location.href)
    url.searchParams.set('session', item.id)
    window.open(url.toString(), '_blank', 'noopener')
  }

  const renderSessionItem = (item: SessionInfo) => {

    const status = item.last_run_status
    const tone = sessionStatusTone(status)
    const running = status === 'running'
    const waiting =
      status === 'waiting_approval' || status === 'waiting_client_tool'
    const queued = status === 'queued'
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
          {/* 运行/等待/排队都用活动指示：等待审批不是「没在跑」，需要让用户看出任务还活着 */}
          {running || waiting || queued || showStatus || item.unread ? (
            <span
              className="session-tail"
              title={
                status
                  ? SESSION_STATUS_TEXT[status] ?? status
                  : '未读'
              }
            >
              {running ? (
                <LoadingOutlined spin className="session-tail-spin" />
              ) : waiting ? (
                <span className="session-tail-badge">
                  {status === 'waiting_approval' ? '待审批' : '待回答'}
                </span>
              ) : queued ? (
                <ClockCircleOutlined className="session-tail-queued" />
              ) : showStatus ? (
                <i className={`session-tail-dot is-${tone}`} />
              ) : (
                <i className="session-tail-dot is-unread" />
              )}
            </span>
          ) : null}
        </button>
        {menuSessionId === item.id ? (
          <Dropdown
            open
            onOpenChange={(open) => {
              if (!open) setMenuSessionId(null)
            }}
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
              {
                key: 'branch',
                icon: <CopyOutlined />,
                label: '复制为分支任务',
                disabled: isActiveRun,
              },
              {
                key: 'window',
                icon: <ExportOutlined />,
                label: '在新窗口打开',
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
              else if (key === 'branch') void branchSession(item)
              else if (key === 'window') openSessionInWindow(item)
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
        ) : (
          <button
            type="button"
            className="session-more"
            aria-label="会话操作"
            title="会话操作"
            onClick={() => setMenuSessionId(item.id)}
          >
            <EllipsisOutlined />
          </button>
        )}
      </div>
    )
  }

  /* 未绑定工作区的会话归到「任务」，其余按工作区分组 */
  const [tasksExpanded, setTasksExpanded] = useState(false)
  const [spacesCollapsed, setSpacesCollapsed] = useState(false)

  const taskGroup = sessionGroups.find((group) => !group.workspaceId) ?? null
  const workspaceGroups = sessionGroups.filter((group) => group.workspaceId)

  /* 长按工作区标题进入拖动排序；草稿顺序只在拖动和保存期间覆盖服务端顺序 */
  const [dragWorkspaceId, setDragWorkspaceId] = useState<string | null>(null)
  const [dragPoint, setDragPoint] = useState<{ x: number; y: number } | null>(null)
  const [workspaceOrderDraft, setWorkspaceOrderDraft] = useState<string[] | null>(
    null,
  )
  const workspaceHeadRefs = useRef(new Map<string, HTMLDivElement>())
  const dragOrderRef = useRef<string[] | null>(null)
  const pendingDragRef = useRef<{
    id: string
    x: number
    y: number
  } | null>(null)
  const longPressTimerRef = useRef<number | null>(null)
  const suppressGroupClickRef = useRef(0)

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    dragOrderRef.current = workspaceOrderDraft
  }, [workspaceOrderDraft])

  const orderedWorkspaceGroups = useMemo(() => {
    if (!workspaceOrderDraft) return workspaceGroups
    const byId = new Map(
      workspaceGroups
        .filter((group) => group.workspaceId)
        .map((group) => [group.workspaceId as string, group]),
    )
    const ordered = workspaceOrderDraft
      .map((id) => byId.get(id))
      .filter((group): group is (typeof workspaceGroups)[number] => Boolean(group))
    for (const group of workspaceGroups) {
      if (!workspaceOrderDraft.includes(group.workspaceId as string)) {
        ordered.push(group)
      }
    }
    return ordered
  }, [workspaceGroups, workspaceOrderDraft])

  const beginGroupLongPress = (
    event: ReactPointerEvent<HTMLDivElement>,
    group: (typeof workspaceGroups)[number],
  ) => {
    if (event.button !== 0 || !group.workspaceId) return
    if ((event.target as HTMLElement).closest('.session-group-tools')) return
    clearLongPress()
    pendingDragRef.current = {
      id: group.workspaceId,
      x: event.clientX,
      y: event.clientY,
    }
    longPressTimerRef.current = window.setTimeout(() => {
      const pending = pendingDragRef.current
      if (!pending) return
      longPressTimerRef.current = null
      setDragWorkspaceId(pending.id)
      setDragPoint({ x: pending.x, y: pending.y })
      setWorkspaceOrderDraft(
        workspaceGroups
          .map((item) => item.workspaceId)
          .filter((id): id is string => Boolean(id)),
      )
      suppressGroupClickRef.current = Date.now()
      document.body.classList.add('is-workspace-dragging')
    }, 220)
  }

  useEffect(() => {
    const handleMove = (event: PointerEvent) => {
      const pending = pendingDragRef.current
      if (!pending) return
      if (!dragWorkspaceId) {
        const distance = Math.hypot(
          event.clientX - pending.x,
          event.clientY - pending.y,
        )
        if (distance <= 4) return
        // 桌面端按下后直接拖就可以开始排序，不必先长按等 220ms；
        // 触屏仍走长按，避免和侧栏滚动冲突
        const mouse = event.pointerType === 'mouse' || !event.pointerType
        if (mouse) {
          clearLongPress()
          setDragWorkspaceId(pending.id)
          setDragPoint({ x: event.clientX, y: event.clientY })
          setWorkspaceOrderDraft(
            workspaceGroups
              .map((item) => item.workspaceId)
              .filter((id): id is string => Boolean(id)),
          )
          suppressGroupClickRef.current = Date.now()
          document.body.classList.add('is-workspace-dragging')
        } else {
          pendingDragRef.current = null
          clearLongPress()
        }
        return
      }
      setDragPoint({ x: event.clientX, y: event.clientY })
      const ids = dragOrderRef.current
      if (!ids) return
      event.preventDefault()
      const dragIndex = ids.indexOf(dragWorkspaceId)
      if (dragIndex < 0) return
      let target = ids.length
      for (let index = 0; index < ids.length; index += 1) {
        if (ids[index] === dragWorkspaceId) continue
        const head = workspaceHeadRefs.current.get(ids[index])
        if (!head) continue
        const rect = head.getBoundingClientRect()
        if (event.clientY < rect.top + rect.height / 2) {
          target = index
          break
        }
      }
      if (dragIndex < target) target -= 1
      const next = ids.filter((id) => id !== dragWorkspaceId)
      next.splice(Math.max(0, Math.min(target, next.length)), 0, dragWorkspaceId)
      if (next.join('|') !== ids.join('|')) {
        dragOrderRef.current = next
        setWorkspaceOrderDraft(next)
      }
    }

    const finishDrag = () => {
      const wasDragging = Boolean(dragWorkspaceId)
      pendingDragRef.current = null
      clearLongPress()
      if (!wasDragging) return
      setDragPoint(null)
      document.body.classList.remove('is-workspace-dragging')
      const order = dragOrderRef.current
      const previous = workspaceGroups
        .map((group) => group.workspaceId)
        .filter((id): id is string => Boolean(id))
      setDragWorkspaceId(null)
      if (!order || order.join('|') === previous.join('|')) {
        setWorkspaceOrderDraft(null)
        return
      }
      void (async () => {
        try {
          /* 未出现在侧栏的工作区（无会话/已归档）按原顺序排在后面，避免排序值冲突 */
          const visible = new Set(order)
          const fullOrder = [
            ...order,
            ...workspaces
              .map((workspace) => workspace.id)
              .filter((id) => !visible.has(id)),
          ]
          await api.reorderWorkspaces(fullOrder)
          await refreshWorkspaces()
        } catch (error) {
          message.error(apiErrorMessage(error))
          await refreshWorkspaces()
        } finally {
          setWorkspaceOrderDraft(null)
        }
      })()
    }

    window.addEventListener('pointermove', handleMove, { passive: false })
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)
    return () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
    }
  }, [
    clearLongPress,
    dragWorkspaceId,
    refreshWorkspaces,
    workspaceGroups,
    workspaces,
  ])

  useEffect(
    () => () => {
      clearLongPress()
      document.body.classList.remove('is-workspace-dragging')
    },
    [clearLongPress],
  )

  const draggedGroup = dragWorkspaceId
    ? workspaceGroups.find((group) => group.workspaceId === dragWorkspaceId) ?? null
    : null

  const taskSessions = taskGroup?.sessions ?? []
  const visibleTaskSessions = tasksExpanded
    ? taskSessions
    : taskSessions.slice(0, TASK_PREVIEW_LIMIT)
  const hiddenTaskCount = taskSessions.length - visibleTaskSessions.length
  /* 任务分组（key 为 '__unassigned__'）复用同一套折叠状态 */
  const tasksCollapsed = taskGroup ? collapsedGroups.has(taskGroup.key) : false

  const toggleGroup = (key: string) => {
    if (Date.now() - suppressGroupClickRef.current < 500) return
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
    if (key === 'edit') {
      openWorkspaceModal(workspaceId)
      return
    }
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

  const archivedWorkspaces = useMemo(
    () => workspaces.filter((item) => item.archived_at),
    [workspaces],
  )

  const restoreArchivedWorkspace = useCallback(
    async (workspaceId: string) => {
      try {
        await api.restoreWorkspace(workspaceId)
        await refreshWorkspaces()
        message.success('工作区已恢复')
      } catch (error) {
        message.error(apiErrorMessage(error))
      }
    },
    [refreshWorkspaces],
  )

  /* 一级导航只放业务页；配置类动作统一走底部「设置」 */
  const coreNavItems: SideNavItem[] = [
    {
      /* 服务器与运维是同一个页面的两个分组，只留一个入口：
         进入时回到上次所在分组，首次默认落在「监控」 */
      key: 'ops',
      label: '运维',
      icon: <CloudServerOutlined />,
      active: opsOpen,
      open: () => openOps(opsSection),
    },
    {
      key: 'automation',
      label: '自动化',
      icon: <ScheduleOutlined />,
      active: automationOpen,
      open: () => setAutomationOpen(true),
    },
    {
      key: 'capability',
      label: '专家·技能·MCP',
      icon: <RobotOutlined />,
      active: workshopOpen,
      open: () => setWorkshopOpen(true),
    },
    {
      key: 'knowledge',
      label: '知识·记忆',
      icon: <BookOutlined />,
      active: knowledgeOpen,
      open: () => setKnowledgeOpen(true),
    },
  ]
  /* 领域包自带的导航项：已被上面覆盖的不重复放，其余追加，保证扩展入口不丢 */
  const coreNavSections = new Set(['connections', 'policy'])
  const extensionNavItems: SideNavItem[] = extensionNav
    .filter(
      (entry) =>
        entry.page !== 'ops' &&
        !coreNavSections.has(entry.settingsSection ?? ''),
    )
    .map((entry) => ({
      key: entry.id,
      label: entry.label,
      icon: <ToolOutlined />,
      active: false,
      open: () => {
        if (entry.page === 'ops') openOps('monitoring')
        else if (entry.settingsSection) {
          openSettings(false, entry.settingsSection as SectionKey)
        }
      },
    }))
  const navItems: SideNavItem[] = [...coreNavItems, ...extensionNavItems]
  const setupLabel = setupStatus
    ? setupStatus.needs_setup
      ? '配置待完成'
      : '配置已就绪'
    : '配置检查中'

  /* 收起 = 整条侧栏让位给内容区，不留图标轨道；展开入口在主区顶栏 */
  if (sidebarCollapsed) return null

  return (
        <Sider
          width={sidebarWidth}
          theme="light"
          className="sider single-sider"
        >
          <div className="session-pane">
            <HoverScrollArea className="session-scroll">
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

            {/* 工作区：按工作区分组的会话 */}
            <section
              className={`side-section${spacesCollapsed ? ' is-collapsed' : ''}`}
            >
              <div className="side-section-head">
                <button
                  type="button"
                  className="side-section-toggle"
                  aria-expanded={!spacesCollapsed}
                  title={spacesCollapsed ? '展开工作区' : '折叠工作区'}
                  onClick={() => setSpacesCollapsed((value) => !value)}
                >
                  <span className="side-section-title">工作区</span>
                  <span className="side-section-count">
                    ({workspaceGroups.length})
                  </span>
                </button>
                <button
                  type="button"
                  className="side-section-add"
                  title="新建工作区"
                  aria-label="新建工作区"
                  onClick={() => openWorkspaceModal(null)}
                >
                  <PlusOutlined />
                </button>
              </div>
              <div className="session-groups">
                {orderedWorkspaceGroups.map((group) => {
                  const collapsed = collapsedGroups.has(group.key)
                  const canCreate = group.workspaceId
                    ? Boolean(group.workspace?.enabled)
                    : true
                  const createTitle = `在「${group.name}」新建会话`
                  const dragging =
                    Boolean(group.workspaceId) &&
                    group.workspaceId === dragWorkspaceId
                  return (
                    <section
                      className={`session-group${dragging ? ' is-dragging' : ''}`}
                      key={group.key}
                    >
                      <div
                        className="session-group-head"
                        ref={(node) => {
                          if (!group.workspaceId) return
                          if (node) {
                            workspaceHeadRefs.current.set(group.workspaceId, node)
                          } else {
                            workspaceHeadRefs.current.delete(group.workspaceId)
                          }
                        }}
                        onPointerDown={(event) => beginGroupLongPress(event, group)}
                      >
                        <button
                          type="button"
                          className="session-group-toggle"
                          aria-expanded={!collapsed}
                          onClick={() => toggleGroup(group.key)}
                        >
                          <span
                            className="session-group-icon"
                            style={
                              group.workspace
                                ? {
                                    color: resolveWorkspaceColor(
                                      group.workspace.color,
                                    ),
                                  }
                                : undefined
                            }
                          >
                            {group.workspace
                              ? resolveWorkspaceIcon(group.workspace.icon)
                              : collapsed
                                ? <FolderOutlined />
                                : <FolderOpenOutlined />}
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
                                  key: 'edit',
                                  icon: <EditOutlined />,
                                  label: '编辑工作区',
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
                {archivedWorkspaces.length > 0 && (
                  <div className="archived-workspaces">
                    <div className="archived-workspaces-head">
                      <span>已归档</span>
                      <span>({archivedWorkspaces.length})</span>
                    </div>
                    {archivedWorkspaces.map((workspace) => (
                      <div
                        className="archived-workspace-row"
                        key={workspace.id}
                      >
                        <span title={workspace.name}>{workspace.name}</span>
                        <Button
                          size="small"
                          type="link"
                          onClick={() =>
                            void restoreArchivedWorkspace(workspace.id)
                          }
                        >
                          恢复
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
            </HoverScrollArea>
            <nav className="side-nav" aria-label="功能导航">
              {navItems.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`side-nav-item${item.active ? ' is-active' : ''}`}
                  title={item.label}
                  aria-current={item.active ? 'page' : undefined}
                  onClick={item.open}
                >
                  <span className="side-nav-icon">{item.icon}</span>
                  <span className="side-nav-label">{item.label}</span>
                </button>
              ))}
              <div className="side-nav-util">
                <Dropdown
                  trigger={['click']}
                  open={utilMenuOpen}
                  onOpenChange={setUtilMenuOpen}
                  destroyOnHidden
                  placement="topRight"
                  overlayClassName="settings-menu-dropdown"
                  menu={{
                    items: [
                      {
                        key: 'settings',
                        icon: <SettingOutlined />,
                        label: '设置中心',
                      },
                      { type: 'divider' as const },
                      {
                        key: 'appearance',
                        icon: <BgColorsOutlined />,
                        label: '外观',
                        children: [
                          {
                            key: 'theme',
                            icon: <SunOutlined />,
                            label: '明暗模式',
                            children: [
                              {
                                key: 'light',
                                label: `浅色${themeMode === 'light' ? '  ✓' : ''}`,
                              },
                              {
                                key: 'dark',
                                label: `深色${themeMode === 'dark' ? '  ✓' : ''}`,
                              },
                              {
                                key: 'system',
                                label: `跟随系统${themeMode === 'system' ? '  ✓' : ''}`,
                              },
                            ],
                          },
                          {
                            key: 'palette',
                            icon: <HighlightOutlined />,
                            label: '配色',
                            children: PALETTES.map((palette) => ({
                              key: `palette-${palette.id}`,
                              label: (
                                <span className="palette-menu-label">
                                  <i
                                    className="palette-menu-dot"
                                    style={{
                                      background: palette.preview[themeResolved][2],
                                    }}
                                    aria-hidden="true"
                                  />
                                  <span>{palette.label}</span>
                                  {colorPalette === palette.id ? (
                                    <span className="palette-menu-check">✓</span>
                                  ) : null}
                                </span>
                              ),
                            })),
                          },
                          {
                            key: 'content-font',
                            icon: <FontSizeOutlined />,
                            label: '内容字号',
                            children: CONTENT_FONT_OPTIONS.map((option) => ({
                              key: `content-font-${option.value}`,
                              label: `${option.label}${
                                prefs.contentFontSize === option.value ? '  ✓' : ''
                              }`,
                            })),
                          },
                          {
                            key: 'content-font-style',
                            icon: <FontColorsOutlined />,
                            label: '字体风格',
                            children: CONTENT_FONT_STYLE_OPTIONS.map((option) => ({
                              key: `content-font-style-${option.value}`,
                              label: `${option.label}${
                                prefs.contentFontStyle === option.value ? '  ✓' : ''
                              }`,
                            })),
                          },
                          {
                            key: 'menu-font',
                            icon: <MenuOutlined />,
                            label: '菜单字号',
                            children: MENU_FONT_OPTIONS.map((option) => ({
                              key: `menu-font-${option.value}`,
                              label: `${option.label} ${option.value}px${
                                prefs.sidebarFontSize === option.value ? '  ✓' : ''
                              }`,
                            })),
                          },
                          {
                            key: 'content-width',
                            icon: <ColumnWidthOutlined />,
                            label: '内容宽度',
                            children: CONTENT_WIDTH_OPTIONS.map((option) => ({
                              key: `content-width-${option.value}`,
                              label: `${option.label} ${option.value}px${
                                prefs.contentWidth === option.value ? '  ✓' : ''
                              }`,
                            })),
                          },
                        ],
                      },
                    ],
                    onClick: ({ key }) => {
                      if (key === 'settings') {
                        openSettings(false)
                        return
                      }
                      if (key === 'light' || key === 'dark' || key === 'system') {
                        onThemeModeChange(key)
                      }
                      if (key.startsWith('palette-')) {
                        const id = key.slice('palette-'.length)
                        if (PALETTES.some((palette) => palette.id === id)) {
                          onColorPaletteChange(id as PaletteId)
                          setUtilMenuOpen(false)
                        }
                      }
                      if (key.startsWith('content-font-style-')) {
                        const value = key.slice('content-font-style-'.length)
                        if (value === 'sans' || value === 'serif') {
                          update({ contentFontStyle: value })
                        }
                      } else if (key.startsWith('content-font-')) {
                        const value = key.slice('content-font-'.length)
                        if (
                          value === 'small' ||
                          value === 'medium' ||
                          value === 'large'
                        ) {
                          update({ contentFontSize: value })
                        }
                      }
                      if (key.startsWith('menu-font-')) {
                        const value = Number(key.slice('menu-font-'.length))
                        if (Number.isFinite(value)) {
                          update({ sidebarFontSize: value })
                        }
                      }
                      if (key.startsWith('content-width-')) {
                        const value = Number(key.slice('content-width-'.length))
                        if (Number.isFinite(value)) {
                          update({ contentWidth: value })
                        }
                      }
                    },
                  }}
                >
                  <button
                    type="button"
                    className={`side-nav-util-item side-nav-util-gear${
                      settingsOpen ? ' is-active' : ''
                    }`}
                    title="设置"
                    aria-label="设置"
                  >
                    <span className="side-nav-settings-icon">
                      <SettingOutlined />
                    </span>
                    <span className="side-nav-settings-copy">
                      <span className="side-nav-settings-title">设置</span>
                      <span className="side-nav-settings-status">
                        <span
                          className={`status-dot ${
                            setupStatus?.needs_setup ? 'warn' : 'ok'
                          }`}
                        />
                        {setupLabel}
                      </span>
                    </span>
                    <span className="side-nav-settings-arrow" aria-hidden="true">
                      ›
                    </span>
                  </button>
                </Dropdown>
              </div>
            </nav>
          </div>
          {draggedGroup && dragPoint ? (
            <div
              className="workspace-drag-ghost"
              style={{ left: dragPoint.x + 14, top: dragPoint.y }}
            >
              <span
                className="session-group-icon"
                style={
                  draggedGroup.workspace
                    ? {
                        color: resolveWorkspaceColor(
                          draggedGroup.workspace.color,
                        ),
                      }
                    : undefined
                }
              >
                {draggedGroup.workspace ? (
                  resolveWorkspaceIcon(draggedGroup.workspace.icon)
                ) : (
                  <FolderOpenOutlined />
                )}
              </span>
              <span className="workspace-drag-ghost-name">
                {draggedGroup.name}
              </span>
            </div>
          ) : null}
        </Sider>
  )
}