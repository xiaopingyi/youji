/* 应用共享常量、工具函数与消息组件 */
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
  CopyOutlined,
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
import { LazyMarkdown } from '../components/LazyMarkdown'
import { ModelPicker } from '../components/ModelPicker'
import { RunPlanPill } from '../components/RunPlanPill'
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

export const KnowledgeDrawer = lazy(() =>
  import('../components/KnowledgeDrawer').then((module) => ({
    default: module.KnowledgeDrawer,
  })),
)
export const WorkshopPage = lazy(() =>
  import('../components/WorkshopPage').then((module) => ({
    default: module.WorkshopPage,
  })),
)
const loadOpsPage = () => import('../components/OpsPage')
export const OpsPage = lazy(() =>
  loadOpsPage().then((module) => ({
    default: module.OpsPage,
  })),
)
export const preloadOpsPage = loadOpsPage
export const AutomationPage = lazy(() =>
  import('../components/AutomationPage').then((module) => ({
    default: module.AutomationPage,
  })),
)
export const ContextDrawer = lazy(() =>
  import('../components/ContextDrawer').then((module) => ({
    default: module.ContextDrawer,
  })),
)
export const SettingsPage = lazy(() =>
  import('../components/SettingsPage').then((module) => ({
    default: module.SettingsPage,
  })),
)

export const { Sider, Content } = Layout

export const EVENT_KINDS = [
  'status',
  'tool_call',
  'tool_result',
  'assistant_thinking',
  'assistant_delta',
  'tool_output_delta',
  'agent_step',
  'plan_updated',
  'answer',
  'answer_retry',
  'answer_incomplete',
  'error',
  'approval_required',
  'approval_decided',
  'client_tool_required',
  'client_tool_result',
  'subagent_started',
  'subagent_finished',
  'context_usage',
  'context_compacting',
  'context_compacted',
  'budget_exceeded',
  'user_injection',
]

export const CLIENT_TOOL_HANDLERS: Record<
  string,
  (arguments_: Record<string, unknown>) => Promise<string>
> = {
  client__echo: async (arguments_) => String(arguments_.text ?? ''),
  client__local_time: async () => new Date().toISOString(),
}

export const PERMISSION_OPTIONS = [
  { value: 'always_ask', label: '每次调用' },
  { value: 'auto', label: '自动审批' },
  { value: 'full', label: '完全访问' },
]

export function reportClientToolResult(
  runId: string,
  callId: string,
  content: string,
  isError: boolean,
) {
  void api
    .submitClientToolResult(runId, callId, { content, is_error: isError })
    .catch((error) => console.error(error))
}

export function formatFileSize(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k`
  return String(Math.round(value))
}

export function formatReadableTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1000) return String(Math.round(value))
  if (value < 10_000) {
    return `${(value / 1000).toFixed(1).replace(/\.0$/, '')} 千`
  }
  return `${(value / 10_000).toFixed(value >= 100_000 ? 0 : 1).replace(/\.0$/, '')} 万`
}

export const FEEDBACK_REASONS = ['不准确', '不完整', '没解决问题', '工具调用有问题']

export function plainPreview(value: string, maxLength = 220): string {
  const text = String(value || '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[#>*_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

export interface MessageHistoryTurn {
  userId: number
  user: MessageInfo
  assistant: MessageInfo | null
}

export interface ConversationRunGroup {
  run: RunInfo
  assistants: MessageInfo[]
}

export interface ConversationTurn {
  userId: number
  user: MessageInfo
  runs: ConversationRunGroup[]
  assistants: MessageInfo[]
  /** 并入本轮运行的插话消息，按时间排在本轮回答之前 */
  interjections: MessageInfo[]
}

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || '')
      resolve(result.split(',')[1] || '')
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

export interface MessageRowProps {
  item: MessageInfo
  editable?: boolean
  editing?: boolean
  editValue?: string
  editSaving?: boolean
  located?: boolean
  searchHit?: boolean
  onStartEdit?: () => void
  onEditChange?: (value: string) => void
  onCancelEdit?: () => void
  onSubmitEdit?: () => void
  onFeedback?: (messageId: number, payload: MessageFeedbackInput) => Promise<void>
  onClearFeedback?: (messageId: number) => Promise<void>
}

export const MessageRow = memo(function MessageRow({
  item,
  editable = false,
  editing = false,
  editValue = '',
  editSaving = false,
  located = false,
  searchHit = false,
  onStartEdit,
  onEditChange,
  onCancelEdit,
  onSubmitEdit,
  onFeedback,
  onClearFeedback,
}: MessageRowProps) {
  const isAssistant = item.role === 'assistant'
  const copyContent = async () => {
    const text = item.content
    try {
      await navigator.clipboard.writeText(text)
      message.success('已复制')
      return
    } catch {
      // 无剪贴板权限时退回到选区复制
    }
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    document.body.removeChild(area)
    if (ok) message.success('已复制')
    else message.error('复制失败，请手动选择文字')
  }
  const [feedbackBusy, setFeedbackBusy] = useState(false)
  const [negativeOpen, setNegativeOpen] = useState(false)
  const [negativeReasons, setNegativeReasons] = useState<string[]>([])
  const [negativeComment, setNegativeComment] = useState('')

  useEffect(() => {
    setNegativeReasons(item.feedback?.reasons ?? [])
    setNegativeComment(item.feedback?.comment ?? '')
  }, [item.feedback])

  const handlePositive = async () => {
    if (!onFeedback || feedbackBusy) return
    setFeedbackBusy(true)
    try {
      if (item.feedback?.rating === 'up') {
        await onClearFeedback?.(item.id)
      } else {
        await onFeedback(item.id, { rating: 'up', reasons: [], comment: null })
      }
    } catch {
      // 统一由上层提示错误
    } finally {
      setFeedbackBusy(false)
    }
  }

  const handleNegativeOpen = (open: boolean) => {
    if (open) {
      setNegativeReasons(item.feedback?.reasons ?? [])
      setNegativeComment(item.feedback?.comment ?? '')
    }
    setNegativeOpen(open)
  }

  const handleNegativeSubmit = async () => {
    if (!onFeedback || feedbackBusy) return
    setFeedbackBusy(true)
    try {
      await onFeedback(item.id, {
        rating: 'down',
        reasons: negativeReasons,
        comment: negativeComment.trim() || null,
      })
      setNegativeOpen(false)
    } catch {
      // 统一由上层提示错误
    } finally {
      setFeedbackBusy(false)
    }
  }

  const handleNegativeClear = async () => {
    if (!onClearFeedback || feedbackBusy) return
    setFeedbackBusy(true)
    try {
      await onClearFeedback(item.id)
      setNegativeOpen(false)
    } catch {
      // 统一由上层提示错误
    } finally {
      setFeedbackBusy(false)
    }
  }

  const negativePanel = (
    <div className="feedback-popover">
      <div className="feedback-popover-title">哪里需要改进？</div>
      <div className="feedback-reasons">
        {FEEDBACK_REASONS.map((reason) => (
          <button
            key={reason}
            type="button"
            className={`feedback-reason${
              negativeReasons.includes(reason) ? ' is-selected' : ''
            }`}
            onClick={() =>
              setNegativeReasons((prev) =>
                prev.includes(reason)
                  ? prev.filter((item) => item !== reason)
                  : [...prev, reason],
              )
            }
          >
            {reason}
          </button>
        ))}
      </div>
      <Input.TextArea
        className="feedback-comment"
        value={negativeComment}
        onChange={(event) => setNegativeComment(event.target.value)}
        placeholder="补充说明（可选）"
        autoSize={{ minRows: 2, maxRows: 4 }}
        maxLength={500}
      />
      <div className="feedback-popover-actions">
        {item.feedback ? (
          <Button
            size="small"
            type="text"
            disabled={feedbackBusy}
            onClick={() => void handleNegativeClear()}
          >
            取消评价
          </Button>
        ) : (
          <span />
        )}
        <Button
          size="small"
          type="primary"
          loading={feedbackBusy}
          onClick={() => void handleNegativeSubmit()}
        >
          提交反馈
        </Button>
      </div>
    </div>
  )

  return (
    <div
      className={`message-row ${item.role}${located ? ' is-located' : ''}${
        searchHit ? ' is-search-hit' : ''
      }`}
      data-message-id={item.id}
      data-message-role={item.role}
    >
      <div className="message-body">
        {editing ? (
          <div className="message-edit-box">
            <Input.TextArea
              autoSize={{ minRows: 3, maxRows: 10 }}
              value={editValue}
              onChange={(event) => onEditChange?.(event.target.value)}
              disabled={editSaving}
              placeholder="编辑这条消息"
            />
            <div className="message-edit-actions">
              <span className="message-edit-warning">
                保存并重新发送会替换该轮已停止的回答和工具记录
              </span>
              <div className="message-edit-buttons">
                <Button size="small" onClick={onCancelEdit} disabled={editSaving}>
                  取消
                </Button>
                <Button
                  size="small"
                  type="primary"
                  loading={editSaving}
                  disabled={!editValue.trim()}
                  onClick={onSubmitEdit}
                >
                  保存并重新发送
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div
            className={`message-content ${
              isAssistant ? 'markdown-body' : ''
            } ${editable ? 'is-editable' : ''}`}
            onClick={editable ? onStartEdit : undefined}
          >
            {isAssistant ? (
              <LazyMarkdown linkNewTab>{item.content}</LazyMarkdown>
            ) : (
              item.content
            )}
            {editable && (
              <span className="message-edit-hint">点击编辑并重发</span>
            )}
          </div>
        )}
        {item.attachments?.length ? (
          <div className="message-attachments">
            {item.attachments.map((attachment) => (
              <a
                key={attachment.id}
                className="attachment-chip"
                href={api.attachmentDownloadUrl(attachment.id)}
                download={attachment.filename}
              >
                <FileTextOutlined />
                <span>{attachment.filename}</span>
                <small>{formatFileSize(attachment.size)}</small>
              </a>
            ))}
          </div>
        ) : null}
        {!isAssistant && !editing ? (
          <div className="message-footer">
            <div className="message-actions message-actions-user">
              <span className="message-actions-time">
                {formatMessageTime(item.created_at)}
              </span>
              <button
                type="button"
                className="message-action"
                title="复制消息"
                aria-label="复制消息"
                onClick={() => void copyContent()}
              >
                <CopyOutlined />
              </button>
            </div>
          </div>
        ) : null}
        {isAssistant && !editing ? (
          <div className="message-footer">
            <div className="message-actions">
              <button
                type="button"
                className={`message-action${
                  item.feedback?.rating === 'up' ? ' is-selected' : ''
                }`}
                aria-label="回答有帮助"
                title={
                  item.feedback?.rating === 'up'
                    ? '取消“有帮助”反馈'
                    : '这个回答有帮助'
                }
                disabled={feedbackBusy}
                onClick={() => void handlePositive()}
              >
                {item.feedback?.rating === 'up' ? (
                  <LikeFilled />
                ) : (
                  <LikeOutlined />
                )}
              </button>
              {negativeOpen ? (
                <Popover
                  content={negativePanel}
                  trigger="click"
                  open
                  onOpenChange={handleNegativeOpen}
                  placement="topLeft"
                  overlayClassName="feedback-popover-overlay"
                >
                  <button
                    type="button"
                    className={`message-action message-action-negative${
                      item.feedback?.rating === 'down' ? ' is-selected' : ''
                    }`}
                    aria-label="回答需要改进"
                    disabled={feedbackBusy}
                  >
                    {item.feedback?.rating === 'down' ? (
                      <DislikeFilled />
                    ) : (
                      <DislikeOutlined />
                    )}
                  </button>
                </Popover>
              ) : (
                <button
                  type="button"
                  className={`message-action message-action-negative${
                    item.feedback?.rating === 'down' ? ' is-selected' : ''
                  }`}
                  aria-label="回答需要改进"
                  title="回答需要改进"
                  disabled={feedbackBusy}
                  onClick={() => setNegativeOpen(true)}
                >
                  {item.feedback?.rating === 'down' ? (
                    <DislikeFilled />
                  ) : (
                    <DislikeOutlined />
                  )}
                </button>
              )}
            </div>
            <div className="message-footer-meta">
              {item.usage && item.usage.total_tokens > 0 ? (
                <span
                  className="message-usage"
                  title={`输入 ${formatReadableTokens(
                    item.usage.prompt_tokens,
                  )} tokens · 输出 ${formatReadableTokens(
                    item.usage.completion_tokens,
                  )} tokens · ${item.usage.calls} 次模型调用`}
                >
                  本次回答 {formatReadableTokens(item.usage.total_tokens)} tokens
                </span>
              ) : null}
              <span
                className="message-time"
                title={formatTime(item.created_at)}
              >
                {formatMessageTime(item.created_at)}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
})

export const SUGGESTIONS = [
  {
    icon: <HddOutlined />,
    title: '检查磁盘空间',
    description: '读取真实使用率并判断是否需要清理',
    prompt: '检查 xinjiapo 的磁盘使用率，并告诉我是否需要清理',
  },
  {
    icon: <CloudServerOutlined />,
    title: '排查服务状态',
    description: '查看 systemd 服务是否正常运行',
    prompt: '查看 xinjiapo 上 nginx 的运行状态和最近日志',
  },
  {
    icon: <SafetyCertificateOutlined />,
    title: '审批后重启服务',
    description: '写操作会先挂起，等待你确认',
    prompt: '重启 ops-agent-demo.service，并在执行后验证状态',
  },
  {
    icon: <BookOutlined />,
    title: '检索运维手册',
    description: '从知识库中查找排障步骤',
    prompt: '根据知识库告诉我 nginx 启动失败应该怎么排查',
  },
]

export function sanitizeFilename(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim() || '运维会话'
}

export function apiErrorMessage(error: unknown): string {
  const text = String(error)
  const match = text.match(/"detail"\s*:\s*"([^"]+)"/)
  return match ? match[1] : text
}

export function sessionStatusTone(status: string | null): string {
  if (status === 'running') return 'running'
  if (status === 'waiting_approval' || status === 'waiting_client_tool') return 'waiting'
  if (status === 'queued') return 'queued'
  if (status === 'succeeded') return 'succeeded'
  if (status === 'failed') return 'failed'
  return 'muted'
}

export const MIN_COMPOSER_HEIGHT = 52
export const DEFAULT_COMPOSER_HEIGHT = 60
export const MAX_COMPOSER_HEIGHT = 300
export const SCROLL_BOTTOM_THRESHOLD = 48
export const MIN_SIDEBAR_WIDTH = 200
export const MAX_SIDEBAR_WIDTH = 360
export const MIN_PANEL_WIDTH = 280
export const MAX_PANEL_WIDTH = 520

export function storedNumber(key: string, fallback: number): number {
  const stored = window.localStorage.getItem(key)
  if (stored === null) return fallback
  const value = Number(stored)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

