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
import { resourcePicker } from '../extensions/registry'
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
  const { enabledIds } = useExtensionsController()
  const serverPicker = resourcePicker('server', enabledIds)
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
                    <div className="composer-project-row">
                      {serverPicker ? (
                        <>
                          <CloudServerOutlined />
                          <span className="composer-scope-label">
                            {serverPicker.label}
                          </span>
                          <Select
                            variant="borderless"
                            size="small"
                            popupMatchSelectWidth={false}
                            value={projectAlias}
                            onChange={(value) =>
                              void updateSessionSettings({
                                project_alias: value === '' ? null : value,
                              })
                            }
                            disabled={busy}
                            options={serverPicker.options(
                              projects,
                              projectAlias,
                            )}
                          />
                        </>
                      ) : null}
                      <RunPlanPill plan={activeRunPlan} />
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
                        <Button
                          type="text"
                          size="small"
                          className="composer-icon-button"
                          icon={<PaperClipOutlined />}
                          loading={uploadingFiles}
                          title="添加附件（最大 10MB）"
                          onClick={() => fileInputRef.current?.click()}
                        />
                        <div className="composer-control">
                          <RobotOutlined />
                          <Select
                            variant="borderless"
                            size="small"
                            popupMatchSelectWidth={false}
                            value={agentId ?? ''}
                            onChange={(value) =>
                              setAgentId(value === '' ? undefined : value)
                            }
                            disabled={busy}
                            options={[
                              { value: '', label: '默认' },
                              ...agents
                                .filter((agent) => agent.published_version_id)
                                .map((agent) => ({ value: agent.id, label: agent.name })),
                            ]}
                          />
                        </div>
                        <span className="composer-divider" />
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
                        <span className="composer-divider" />
                        <div
                          className={`composer-control ${
                            permissionMode === 'full' ? 'composer-control-danger' : ''
                          }`}
                        >
                          <SafetyCertificateOutlined />
                          <Select
                            variant="borderless"
                            size="small"
                            popupMatchSelectWidth={false}
                            value={permissionMode}
                            onChange={(value) => void applyPermissionMode(value)}
                            disabled={busy}
                            options={PERMISSION_OPTIONS}
                          />
                        </div>
                      </div>
                      <div className="composer-actions">
                        {sessionContext && (
                          <ContextMeter
                            info={sessionContext}
                            compacting={contextCompacting}
                            onCompact={compactCurrentContext}
                            onOpenDetails={() => setContextOpen(true)}
                          />
                        )}
                        <Button
                          type="primary"
                          shape="circle"
                          className={`send-button${showStopAction ? ' is-stop' : ''}`}
                          icon={
                            showStopAction ? (
                              <span className="send-stop-glyph" />
                            ) : (
                              <SendOutlined />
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
              </div>
  )
}
