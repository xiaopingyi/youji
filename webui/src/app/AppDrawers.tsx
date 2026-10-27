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
import { useAppController, type AppController } from './useAppController'
import {
  KnowledgeDrawer,
  WorkshopDrawer,
  OpsDrawer,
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

export function AppDrawers({ c }: { c: AppController }) {
  const {
    handleUseExpert,
    activeSessionId,
    knowledgeOpen,
    setKnowledgeOpen,
    knowledgeTab,
    workshopOpen,
    setWorkshopOpen,
    automationOpen,
    setAutomationOpen,
    workspaceOpen,
    setWorkspaceOpen,
    contextOpen,
    setContextOpen,
    dashboardOpen,
    setDashboardOpen,
    opsOpen,
    setOpsOpen,
    workspaces,
    agents,
    projects,
    projectAlias,
    refreshSessions,
    refreshSessionContext,
    refreshAgents,
    refreshWorkspaces,
    openSession,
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
              activeSessionId={activeSessionId}
              activeSessionWorkspaceId={activeSession?.workspace_id ?? null}
              activeSessionShareMemory={activeSession?.share_memory}
              onToggleShareMemory={(value) =>
                void updateSessionSettings({ share_memory: value })
              }
            />
          )}
          {workshopOpen && (
            <WorkshopDrawer
              open
              onClose={() => setWorkshopOpen(false)}
              onChanged={() => void refreshAgents()}
              onUseAgent={handleUseExpert}
            />
          )}
          {dashboardOpen && (
            <DashboardDrawer open onClose={() => setDashboardOpen(false)} />
          )}
          {opsOpen && (
            <OpsDrawer
              open
              onClose={() => setOpsOpen(false)}
              workspaces={workspaces}
              defaultWorkspaceId={contextWorkspaceId}
              projects={projects}
              onOpenSession={openSession}
            />
          )}
          {automationOpen && (
            <AutomationDrawer
              open
              onClose={() => setAutomationOpen(false)}
              agents={agents}
              workspaces={workspaces}
              projects={projects}
              defaultWorkspaceId={contextWorkspaceId}
              defaultProjectAlias={projectAlias || null}
              onOpenSession={(sessionId) => {
                setAutomationOpen(false)
                void refreshSessions().then((list) => {
                  const target = list.find((item) => item.id === sessionId)
                  void openSession(sessionId, target?.workspace_id)
                })
              }}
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
            <WorkspaceDrawer
              open
              onClose={() => setWorkspaceOpen(false)}
              activeWorkspaceId={contextWorkspaceId}
              projects={projects}
              onChanged={() => void refreshWorkspaces()}
              onSelectWorkspace={(nextWorkspaceId) => {
                setWorkspaceOpen(false)
                void selectWorkspace(nextWorkspaceId)
              }}
            />
          )}
        </Suspense>
  )
}
