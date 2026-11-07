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
import { useAppController, type AppController } from './useAppController'
import { WorkspaceModal } from '../components/WorkspaceModal'
import {
  KnowledgeDrawer,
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

export function AppDrawers({ c }: { c: AppController }) {
  const {
    activeSessionId,
    knowledgeOpen,
    setKnowledgeOpen,
    knowledgeTab,
    knowledgeQuery,
    workspaceOpen,
    setWorkspaceOpen,
    workspaceEditingId,
    contextOpen,
    setContextOpen,
    workspaces,
    projects,
    refreshSessionContext,
    refreshWorkspaces,
    selectWorkspace,
    updateSessionSettings,
    activeSession,
    contextWorkspaceId,
  } = c
  return (
        <Suspense fallback={null}>
          {knowledgeOpen && (
            <KnowledgeDrawer
              open
              onClose={() => setKnowledgeOpen(false)}
              workspaces={workspaces}
              defaultWorkspaceId={contextWorkspaceId}
              defaultTab={knowledgeTab}
              initialQuery={knowledgeQuery}
              activeSessionId={activeSessionId}
              activeSessionWorkspaceId={activeSession?.workspace_id ?? null}
              activeSessionShareMemory={activeSession?.share_memory}
              onToggleShareMemory={(value) =>
                void updateSessionSettings({ share_memory: value })
              }
            />
          )}
          {contextOpen && activeSessionId && (
            <ContextDrawer
              open
              sessionId={activeSessionId}
              sessionTitle={activeSession?.title || null}
              onClose={() => {
                setContextOpen(false)
                if (activeSessionId) void refreshSessionContext(activeSessionId)
              }}
            />
          )}
          {workspaceOpen && (
            <WorkspaceModal
              open
              workspace={
                workspaces.find((item) => item.id === workspaceEditingId) ??
                null
              }
              projects={projects}
              onClose={() => setWorkspaceOpen(false)}
              onSaved={(saved, created) => {
                void refreshWorkspaces()
                if (created) void selectWorkspace(saved.id)
              }}
            />
          )}
        </Suspense>
  )
}
