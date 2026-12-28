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
  ArrowLeftOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DeploymentUnitOutlined,
  DesktopOutlined,
  DownloadOutlined,
  EditOutlined,
  FilterOutlined,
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

import {
  NAV_GROUPS,
  NAV_ITEMS,
  type NavItem,
  type SectionKey,
} from './navItems'
import { errorText } from './errors'
import { AccessNodesSettings } from '../AccessNodesSettings'

export { errorText } from './errors'

export { NAV_GROUPS, NAV_ITEMS } from './navItems'
export type { SectionKey } from './navItems'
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
import type { PaletteId } from '../../app/palettes'
import type { ResolvedTheme, ThemeMode } from '../../app/useTheme'

const { Sider, Content } = Layout
const { Text, Title } = Typography

export const CONNECTION_TABS = ['servers', 'nodes', 'links', 'otp', 'interaction'] as const
export type ConnectionTab = (typeof CONNECTION_TABS)[number]

export function isConnectionTab(value: SectionKey): value is ConnectionTab {
  return (CONNECTION_TABS as readonly string[]).includes(value)
}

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
  runningCount?: number
  themeMode: ThemeMode
  onThemeModeChange: (mode: ThemeMode) => void
  themeResolved: ResolvedTheme
  colorPalette: PaletteId
  onColorPaletteChange: (palette: PaletteId) => void
  onClose: () => void
  onChanged: () => void
  onOpenKnowledge: () => void
}

export function contextSourceLabel(source: string): string {
  if (source === 'detected') return '自动识别'
  if (source === 'known') return '内置能力'
  if (source === 'fallback' || source === 'default') return '默认值'
  return '手动配置'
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
