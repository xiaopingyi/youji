/* 设置中心共享类型、常量与基础组件 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  Dropdown,
  Empty,
  Form,
  Input,
  InputNumber,
  Layout,
  Modal,
  Popconfirm,
  Select,
  Slider,
  Space,
  Spin,
  Steps,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  ApiOutlined,
  ArrowLeftOutlined,
  BarChartOutlined,
  BgColorsOutlined,
  BookOutlined,
  BugOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DeploymentUnitOutlined,
  DesktopOutlined,
  DownloadOutlined,
  EditOutlined,
  FileProtectOutlined,
  FilterOutlined,
  FolderOpenOutlined,
  GatewayOutlined,
  ImportOutlined,
  InfoCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SettingOutlined,
  StarFilled,
  SyncOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'

import { AccessNodesSettings } from '../AccessNodesSettings'
import { ConnectionsSettings } from '../ConnectionsSettings'
import { ExternalToolsSettings } from '../ExternalToolsSettings'
import { GroupSelect } from '../GroupSelect'
import { InteractionProfilesSettings } from '../InteractionProfilesSettings'
import { OtpSettings } from '../OtpSettings'
import { ProviderModelsModal } from '../ProviderModelsModal'
import {
  api,
  type AccessNodeInfo,
  type ConnectSessionSpec,
  type ConnectionGroupInfo,
  type ConnectionLinkInfo,
  type CustomToolInfo,
  type InteractionProfileInfo,
  type InteractionRecording,
  type CustomToolPayload,
  type CustomToolTestResult,
  type McpServerInfo,
  type McpServerPayload,
  type McpToolInfo,
  type ModelProviderInfo,
  type ModelProviderPayload,
  type OtpCredentialInfo,
  type ProviderTestResult,
  type ServerTargetInfo,
  type ServerTargetPayload,
  type ServerTestResult,
  type SshConfigHostCandidate,
  type SettingsDefaults,
  type SettingsStatus,
} from '../../api'
import type { ThemeMode } from '../../app/useTheme'

const { Sider, Content } = Layout
const { Text, Title } = Typography

export type SectionKey =
  | 'model'
  | 'connections'
  | 'servers'
  | 'nodes'
  | 'links'
  | 'otp'
  | 'interaction'
  | 'external'
  | 'mcp'
  | 'custom'
  | 'approval'
  | 'policy'
  | 'knowledge'
  | 'monitor'
  | 'appearance'
  | 'advanced'

export const CONNECTION_TABS = ['servers', 'nodes', 'links', 'otp', 'interaction'] as const
export type ConnectionTab = (typeof CONNECTION_TABS)[number]

export function isConnectionTab(value: SectionKey): value is ConnectionTab {
  return (CONNECTION_TABS as readonly string[]).includes(value)
}

export interface NavItem {
  key: SectionKey
  label: string
  hint: string
  description: string
  group: 'connection' | 'runtime' | 'system'
  icon: ReactNode
  future?: boolean
}

export const NAV_GROUPS: { key: NavItem['group']; label: string }[] = [
  { key: 'connection', label: '连接与工具' },
  { key: 'runtime', label: '运行策略' },
  { key: 'system', label: '系统' },
]

const SERVER_AUTH_LABELS: Record<string, string> = {
  key: 'SSH 密钥',
  password: '密码',
  agent: 'SSH Agent / SSH 配置',
}

export function serverCardDetail(target: ServerTargetInfo) {
  const resolved = target.resolved_ssh
  const hostname = target.address || resolved?.hostname || null
  const user = target.ssh_user || resolved?.user || null
  const port = target.ssh_port || resolved?.port || 22
  const address = hostname
    ? `${user ? `${user}@` : ''}${hostname}:${port}`
    : `SSH 配置别名 ${target.config_alias || target.alias}`
  const auth = SERVER_AUTH_LABELS[target.auth_method] || target.auth_method
  const authLine =
    target.auth_method === 'key'
      ? `${auth} · ${target.identity_file || '未配置私钥'}`
      : target.auth_method === 'password'
        ? `${auth} · ${target.has_password ? '密码已保存' : '未配置密码'}`
        : auth
  const connection = target.default_connection
    ? `链路 ${target.default_connection.summary}`
    : target.compat_mode === 'native_tssh'
      ? '本机 tssh 配置'
      : target.legacy_connection
        ? '旧版跳板/堡垒机配置'
        : '直连'
  const restart = target.restartable_services.length
    ? target.restartable_services.join('、')
    : '未授权'
  const configParts: string[] = []
  if (resolved?.identity_file) {
    configParts.push(`密钥 ${resolved.identity_file.split('/').pop()}`)
  }
  if (resolved?.proxy_jump) {
    configParts.push(`ProxyJump ${resolved.proxy_jump}`)
  }
  return {
    address,
    authLine,
    connection,
    restart,
    configLine: configParts.join(' · '),
  }
}

export function formatTestedAt(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export async function copyText(value: string, success: string) {
  try {
    await navigator.clipboard.writeText(value)
    message.success(success)
  } catch (error) {
    console.error(error)
    message.error('复制失败，请手动选择')
  }
}

export function formatInteractionVars(vars: Record<string, string> | undefined): string {
  return Object.entries(vars || {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
}

export function parseInteractionVars(text: string | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf('=')
    if (index <= 0) {
      throw new Error(`流程变量格式错误：${trimmed}`)
    }
    result[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
  }
  return result
}

export function downloadText(value: string, filename: string) {
  const url = URL.createObjectURL(
    new Blob([value], { type: 'text/x-shellscript;charset=utf-8' }),
  )
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

export const SERVER_TEST_STAGE_LABELS: Record<string, string> = {
  resolve: '链路解析',
  tcp: 'TCP 连接',
  direct: 'SSH 直连',
  tunnel: '跳板隧道',
  ssh: 'SSH 协议',
  hostkey: '主机指纹',
  auth: '身份认证',
  exec: '执行命令',
  compat: '兼容通道',
  tssh: '启动 tssh',
  login: '登录交互',
}

export const NAV_ITEMS: NavItem[] = [
  {
    key: 'model',
    label: '模型服务',
    hint: '对话模型连接',
    description:
      '连接 OpenAI 兼容的对话服务，自动识别模型能力并管理计费单价。',
    group: 'connection',
    icon: <ApiOutlined />,
  },
  {
    key: 'connections',
    label: '连接管理',
    hint: '服务器、节点、链路与口令',
    description:
      '统一管理目标服务器、跳板机/堡垒机节点、连接链路和动态口令；四类配置在同一页面完成。',
    group: 'connection',
    icon: <GatewayOutlined />,
  },
  {
    key: 'external',
    label: '外部应用',
    hint: '终端、SFTP 与目录打开方式',
    description: '配置从当前会话一键打开 SSH、SFTP 和本地工作区目录时使用的桌面应用。',
    group: 'connection',
    icon: <FolderOpenOutlined />,
  },
  {
    key: 'mcp',
    label: 'MCP 工具',
    hint: 'MCP 市场与已安装',
    description: '从市场一键安装常用 MCP，或自定义接入任意 stdio MCP Server，并控制工具与审批策略。',
    group: 'connection',
    icon: <ToolOutlined />,
  },
  {
    key: 'custom',
    label: '自定义工具',
    hint: 'HTTP API 工具与权限',
    description: '把内部 HTTP API 注册成工具，配置请求参数、鉴权、主机白名单与审批。',
    group: 'connection',
    icon: <ThunderboltOutlined />,
  },
  {
    key: 'approval',
    label: '运行与审批',
    hint: '迭代预算与审批有效期',
    description: '控制审批有效期、上下文预算，以及单次运行可消耗的 Token、时长与费用。',
    group: 'runtime',
    icon: <SafetyCertificateOutlined />,
  },
  {
    key: 'policy',
    label: '命令执行策略',
    hint: '规则、观察与测试',
    description:
      '用结构化规则限制危险命令与敏感读取；先在观察模式统计命中率，再切换为强制拦截。',
    group: 'runtime',
    icon: <FileProtectOutlined />,
  },
  {
    key: 'knowledge',
    label: '知识库',
    hint: '语义检索与检索范围',
    description: '管理可选的语义检索服务与默认检索范围，并进入知识库管理工作区文档。',
    group: 'runtime',
    icon: <BookOutlined />,
  },
  {
    key: 'monitor',
    label: '监控与计费',
    hint: '用量、预算与告警',
    description: '查看 Token 用量、费用、失败运行和审批积压，定位运行异常。',
    group: 'system',
    icon: <BarChartOutlined />,
  },
  {
    key: 'appearance',
    label: '外观',
    hint: '主题与语言',
    description: '切换浅色、深色或跟随系统主题，并查看当前界面语言与密度。',
    group: 'system',
    icon: <BgColorsOutlined />,
  },
  {
    key: 'advanced',
    label: '高级诊断',
    hint: '配置来源与连接状态',
    description: '查看数据库、配置来源、默认模型与密钥存储方式。',
    group: 'system',
    icon: <BugOutlined />,
  },
]

export function SettingsPanel({
  icon,
  title,
  description,
  extra,
  children,
  className = '',
}: {
  icon?: ReactNode
  title: string
  description?: string
  extra?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={`settings-panel ${className}`.trim()}>
      <div className="settings-panel-head">
        {icon && <span className="settings-panel-icon">{icon}</span>}
        <div className="settings-panel-heading">
          <div className="settings-panel-title">{title}</div>
          {description && <div className="settings-panel-desc">{description}</div>}
        </div>
        {extra && <div className="settings-panel-extra">{extra}</div>}
      </div>
      <div className="settings-panel-body">{children}</div>
    </section>
  )
}

export function SettingsMeta({
  label,
  value,
  mono = false,
  span = false,
}: {
  label: string
  value: ReactNode
  mono?: boolean
  span?: boolean
}) {
  return (
    <div className={`settings-meta ${span ? 'settings-meta-span2' : ''}`.trim()}>
      <span className="settings-meta-label">{label}</span>
      <div className={`settings-meta-value ${mono ? 'settings-mono' : ''}`.trim()}>
        {value}
      </div>
    </div>
  )
}

export function SettingsStatusBadge({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`settings-status ${ok ? 'is-ok' : 'is-muted'}`}>
      <span className={`status-dot ${ok ? 'ok' : ''}`.trim()} />
      {label}
    </span>
  )
}

export function SettingsEmpty({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode
  title: string
  description: string
  action?: ReactNode
}) {
  return (
    <div className="settings-empty">
      <span className="settings-empty-icon">{icon}</span>
      <div className="settings-empty-title">{title}</div>
      <div className="settings-empty-desc">{description}</div>
      {action && <div className="settings-empty-action">{action}</div>}
    </div>
  )
}

export function formatContextSize(value: number): string {
  if (value >= 1_000_000) {
    const millions = Math.round((value / 1_000_000) * 10) / 10
    return `${millions}M`
  }
  if (value >= 1000) {
    const thousands = value / 1000
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}k`
  }
  return String(value)
}

export function SettingsList({ children }: { children: ReactNode }) {
  return <div className="settings-list">{children}</div>
}

export function SettingsRow({
  icon,
  title,
  description,
  control,
}: {
  icon: ReactNode
  title: ReactNode
  description?: ReactNode
  control: ReactNode
}) {
  return (
    <div className="settings-row">
      <span className="settings-row-icon">{icon}</span>
      <div className="settings-row-text">
        <div className="settings-row-title">{title}</div>
        {description && <div className="settings-row-desc">{description}</div>}
      </div>
      <div className="settings-row-control">{control}</div>
    </div>
  )
}

export function ContextBudgetSlider({
  value,
  onChange,
}: {
  value?: number
  onChange?: (value: number) => void
}) {
  const current = value ? Math.round(value / 1000) : 200
  return (
    <div className="settings-slider-control">
      <Slider
        min={8}
        max={2000}
        step={4}
        value={Math.min(2000, Math.max(8, current))}
        tooltip={{
          formatter: (next) => formatContextSize(Number(next) * 1000),
        }}
        onChange={(next) => onChange?.(Number(next) * 1000)}
      />
      <span className="settings-slider-value">
        {formatContextSize(current * 1000)}
      </span>
    </div>
  )
}

export function ContextBudgetKInput({
  value,
  onChange,
}: {
  value?: number
  onChange?: (value: number) => void
}) {
  const current = value ? Math.round((value / 1000) * 10) / 10 : 0
  return (
    <InputNumber
      min={1}
      max={2000}
      step={1}
      value={current}
      addonAfter="k"
      style={{ width: '100%' }}
      onChange={(next) => onChange?.(Math.round(Number(next || 0) * 1000))}
    />
  )
}

export function FormSection({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <div className="settings-form-section">
      <div className="settings-form-section-head">
        <span>{title}</span>
        {description && <small>{description}</small>}
      </div>
      {children}
    </div>
  )
}

export type TestModalState =
  | { kind: 'provider'; title: string; result: ProviderTestResult }
  | { kind: 'server'; title: string; result: ServerTestResult }

export interface SettingsPageProps {
  firstRun: boolean
  initialSection?: SectionKey
  themeMode: ThemeMode
  onThemeModeChange: (mode: ThemeMode) => void
  onClose: () => void
  onChanged: () => void
  onOpenMonitoring: () => void
  onOpenKnowledge: () => void
}

export function contextSourceLabel(source: string): string {
  if (source === 'detected') return '自动识别'
  if (source === 'known') return '内置能力'
  if (source === 'fallback' || source === 'default') return '默认值'
  return '手动配置'
}

export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

export function matchesGroup(value: string | null | undefined, filter: string | null) {
  if (filter === null) return true
  return (value || '').trim() === filter
}

export function parseEnvText(text: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf('=')
    if (index <= 0) {
      throw new Error(`环境变量格式错误：${trimmed}`)
    }
    env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
  }
  return env
}

export function parseHeaderText(text: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf(':')
    if (index <= 0) {
      throw new Error(`Header 格式错误：${trimmed}`)
    }
    headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
  }
  return headers
}
