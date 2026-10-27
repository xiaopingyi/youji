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
  Select,
  Spin,
  Tag,
  Tooltip,
  message,
  type MenuProps,
} from 'antd'
import {
  ApiOutlined,
  AppstoreOutlined,
  ArrowDownOutlined,
  ArrowUpOutlined,
  BarChartOutlined,
  BookOutlined,
  CheckOutlined,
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
  ReadOutlined,
  RightOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  ScheduleOutlined,
  SwapOutlined,
  SyncOutlined,
  TeamOutlined,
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
import { ContextMeter } from '../components/ContextMeter'
import { InlineRunProcess } from '../components/InlineRunProcess'
import { ModelPicker } from '../components/ModelPicker'
import { RunPlanPill } from '../components/RunPlanPill'
import {
  McpPresetModal,
  presetIcon,
} from '../components/settings/modals/McpPresetModal'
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
import { groupResourceOptions, resourcePicker } from '../extensions/registry'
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

export function ComposerArea({ c }: { c: AppController }) {
  const {
    compactCurrentContext,
    messages,
    streamText,
    thinkingText,
    question,
    setQuestion,
    busy,
    leases,
    setContextOpen,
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
    fileInputRef,
    openSettings,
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
    revokeLease,
    activeRunInSession,
    activeRunPlan,
    hasSessionActivity,
    showStopAction,
    queuedRuns,
  } = c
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
  const expert = agentId ? agents.find((item) => item.id === agentId) ?? null : null
  const publishedAgents = useMemo(
    () => agents.filter((item) => item.published_version_id),
    [agents],
  )
  const expertSkills = useMemo(() => {
    if (!expert) return []
    const config = expert.draft_config || {}
    const ids = Array.isArray(config.skill_item_ids)
      ? config.skill_item_ids.map(String)
      : []
    return ids
      .map((id) => librarySkills.find((item) => item.id === id))
      .filter((item): item is LibraryItemInfo => Boolean(item))
  }, [expert, librarySkills])

  useEffect(() => {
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

  const toggleMcp = async (server: McpServerInfo) => {
    setMcpBusy(server.id)
    try {
      const updated = await api.updateMcpServer(server.id, {
        enabled: !server.enabled,
      })
      setMcpServers((prev) =>
        prev
          .map((item) => (item.id === updated.id ? updated : item))
          .sort((left, right) => Number(right.enabled) - Number(left.enabled)),
      )
      message.success(
        updated.enabled ? `已启用 ${updated.name}` : `已停用 ${updated.name}`,
      )
    } catch (error) {
      message.error(apiErrorMessage(error))
    } finally {
      setMcpBusy(null)
    }
  }

  const expertMenuItems: MenuProps['items'] = [
    ...publishedAgents.map((item) => ({
      key: `expert:${item.id}`,
      icon: <TeamOutlined />,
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

  const skillMenuItems: MenuProps['items'] = !expert
    ? [
        {
          key: 'skill:empty',
          label: '选择专家后自动带出技能',
          disabled: true,
        },
      ]
    : expertSkills.length > 0
      ? expertSkills.map((skill) => ({
          key: `skill:${skill.id}`,
          icon: <ReadOutlined />,
          disabled: true,
          label: (
            <span>
              {skill.name}
              <CheckOutlined className="composer-plus-item-check" />
            </span>
          ),
        }))
      : [
          {
            key: 'skill:none',
            label: '该专家未配置技能',
            disabled: true,
          },
        ]

  const presetById = useMemo(
    () => new Map(mcpPresets.map((preset) => [preset.id, preset])),
    [mcpPresets],
  )
  const installedPresetIds = useMemo(
    () =>
      new Set(
        mcpServers
          .map((server) => server.preset_id)
          .filter((id): id is string => Boolean(id)),
      ),
    [mcpServers],
  )
  const availablePresets = mcpPresets.filter(
    (preset) =>
      !installedPresetIds.has(preset.id) &&
      preset.installed_server_ids.length === 0,
  )

  /* 连接器：已连接的排前面（显示实例名/账号 + 启用状态），未连接的显示「添加」，点进去填参数即可用 */
  const mcpMenuItems: MenuProps['items'] = [
    ...(mcpServers.length > 0
      ? [
          {
            key: 'mcp-group:installed',
            type: 'group' as const,
            label: '已连接',
            children: mcpServers.map((server) => {
              const preset = server.preset_id
                ? presetById.get(server.preset_id)
                : undefined
              const title = preset?.title ?? server.name
              /* 实例名与预设 id 相同时没有信息量，只在用户改过名（如邮箱账号）时作为副标题显示 */
              const account =
                server.name !== title && server.name !== server.preset_id
                  ? server.name
                  : null
              return {
                key: `mcp:${server.id}`,
                icon: presetIcon(server.preset_id),
                disabled: mcpBusy === server.id,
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
                        server.enabled ? ' is-on' : ''
                      }`}
                    >
                      {server.enabled ? '已启用' : '已停用'}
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
    ...(mcpServers.length === 0 && availablePresets.length === 0
      ? [{ key: 'mcp:empty', label: '暂无连接器', disabled: true }]
      : []),
  ]

  const plusItems: MenuProps['items'] = [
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
      const server = mcpServers.find((item) => item.id === serverId)
      if (server) void toggleMcp(server)
    }
  }

  return (
              <div className="composer-area">
                {showScrollToBottom &&
                  (messages.length > 0 || streamText || thinkingText) && (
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
                    {queuedRuns.map((run) => {
                      const editingQueued = queuedEditRunId === run.id
                      return (
                        <div className="queued-message" key={run.id}>
                          <EnterOutlined className="queued-message-icon" />
                          {editingQueued ? (
                            <>
                              <Input
                                size="small"
                                className="queued-message-input"
                                value={queuedEditDraft}
                                onChange={(event) =>
                                  setQueuedEditDraft(event.target.value)
                                }
                                onPressEnter={() => void saveQueuedEdit()}
                                disabled={queuedEditSaving}
                                autoFocus
                              />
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
                            </>
                          ) : (
                            <>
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
                    {expertSkills.length > 0 && (
                      <div className="composer-skill-chips" aria-label="专家技能">
                        {expertSkills.map((skill) => (
                          <span
                            className="composer-skill-chip"
                            key={skill.id}
                            title={`${skill.name} · 来自 ${expert?.name ?? '专家'}`}
                          >
                            <ReadOutlined />
                            <span>{skill.name}</span>
                          </span>
                        ))}
                      </div>
                    )}
                    <Input.TextArea
                      id="composer-input"
                      className="composer-input"
                      value={question}
                      onChange={(event) => setQuestion(event.target.value)}
                      placeholder={
                        busy
                          ? '当前任务执行中，发送的消息会排队'
                          : '描述你的运维问题，可拖入或上传日志、配置等附件'
                      }
                      autoSize={false}
                      style={{
                        height: 'var(--composer-input-height, 78px)',
                      }}
                      variant="borderless"
                      onPaste={handleComposerPaste}
                      onPressEnter={(event) => {
                        if (!event.shiftKey) {
                          event.preventDefault()
                          void send()
                        }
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
                        <div
                          className="composer-control composer-server"
                          title={serverPicker?.label}
                        >
                          {serverPicker ? (
                            <Select
                              variant="borderless"
                              size="small"
                              popupMatchSelectWidth={false}
                              popupClassName="composer-server-popup"
                              value={projectAlias}
                              onChange={(value) =>
                                void updateSessionSettings({
                                  project_alias: value === '' ? null : value,
                                })
                              }
                              disabled={busy}
                              options={groupResourceOptions(
                                serverPicker.options(projects, projectAlias),
                              )}
                            />
                          ) : (
                            <span className="composer-server-empty">
                              未选择环境
                            </span>
                          )}
                        </div>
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
                        <Button
                          type="primary"
                          shape="circle"
                          className={`send-button${showStopAction ? ' is-stop' : ''}`}
                          icon={
                            showStopAction ? (
                              <span className="send-stop-glyph" />
                            ) : (
                              <ArrowUpOutlined />
                            )
                          }
                          loading={showStopAction && stoppingSession}
                          disabled={
                            showStopAction
                              ? stoppingSession
                              : !question.trim() || uploadingFiles
                          }
                          title={
                            showStopAction
                              ? '停止当前会话'
                              : hasSessionActivity
                                ? '发送后会排队；清空输入可停止会话'
                                : 'Enter 发送，Shift + Enter 换行'
                          }
                          aria-label={showStopAction ? '停止当前会话' : '发送消息'}
                          onClick={() =>
                            void (showStopAction ? stopCurrentSession() : send())
                          }
                        />
                      </div>
                    </div>
                  </div>
                  {expert && (
                    <div className="composer-status-row">
                      <div className="composer-status-left">
                        <span
                          className="composer-expert-tag"
                          title={expert.description ?? expert.name}
                        >
                          <RobotOutlined />
                          <span>{expert.name}</span>
                          <button
                            type="button"
                            className="composer-expert-remove"
                            title="移除专家"
                            aria-label="移除专家"
                            onClick={() => setAgentId(undefined)}
                          >
                            <CloseOutlined />
                          </button>
                        </span>
                      </div>
                    </div>
                  )}
                  {leases.length > 0 && (
                    <div className="lease-strip">
                      <SafetyCertificateOutlined className="lease-strip-icon" />
                      <span className="lease-strip-title">有效授权</span>
                      <div className="lease-chips">
                        {leases.slice(0, 3).map((lease) => (
                          <span className="lease-chip" key={lease.id}>
                            <span
                              className="lease-chip-label"
                              title={
                                lease.digest
                                  ? `${lease.label}\n配置摘要：${lease.digest}`
                                  : lease.label
                              }
                            >
                              {lease.label}
                            </span>
                            {lease.expires_at ? (
                              <span className="lease-chip-time">
                                至 {formatTime(lease.expires_at)}
                              </span>
                            ) : null}
                            <button
                              type="button"
                              className="lease-chip-revoke"
                              onClick={() => void revokeLease(lease.id)}
                            >
                              撤销
                            </button>
                          </span>
                        ))}
                        {leases.length > 3 ? (
                          <Popover
                            trigger="click"
                            placement="top"
                            content={
                              <div className="lease-popover-list">
                                {leases.map((lease) => (
                                  <div
                                    className="lease-popover-row"
                                    key={lease.id}
                                  >
                                    <span className="lease-popover-label">
                                      {lease.label}
                                    </span>
                                    <span className="lease-popover-time">
                                      {lease.expires_at
                                        ? `至 ${formatTime(lease.expires_at)}`
                                        : ''}
                                    </span>
                                    <Button
                                      type="link"
                                      size="small"
                                      danger
                                      onClick={() => void revokeLease(lease.id)}
                                    >
                                      撤销
                                    </Button>
                                  </div>
                                ))}
                              </div>
                            }
                          >
                            <button
                              type="button"
                              className="lease-chip lease-chip-more"
                            >
                              +{leases.length - 3}
                            </button>
                          </Popover>
                        ) : null}
                      </div>
                    </div>
                  )}
                  {permissionMode === 'always_ask' && (
                    <div className="composer-footnote">
                      每次调用审批：每个工具调用都会先请求你的确认。
                    </div>
                  )}
                </div>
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
              </div>
  )
}
