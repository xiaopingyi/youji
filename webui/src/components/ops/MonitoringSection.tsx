import { memo, useCallback, useEffect, useState } from 'react'
import {
  Button,
  Dropdown,
  Empty,
  Form,
  Modal,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import { ReloadOutlined, SettingOutlined } from '@ant-design/icons'

import {
  api,
  type NotificationChannelInfo,
  type OpsAlertDetail,
  type OpsAlertEscalationInfo,
  type OpsAlertInfo,
  type OpsAlertRuleInfo,
  type OpsAlertRulePayload,
  type OpsMetricInfo,
  type OpsMetricTrend,
  type OpsMonitorSourceInfo,
  type OpsMonitoringInfo,
  type OpsMonitoringSettings,
  type OpsResourceInfo,
  type OpsServerMonitoring,
} from '../../api'
import { formatTime } from '../../status'
import { AlertDetailModal } from './monitoring/AlertDetailModal'
import { AlertRuleEditorModal } from './monitoring/AlertRuleEditorModal'
import { AlertRuleImportModal } from './monitoring/AlertRuleImportModal'
import { AlertRulesModal } from './monitoring/AlertRulesModal'
import { EscalationModal } from './monitoring/EscalationModal'
import { SourcesModal } from './monitoring/SourcesModal'
import { TrendModal } from './monitoring/TrendModal'
import {
  CONDITION_STATE_LABELS,
  EnumTag,
  SEVERITY_LABELS,
  WORKFLOW_STATE_LABELS,
  diskCell,
  diskIsNoise,
} from './shared'

const { Text } = Typography

interface Props {
  workspaceId: string | null
  resources: OpsResourceInfo[]
  onOpenSession?: (sessionId: string) => void | Promise<void>
  onClose?: () => void
  onSummaryChange?: (
    summary: { alerts: number; critical: boolean } | null,
  ) => void
}

export const MonitoringSection = memo(function MonitoringSection({
  workspaceId,
  resources,
  onOpenSession,
  onClose,
  onSummaryChange,
}: Props) {
  const [sources, setSources] = useState<OpsMonitorSourceInfo[]>([])
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [editingSourceId, setEditingSourceId] = useState<string | null>(null)
  const [sourceName, setSourceName] = useState('')
  const [sourceKind, setSourceKind] = useState<'prometheus' | 'zabbix'>('prometheus')
  const [sourceUrl, setSourceUrl] = useState('')
  const [sourceToken, setSourceToken] = useState('')
  const [sourceQueries, setSourceQueries] = useState('')
  const [sourceInstanceMap, setSourceInstanceMap] = useState('')
  const [savingSource, setSavingSource] = useState(false)
  const [busySourceId, setBusySourceId] = useState<string | null>(null)
  const [sourceTestText, setSourceTestText] = useState('')
  const [escalations, setEscalations] = useState<OpsAlertEscalationInfo[]>([])
  const [escalationOpen, setEscalationOpen] = useState(false)
  const [editingEscalationId, setEditingEscalationId] = useState<string | null>(null)
  const [escName, setEscName] = useState('')
  const [escScope, setEscScope] = useState<'project' | 'global'>('project')
  const [escMinutes, setEscMinutes] = useState(15)
  const [escChannelIds, setEscChannelIds] = useState<string[]>([])
  const [escChannels, setEscChannels] = useState<NotificationChannelInfo[]>([])
  const [savingEscalation, setSavingEscalation] = useState(false)
  const [monitoring, setMonitoring] = useState<OpsMonitoringInfo | null>(null)
  const [monitoringSettings, setMonitoringSettings] =
    useState<OpsMonitoringSettings | null>(null)
  const [monitoringToggleLoading, setMonitoringToggleLoading] = useState(false)
  const [monitoringLoading, setMonitoringLoading] = useState(false)
  const [alertDetail, setAlertDetail] = useState<OpsAlertDetail | null>(null)
  const [alertDetailOpen, setAlertDetailOpen] = useState(false)
  const [trendOpen, setTrendOpen] = useState(false)
  const [trendServer, setTrendServer] = useState<string | null>(null)
  const [trendMetric, setTrendMetric] = useState('cpu.percent')
  const [trendBucket, setTrendBucket] = useState<'hour' | 'day'>('hour')
  const [trendHours, setTrendHours] = useState(24)
  const [trendData, setTrendData] = useState<OpsMetricTrend | null>(null)
  const [trendLoading, setTrendLoading] = useState(false)
  const [rules, setRules] = useState<OpsAlertRuleInfo[]>([])
  const [ruleListOpen, setRuleListOpen] = useState(false)
  const [ruleEditOpen, setRuleEditOpen] = useState(false)
  const [editingRule, setEditingRule] = useState<OpsAlertRuleInfo | null>(null)
  const [ruleSaving, setRuleSaving] = useState(false)
  const [ruleImportOpen, setRuleImportOpen] = useState(false)
  const [ruleImportText, setRuleImportText] = useState('')
  const [ruleImportReplace, setRuleImportReplace] = useState(false)
  const [ruleImporting, setRuleImporting] = useState(false)
  const [ruleForm] = Form.useForm()

  const loadMonitoring = useCallback(async (options?: { silent?: boolean }) => {
    if (!workspaceId) {
      setMonitoring(null)
      return null
    }
    if (!options?.silent) setMonitoringLoading(true)
    try {
      const [info, settingsInfo] = await Promise.all([
        api.getMonitoring(workspaceId),
        api.getMonitoringSettings(),
      ])
      setMonitoring(info)
      setMonitoringSettings(settingsInfo)
      return info
    } catch (error) {
      if (!options?.silent) message.error(`加载监控失败：${String(error)}`)
      return null
    } finally {
      if (!options?.silent) setMonitoringLoading(false)
    }
  }, [workspaceId])

  const toggleAutoMonitoring = async (enabled: boolean) => {
    const lastBefore =
      monitoring?.servers
        .map((item) => item.last_sample_at)
        .filter(Boolean)
        .sort()
        .at(-1) ?? null
    setMonitoringToggleLoading(true)
    try {
      const settingsInfo = await api.updateMonitoringSettings(enabled)
      setMonitoringSettings(settingsInfo)
      message.success(
        enabled
          ? `已开启自动采样，每 ${settingsInfo.interval_seconds} 秒采样一次`
          : '已关闭自动采样',
      )
      await loadMonitoring({ silent: true })
      if (enabled) {
        // 首轮要逐个项目跑 SSH，十几秒到几十秒不等；出现新样本就提前结束。
        void (async () => {
          for (let attempt = 0; attempt < 8; attempt += 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 5000))
            const info = await loadMonitoring({ silent: true })
            const lastAfter =
              info?.servers
                .map((item) => item.last_sample_at)
                .filter(Boolean)
                .sort()
                .at(-1) ?? null
            if (lastAfter && lastAfter !== lastBefore) return
          }
        })()
      }
    } catch (error) {
      message.error(`切换自动采样失败：${String(error)}`)
    } finally {
      setMonitoringToggleLoading(false)
    }
  }

  useEffect(() => {
    void loadMonitoring()
  }, [loadMonitoring])

  useEffect(() => {
    onSummaryChange?.(
      monitoring
        ? {
            alerts: monitoring.alerts.length,
            critical: monitoring.alerts.some(
              (alert) => alert.severity === 'critical',
            ),
          }
        : null,
    )
  }, [monitoring, onSummaryChange])

  const parsePairs = (text: string): Record<string, string> => {
    const result: Record<string, string> = {}
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const index = trimmed.indexOf('=')
      if (index <= 0) continue
      const key = trimmed.slice(0, index).trim()
      const value = trimmed.slice(index + 1).trim()
      if (key && value) result[key] = value
    }
    return result
  }

  const formatPairs = (pairs: Record<string, string> | undefined) =>
    Object.entries(pairs ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')

  const loadSources = useCallback(async () => {
    if (!workspaceId) {
      setSources([])
      return
    }
    try {
      setSources(await api.listMonitorSources(workspaceId))
    } catch (error) {
      message.error(`加载数据源失败：${String(error)}`)
      setSources([])
    }
  }, [workspaceId])

  const openSources = async () => {
    setSourceTestText('')
    resetSourceForm()
    setSourcesOpen(true)
    await loadSources()
  }

  const resetSourceForm = (kind: 'prometheus' | 'zabbix' = 'prometheus') => {
    setEditingSourceId(null)
    setSourceName('')
    setSourceKind(kind)
    setSourceUrl('')
    setSourceToken('')
    setSourceQueries(
      kind === 'zabbix'
        ? 'cpu.percent=system.cpu.util\nmemory.percent=vm.memory.utilization\ndisk.percent=vfs.fs.size[*,pused]\nload.1=system.cpu.load[percpu,avg1]'
        : 'cpu.percent=100 - (avg by(instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)\nmemory.percent=(1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100\ndisk.percent=max by(instance, mountpoint) ((1 - (node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay"})) * 100)\nload.1=node_load1',
    )
    setSourceInstanceMap('')
    setSourceTestText('')
  }

  const editSource = (source: OpsMonitorSourceInfo) => {
    setEditingSourceId(source.id)
    setSourceName(source.name)
    setSourceKind(source.kind)
    setSourceUrl(source.base_url)
    setSourceToken('')
    setSourceQueries(formatPairs(source.queries))
    setSourceInstanceMap(formatPairs(source.instance_map))
    setSourceTestText('')
  }

  const submitSource = async () => {
    if (!workspaceId) return
    if (!sourceName.trim() || !sourceUrl.trim()) {
      message.warning('请填写名称和数据源地址')
      return
    }
    const queries = parsePairs(sourceQueries)
    if (Object.keys(queries).length === 0) {
      message.warning(
        sourceKind === 'zabbix'
          ? '至少配置一条 item key（metric=item key）'
          : '至少配置一条 PromQL（metric=查询）',
      )
      return
    }
    setSavingSource(true)
    const payload = {
      name: sourceName.trim(),
      workspace_id: workspaceId,
      kind: sourceKind,
      base_url: sourceUrl.trim(),
      token: sourceToken.trim() || null,
      queries,
      instance_map: parsePairs(sourceInstanceMap),
      enabled: true,
    }
    try {
      if (editingSourceId) {
        await api.updateMonitorSource(editingSourceId, payload)
        message.success('数据源已保存')
      } else {
        await api.createMonitorSource(payload)
        message.success('数据源已创建')
      }
      resetSourceForm()
      await loadSources()
    } catch (error) {
      message.error(`保存失败：${String(error)}`)
    } finally {
      setSavingSource(false)
    }
  }

  const testSource = async (sourceId: string) => {
    setBusySourceId(sourceId)
    try {
      const result = await api.testMonitorSource(sourceId)
      setSourceTestText(
        result.checks
          .map((item) =>
            item.ok
              ? `${item.metric}：OK，${item.series ?? 0} 条序列`
              : `${item.metric}：失败 ${item.error ?? ''}`,
          )
          .join('\n'),
      )
      if (result.ok) message.success('查询成功')
      else message.warning('部分查询失败，见下方结果')
    } catch (error) {
      message.error(`测试失败：${String(error)}`)
    } finally {
      setBusySourceId(null)
    }
  }

  const syncSource = async (sourceId: string) => {
    setBusySourceId(sourceId)
    try {
      const result = await api.syncMonitorSource(sourceId)
      message.success(
        `已同步 ${result.sample_count} 条样本，${result.transitions} 条状态变化`,
      )
      await loadSources()
      await loadMonitoring()
    } catch (error) {
      message.error(`同步失败：${String(error)}`)
    } finally {
      setBusySourceId(null)
    }
  }

  const removeSource = async (sourceId: string) => {
    try {
      await api.deleteMonitorSource(sourceId)
      message.success('数据源已删除')
      await loadSources()
    } catch (error) {
      message.error(`删除失败：${String(error)}`)
    }
  }


  const loadEscalations = useCallback(async () => {
    try {
      const [rules, channels] = await Promise.all([
        api.listAlertEscalations(workspaceId ?? undefined),
        api.listNotificationChannels(),
      ])
      setEscalations(rules)
      setEscChannels(channels)
    } catch (error) {
      message.error(`加载升级策略失败：${String(error)}`)
      setEscalations([])
    }
  }, [workspaceId])

  useEffect(() => {
    void loadEscalations()
  }, [loadEscalations])

  const openEscalations = async () => {
    resetEscalationForm()
    setEscalationOpen(true)
    await loadEscalations()
  }

  const resetEscalationForm = () => {
    setEditingEscalationId(null)
    setEscName('')
    setEscScope('project')
    setEscMinutes(15)
    setEscChannelIds([])
  }

  const editEscalation = (rule: OpsAlertEscalationInfo) => {
    setEditingEscalationId(rule.id)
    setEscName(rule.name)
    setEscScope(rule.scope)
    setEscMinutes(rule.after_minutes)
    setEscChannelIds(rule.channel_ids)
  }

  const submitEscalation = async () => {
    if (!escName.trim()) {
      message.warning('请填写策略名称')
      return
    }
    if (escChannelIds.length === 0) {
      message.warning('至少选择一个通知渠道')
      return
    }
    if (escScope === 'project' && !workspaceId) {
      message.warning('请先选择项目')
      return
    }
    setSavingEscalation(true)
    try {
      if (editingEscalationId) {
        await api.updateAlertEscalation(editingEscalationId, {
          name: escName.trim(),
          after_minutes: escMinutes,
          channel_ids: escChannelIds,
        })
        message.success('升级策略已保存')
      } else {
        await api.createAlertEscalation({
          name: escName.trim(),
          workspace_id: escScope === 'project' ? workspaceId : null,
          after_minutes: escMinutes,
          channel_ids: escChannelIds,
          enabled: true,
        })
        message.success('升级策略已创建')
      }
      resetEscalationForm()
      await loadEscalations()
    } catch (error) {
      message.error(`保存失败：${String(error)}`)
    } finally {
      setSavingEscalation(false)
    }
  }

  const removeEscalation = async (ruleId: string) => {
    try {
      await api.deleteAlertEscalation(ruleId)
      message.success('升级策略已删除')
      await loadEscalations()
    } catch (error) {
      message.error(`删除失败：${String(error)}`)
    }
  }

  const escalateNow = async () => {
    if (!workspaceId) return
    try {
      const result = await api.escalateAlertsNow(workspaceId)
      if (result.escalated) {
        message.success(`已升级 ${result.escalated} 条告警`)
      } else {
        message.info('没有需要升级的未确认告警')
      }
      await loadMonitoring()
    } catch (error) {
      message.error(`升级检查失败：${String(error)}`)
    }
  }

  const sampleMonitoring = async () => {
    if (!workspaceId) return
    setMonitoringLoading(true)
    try {
      const result = await api.sampleMonitoring(workspaceId)
      if (result.errors.length) {
        message.warning(
          `采样完成，${result.servers.length} 台服务器，${result.errors.length} 个错误`,
        )
      } else {
        message.success(`已采样 ${result.servers.length} 台服务器`)
      }
      await loadMonitoring()
    } catch (error) {
      message.error(`监控采样失败：${String(error)}`)
    } finally {
      setMonitoringLoading(false)
    }
  }

  const acknowledgeAlert = async (alertId: string) => {
    try {
      await api.acknowledgeAlert(alertId)
      message.success('已确认告警')
      await loadMonitoring()
    } catch (error) {
      message.error(`确认告警失败：${String(error)}`)
    }
  }

  const openAlertDetail = async (alertId: string) => {
    try {
      setAlertDetail(await api.getAlert(alertId))
      setAlertDetailOpen(true)
    } catch (error) {
      message.error(`读取告警详情失败：${String(error)}`)
    }
  }

  const setAlertWorkflow = async (
    state: 'open' | 'acknowledged' | 'investigating' | 'resolved' | 'suppressed',
  ) => {
    if (!alertDetail) return
    try {
      await api.updateAlertWorkflow(alertDetail.id, state)
      setAlertDetail(await api.getAlert(alertDetail.id))
      await loadMonitoring()
      message.success(`告警状态已更新为 ${state}`)
    } catch (error) {
      message.error(`更新告警状态失败：${String(error)}`)
    }
  }

  const loadTrend = async (
    serverId: string,
    metric: string,
    bucket: 'hour' | 'day',
    hours: number,
  ) => {
    if (!workspaceId) return
    setTrendLoading(true)
    try {
      setTrendData(
        await api.getMetricTrend(workspaceId, serverId, metric, bucket, hours),
      )
    } catch (error) {
      message.error(`加载趋势失败：${String(error)}`)
    } finally {
      setTrendLoading(false)
    }
  }

  const openTrend = (serverId: string) => {
    setTrendServer(serverId)
    setTrendMetric('cpu.percent')
    setTrendBucket('hour')
    setTrendHours(24)
    setTrendOpen(true)
    void loadTrend(serverId, 'cpu.percent', 'hour', 24)
  }

  const loadRules = useCallback(async () => {
    if (!workspaceId) {
      setRules([])
      return
    }
    try {
      setRules(await api.listAlertRules(workspaceId))
    } catch (error) {
      message.error(`加载告警规则失败：${String(error)}`)
    }
  }, [workspaceId])




  const openRules = () => {
    setRuleListOpen(true)
    void loadRules()
  }

  const openCreateRule = () => {
    setEditingRule(null)
    ruleForm.resetFields()
    ruleForm.setFieldsValue({
      name: '',
      metric: 'cpu.percent',
      comparator: '>',
      threshold: 90,
      recovery_threshold: 85,
      consecutive: 3,
      severity: 'warning',
      enabled: true,
      server_id: null,
      path_glob: '',
    })
    setRuleEditOpen(true)
  }

  const openEditRule = (rule: OpsAlertRuleInfo) => {
    setEditingRule(rule)
    ruleForm.setFieldsValue({
      name: rule.name,
      metric: rule.metric,
      comparator: rule.comparator,
      threshold: rule.threshold,
      recovery_threshold: rule.recovery_threshold,
      consecutive: rule.consecutive,
      severity: rule.severity,
      enabled: rule.enabled,
      server_id: rule.server_id,
      path_glob: rule.path_glob,
    })
    setRuleEditOpen(true)
  }

  const saveRule = async () => {
    if (!workspaceId) return
    try {
      const values = (await ruleForm.validateFields()) as OpsAlertRulePayload
      setRuleSaving(true)
      if (editingRule) {
        await api.updateAlertRule(editingRule.id, values)
        message.success('规则已更新')
      } else {
        await api.createAlertRule({ ...values, workspace_id: workspaceId })
        message.success('规则已创建')
      }
      setRuleEditOpen(false)
      await Promise.all([loadRules(), loadMonitoring()])
    } catch (error) {
      if (error instanceof Error) {
        message.error(`保存规则失败：${error.message}`)
      }
    } finally {
      setRuleSaving(false)
    }
  }

  const toggleRule = async (rule: OpsAlertRuleInfo, enabled: boolean) => {
    try {
      await api.updateAlertRule(rule.id, { enabled })
      await Promise.all([loadRules(), loadMonitoring()])
    } catch (error) {
      message.error(`更新规则失败：${String(error)}`)
    }
  }

  const removeRule = async (rule: OpsAlertRuleInfo) => {
    try {
      await api.deleteAlertRule(rule.id)
      message.success('规则已删除')
      await Promise.all([loadRules(), loadMonitoring()])
    } catch (error) {
      message.error(`删除规则失败：${String(error)}`)
    }
  }

  const exportRules = async () => {
    try {
      const data = await api.exportAlertRules(workspaceId || undefined)
      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: 'application/json;charset=utf-8',
      })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'alert-rules.json'
      link.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      message.error(`导出规则失败：${String(error)}`)
    }
  }

  const importRules = async () => {
    if (!workspaceId) return
    try {
      const parsed = JSON.parse(ruleImportText)
      const list = Array.isArray(parsed) ? parsed : parsed.rules
      if (!Array.isArray(list)) {
        throw new Error('JSON 需要是规则数组或 { rules: [...] }')
      }
      setRuleImporting(true)
      const result = await api.importAlertRules({
        workspace_id: workspaceId,
        replace: ruleImportReplace,
        rules: list,
      })
      message.success(`已导入 ${result.created} 条规则`)
      setRuleImportOpen(false)
      setRuleImportText('')
      await Promise.all([loadRules(), loadMonitoring()])
    } catch (error) {
      message.error(`导入规则失败：${String(error)}`)
    } finally {
      setRuleImporting(false)
    }
  }

  const resetRules = async () => {
    if (!workspaceId) return
    try {
      const result = await api.resetAlertRules(workspaceId)
      message.success(`已恢复默认规则，删除 ${result.deleted} 条自定义规则`)
      await Promise.all([loadRules(), loadMonitoring()])
    } catch (error) {
      message.error(`恢复默认规则失败：${String(error)}`)
    }
  }

  const metricOf = (server: OpsServerMonitoring, name: string) =>
    server.metrics.find((item: OpsMetricInfo) => item.metric === name)

  const metricText = (
    server: OpsServerMonitoring,
    name: string,
    suffix = '',
  ) => {
    const item = metricOf(server, name)
    return item ? `${Number(item.value).toFixed(1)}${suffix}` : '—'
  }

  const diskRows = (server: OpsServerMonitoring) => {
    const byDevice = new Map<string, { mount: string; value: number }>()
    for (const item of server.metrics) {
      if (item.metric !== 'disk.percent') continue
      const mount = String(item.dimensions.mount || item.dimensions.mountpoint || '')
      const filesystem = String(
        item.dimensions.filesystem || item.dimensions.device || '',
      )
      if (!mount || diskIsNoise(mount, filesystem)) continue
      const key = filesystem || mount
      const current = byDevice.get(key)
      if (!current || mount.length < current.mount.length) {
        byDevice.set(key, { mount, value: Number(item.value) })
      }
    }
    return Array.from(byDevice.values()).sort((a, b) => b.value - a.value)
  }

  return (
    <>

    <div className="ops-stack">
      {!monitoring ? (
        <Empty className="ops-empty-card" description="暂无监控数据" />
      ) : (
        <>
          {/* 工具条：左侧只留「现在要做什么」，四个配置入口收进一个「配置」下拉。
              原来六个按钮平铺，主操作（立即采样）反而被挤到内容区标题行上，
              和这排配置按钮分离，视线要跳两次。 */}
          <div className="ops-toolbar">
            <Button
              type="primary"
              loading={monitoringLoading}
              onClick={() => void sampleMonitoring()}
            >
              立即采样
            </Button>
            <Button
              icon={<ReloadOutlined />}
              loading={monitoringLoading}
              onClick={() => void loadMonitoring()}
            >
              刷新
            </Button>
            <span className="ops-toolbar-spacer" />
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  {
                    key: 'auto',
                    label: (
                      <span className="ops-menu-switch">
                        {monitoringSettings?.env_enabled
                          ? '自动采样（环境变量强制开启）'
                          : '自动采样'}
                        <Switch
                          size="small"
                          checked={monitoringSettings?.enabled ?? monitoring.enabled}
                          disabled={Boolean(monitoringSettings?.env_enabled)}
                          loading={monitoringToggleLoading}
                          onClick={(_checked, event) => event.stopPropagation()}
                          onChange={(checked) => void toggleAutoMonitoring(checked)}
                        />
                      </span>
                    ),
                  },
                  { type: 'divider' },
                  { key: 'rules', label: '告警规则与阈值' },
                  { key: 'sources', label: '外部监控源' },
                  ...(escChannels.length > 0
                    ? [{ key: 'escalations', label: '升级规则' }]
                    : []),
                ],
                onClick: ({ key }) => {
                  if (key === 'auto') {
                    if (!monitoringSettings?.env_enabled) {
                      void toggleAutoMonitoring(
                        !(monitoringSettings?.enabled ?? monitoring.enabled),
                      )
                    }
                  } else if (key === 'rules') openRules()
                  else if (key === 'sources') void openSources()
                  else if (key === 'escalations') void openEscalations()
                },
              }}
            >
              <Button icon={<SettingOutlined />}>
                配置
              </Button>
            </Dropdown>
          </div>
          <div className="ops-kpi-row">
            <div className="ops-kpi">
              <span className="ops-kpi-label">服务器</span>
              <strong className="ops-kpi-value">{monitoring.servers.length}</strong>
              <span className="ops-kpi-sub">
                已采样 {monitoring.servers.filter((item) => item.last_sample_at).length} · 未采样{' '}
                {monitoring.servers.filter((item) => !item.last_sample_at).length}
              </span>
            </div>
            <div className="ops-kpi">
              <span className="ops-kpi-label">活动告警</span>
              <strong
                className={`ops-kpi-value${
                  monitoring.alerts.some((item) => item.severity === 'critical')
                    ? ' is-danger'
                    : ''
                }`}
              >
                {monitoring.alerts.length}
              </strong>
              <span className="ops-kpi-sub">
                严重{' '}
                {monitoring.alerts.filter((item) => item.severity === 'critical').length} · 警告{' '}
                {monitoring.alerts.filter((item) => item.severity === 'warning').length}
              </span>
            </div>
            <div className="ops-kpi">
              <span className="ops-kpi-label">告警规则</span>
              <strong className="ops-kpi-value">
                {monitoring.rules.filter((item) => item.enabled).length}
              </strong>
              <span className="ops-kpi-sub">
                共 {monitoring.rules.length} 条 · 停用{' '}
                {monitoring.rules.filter((item) => !item.enabled).length}
              </span>
            </div>
            <div className="ops-kpi">
              <span className="ops-kpi-label">采样状态</span>
              <strong
                className={`ops-kpi-value is-text${monitoring.enabled ? '' : ' is-warn'}`}
              >
                {monitoring.enabled ? '运行中' : '未启用'}
              </strong>
              <span className="ops-kpi-sub">
                最近{' '}
                {monitoring.servers
                  .map((item) => item.last_sample_at)
                  .filter(Boolean)
                  .sort()
                  .at(-1)
                  ? formatTime(
                      monitoring.servers
                        .map((item) => item.last_sample_at)
                        .filter(Boolean)
                        .sort()
                        .at(-1) as string,
                    )
                  : '—'}
              </span>
            </div>
          </div>
          <div className="ops-section">
            <div className="ops-section-head">
              <span className="ops-section-title">采样概览</span>
              <span className="ops-section-count">{monitoring.servers.length}</span>
              <span className="ops-section-sub">
                CPU / 内存 / 负载来自最近一次采集，趋势可点开看分钟级
              </span>
            </div>
          <Table<OpsServerMonitoring>
            size="small"
            rowKey="server_id"
            dataSource={monitoring.servers}
            pagination={false}
            columns={[
              { title: '服务器', dataIndex: 'server_id', width: 140 },
              {
                title: '最后采样',
                dataIndex: 'last_sample_at',
                width: 180,
                render: (value) => (value ? formatTime(value) : '未采样'),
              },
              {
                title: 'CPU',
                width: 90,
                render: (_, server) => metricText(server, 'cpu.percent', '%'),
              },
              {
                title: '内存',
                width: 90,
                render: (_, server) => metricText(server, 'memory.percent', '%'),
              },
              {
                title: '负载 1m',
                width: 100,
                render: (_, server) => metricText(server, 'load.1'),
              },
              {
                title: '失败服务',
                width: 100,
                render: (_, server) => metricText(server, 'services.failed_count'),
              },
              {
                title: '磁盘',
                width: 200,
                render: (_, server) => diskCell(diskRows(server)),
              },
              {
                title: '趋势',
                width: 80,
                render: (_, server) => (
                  <Button size="small" onClick={() => openTrend(server.server_id)}>
                    趋势
                  </Button>
                ),
              },
              {
                title: '活动告警',
                width: 100,
                render: (_, server) =>
                  server.alerts.filter((alert) =>
                    ['firing', 'unknown'].includes(alert.condition_state),
                  ).length,
              },
            ]}
          />
          </div>
          <div className="ops-section">
            <div className="ops-section-head">
              <span className="ops-section-title">活动告警</span>
              <span
                className={`ops-section-count${
                  monitoring.alerts.some((item) => item.severity === 'critical')
                    ? ' is-danger'
                    : ''
                }`}
              >
                {monitoring.alerts.length}
              </span>
              <span className="ops-section-sub">未恢复的告警，按最近触发排序</span>
            </div>
          <Table<OpsAlertInfo>
            size="small"
            rowKey="id"
            dataSource={monitoring.alerts}
            pagination={false}
            columns={[
              {
                title: '级别',
                dataIndex: 'severity',
                width: 88,
                render: (value: string) => (
                  <EnumTag
                    value={value}
                    labels={SEVERITY_LABELS}
                    color={
                      value === 'critical'
                        ? 'red'
                        : value === 'warning'
                          ? 'orange'
                          : 'blue'
                    }
                  />
                ),
              },
              {
                title: '服务器',
                dataIndex: 'server_id',
                width: 130,
                render: (value: string) => (
                  <span className="ops-cell-mono" title={value}>
                    {value}
                  </span>
                ),
              },
              {
                title: '规则',
                width: 170,
                render: (_, alert) => (
                  <span title={alert.rule_name || alert.metric}>
                    {alert.rule_name || alert.metric}
                  </span>
                ),
              },
              {
                /* 维度原来被 JSON.stringify 成一坨 {"mount":"/data"}，
                   拆成 key=value 胶囊更好扫，也只显示前两个避免撑宽 */
                title: '维度',
                width: 150,
                render: (_, alert) => {
                  const entries = Object.entries(alert.dimensions || {})
                  if (!entries.length) {
                    return <span className="ops-cell-muted">—</span>
                  }
                  return (
                    <span className="ops-dim-list">
                      {entries.slice(0, 2).map(([key, value]) => (
                        <span className="ops-dim-chip" key={key}>
                          {key}={String(value)}
                        </span>
                      ))}
                      {entries.length > 2 ? (
                        <span className="ops-dim-more">
                          +{entries.length - 2}
                        </span>
                      ) : null}
                    </span>
                  )
                },
              },
              {
                title: '值 / 阈值',
                width: 120,
                render: (_, alert) =>
                  alert.value === null || alert.value === undefined ? (
                    <span className="ops-cell-muted">—</span>
                  ) : (
                    <span className="ops-value-pair">
                      <strong
                        className={
                          alert.value > alert.threshold ? 'is-over' : undefined
                        }
                      >
                        {Number(alert.value).toFixed(1)}
                      </strong>
                      <span className="ops-value-sep">/</span>
                      <span>{alert.threshold}</span>
                    </span>
                  ),
              },
              {
                title: '状态',
                width: 160,
                render: (_, alert) => (
                  <Space size={4}>
                    <EnumTag
                      value={alert.condition_state}
                      labels={CONDITION_STATE_LABELS}
                      color={
                        alert.condition_state === 'firing'
                          ? 'red'
                          : alert.condition_state === 'recovered'
                            ? 'green'
                            : 'default'
                      }
                    />
                    <EnumTag
                      value={alert.workflow_state}
                      labels={WORKFLOW_STATE_LABELS}
                      color={
                        alert.workflow_state === 'open'
                          ? 'blue'
                          : alert.workflow_state === 'resolved'
                            ? 'green'
                            : 'default'
                      }
                    />
                  </Space>
                ),
              },
              {
                title: '最近触发',
                width: 150,
                render: (_, alert) =>
                  alert.last_fired_at ? (
                    <span className="ops-cell-mono">
                      {formatTime(alert.last_fired_at)}
                    </span>
                  ) : (
                    <span className="ops-cell-muted">—</span>
                  ),
              },
              {
                title: '自动排查',
                width: 90,
                render: (_, alert) =>
                  alert.diagnostic_run_id ? (
                    <Tooltip title={alert.diagnostic_run_id}>
                      <Tag color="purple">已启动</Tag>
                    </Tooltip>
                  ) : (
                    <span className="ops-cell-muted">—</span>
                  ),
              },
              {
                /* 主操作留在行内，次级动作收进详情——一行两个按钮是表格可读性的上限 */
                title: '操作',
                width: 130,
                fixed: 'right' as const,
                render: (_, alert) => (
                  <Space size={4}>
                    <Button
                      size="small"
                      type="text"
                      onClick={() => void openAlertDetail(alert.id)}
                    >
                      详情
                    </Button>
                    {alert.workflow_state === 'open' ? (
                      <Button
                        size="small"
                        onClick={() => void acknowledgeAlert(alert.id)}
                      >
                        确认
                      </Button>
                    ) : null}
                  </Space>
                ),
              },
            ]}
          />
          </div>
        </>
      )}
    </div>

      <EscalationModal
        open={escalationOpen}
        escalations={escalations}
        channels={escChannels}
        name={escName}
        scope={escScope}
        minutes={escMinutes}
        channelIds={escChannelIds}
        editingId={editingEscalationId}
        saving={savingEscalation}
        onNameChange={setEscName}
        onScopeChange={setEscScope}
        onMinutesChange={setEscMinutes}
        onChannelIdsChange={setEscChannelIds}
        onSave={() => void submitEscalation()}
        onReset={resetEscalationForm}
        onEdit={editEscalation}
        onRemove={(id) => void removeEscalation(id)}
        onClose={() => setEscalationOpen(false)}
      />
      <SourcesModal
        open={sourcesOpen}
        sources={sources}
        busyId={busySourceId}
        kind={sourceKind}
        name={sourceName}
        url={sourceUrl}
        token={sourceToken}
        queries={sourceQueries}
        instanceMap={sourceInstanceMap}
        editingId={editingSourceId}
        saving={savingSource}
        testText={sourceTestText}
        onKindChange={(value) => resetSourceForm(value)}
        onNameChange={setSourceName}
        onUrlChange={setSourceUrl}
        onTokenChange={setSourceToken}
        onQueriesChange={setSourceQueries}
        onInstanceMapChange={setSourceInstanceMap}
        onSave={() => void submitSource()}
        onReset={() => resetSourceForm()}
        onTest={(id) => void testSource(id)}
        onSync={(id) => void syncSource(id)}
        onEdit={editSource}
        onRemove={(id) => void removeSource(id)}
        onClose={() => setSourcesOpen(false)}
      />
      <AlertRulesModal
        open={ruleListOpen}
        rules={rules}
        onClose={() => setRuleListOpen(false)}
        onCreate={openCreateRule}
        onExport={() => void exportRules()}
        onImport={() => setRuleImportOpen(true)}
        onReset={() => void resetRules()}
        onEdit={openEditRule}
        onToggle={(rule, checked) => void toggleRule(rule, checked)}
        onRemove={(rule) => void removeRule(rule)}
      />
      <AlertRuleEditorModal
        open={ruleEditOpen}
        editing={editingRule}
        form={ruleForm}
        saving={ruleSaving}
        resources={resources}
        onOk={() => void saveRule()}
        onCancel={() => setRuleEditOpen(false)}
      />
      <AlertRuleImportModal
        open={ruleImportOpen}
        text={ruleImportText}
        replace={ruleImportReplace}
        importing={ruleImporting}
        onTextChange={setRuleImportText}
        onReplaceChange={setRuleImportReplace}
        onOk={() => void importRules()}
        onCancel={() => setRuleImportOpen(false)}
      />
      <AlertDetailModal
        open={alertDetailOpen}
        detail={alertDetail}
        onWorkflow={(state) => void setAlertWorkflow(state)}
        onOpenSession={onOpenSession}
        onExit={onClose}
        onClose={() => setAlertDetailOpen(false)}
      />
      <TrendModal
        open={trendOpen}
        server={trendServer}
        data={trendData}
        loading={trendLoading}
        metric={trendMetric}
        bucket={trendBucket}
        hours={trendHours}
        onMetricChange={setTrendMetric}
        onBucketChange={setTrendBucket}
        onHoursChange={setTrendHours}
        onReload={(server, metric, bucket, hours) =>
          void loadTrend(server, metric, bucket, hours)
        }
        onClose={() => setTrendOpen(false)}
      />
    </>
  )
})
