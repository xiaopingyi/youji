import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button,
  Checkbox,
  Divider,
  Empty,
  Input,
  InputNumber,
  List,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  ClockCircleOutlined,
  HistoryOutlined,
  MenuFoldOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SendOutlined,
} from '@ant-design/icons'

import {
  api,
  type AgentInfo,
  type NotificationChannelInfo,
  type NotificationDeliveryInfo,
  type NotificationRouteInfo,
  type ScheduledRunInfo,
  type ScheduledTaskInfo,
  type ServerTargetInfo,
  type WorkspaceInfo,
} from '../api'
import { STATUS_COLOR, STATUS_TEXT, formatTime } from '../status'

const { Text, Title } = Typography

const EVENT_OPTIONS = [
  { value: 'schedule', label: '定时任务报告' },
  { value: 'run_failed', label: '运行失败告警' },
  { value: 'alert', label: '监控告警' },
]

const CRON_PRESETS = [
  { value: '*/10 * * * *', label: '每 10 分钟' },
  { value: '0 * * * *', label: '每小时整点' },
  { value: '0 9 * * *', label: '每天 09:00' },
  { value: '0 18 * * *', label: '每天 18:00' },
  { value: '0 9 * * 1', label: '每周一 09:00' },
]
const CRON_LABELS: Record<string, string> = Object.fromEntries(
  CRON_PRESETS.map((item) => [item.value, item.label]),
)

const KIND_LABELS: Record<string, { text: string; color: string }> = {
  dingtalk: { text: '钉钉', color: 'blue' },
  wecom: { text: '企业微信', color: 'green' },
  feishu: { text: '飞书', color: 'cyan' },
  slack: { text: 'Slack', color: 'gold' },
  email: { text: '邮件', color: 'purple' },
  webhook: { text: 'Webhook', color: 'geekblue' },
}

// 钉钉/企业微信/飞书共用「机器人 Webhook + 可选密钥」两个字段
const BOT_KINDS = ['dingtalk', 'wecom', 'feishu', 'slack'] as const

const DELIVERY_STATUS: Record<string, { text: string; color: string }> = {
  sent: { text: '已送达', color: 'green' },
  failed: { text: '失败待重试', color: 'orange' },
  dropped: { text: '已放弃', color: 'default' },
  pending: { text: '排队中', color: 'blue' },
}

function errorDetail(error: unknown) {
  const text = error instanceof Error ? error.message : String(error)
  const start = text.indexOf('{')
  if (start >= 0) {
    try {
      const body = JSON.parse(text.slice(start))
      if (typeof body.detail === 'string') return body.detail
    } catch {
      // 保留原始错误
    }
  }
  return text
}

interface Props {
  onClose: () => void
  sidebarCollapsed?: boolean
  onExpandSidebar?: () => void
  agents: AgentInfo[]
  workspaces: WorkspaceInfo[]
  projects: ServerTargetInfo[]
  defaultWorkspaceId?: string | null
  defaultProjectAlias?: string | null
  onOpenSession: (sessionId: string) => void
}

export function AutomationPage({
  onClose,
  sidebarCollapsed,
  onExpandSidebar,
  agents,
  workspaces,
  projects,
  defaultWorkspaceId,
  defaultProjectAlias,
  onOpenSession,
}: Props) {
  const [tab, setTab] = useState<'tasks' | 'channels'>('tasks')
  const [tasks, setTasks] = useState<ScheduledTaskInfo[]>([])
  const [channels, setChannels] = useState<NotificationChannelInfo[]>([])

  const [taskName, setTaskName] = useState('')
  const [taskPrompt, setTaskPrompt] = useState('')
  const [cron, setCron] = useState('0 9 * * *')
  const [taskAgentId, setTaskAgentId] = useState('')
  const [taskWorkspaceId, setTaskWorkspaceId] = useState(defaultWorkspaceId ?? '')
  const [taskProject, setTaskProject] = useState(defaultProjectAlias ?? '')
  const [taskChannelIds, setTaskChannelIds] = useState<string[]>([])
  const [taskEnabled, setTaskEnabled] = useState(true)
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null)
  const [taskModalOpen, setTaskModalOpen] = useState(false)
  const [savingTask, setSavingTask] = useState(false)
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null)
  const [historyTask, setHistoryTask] = useState<ScheduledTaskInfo | null>(null)
  const [historyRuns, setHistoryRuns] = useState<ScheduledRunInfo[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)

  const [channelName, setChannelName] = useState('')
  const [channelKind, setChannelKind] = useState<
    'dingtalk' | 'wecom' | 'feishu' | 'slack' | 'email' | 'webhook'
  >('dingtalk')
  const [channelEvents, setChannelEvents] = useState<string[]>([
    'schedule',
    'run_failed',
  ])
  const [channelEnabled, setChannelEnabled] = useState(true)
  const [editingChannelId, setEditingChannelId] = useState<string | null>(null)
  const [channelModalOpen, setChannelModalOpen] = useState(false)
  const [savingChannel, setSavingChannel] = useState(false)
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null)

  const [botWebhook, setBotWebhook] = useState('')
  const [botSecret, setBotSecret] = useState('')
  const [smtpHost, setSmtpHost] = useState('')
  const [smtpPort, setSmtpPort] = useState(465)
  const [smtpUser, setSmtpUser] = useState('')
  const [smtpPassword, setSmtpPassword] = useState('')
  const [mailFrom, setMailFrom] = useState('')
  const [mailTo, setMailTo] = useState('')
  const [smtpSecurity, setSmtpSecurity] = useState<'ssl' | 'starttls' | 'none'>('ssl')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [webhookSecret, setWebhookSecret] = useState('')
  const [webhookFormat, setWebhookFormat] = useState<'json' | 'text'>('json')
  const [webhookHeaders, setWebhookHeaders] = useState('')
  const [deliveries, setDeliveries] = useState<NotificationDeliveryInfo[]>([])
  const [deliveriesLoading, setDeliveriesLoading] = useState(false)
  const [retryingDeliveryId, setRetryingDeliveryId] = useState<string | null>(null)
  const [routes, setRoutes] = useState<NotificationRouteInfo[]>([])
  const [routeOpen, setRouteOpen] = useState(false)
  const [editingRouteId, setEditingRouteId] = useState<string | null>(null)
  const [routeName, setRouteName] = useState('')
  const [routeScope, setRouteScope] = useState<'global' | 'project' | 'server'>('global')
  const [routeWorkspaceId, setRouteWorkspaceId] = useState('')
  const [routeServerId, setRouteServerId] = useState('')
  const [routeEvents, setRouteEvents] = useState<string[]>(['alert'])
  const [routeSeverity, setRouteSeverity] = useState<'info' | 'warning' | 'critical'>('info')
  const [routeChannelIds, setRouteChannelIds] = useState<string[]>([])
  const [routeMetricGlob, setRouteMetricGlob] = useState('')
  const [savingRoute, setSavingRoute] = useState(false)

  const loadDeliveries = useCallback(async () => {
    setDeliveriesLoading(true)
    try {
      setDeliveries(await api.listNotificationDeliveries({ limit: 30 }))
    } catch (error) {
      console.error(error)
      setDeliveries([])
    } finally {
      setDeliveriesLoading(false)
    }
  }, [])

  const refresh = useCallback(async () => {
    const [taskList, channelList, routeList] = await Promise.all([
      api.listScheduledTasks(),
      api.listNotificationChannels(),
      api.listNotificationRoutes(),
    ])
    setTasks(taskList)
    setChannels(channelList)
    setRoutes(routeList)
    await loadDeliveries()
  }, [loadDeliveries])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), 10000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const publishedAgents = useMemo(
    () => agents.filter((agent) => agent.published_version_id),
    [agents],
  )

  const projectLabel = (alias: string) => {
    const project = projects.find((item) => item.alias === alias)
    if (!project) return alias
    return project.name && project.name !== alias
      ? `${project.name} · ${alias}`
      : alias
  }

  const workspaceLabel = (workspaceId: string) =>
    workspaces.find((item) => item.id === workspaceId)?.name || workspaceId

  const resetTaskForm = () => {
    setEditingTaskId(null)
    setTaskName('')
    setTaskPrompt('')
    setCron('0 9 * * *')
    setTaskAgentId('')
    setTaskWorkspaceId(defaultWorkspaceId ?? '')
    setTaskProject(defaultProjectAlias ?? '')
    setTaskChannelIds([])
    setTaskEnabled(true)
  }

  const openTaskModal = () => {
    resetTaskForm()
    setTaskModalOpen(true)
  }

  const closeTaskModal = () => {
    setTaskModalOpen(false)
    resetTaskForm()
  }

  const editTask = (task: ScheduledTaskInfo) => {
    setEditingTaskId(task.id)
    setTaskName(task.name)
    setTaskPrompt(task.prompt)
    setCron(task.cron_expression)
    setTaskAgentId(task.agent_id ?? '')
    setTaskWorkspaceId(task.workspace_id ?? '')
    setTaskProject(task.project_alias ?? '')
    setTaskChannelIds(task.notification_channel_ids)
    setTaskEnabled(task.enabled)
    setTaskModalOpen(true)
  }

  const submitTask = useCallback(async () => {
    if (!taskName.trim() || !taskPrompt.trim() || !cron.trim()) {
      message.warning('请填写任务名称、巡检指令和 Cron 表达式')
      return
    }
    setSavingTask(true)
    const payload = {
      name: taskName.trim(),
      prompt: taskPrompt.trim(),
      cron_expression: cron.trim(),
      agent_id: taskAgentId || null,
      workspace_id: taskWorkspaceId || null,
      project_alias: taskProject || null,
      notification_channel_ids: taskChannelIds,
      enabled: taskEnabled,
    }
    try {
      if (editingTaskId) {
        await api.updateScheduledTask(editingTaskId, payload)
        message.success('定时任务已保存')
      } else {
        await api.createScheduledTask(payload)
        message.success('定时任务已创建')
      }
      setTaskModalOpen(false)
      resetTaskForm()
      await refresh()
    } catch (error) {
      console.error(error)
      message.error(`保存失败：${errorDetail(error)}`)
    } finally {
      setSavingTask(false)
    }
  }, [
    taskName,
    taskPrompt,
    cron,
    taskAgentId,
    taskWorkspaceId,
    taskProject,
    taskChannelIds,
    taskEnabled,
    editingTaskId,
    refresh,
  ])

  const runTask = useCallback(
    async (task: ScheduledTaskInfo) => {
      setRunningTaskId(task.id)
      try {
        const result = await api.runScheduledTask(task.id)
        message.success('已开始执行，可在运行历史中查看结果')
        await refresh()
        if (task.notification_channel_ids.length === 0) {
          message.info('该任务未配置通知渠道，结果只会保存在运行历史中')
        }
        console.info('scheduled run', result.run_id)
      } catch (error) {
        console.error(error)
        message.error(`执行失败：${errorDetail(error)}`)
      } finally {
        setRunningTaskId(null)
      }
    },
    [refresh],
  )

  const toggleTask = useCallback(
    async (task: ScheduledTaskInfo, enabled: boolean) => {
      try {
        await api.updateScheduledTask(task.id, { enabled })
        await refresh()
        message.success(enabled ? '任务已启用' : '任务已暂停')
      } catch (error) {
        console.error(error)
        message.error(`更新失败：${errorDetail(error)}`)
      }
    },
    [refresh],
  )

  const removeTask = useCallback(
    async (taskId: string) => {
      try {
        await api.deleteScheduledTask(taskId)
        if (editingTaskId === taskId) resetTaskForm()
        await refresh()
        message.success('定时任务已删除')
      } catch (error) {
        console.error(error)
        message.error('删除失败')
      }
    },
    [editingTaskId, refresh],
  )

  const openHistory = useCallback(async (task: ScheduledTaskInfo) => {
    setHistoryTask(task)
    setHistoryLoading(true)
    try {
      setHistoryRuns(await api.listScheduledTaskRuns(task.id))
    } catch (error) {
      console.error(error)
      message.error('运行历史加载失败')
      setHistoryRuns([])
    } finally {
      setHistoryLoading(false)
    }
  }, [])

  const resetChannelForm = () => {
    setEditingChannelId(null)
    setChannelName('')
    setChannelKind('dingtalk')
    setChannelEvents(['schedule', 'run_failed'])
    setChannelEnabled(true)
    setBotWebhook('')
    setBotSecret('')
    setSmtpHost('')
    setSmtpPort(465)
    setSmtpUser('')
    setSmtpPassword('')
    setMailFrom('')
    setMailTo('')
    setSmtpSecurity('ssl')
    setWebhookUrl('')
    setWebhookSecret('')
    setWebhookFormat('json')
    setWebhookHeaders('')
  }

  const openChannelModal = () => {
    resetChannelForm()
    setChannelModalOpen(true)
  }

  const closeChannelModal = () => {
    setChannelModalOpen(false)
    resetChannelForm()
  }

  const editChannel = (channel: NotificationChannelInfo) => {
    setEditingChannelId(channel.id)
    setChannelName(channel.name)
    setChannelKind(channel.kind)
    setChannelEvents(channel.events)
    setChannelEnabled(channel.enabled)
    const config = channel.config || {}
    setBotWebhook(String(config.webhook ?? ''))
    setBotSecret(String(config.secret ?? ''))
    setSmtpHost(String(config.smtp_host ?? ''))
    setSmtpPort(Number(config.smtp_port ?? 465))
    setSmtpUser(String(config.smtp_user ?? ''))
    setSmtpPassword(String(config.smtp_password ?? ''))
    setMailFrom(String(config.mail_from ?? ''))
    setMailTo(
      Array.isArray(config.mail_to)
        ? config.mail_to.map(String).join(', ')
        : String(config.mail_to ?? ''),
    )
    const security = String(config.security ?? 'ssl')
    setSmtpSecurity(
      security === 'starttls' ? 'starttls' : security === 'none' ? 'none' : 'ssl',
    )
    setWebhookUrl(String(config.url ?? ''))
    setWebhookSecret(String(config.secret ?? ''))
    setWebhookFormat(config.format === 'text' ? 'text' : 'json')
    const headers = (config.headers ?? {}) as Record<string, unknown>
    setWebhookHeaders(
      Object.entries(headers)
        .map(([key, value]) => `${key}: ${String(value)}`)
        .join('\n'),
    )
    setChannelModalOpen(true)
  }

  const submitChannel = useCallback(async () => {
    if (!channelName.trim()) return
    if (channelEvents.length === 0) {
      message.warning('至少选择一个通知事件')
      return
    }
    setSavingChannel(true)
    const config =
      (BOT_KINDS as readonly string[]).includes(channelKind)
        ? { webhook: botWebhook, secret: botSecret }
        : channelKind === 'webhook'
          ? {
              url: webhookUrl,
              secret: webhookSecret,
              format: webhookFormat,
              headers: webhookHeaders,
            }
          : {
              smtp_host: smtpHost,
              smtp_port: smtpPort,
              smtp_user: smtpUser,
              smtp_password: smtpPassword,
              mail_from: mailFrom,
              mail_to: mailTo,
              security: smtpSecurity,
            }
    try {
      if (editingChannelId) {
        await api.updateNotificationChannel(editingChannelId, {
          name: channelName.trim(),
          kind: channelKind,
          config,
          events: channelEvents,
          enabled: channelEnabled,
        })
        message.success('通知渠道已保存')
      } else {
        await api.createNotificationChannel({
          name: channelName.trim(),
          kind: channelKind,
          config,
          events: channelEvents,
          enabled: channelEnabled,
        })
        message.success('通知渠道已创建')
      }
      setChannelModalOpen(false)
      resetChannelForm()
      await refresh()
    } catch (error) {
      console.error(error)
      message.error(`保存失败：${errorDetail(error)}`)
    } finally {
      setSavingChannel(false)
    }
  }, [
    channelName,
    channelKind,
    channelEvents,
    channelEnabled,
    botWebhook,
    botSecret,
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPassword,
    mailFrom,
    mailTo,
    smtpSecurity,
    webhookUrl,
    webhookSecret,
    webhookFormat,
    webhookHeaders,
    editingChannelId,
    refresh,
  ])

  const testChannel = useCallback(async (channelId: string) => {
    setTestingChannelId(channelId)
    try {
      await api.testNotificationChannel(channelId)
      message.success('测试消息已发送，请到对应渠道查收')
    } catch (error) {
      console.error(error)
      message.error(`发送失败：${errorDetail(error)}`)
    } finally {
      setTestingChannelId(null)
    }
  }, [])

  const removeChannel = useCallback(
    async (channelId: string) => {
      try {
        await api.deleteNotificationChannel(channelId)
        if (editingChannelId === channelId) resetChannelForm()
        await refresh()
        message.success('通知渠道已删除')
      } catch (error) {
        console.error(error)
        message.error('删除失败')
      }
    },
    [editingChannelId, refresh],
  )

  const retryDelivery = useCallback(
    async (deliveryId: string) => {
      setRetryingDeliveryId(deliveryId)
      try {
        await api.retryNotificationDelivery(deliveryId)
        message.success('已重发')
        await loadDeliveries()
      } catch (error) {
        console.error(error)
        message.error(`重发失败：${errorDetail(error)}`)
        await loadDeliveries()
      } finally {
        setRetryingDeliveryId(null)
      }
    },
    [loadDeliveries],
  )

  const resetRouteForm = () => {
    setEditingRouteId(null)
    setRouteName('')
    setRouteScope('global')
    setRouteWorkspaceId('')
    setRouteServerId('')
    setRouteEvents(['alert'])
    setRouteSeverity('info')
    setRouteChannelIds([])
    setRouteMetricGlob('')
  }

  const openRouteModal = (route?: NotificationRouteInfo) => {
    if (route) {
      setEditingRouteId(route.id)
      setRouteName(route.name)
      setRouteScope(route.scope)
      setRouteWorkspaceId(route.workspace_id ?? '')
      setRouteServerId(route.server_id ?? '')
      setRouteEvents(route.events)
      setRouteSeverity(route.min_severity)
      setRouteChannelIds(route.channel_ids)
      setRouteMetricGlob(route.metric_glob ?? '')
    } else {
      resetRouteForm()
    }
    setRouteOpen(true)
  }

  const submitRoute = useCallback(async () => {
    if (!routeName.trim()) {
      message.warning('请填写规则名称')
      return
    }
    if (routeEvents.length === 0) {
      message.warning('至少选择一个通知事件')
      return
    }
    if (routeChannelIds.length === 0) {
      message.warning('至少选择一个通知渠道')
      return
    }
    if (routeScope !== 'global' && !routeWorkspaceId) {
      message.warning('请选择项目')
      return
    }
    if (routeScope === 'server' && !routeServerId) {
      message.warning('请选择服务器')
      return
    }
    setSavingRoute(true)
    const payload = {
      name: routeName.trim(),
      workspace_id: routeScope === 'global' ? null : routeWorkspaceId,
      server_id: routeScope === 'server' ? routeServerId : null,
      events: routeEvents,
      min_severity: routeSeverity,
      metric_glob: routeMetricGlob.trim() || null,
      channel_ids: routeChannelIds,
      enabled: true,
    }
    try {
      if (editingRouteId) {
        await api.updateNotificationRoute(editingRouteId, payload)
        message.success('路由规则已保存')
      } else {
        await api.createNotificationRoute(payload)
        message.success('路由规则已创建')
      }
      setRouteOpen(false)
      resetRouteForm()
      await refresh()
    } catch (error) {
      console.error(error)
      message.error(`保存失败：${errorDetail(error)}`)
    } finally {
      setSavingRoute(false)
    }
  }, [
    routeName,
    routeEvents,
    routeChannelIds,
    routeScope,
    routeWorkspaceId,
    routeServerId,
    routeSeverity,
    routeMetricGlob,
    editingRouteId,
    refresh,
  ])

  const removeRoute = useCallback(
    async (routeId: string) => {
      try {
        await api.deleteNotificationRoute(routeId)
        await refresh()
        message.success('路由规则已删除')
      } catch (error) {
        console.error(error)
        message.error('删除失败')
      }
    },
    [refresh],
  )

  const cronPreset = CRON_PRESETS.some((item) => item.value === cron)
    ? cron
    : 'custom'

  const taskForm = (
    <div className="automation-form automation-form--embedded">
      <Input
        placeholder="任务名称，例如：每日服务器健康巡检"
        value={taskName}
        onChange={(event) => setTaskName(event.target.value)}
      />
      <Input.TextArea
        rows={3}
        placeholder="巡检指令：会作为定时运行的用户消息发送给专家，例如：对 xinjiapo 做一次健康巡检并输出分级报告"
        value={taskPrompt}
        onChange={(event) => setTaskPrompt(event.target.value)}
      />
      <Space wrap>
        <Select
          value={cronPreset}
          style={{ width: 170 }}
          onChange={(value) => {
            if (value !== 'custom') setCron(value)
          }}
          options={[...CRON_PRESETS, { value: 'custom', label: '自定义 Cron' }]}
        />
        <Input
          style={{ width: 190 }}
          value={cron}
          onChange={(event) => setCron(event.target.value)}
          placeholder="分 时 日 月 周"
        />
        <Select
          value={taskAgentId}
          onChange={(value) => setTaskAgentId(value)}
          style={{ width: 210 }}
          options={[
            { value: '', label: '默认 Agent（不绑定专家）' },
            ...publishedAgents.map((agent) => ({
              value: agent.id,
              label: agent.name,
            })),
          ]}
        />
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Text type="secondary">启用</Text>
          <Switch checked={taskEnabled} onChange={setTaskEnabled} />
        </span>
      </Space>
      <Space wrap>
        <Select
          value={taskWorkspaceId}
          onChange={(value) => setTaskWorkspaceId(value)}
          style={{ width: 210 }}
          options={[
            { value: '', label: '不限定工作区' },
            ...workspaces
              .filter((workspace) => workspace.enabled)
              .map((workspace) => ({
                value: workspace.id,
                label: `工作区 · ${workspace.name}`,
              })),
          ]}
        />
        <Select
          value={taskProject}
          onChange={(value) => setTaskProject(value)}
          style={{ width: 200 }}
          options={[
            { value: '', label: '不限定环境' },
            ...projects
              .filter((project) => project.enabled)
              .map((project) => ({
                value: project.alias,
                label: `环境 · ${projectLabel(project.alias)}`,
              })),
          ]}
        />
        <Select
          mode="multiple"
          value={taskChannelIds}
          onChange={(value) => setTaskChannelIds(value)}
          style={{ minWidth: 280 }}
          placeholder="执行后通知到哪些渠道"
          options={channels
            .filter((channel) => channel.enabled)
            .map((channel) => ({
              value: channel.id,
              label: `${(KIND_LABELS[channel.kind] ?? { text: channel.kind }).text} · ${channel.name}`,
            }))}
        />
      </Space>
      <Text type="secondary" style={{ display: 'block', marginTop: 12 }}>
        定时任务只在应用/后台服务运行时执行；无人值守模式仅使用只读工具，不会执行变更操作。
      </Text>
    </div>
  )

  const tasksPanel = (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <div className="automation-list-head">
        <Title level={5} style={{ margin: 0 }}>
          任务列表（{tasks.length}）
        </Title>
        <Button type="primary" icon={<PlusOutlined />} onClick={openTaskModal}>
          新增任务
        </Button>
      </div>
      {tasks.length === 0 ? (
        <Empty description="还没有定时任务，点击右上角「新增任务」创建一个每日巡检吧" />
      ) : (
        <div className="automation-task-list">
          {tasks.map((task) => (
            <div key={task.id} className="automation-card">
              <div className="automation-card-head">
                <Space wrap>
                  <Text strong>{task.name}</Text>
                  <Tag color={task.enabled ? 'green' : 'default'}>
                    {task.enabled ? '运行中' : '已暂停'}
                  </Tag>
                  {task.last_status && (
                    <Tag color={STATUS_COLOR[task.last_status] ?? 'default'}>
                      上次 {STATUS_TEXT[task.last_status] ?? task.last_status}
                    </Tag>
                  )}
                </Space>
                <Switch
                  checked={task.enabled}
                  onChange={(checked) => void toggleTask(task, checked)}
                />
              </div>
              <div className="automation-meta">
                <span>
                  <ClockCircleOutlined /> {CRON_LABELS[task.cron_expression] ?? task.cron_expression}
                </span>
                <span>下次运行：{formatTime(task.next_run_at) || '—'}</span>
                <span>专家：{task.agent_name || '默认 Agent'}</span>
                <span>
                  工作区：
                  {task.workspace_id
                    ? task.workspace_name || workspaceLabel(task.workspace_id)
                    : '不限'}
                </span>
                <span>
                  环境：
                  {task.project_alias ? projectLabel(task.project_alias) : '不限'}
                </span>
                {task.notification_channel_names.length > 0 && (
                  <span>通知：{task.notification_channel_names.join('、')}</span>
                )}
              </div>
              {task.last_run && (
                <div className="automation-last-run">
                  上次运行：{formatTime(task.last_run_at) || '—'}
                  {task.last_run.answer && ` · ${task.last_run.answer.slice(0, 120)}`}
                  {task.last_error && (
                    <Text type="danger"> · {task.last_error.slice(0, 160)}</Text>
                  )}
                </div>
              )}
              <div className="automation-actions">
                <Button
                  size="small"
                  type="primary"
                  icon={<PlayCircleOutlined />}
                  loading={runningTaskId === task.id}
                  onClick={() => void runTask(task)}
                >
                  立即运行
                </Button>
                <Button
                  size="small"
                  icon={<HistoryOutlined />}
                  onClick={() => void openHistory(task)}
                >
                  运行历史
                </Button>
                <Button size="small" onClick={() => editTask(task)}>
                  编辑
                </Button>
                <Popconfirm
                  title="删除定时任务"
                  description={`确定删除「${task.name}」？历史运行记录会保留。`}
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void removeTask(task.id)}
                >
                  <Button size="small" danger type="text">
                    删除
                  </Button>
                </Popconfirm>
              </div>
            </div>
          ))}
        </div>
      )}
    </Space>
  )

  const channelForm = (
    <div className="automation-form automation-form--embedded">
      <Space wrap>
        <Input
          placeholder="渠道名称，例如：运维值班群"
          style={{ width: 260 }}
          value={channelName}
          onChange={(event) => setChannelName(event.target.value)}
        />
        <Select
          value={channelKind}
          disabled={Boolean(editingChannelId)}
          onChange={(value) => setChannelKind(value)}
          style={{ width: 150 }}
          options={[
            { value: 'dingtalk', label: '钉钉机器人' },
            { value: 'wecom', label: '企业微信机器人' },
            { value: 'feishu', label: '飞书机器人' },
            { value: 'slack', label: 'Slack Webhook' },
            { value: 'email', label: 'SMTP 邮件' },
            { value: 'webhook', label: '通用 Webhook' },
          ]}
        />
        <span>
          <Text type="secondary">启用 </Text>
          <Switch checked={channelEnabled} onChange={setChannelEnabled} />
        </span>
      </Space>
      <div>
        <Text type="secondary">通知事件：</Text>
        <Checkbox.Group
          options={EVENT_OPTIONS}
          value={channelEvents}
          onChange={(values) => setChannelEvents(values.map(String))}
        />
      </div>
      {(BOT_KINDS as readonly string[]).includes(channelKind) ? (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Input
            placeholder={
              channelKind === 'wecom'
                ? 'Webhook：https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...'
                : channelKind === 'feishu'
                  ? 'Webhook：https://open.feishu.cn/open-apis/bot/v2/hook/...'
                  : channelKind === 'slack'
                    ? 'Webhook：https://hooks.slack.com/services/T.../B.../...'
                    : 'Webhook：https://oapi.dingtalk.com/robot/send?access_token=...'
            }
            value={botWebhook}
            onChange={(event) => setBotWebhook(event.target.value)}
          />
          {channelKind !== 'wecom' && channelKind !== 'slack' && (
            <Input.Password
              placeholder={
                channelKind === 'feishu'
                  ? '签名校验密钥（可选，飞书机器人「签名校验」）'
                  : '加签密钥（可选，填写后使用钉钉加签）'
              }
              value={botSecret}
              onChange={(event) => setBotSecret(event.target.value)}
            />
          )}
          <Text type="secondary">
            {channelKind === 'wecom'
              ? '企业微信群机器人：只填 Webhook（含 key），消息以 markdown 发送。'
              : channelKind === 'feishu'
                ? '飞书自定义机器人：填 Webhook；开启签名校验时再填密钥。'
                : channelKind === 'slack'
                  ? 'Slack Incoming Webhook：只填 Webhook，消息以 mrkdwn 文本发送。'
                  : '钉钉群机器人：填 Webhook；开启加签时再填密钥。'}
            配置会加密保存，已保存渠道显示掩码，直接保存即沿用原配置。
          </Text>
        </Space>
      ) : channelKind === 'webhook' ? (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Input
            placeholder="Webhook 地址：https://example.com/hooks/ops"
            value={webhookUrl}
            onChange={(event) => setWebhookUrl(event.target.value)}
          />
          <Space wrap>
            <Select
              value={webhookFormat}
              onChange={(value) => setWebhookFormat(value)}
              style={{ width: 200 }}
              options={[
                { value: 'json', label: 'JSON 载荷（推荐）' },
                { value: 'text', label: 'Markdown 文本' },
              ]}
            />
            <Input.Password
              placeholder="签名密钥（可选，HMAC-SHA256）"
              style={{ width: 300 }}
              value={webhookSecret}
              onChange={(event) => setWebhookSecret(event.target.value)}
            />
          </Space>
          <Input.TextArea
            rows={3}
            placeholder={'自定义请求头，每行一个，例如：\nAuthorization: Bearer xxx'}
            value={webhookHeaders}
            onChange={(event) => setWebhookHeaders(event.target.value)}
          />
          <Text type="secondary">
            JSON 载荷包含 event/title/content/timestamp；配置密钥后附带
            X-Ops-Signature: sha256=HMAC(时间戳.请求体)。失败会自动退避重试 4 次。
          </Text>
        </Space>
      ) : (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Space wrap>
            <Input
              placeholder="SMTP 主机，例如 smtp.example.com"
              style={{ width: 280 }}
              value={smtpHost}
              onChange={(event) => setSmtpHost(event.target.value)}
            />
            <InputNumber
              min={1}
              max={65535}
              value={smtpPort}
              onChange={(value) => setSmtpPort(value ?? 465)}
            />
            <Select
              value={smtpSecurity}
              onChange={(value) => setSmtpSecurity(value)}
              style={{ width: 150 }}
              options={[
                { value: 'ssl', label: 'SSL（465）' },
                { value: 'starttls', label: 'STARTTLS（587）' },
                { value: 'none', label: '不加密' },
              ]}
            />
          </Space>
          <Space wrap>
            <Input
              placeholder="SMTP 用户名（可选）"
              style={{ width: 230 }}
              value={smtpUser}
              onChange={(event) => setSmtpUser(event.target.value)}
            />
            <Input.Password
              placeholder="SMTP 密码 / 授权码"
              style={{ width: 230 }}
              value={smtpPassword}
              onChange={(event) => setSmtpPassword(event.target.value)}
            />
          </Space>
          <Input
            placeholder="发件人邮箱，例如 ops@example.com"
            value={mailFrom}
            onChange={(event) => setMailFrom(event.target.value)}
          />
          <Input.TextArea
            rows={2}
            placeholder="收件人邮箱，多个用逗号分隔"
            value={mailTo}
            onChange={(event) => setMailTo(event.target.value)}
          />
        </Space>
      )}
    </div>
  )

  const channelsPanel = (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <div className="automation-list-head">
        <Title level={5} style={{ margin: 0 }}>
          已配置渠道（{channels.length}）
        </Title>
        <Button type="primary" icon={<PlusOutlined />} onClick={openChannelModal}>
          新增渠道
        </Button>
      </div>
      {channels.length === 0 ? (
        <Empty description="还没有通知渠道，点击右上角「新增渠道」配置钉钉/企业微信/飞书机器人、SMTP 邮件或通用 Webhook" />
      ) : (
        <List
          size="small"
          dataSource={channels}
          renderItem={(channel) => (
            <List.Item
              actions={[
                <Button
                  key="test"
                  size="small"
                  type="link"
                  loading={testingChannelId === channel.id}
                  onClick={() => void testChannel(channel.id)}
                >
                  测试
                </Button>,
                <Button key="edit" size="small" type="link" onClick={() => editChannel(channel)}>
                  编辑
                </Button>,
                <Popconfirm
                  key="delete"
                  title="删除通知渠道"
                  description={`确定删除「${channel.name}」？使用它的定时任务会移除该渠道。`}
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void removeChannel(channel.id)}
                >
                  <Button size="small" type="link" danger>
                    删除
                  </Button>
                </Popconfirm>,
              ]}
            >
              <List.Item.Meta
                title={
                  <Space wrap>
                    <Text strong>{channel.name}</Text>
                    <Tag
                      color={
                        (KIND_LABELS[channel.kind] ?? KIND_LABELS.dingtalk).color
                      }
                    >
                      {(KIND_LABELS[channel.kind] ?? { text: channel.kind }).text}
                    </Tag>
                    <Tag color={channel.enabled ? 'green' : 'default'}>
                      {channel.enabled ? '启用' : '停用'}
                    </Tag>
                  </Space>
                }
                description={
                  <Space wrap size={4}>
                    {channel.events.map((event) => (
                      <Tag key={event} color="cyan">
                        {EVENT_OPTIONS.find((item) => item.value === event)?.label ?? event}
                      </Tag>
                    ))}
                    {channel.kind === 'email' && Array.isArray(channel.config.mail_to) && (
                      <Text type="secondary">
                        收件人 {channel.config.mail_to.length} 个
                      </Text>
                    )}
                    {(BOT_KINDS as readonly string[]).includes(channel.kind) && (
                      <Text type="secondary">Webhook 已加密保存</Text>
                    )}
                    {channel.kind === 'webhook' && (
                      <Text type="secondary">
                        {channel.config.format === 'text' ? 'Markdown 文本' : 'JSON 载荷'}
                        {channel.config.secret_set ? ' · 已启用签名' : ''}
                      </Text>
                    )}
                  </Space>
                }
              />
            </List.Item>
          )}
        />
      )}
      <Divider />
      <Space>
        <Title level={5} style={{ margin: 0 }}>
          路由规则（{routes.length}）
        </Title>
        <Button size="small" type="primary" onClick={() => openRouteModal()}>
          新增规则
        </Button>
      </Space>
      <Text type="secondary">
        配置后按「服务器 &gt; 项目 &gt; 全局」最具体的规则选渠道；未被任何规则覆盖的事件仍发给全部订阅渠道。
      </Text>
      {routes.length === 0 ? (
        <Empty description="还没有路由规则，所有订阅渠道都会收到通知" />
      ) : (
        <List
          size="small"
          dataSource={routes}
          renderItem={(route) => (
            <List.Item
              actions={[
                <Button
                  key="edit"
                  size="small"
                  type="link"
                  onClick={() => openRouteModal(route)}
                >
                  编辑
                </Button>,
                <Popconfirm
                  key="delete"
                  title="删除路由规则"
                  description={`确定删除「${route.name}」？`}
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void removeRoute(route.id)}
                >
                  <Button size="small" type="link" danger>
                    删除
                  </Button>
                </Popconfirm>,
              ]}
            >
              <List.Item.Meta
                title={
                  <Space wrap>
                    <Text strong>{route.name}</Text>
                    <Tag color={route.scope === 'global' ? 'default' : route.scope === 'project' ? 'blue' : 'geekblue'}>
                      {route.scope === 'global'
                        ? '全局'
                        : route.scope === 'project'
                          ? `项目 · ${workspaceLabel(route.workspace_id ?? '')}`
                          : `服务器 · ${route.server_id}`}
                    </Tag>
                    {route.metric_glob && (
                      <Tag color="purple">指标 {route.metric_glob}</Tag>
                    )}
                    {route.min_severity !== 'info' && (
                      <Tag color={route.min_severity === 'critical' ? 'red' : 'orange'}>
                        ≥ {route.min_severity}
                      </Tag>
                    )}
                    {!route.enabled && <Tag>已停用</Tag>}
                  </Space>
                }
                description={
                  <Space wrap size={4}>
                    {route.events.map((event) => (
                      <Tag key={event} color="cyan">
                        {EVENT_OPTIONS.find((item) => item.value === event)?.label ?? event}
                      </Tag>
                    ))}
                    <Text type="secondary">
                      →{' '}
                      {route.channel_ids
                        .map(
                          (id) =>
                            channels.find((channel) => channel.id === id)?.name ?? id,
                        )
                        .join('、')}
                    </Text>
                  </Space>
                }
              />
            </List.Item>
          )}
        />
      )}
      <Divider />
      <Space>
        <Title level={5} style={{ margin: 0 }}>
          最近投递（{deliveries.length}）
        </Title>
        <Button size="small" onClick={() => void loadDeliveries()} loading={deliveriesLoading}>
          刷新
        </Button>
      </Space>
      <Text type="secondary">
        失败投递按 1/2/4/8 分钟退避自动重试，最多 5 次；渠道被删除或停用则放弃。
      </Text>
      {deliveries.length === 0 ? (
        <Empty description="还没有投递记录" />
      ) : (
        <List
          size="small"
          dataSource={deliveries}
          renderItem={(item) => {
            const state = DELIVERY_STATUS[item.status] ?? {
              text: item.status,
              color: 'default',
            }
            return (
              <List.Item
                actions={[
                  <Button
                    key="retry"
                    size="small"
                    type="link"
                    loading={retryingDeliveryId === item.id}
                    onClick={() => void retryDelivery(item.id)}
                  >
                    重发
                  </Button>,
                ]}
              >
                <List.Item.Meta
                  title={
                    <Space wrap>
                      <Tag color={state.color}>{state.text}</Tag>
                      <Text strong>{item.title}</Text>
                      <Text type="secondary">
                        {item.channel_name} ·{' '}
                        {(KIND_LABELS[item.kind] ?? { text: item.kind }).text} ·{' '}
                        {EVENT_OPTIONS.find((option) => option.value === item.event)
                          ?.label ?? item.event}
                      </Text>
                    </Space>
                  }
                  description={
                    <Space wrap size={4}>
                      <Text type="secondary">
                        尝试 {item.attempts} 次 · {formatTime(item.created_at)}
                      </Text>
                      {item.response_code !== null && (
                        <Text type="secondary">HTTP {item.response_code}</Text>
                      )}
                      {item.next_retry_at && (
                        <Text type="secondary">
                          下次重试 {formatTime(item.next_retry_at)}
                        </Text>
                      )}
                      {item.error && <Text type="danger">{item.error}</Text>}
                    </Space>
                  }
                />
              </List.Item>
            )
          }}
        />
      )}
    </Space>
  )

  return (
    <div className="ops-page">
      <header className="ops-page-head">
        <div className="ops-page-head-main">
          {sidebarCollapsed && onExpandSidebar && (
            <Button
              className="topbar-sidebar-reveal"
              type="text"
              size="small"
              icon={<MenuFoldOutlined />}
              title="展开侧栏（⌘B）"
              onClick={onExpandSidebar}
            />
          )}
          <div className="ops-page-head-copy">
            <h1 className="ops-page-title">自动化</h1>
            <span className="ops-page-sub">
              定时巡检 + 通知闭环；任务只在应用运行时调度
            </span>
          </div>
        </div>
        {sidebarCollapsed ? (
          <Space wrap size={8}>
            <Button onClick={onClose}>返回会话</Button>
          </Space>
        ) : null}
      </header>
      <nav className="ops-tabs" aria-label="自动化功能">
        <button
          type="button"
          className={`ops-tab${tab === 'tasks' ? ' is-active' : ''}`}
          aria-current={tab === 'tasks' ? 'page' : undefined}
          onClick={() => setTab('tasks')}
        >
          <span className="ops-tab-label">定时任务（{tasks.length}）</span>
        </button>
        <button
          type="button"
          className={`ops-tab${tab === 'channels' ? ' is-active' : ''}`}
          aria-current={tab === 'channels' ? 'page' : undefined}
          onClick={() => setTab('channels')}
        >
          <span className="ops-tab-label">通知渠道（{channels.length}）</span>
        </button>
      </nav>

      <div className="ops-page-body">
        <div className="ops-page-content">
          {tab === 'tasks' ? tasksPanel : channelsPanel}
        </div>
      </div>

      <Modal
        open={taskModalOpen}
        onCancel={closeTaskModal}
        onOk={() => void submitTask()}
        okText={editingTaskId ? '保存任务' : '创建任务'}
        cancelText="取消"
        confirmLoading={savingTask}
        width={760}
        title={editingTaskId ? '编辑定时任务' : '新建定时任务'}
      >
        {taskForm}
      </Modal>

      <Modal
        open={channelModalOpen}
        onCancel={closeChannelModal}
        width={720}
        title={editingChannelId ? '编辑通知渠道' : '新建通知渠道'}
        footer={
          <Space>
            {editingChannelId && (
              <Button
                icon={<SendOutlined />}
                loading={testingChannelId === editingChannelId}
                onClick={() => void testChannel(editingChannelId)}
              >
                测试发送
              </Button>
            )}
            <Button onClick={closeChannelModal}>取消</Button>
            <Button type="primary" loading={savingChannel} onClick={() => void submitChannel()}>
              {editingChannelId ? '保存渠道' : '创建渠道'}
            </Button>
          </Space>
        }
      >
        {channelForm}
      </Modal>

      <Modal
        open={Boolean(historyTask)}
        onCancel={() => setHistoryTask(null)}
        footer={null}
        width={760}
        title={historyTask ? `运行历史 · ${historyTask.name}` : '运行历史'}
      >
        <List
          loading={historyLoading}
          dataSource={historyRuns}
          locale={{ emptyText: '暂无运行记录' }}
          renderItem={(run) => (
            <List.Item
              actions={[
                <Button
                  key="open"
                  size="small"
                  type="link"
                  onClick={() => {
                    onOpenSession(run.session_id)
                    setHistoryTask(null)
                    onClose()
                  }}
                >
                  打开会话
                </Button>,
              ]}
            >
              <List.Item.Meta
                title={
                  <Space wrap>
                    <Tag color={STATUS_COLOR[run.status] ?? 'default'}>
                      {STATUS_TEXT[run.status] ?? run.status}
                    </Tag>
                    <Text>{formatTime(run.created_at)}</Text>
                  </Space>
                }
                description={
                  <Text type="secondary">
                    {(run.answer || run.error || '等待结果…').slice(0, 180)}
                  </Text>
                }
              />
            </List.Item>
          )}
        />
      </Modal>

      <Modal
        open={routeOpen}
        onCancel={() => {
          setRouteOpen(false)
          resetRouteForm()
        }}
        onOk={() => void submitRoute()}
        okText={editingRouteId ? '保存' : '创建'}
        cancelText="取消"
        confirmLoading={savingRoute}
        width={660}
        title={editingRouteId ? '编辑路由规则' : '新建路由规则'}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Input
            placeholder="规则名称，例如：核心服务器告警只发应急群"
            value={routeName}
            onChange={(event) => setRouteName(event.target.value)}
          />
          <Space wrap>
            <Select
              value={routeScope}
              onChange={(value) => {
                setRouteScope(value)
                if (value === 'global') {
                  setRouteWorkspaceId('')
                  setRouteServerId('')
                }
              }}
              style={{ width: 150 }}
              options={[
                { value: 'global', label: '全局' },
                { value: 'project', label: '按项目' },
                { value: 'server', label: '按服务器' },
              ]}
            />
            {routeScope !== 'global' && (
              <Select
                value={routeWorkspaceId || undefined}
                onChange={(value) => setRouteWorkspaceId(value ?? '')}
                placeholder="选择项目"
                style={{ width: 260 }}
                options={workspaces.map((workspace) => ({
                  value: workspace.id,
                  label: workspace.name,
                }))}
              />
            )}
            {routeScope === 'server' && (
              <Select
                value={routeServerId || undefined}
                onChange={(value) => setRouteServerId(value ?? '')}
                placeholder="选择服务器"
                style={{ width: 220 }}
                options={projects.map((project) => ({
                  value: project.alias,
                  label: projectLabel(project.alias),
                }))}
              />
            )}
          </Space>
          <div>
            <Text type="secondary">通知事件：</Text>
            <Checkbox.Group
              options={EVENT_OPTIONS}
              value={routeEvents}
              onChange={(values) => setRouteEvents(values.map(String))}
            />
          </div>
          <Input
            placeholder="指标过滤（可选），例如 disk.* 或 memory.percent"
            value={routeMetricGlob}
            onChange={(event) => setRouteMetricGlob(event.target.value)}
          />
          <Space wrap>
            <Text type="secondary">最低级别：</Text>
            <Select
              value={routeSeverity}
              onChange={(value) => setRouteSeverity(value)}
              style={{ width: 160 }}
              options={[
                { value: 'info', label: '不过滤（全部）' },
                { value: 'warning', label: 'warning 及以上' },
                { value: 'critical', label: '仅 critical' },
              ]}
            />
          </Space>
          <Select
            mode="multiple"
            value={routeChannelIds}
            onChange={(values) => setRouteChannelIds(values)}
            placeholder="选择通知渠道"
            style={{ width: '100%' }}
            options={channels.map((channel) => ({
              value: channel.id,
              label: `${(KIND_LABELS[channel.kind] ?? { text: channel.kind }).text} · ${channel.name}`,
            }))}
          />
          <Text type="secondary">
            级别过滤只对监控告警生效；命中规则但级别不够的告警不会退回全量发送。
          </Text>
        </Space>
      </Modal>
    </div>
  )
}
