import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd'
import { ReloadOutlined, PlusOutlined } from '@ant-design/icons'

import { WikiDocsPanel } from './WikiDocsPanel'
import { DataSourceSection } from './DataSourceSection'
import { ChangeSection } from './ChangeSection'
import { RemediationSection } from './RemediationSection'
import { AgentSection } from './AgentSection'

import {
  api,
  type OpsActionPayload,
  type NotificationChannelInfo,
  type OpsAlertDetail,
  type OpsAlertEscalationInfo,
  type OpsAlertInfo,
  type OpsAlertRuleInfo,
  type OpsAlertRulePayload,
  type OpsBackupInfo,
  type OpsBackupRuleInfo,
  type OpsBackupRulePayload,
  type OpsCapacity,
  type OpsCapacitySeries,
  type OpsCheckCoverage,
  type OpsCheckRuleInfo,
  type OpsCheckRulePayload,
  type OpsCleanupPlan,
  type OpsFindingDetail,
  type OpsFindingExceptionInfo,
  type OpsFindingInfo,
  type OpsFindingStatus,
  type OpsJobInfo,
  type OpsMetricInfo,
  type OpsMetricTrend,
  type OpsMonitorSourceInfo,
  type OpsMonitoringInfo,
  type OpsReport,
  type OpsReportPeriod,
  type OpsResourceInfo,
  type OpsServerMonitoring,
  type OpsWikiPageDetail,
  type OpsWikiPageInfo,
  type ServerTargetInfo,
  type WorkspaceInfo,
} from '../api'
import { formatTime } from '../status'

const { Text } = Typography

interface Props {
  open: boolean
  onClose: () => void
  workspaces: WorkspaceInfo[]
  defaultWorkspaceId: string | null
  projects: ServerTargetInfo[]
  onOpenSession?: (sessionId: string) => void | Promise<void>
}

function statusColor(status: string) {
  if (status === 'succeeded') return 'green'
  if (status === 'failed') return 'red'
  if (status === 'partial') return 'orange'
  if (status === 'running') return 'blue'
  return 'default'
}

function formatDuration(seconds: number | null | undefined) {
  if (seconds === null || seconds === undefined) return '—'
  const total = Math.round(seconds)
  if (total < 60) return `${total}s`
  if (total < 3600) return `${Math.floor(total / 60)}m${total % 60}s`
  return `${Math.floor(total / 3600)}h${Math.floor((total % 3600) / 60)}m`
}

function capacityStatusColor(status: string) {
  if (status === 'exceeded') return 'red'
  if (status === 'forecast') return 'orange'
  if (status === 'low_confidence') return 'gold'
  if (status === 'stable') return 'green'
  if (status === 'no_forecast') return 'blue'
  return 'default'
}

const METRIC_OPTIONS = [
  { value: 'cpu.percent', label: 'CPU 使用率 (%)' },
  { value: 'memory.percent', label: '内存使用率 (%)' },
  { value: 'disk.percent', label: '磁盘使用率 (%)' },
  { value: 'load.1', label: '负载 1 分钟' },
  { value: 'services.failed_count', label: '失败服务数' },
  { value: 'sample.failed', label: '采样失败（不可达）' },
]

const TREND_METRIC_OPTIONS = METRIC_OPTIONS.filter(
  (item) => item.value !== 'disk.percent',
)

const SEVERITY_OPTIONS = [
  { value: 'info', label: '提示' },
  { value: 'warning', label: '警告' },
  { value: 'critical', label: '严重' },
]

const CHECK_CATEGORY_OPTIONS = [
  { value: 'security_baseline', label: '安全基线' },
  { value: 'fault_sign', label: '故障征兆' },
  { value: 'anomaly', label: '异常行为' },
  { value: 'virus', label: '病毒特征' },
]

const CHECK_TYPE_OPTIONS = [
  { value: 'ssh_option', label: 'SSH 配置项' },
  { value: 'empty_passwords', label: '空密码账号' },
  { value: 'file_mode', label: '文件权限' },
  { value: 'sudoers_nopasswd', label: 'sudo 免密' },
  { value: 'authorized_keys_mode', label: 'authorized_keys 权限' },
  { value: 'cron_mode', label: '计划任务权限' },
  { value: 'world_writable', label: '全局可写目录' },
  { value: 'suid_paths', label: '可写目录 SUID' },
  { value: 'public_ports', label: '公网端口暴露' },
  { value: 'sysctl', label: '内核参数' },
  { value: 'firewall_active', label: '防火墙状态' },
  { value: 'selinux', label: 'SELinux 状态' },
  { value: 'service_active', label: '服务运行状态' },
  { value: 'ntp_synced', label: '时间同步' },
  { value: 'docker_socket', label: 'Docker Socket 权限' },
  { value: 'root_history', label: 'root 命令历史' },
  { value: 'ld_preload', label: 'LD_PRELOAD 注入' },
  { value: 'tmp_exec', label: '临时目录可执行文件' },
  { value: 'tmp_hidden', label: '临时目录隐藏文件' },
  { value: 'disk_usage', label: '磁盘使用率' },
  { value: 'inode_usage', label: 'inode 使用率' },
  { value: 'failed_services', label: '失败服务' },
  { value: 'oom_events', label: 'OOM 事件' },
  { value: 'zombie_processes', label: '僵尸进程' },
  { value: 'swap_usage', label: 'Swap 使用率' },
  { value: 'memory_usage', label: '内存使用率' },
  { value: 'load_high', label: '系统负载' },
  { value: 'readonly_mounts', label: '只读文件系统' },
  { value: 'uptime_low', label: '近期重启' },
  { value: 'miner_process', label: '挖矿/扫描进程' },
  { value: 'miner_files', label: '挖矿文件' },
  { value: 'suspicious_cron', label: '可疑计划任务' },
]

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error((await response.text()) || `HTTP ${response.status}`)
  }
  return response.text()
}

export function OpsDrawer({
  open,
  onClose,
  workspaces,
  defaultWorkspaceId,
  projects,
  onOpenSession,
}: Props) {
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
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
  const [tab, setTab] = useState('wiki')
  const [resources, setResources] = useState<OpsResourceInfo[]>([])
  const [pages, setPages] = useState<OpsWikiPageInfo[]>([])
  const [selectedPage, setSelectedPage] = useState<string | null>(null)
  const [pageDetail, setPageDetail] = useState<OpsWikiPageDetail | null>(null)
  const [note, setNote] = useState('')
  const [jobs, setJobs] = useState<OpsJobInfo[]>([])
  const [backupServer, setBackupServer] = useState<string | null>(null)
  const [backupPath, setBackupPath] = useState('')
  const [backups, setBackups] = useState<OpsBackupInfo[]>([])
  const [backupRules, setBackupRules] = useState<OpsBackupRuleInfo[]>([])
  const [backupRuleListOpen, setBackupRuleListOpen] = useState(false)
  const [backupRuleEditOpen, setBackupRuleEditOpen] = useState(false)
  const [editingBackupRule, setEditingBackupRule] =
    useState<OpsBackupRuleInfo | null>(null)
  const [backupRuleSaving, setBackupRuleSaving] = useState(false)
  const [backupRuleForm] = Form.useForm()
  const [diffOpen, setDiffOpen] = useState(false)
  const [diffText, setDiffText] = useState('')
  const [cleanupPlan, setCleanupPlan] = useState<OpsCleanupPlan | null>(null)
  const [cleanupPlanOpen, setCleanupPlanOpen] = useState(false)
  const [wikiSearch, setWikiSearch] = useState('')
  const [wikiResults, setWikiResults] = useState<OpsWikiPageInfo[] | null>(null)
  const [versionOpen, setVersionOpen] = useState(false)
  const [versionContent, setVersionContent] = useState<string | null>(null)
  const [monitoring, setMonitoring] = useState<OpsMonitoringInfo | null>(null)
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
  const [checkCoverage, setCheckCoverage] = useState<OpsCheckCoverage | null>(null)
  const [findings, setFindings] = useState<OpsFindingInfo[]>([])
  const [checkLoading, setCheckLoading] = useState(false)
  const [checkScanning, setCheckScanning] = useState(false)
  const [findingStatusFilter, setFindingStatusFilter] = useState('active')
  const [findingSeverityFilter, setFindingSeverityFilter] = useState<string | undefined>()
  const [findingCategoryFilter, setFindingCategoryFilter] = useState<string | undefined>()
  const [findingServerFilter, setFindingServerFilter] = useState<string | undefined>()
  const [findingDetail, setFindingDetail] = useState<OpsFindingDetail | null>(null)
  const [findingDetailOpen, setFindingDetailOpen] = useState(false)
  const [checkRules, setCheckRules] = useState<OpsCheckRuleInfo[]>([])
  const [checkRuleOpen, setCheckRuleOpen] = useState(false)
  const [checkRuleEditOpen, setCheckRuleEditOpen] = useState(false)
  const [editingCheckRule, setEditingCheckRule] = useState<OpsCheckRuleInfo | null>(null)
  const [checkRuleSaving, setCheckRuleSaving] = useState(false)
  const [checkRuleForm] = Form.useForm()
  const [checkRuleImportOpen, setCheckRuleImportOpen] = useState(false)
  const [checkRuleImportText, setCheckRuleImportText] = useState('')
  const [checkRuleImportReplace, setCheckRuleImportReplace] = useState(false)
  const [checkRuleImporting, setCheckRuleImporting] = useState(false)
  const [exceptionTarget, setExceptionTarget] = useState<OpsFindingInfo | null>(null)
  const [exceptionReason, setExceptionReason] = useState('')
  const [exceptionDays, setExceptionDays] = useState<number>(30)
  const [exceptionSaving, setExceptionSaving] = useState(false)
  const [exceptionList, setExceptionList] = useState<OpsFindingExceptionInfo[]>([])
  const [exceptionListOpen, setExceptionListOpen] = useState(false)
  const [reportPeriod, setReportPeriod] = useState<OpsReportPeriod>('daily')
  const [reportTimezone, setReportTimezone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  )
  const [report, setReport] = useState<OpsReport | null>(null)
  const [reportLoading, setReportLoading] = useState(false)
  const [capacityMetric, setCapacityMetric] = useState('disk.percent')
  const [capacityDays, setCapacityDays] = useState(30)
  const [capacityThreshold, setCapacityThreshold] = useState<number | null>(null)
  const [capacity, setCapacity] = useState<OpsCapacity | null>(null)
  const [capacityLoading, setCapacityLoading] = useState(false)
  const [ruleForm] = Form.useForm()
  const [loading, setLoading] = useState(false)
  const [jobLoading, setJobLoading] = useState(false)
  const [aiGenerating, setAiGenerating] = useState(false)
  const [actionLoading, setActionLoading] = useState(false)
  const [pendingAction, setPendingAction] = useState<{
    approvalId: string
    summary: string
    action: OpsActionPayload['action']
  } | null>(null)

  useEffect(() => {
    if (!open) return
    setWorkspaceId((current) => current || defaultWorkspaceId || workspaces[0]?.id || null)
  }, [open, defaultWorkspaceId, workspaces])

  const loadWorkspace = useCallback(async () => {
    if (!workspaceId) {
      setResources([])
      setPages([])
      setJobs([])
      return
    }
    setLoading(true)
    try {
      const [nextResources, nextPages, nextJobs] = await Promise.all([
        api.listProjectResources(workspaceId),
        api.listWikiPages(workspaceId),
        api.listJobs(workspaceId, 20),
      ])
      setResources(nextResources)
      setPages(nextPages)
      setJobs(nextJobs)
      setBackupServer(
        (current) => current || nextResources[0]?.resource_id || null,
      )
      setSelectedPage((current) => {
        if (current && !nextPages.some((item) => item.id === current)) {
          setPageDetail(null)
          return null
        }
        return current
      })
    } catch (error) {
      message.error(`加载运维数据失败：${String(error)}`)
    } finally {
      setLoading(false)
    }
  }, [workspaceId])

  const loadMonitoring = useCallback(async () => {
    if (!workspaceId) {
      setMonitoring(null)
      return
    }
    setMonitoringLoading(true)
    try {
      setMonitoring(await api.getMonitoring(workspaceId))
    } catch (error) {
      message.error(`加载监控失败：${String(error)}`)
    } finally {
      setMonitoringLoading(false)
    }
  }, [workspaceId])

  useEffect(() => {
    if (open && tab === 'monitoring') void loadMonitoring()
  }, [open, tab, loadMonitoring])

  useEffect(() => {
    if (open) void loadWorkspace()
  }, [open, loadWorkspace])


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

  const loadCheckData = useCallback(async () => {
    if (!workspaceId) {
      setCheckCoverage(null)
      setFindings([])
      setCheckRules([])
      return
    }
    setCheckLoading(true)
    try {
      const [coverage, nextRules, nextFindings] = await Promise.all([
        api.getCheckCoverage(workspaceId),
        api.listCheckRules(workspaceId),
        api.listFindings(workspaceId, {
          status: findingStatusFilter || undefined,
          severity: findingSeverityFilter,
          category: findingCategoryFilter,
          server_id: findingServerFilter,
        }),
      ])
      setCheckCoverage(coverage)
      setCheckRules(nextRules)
      setFindings(nextFindings)
    } catch (error) {
      message.error(`加载巡检数据失败：${String(error)}`)
    } finally {
      setCheckLoading(false)
    }
  }, [
    workspaceId,
    findingStatusFilter,
    findingSeverityFilter,
    findingCategoryFilter,
    findingServerFilter,
  ])

  useEffect(() => {
    if (open && tab === 'checks') void loadCheckData()
  }, [open, tab, loadCheckData])

  const loadReport = useCallback(async () => {
    if (!workspaceId) {
      setReport(null)
      return
    }
    setReportLoading(true)
    try {
      setReport(await api.getReport(workspaceId, reportPeriod, reportTimezone))
    } catch (error) {
      message.error(`加载报表失败：${String(error)}`)
    } finally {
      setReportLoading(false)
    }
  }, [workspaceId, reportPeriod, reportTimezone])

  const loadCapacity = useCallback(async () => {
    if (!workspaceId) {
      setCapacity(null)
      return
    }
    setCapacityLoading(true)
    try {
      setCapacity(
        await api.getCapacity(workspaceId, {
          metric: capacityMetric,
          days: capacityDays,
          threshold: capacityThreshold,
        }),
      )
    } catch (error) {
      message.error(`加载容量预测失败：${String(error)}`)
    } finally {
      setCapacityLoading(false)
    }
  }, [workspaceId, capacityMetric, capacityDays, capacityThreshold])

  useEffect(() => {
    if (open && tab === 'reports') {
      void loadReport()
      void loadCapacity()
    }
  }, [open, tab, loadReport, loadCapacity])

  const downloadText = (content: string, filename: string, type: string) => {
    const blob = new Blob([content], { type })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
    URL.revokeObjectURL(url)
  }

  const exportReport = async (format: 'markdown' | 'csv') => {
    if (!workspaceId) return
    try {
      const content = await fetchText(
        `/api/ops/projects/${encodeURIComponent(workspaceId)}/reports/export?${new URLSearchParams(
          { period: reportPeriod, timezone: reportTimezone, format },
        ).toString()}`,
      )
      downloadText(
        content,
        `ops-report-${reportPeriod}.${format === 'csv' ? 'csv' : 'md'}`,
        format === 'csv'
          ? 'text/csv;charset=utf-8'
          : 'text/markdown;charset=utf-8',
      )
    } catch (error) {
      message.error(`导出报表失败：${String(error)}`)
    }
  }

  const exportCapacity = async () => {
    if (!workspaceId) return
    try {
      const params = new URLSearchParams({
        metric: capacityMetric,
        days: String(capacityDays),
      })
      if (capacityThreshold !== null) {
        params.set('threshold', String(capacityThreshold))
      }
      const content = await fetchText(
        `/api/ops/projects/${encodeURIComponent(workspaceId)}/capacity/export?${params.toString()}`,
      )
      downloadText(
        content,
        `ops-capacity-${capacityMetric.replace(/\./g, '-')}.md`,
        'text/markdown;charset=utf-8',
      )
    } catch (error) {
      message.error(`导出容量预测失败：${String(error)}`)
    }
  }

  const runCheckScan = async () => {
    if (!workspaceId) return
    setCheckScanning(true)
    try {
      const job = await api.scanChecks(
        workspaceId,
        resources.map((item) => item.resource_id),
      )
      message.success(`巡检任务已创建：${job.id.slice(0, 8)}`)
      await loadCheckData()
    } catch (error) {
      message.error(`创建巡检任务失败：${String(error)}`)
    } finally {
      setCheckScanning(false)
    }
  }

  const setFindingState = async (
    finding: OpsFindingInfo,
    state: OpsFindingStatus,
  ) => {
    try {
      await api.updateFindingWorkflow(finding.id, state)
      await loadCheckData()
    } catch (error) {
      message.error(`更新隐患状态失败：${String(error)}`)
    }
  }

  const openFinding = async (finding: OpsFindingInfo) => {
    try {
      setFindingDetail(await api.getFinding(finding.id))
      setFindingDetailOpen(true)
    } catch (error) {
      message.error(`读取隐患详情失败：${String(error)}`)
    }
  }

  const openException = (finding: OpsFindingInfo) => {
    setExceptionTarget(finding)
    setExceptionReason('')
    setExceptionDays(30)
  }

  const submitException = async () => {
    if (!exceptionTarget) return
    const reason = exceptionReason.trim()
    if (!reason) {
      message.warning('请填写例外原因')
      return
    }
    setExceptionSaving(true)
    try {
      const expiresAt =
        exceptionDays > 0
          ? new Date(Date.now() + exceptionDays * 86_400_000).toISOString()
          : null
      await api.createFindingException(exceptionTarget.id, {
        reason,
        expires_at: expiresAt,
      })
      message.success('已加入例外，后续巡检不再告警')
      setExceptionTarget(null)
      await loadCheckData()
    } catch (error) {
      message.error(`创建例外失败：${String(error)}`)
    } finally {
      setExceptionSaving(false)
    }
  }

  const openExceptionList = async () => {
    if (!workspaceId) return
    setExceptionListOpen(true)
    try {
      setExceptionList(await api.listFindingExceptions(workspaceId))
    } catch (error) {
      message.error(`加载例外失败：${String(error)}`)
    }
  }

  const removeException = async (exception: OpsFindingExceptionInfo) => {
    try {
      await api.deleteFindingException(exception.id)
      message.success('例外已删除，隐患将重新参与巡检')
      setExceptionList(await api.listFindingExceptions(workspaceId as string))
      await loadCheckData()
    } catch (error) {
      message.error(`删除例外失败：${String(error)}`)
    }
  }

  const openCheckRuleEditor = (rule?: OpsCheckRuleInfo) => {
    setEditingCheckRule(rule || null)
    checkRuleForm.resetFields()
    checkRuleForm.setFieldsValue({
      name: rule?.name || '',
      category: rule?.category || 'security_baseline',
      severity: rule?.severity || 'warning',
      check_type: rule?.check_type || 'disk_usage',
      params: JSON.stringify(rule?.params ?? {}, null, 2),
      description: rule?.description || '',
      remediation: rule?.remediation || '',
      enabled: rule?.enabled ?? true,
      heavy: rule?.heavy ?? false,
    })
    setCheckRuleEditOpen(true)
  }

  const saveCheckRule = async () => {
    if (!workspaceId) return
    try {
      const values = (await checkRuleForm.validateFields()) as {
        name: string
        category: string
        severity: string
        check_type: string
        params?: string
        description?: string
        remediation?: string
        enabled: boolean
        heavy: boolean
      }
      let params: Record<string, unknown> = {}
      try {
        params = values.params ? JSON.parse(values.params) : {}
      } catch {
        message.error('params 必须是合法 JSON 对象')
        return
      }
      if (!params || Array.isArray(params) || typeof params !== 'object') {
        message.error('params 必须是 JSON 对象')
        return
      }
      setCheckRuleSaving(true)
      const payload: OpsCheckRulePayload = {
        name: values.name,
        category: values.category as OpsCheckRulePayload['category'],
        severity: values.severity as OpsCheckRulePayload['severity'],
        check_type: values.check_type,
        params,
        description: values.description || null,
        remediation: values.remediation || null,
        enabled: values.enabled,
        heavy: values.heavy,
        workspace_id: editingCheckRule?.workspace_id ?? workspaceId,
        server_id: editingCheckRule?.server_id ?? null,
      }
      if (editingCheckRule) {
        await api.updateCheckRule(editingCheckRule.id, payload)
        message.success('巡检规则已更新')
      } else {
        await api.createCheckRule(payload)
        message.success('巡检规则已创建')
      }
      setCheckRuleEditOpen(false)
      await loadCheckData()
    } catch (error) {
      if (error instanceof Error) {
        message.error(`保存巡检规则失败：${error.message}`)
      }
    } finally {
      setCheckRuleSaving(false)
    }
  }

  const toggleCheckRule = async (rule: OpsCheckRuleInfo, enabled: boolean) => {
    try {
      await api.updateCheckRule(rule.id, { enabled })
      await loadCheckData()
    } catch (error) {
      message.error(`更新巡检规则失败：${String(error)}`)
    }
  }

  const removeCheckRule = async (rule: OpsCheckRuleInfo) => {
    try {
      await api.deleteCheckRule(rule.id)
      message.success('巡检规则已删除')
      await loadCheckData()
    } catch (error) {
      message.error(`删除巡检规则失败：${String(error)}`)
    }
  }

  const exportCheckRules = async () => {
    try {
      const data = await api.exportCheckRules(workspaceId || undefined)
      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: 'application/json;charset=utf-8',
      })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'check-rules.json'
      link.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      message.error(`导出巡检规则失败：${String(error)}`)
    }
  }

  const importCheckRules = async () => {
    if (!workspaceId) return
    try {
      const parsed = JSON.parse(checkRuleImportText)
      const list = Array.isArray(parsed) ? parsed : parsed.rules
      if (!Array.isArray(list)) {
        throw new Error('JSON 需要是规则数组或 { rules: [...] }')
      }
      setCheckRuleImporting(true)
      const result = await api.importCheckRules({
        workspace_id: workspaceId,
        replace: checkRuleImportReplace,
        rules: list,
      })
      message.success(`已导入 ${result.created} 条巡检规则`)
      setCheckRuleImportOpen(false)
      setCheckRuleImportText('')
      await loadCheckData()
    } catch (error) {
      message.error(`导入巡检规则失败：${String(error)}`)
    } finally {
      setCheckRuleImporting(false)
    }
  }

  const resetCheckRules = async () => {
    if (!workspaceId) return
    try {
      const result = await api.resetCheckRules(workspaceId)
      message.success(`已恢复默认规则，删除 ${result.deleted} 条自定义规则`)
      await loadCheckData()
    } catch (error) {
      message.error(`恢复默认巡检规则失败：${String(error)}`)
    }
  }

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

  useEffect(() => {
    if (!selectedPage) {
      setPageDetail(null)
      return
    }
    let alive = true
    api
      .getWikiPage(selectedPage)
      .then((detail) => {
        if (alive) {
          setPageDetail(detail)
          setNote(detail.note_md || '')
        }
      })
      .catch((error) => message.error(`读取 Wiki 页面失败：${String(error)}`))
    return () => {
      alive = false
    }
  }, [selectedPage])

  const submitScan = async (serverId?: string) => {
    if (!workspaceId) return
    setJobLoading(true)
    try {
      await api.scanProject(workspaceId, {
        servers: serverId ? [serverId] : [],
        mode: 'quick',
      })
      message.success('已提交只读采集任务')
      await loadWorkspace()
      setTab('jobs')
    } catch (error) {
      message.error(`提交任务失败：${String(error)}`)
    } finally {
      setJobLoading(false)
    }
  }

  const generateAiManual = () => {
    if (!workspaceId) return
    Modal.confirm({
      title: '生成 AI 运维手册？',
      content:
        '将调用当前默认模型，基于已采集事实生成项目级和每台服务器的 AI 手册。内容会标注证据与推断，并消耗模型额度。',
      okText: '开始生成',
      cancelText: '取消',
      onOk: async () => {
        setAiGenerating(true)
        try {
          const job = await api.generateAiWiki(workspaceId, { servers: [] })
          message.success('已提交 AI 手册生成任务')
          let finished = false
          for (let attempt = 0; attempt < 60; attempt += 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 3000))
            try {
              const jobs = await api.listJobs(workspaceId, 20)
              const current = jobs.find((item) => item.id === job.id)
              if (
                current &&
                ['succeeded', 'partial', 'failed'].includes(current.status)
              ) {
                finished = true
                if (current.status === 'failed') {
                  message.error(`AI 手册生成失败：${current.error || '未知错误'}`)
                } else if (current.status === 'partial') {
                  message.warning('AI 手册部分生成完成，请在任务页查看失败项')
                } else {
                  message.success('AI 运维手册已生成')
                }
                break
              }
            } catch {
              // 单次轮询失败不影响生成任务，继续等待
            }
          }
          if (!finished) {
            message.info('AI 手册仍在生成，稍后可在任务页查看结果')
          }
          await loadWorkspace()
        } catch (error) {
          message.error(`提交 AI 手册任务失败：${String(error)}`)
        } finally {
          setAiGenerating(false)
        }
      },
    })
  }

  const addResource = async (serverId: string) => {
    if (!workspaceId) return
    try {
      await api.addProjectResource(workspaceId, { server_id: serverId })
      message.success('已加入项目，快扫任务已提交')
      await loadWorkspace()
      setTab('jobs')
    } catch (error) {
      message.error(`添加服务器失败：${String(error)}`)
    }
  }

  const saveNote = async () => {
    if (!pageDetail) return
    try {
      await api.updateWikiNote(pageDetail.id, note)
      message.success('备注已保存')
      const detail = await api.getWikiPage(pageDetail.id)
      setPageDetail(detail)
    } catch (error) {
      message.error(`保存备注失败：${String(error)}`)
    }
  }

  const loadBackups = async () => {
    if (!workspaceId || !backupServer || !backupPath.trim()) {
      setBackups([])
      return
    }
    try {
      setBackups(await api.listBackups(workspaceId, backupServer, backupPath.trim()))
    } catch (error) {
      message.error(`加载备份失败：${String(error)}`)
    }
  }

  const createBackup = () => {
    if (!backupPath.trim()) {
      message.warning('请先填写远程文件路径')
      return
    }
    void requestAction({ action: 'backup', path: backupPath.trim() })
  }

  const toggleBackupPin = async (record: OpsBackupInfo) => {
    try {
      await api.pinBackup(record.id, !record.pinned)
      message.success(record.pinned ? '已取消 pin' : '已 pin 备份')
      await loadBackups()
    } catch (error) {
      message.error(`更新 pin 失败：${String(error)}`)
    }
  }

  const openBackupDiff = async (record: OpsBackupInfo) => {
    try {
      setDiffText(
        await fetchText(`/api/ops/backups/${encodeURIComponent(record.id)}/diff`),
      )
      setDiffOpen(true)
    } catch (error) {
      message.error(`读取 diff 失败：${String(error)}`)
    }
  }

  const openCleanupPlan = async () => {
    if (!workspaceId || !backupServer || !backupPath.trim()) {
      message.warning('请先选择服务器并填写路径')
      return
    }
    try {
      setCleanupPlan(
        await api.getBackupCleanupPlan(
          workspaceId,
          backupServer,
          backupPath.trim(),
        ),
      )
      setCleanupPlanOpen(true)
    } catch (error) {
      message.error(`读取清理计划失败：${String(error)}`)
    }
  }

  const loadBackupRules = async () => {
    try {
      setBackupRules(await api.listBackupRules(workspaceId || undefined))
    } catch (error) {
      message.error(`加载备份规则失败：${String(error)}`)
    }
  }

  const openBackupRules = () => {
    setBackupRuleListOpen(true)
    void loadBackupRules()
  }

  const openCreateBackupRule = () => {
    setEditingBackupRule(null)
    backupRuleForm.resetFields()
    backupRuleForm.setFieldsValue({
      kind: 'auto',
      destination: 'auto',
      retention_versions: 10,
      retention_days: 30,
      priority: 100,
      enabled: true,
    })
    setBackupRuleEditOpen(true)
  }

  const openEditBackupRule = (rule: OpsBackupRuleInfo) => {
    setEditingBackupRule(rule)
    backupRuleForm.setFieldsValue({
      server_id: rule.server_id,
      path_glob: rule.path_glob,
      kind: rule.kind,
      destination: rule.destination,
      retention_versions: rule.retention_versions,
      retention_days: rule.retention_days,
      priority: rule.priority,
      enabled: rule.enabled,
    })
    setBackupRuleEditOpen(true)
  }

  const saveBackupRule = async () => {
    try {
      const values = (await backupRuleForm.validateFields()) as OpsBackupRulePayload
      setBackupRuleSaving(true)
      if (editingBackupRule) {
        await api.updateBackupRule(editingBackupRule.id, values)
        message.success('备份规则已更新')
      } else {
        await api.createBackupRule({ ...values, workspace_id: workspaceId })
        message.success('备份规则已创建')
      }
      setBackupRuleEditOpen(false)
      await loadBackupRules()
    } catch (error) {
      if (error instanceof Error) {
        message.error(`保存备份规则失败：${error.message}`)
      }
    } finally {
      setBackupRuleSaving(false)
    }
  }

  const toggleBackupRule = async (rule: OpsBackupRuleInfo, enabled: boolean) => {
    try {
      await api.updateBackupRule(rule.id, { enabled })
      await loadBackupRules()
    } catch (error) {
      message.error(`更新备份规则失败：${String(error)}`)
    }
  }

  const removeBackupRule = async (rule: OpsBackupRuleInfo) => {
    try {
      await api.deleteBackupRule(rule.id)
      message.success('备份规则已删除')
      await loadBackupRules()
    } catch (error) {
      message.error(`删除备份规则失败：${String(error)}`)
    }
  }

  const searchWiki = async () => {
    if (!workspaceId || !wikiSearch.trim()) {
      setWikiResults(null)
      return
    }
    try {
      setWikiResults(await api.searchWiki(workspaceId, wikiSearch.trim()))
    } catch (error) {
      message.error(`搜索 Wiki 失败：${String(error)}`)
    }
  }

  const exportWiki = async () => {
    if (!pageDetail) return
    try {
      const content = await fetchText(
        `/api/ops/wiki/pages/${encodeURIComponent(pageDetail.id)}/export`,
      )
      const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${pageDetail.title.replace(/[\\/:*?"<>|]/g, ' ')}.md`
      link.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      message.error(`导出失败：${String(error)}`)
    }
  }

  const reloadPageDetail = async () => {
    if (!pageDetail) return
    try {
      setPageDetail(await api.getWikiPage(pageDetail.id))
    } catch (error) {
      message.error(`刷新 Wiki 页面失败：${String(error)}`)
    }
  }

  const viewVersion = async (version: number) => {
    if (!pageDetail) return
    try {
      const detail = await api.getWikiVersion(pageDetail.id, version)
      setVersionContent(detail.content_md)
    } catch (error) {
      message.error(`读取版本失败：${String(error)}`)
    }
  }

  const rollbackVersion = async (version: number) => {
    if (!pageDetail) return
    try {
      await api.rollbackWikiVersion(pageDetail.id, version)
      message.success(`已恢复到 v${version}`)
      setVersionContent(null)
      await reloadPageDetail()
      await loadWorkspace()
    } catch (error) {
      message.error(`恢复版本失败：${String(error)}`)
    }
  }

  const pinVersion = async (version: number, pinned: boolean) => {
    if (!pageDetail) return
    try {
      await api.pinWikiVersion(pageDetail.id, version, pinned)
      await reloadPageDetail()
    } catch (error) {
      message.error(`更新版本 pin 失败：${String(error)}`)
    }
  }

  const requestAction = async (
    payload: Pick<OpsActionPayload, 'action' | 'backup_id' | 'path'>,
  ) => {
    if (!workspaceId || !backupServer) {
      message.warning('请先选择项目和服务器')
      return
    }
    try {
      const result = await api.requestOpsAction({
        workspace_id: workspaceId,
        server_id: backupServer,
        ...payload,
      })
      setPendingAction({
        approvalId: result.approval.id,
        summary: result.summary,
        action: payload.action,
      })
    } catch (error) {
      message.error(`发起操作失败：${String(error)}`)
    }
  }

  const confirmAction = async () => {
    if (!pendingAction) return
    setActionLoading(true)
    try {
      await api.decideApproval(pendingAction.approvalId, 'approved')
      const result = await api.executeOpsAction(pendingAction.approvalId)
      if (result.ok) {
        message.success(result.content.slice(0, 240) || '操作已完成')
      } else {
        message.error(result.content.slice(0, 500) || '操作失败')
      }
    } catch (error) {
      message.error(`执行操作失败：${String(error)}`)
    } finally {
      setActionLoading(false)
      setPendingAction(null)
      await loadBackups()
    }
  }

  const cancelAction = async () => {
    if (!pendingAction) return
    const approvalId = pendingAction.approvalId
    setPendingAction(null)
    try {
      await api.decideApproval(approvalId, 'rejected')
    } catch (error) {
      message.error(`取消审批失败：${String(error)}`)
    }
  }

  const actionTitle =
    pendingAction?.action === 'backup'
      ? '确认创建备份'
      : pendingAction?.action === 'restore'
        ? '确认恢复备份'
        : pendingAction?.action === 'delete'
          ? '确认删除备份'
          : '确认清理过期备份'

  const availableProjects = projects.filter(
    (item) =>
      item.enabled !== false &&
      !item.jump_only &&
      !resources.some((resource) => resource.resource_id === item.alias),
  )

  const wikiContent = (
    <WikiDocsPanel
      workspaceId={workspaceId}
      pages={pages}
      resources={resources}
      selectedPageId={selectedPage}
      pageDetail={pageDetail}
      note={note}
      searchValue={wikiSearch}
      searchResults={wikiResults}
      refreshing={loading}
      aiGenerating={aiGenerating}
      onSearchValue={setWikiSearch}
      onSearch={() => void searchWiki()}
      onClearSearch={() => setWikiResults(null)}
      onSelectPage={setSelectedPage}
      onNoteChange={setNote}
      onSaveNote={() => void saveNote()}
      onExport={() => void exportWiki()}
      onOpenVersions={() => setVersionOpen(true)}
      onReload={() => void loadWorkspace()}
      onGenerateAi={generateAiManual}
    />
  )

  const backupContent = (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="恢复/删除/清理会发起一次 Agent 工具审批；确认后执行并记录审计。"
      />
      <Space wrap>
        <Select
          style={{ width: 220 }}
          placeholder="选择服务器"
          value={backupServer || undefined}
          onChange={setBackupServer}
          options={resources.map((item) => ({
            value: item.resource_id,
            label: item.role ? `${item.resource_id} · ${item.role}` : item.resource_id,
          }))}
        />
        <Input
          style={{ width: 360 }}
          placeholder="远程文件绝对路径，例如 /opt/app/app.jar"
          value={backupPath}
          onChange={(event) => setBackupPath(event.target.value)}
        />
        <Button onClick={() => void loadBackups()}>查询版本</Button>
        <Button type="primary" disabled={!backupPath.trim()} onClick={createBackup}>
          创建备份
        </Button>
        <Button disabled={!backupPath.trim()} onClick={() => void openCleanupPlan()}>
          预览清理
        </Button>
        <Button onClick={openBackupRules}>备份规则</Button>
      </Space>
      <Table<OpsBackupInfo>
        size="small"
        rowKey="id"
        dataSource={backups}
        pagination={false}
        columns={[
          { title: '版本', dataIndex: 'version', width: 80 },
          { title: '类型', dataIndex: 'kind', width: 90 },
          { title: '位置', dataIndex: 'destination', width: 100 },
          { title: '大小', dataIndex: 'size_bytes', render: (value) => `${Math.round(Number(value) / 1024)} KB` },
          { title: '状态', dataIndex: 'status', render: (value) => <Tag color={statusColor(value)}>{value}</Tag> },
          { title: '备份路径', dataIndex: 'backup_path', ellipsis: true },
          { title: '时间', dataIndex: 'created_at', render: (value) => (value ? formatTime(value) : '—') },
          {
            title: '操作',
            key: 'actions',
            width: 260,
            render: (_value, record) => (
              <Space size={0}>
                <Button
                  type="link"
                  size="small"
                  onClick={() => void openBackupDiff(record)}
                >
                  差异
                </Button>
                <Button
                  type="link"
                  size="small"
                  onClick={() => void toggleBackupPin(record)}
                >
                  {record.pinned ? '取消 pin' : 'Pin'}
                </Button>
                <Button
                  type="link"
                  size="small"
                  disabled={record.status !== 'verified'}
                  onClick={() =>
                    void requestAction({
                      action: 'restore',
                      backup_id: record.id,
                    })
                  }
                >
                  恢复
                </Button>
                <Button
                  type="link"
                  size="small"
                  danger
                  disabled={record.pinned}
                  onClick={() =>
                    void requestAction({
                      action: 'delete',
                      backup_id: record.id,
                    })
                  }
                >
                  删除
                </Button>
              </Space>
            ),
          },
        ]}
      />
    </Space>
  )

  const jobsContent = (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Space>
        <Button icon={<ReloadOutlined />} onClick={() => void loadWorkspace()}>刷新</Button>
        <Button type="primary" loading={jobLoading} onClick={() => void submitScan()}>
          采集全部服务器
        </Button>
      </Space>
      <Table<OpsJobInfo>
        size="small"
        rowKey="id"
        dataSource={jobs}
        pagination={false}
        columns={[
          { title: '类型', dataIndex: 'job_type', width: 120 },
          { title: '状态', dataIndex: 'status', width: 110, render: (value) => <Tag color={statusColor(value)}>{value}</Tag> },
          {
            title: '进度',
            dataIndex: 'progress',
            render: (value: Record<string, unknown>) =>
              value && value.planned ? `${value.done ?? 0}/${value.planned}` : '—',
          },
          { title: '创建时间', dataIndex: 'created_at', render: (value) => (value ? formatTime(value) : '—') },
          { title: '错误', dataIndex: 'error', ellipsis: true },
        ]}
      />
    </Space>
  )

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

  const diskText = (server: OpsServerMonitoring) => {
    const disks = server.metrics.filter((item) => item.metric === 'disk.percent')
    return disks.length
      ? disks
          .map(
            (item) =>
              `${String(item.dimensions.mount || item.dimensions.mountpoint || '?')} ${Number(item.value).toFixed(0)}%`,
          )
          .join('；')
      : '—'
  }

  const monitoringContent = (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      {!monitoring ? (
        <Empty description="暂无监控数据" />
      ) : (
        <>
          {!monitoring.enabled && (
            <Alert
              type="warning"
              showIcon
              message="监控采样未启用"
              description="在 .env 设置 OPS_AGENT_MONITORING_ENABLED=1 后重启 Worker。"
            />
          )}
          <Space wrap>
            <Button
              icon={<ReloadOutlined />}
              loading={monitoringLoading}
              onClick={() => void loadMonitoring()}
            >
              刷新
            </Button>
            <Button
              type="primary"
              disabled={!monitoring.enabled}
              loading={monitoringLoading}
              onClick={() => void sampleMonitoring()}
            >
              立即采样
            </Button>
            <Button onClick={openRules}>规则</Button>
            <Button onClick={() => void openSources()}>数据源</Button>
            <Button onClick={() => void openEscalations()}>升级</Button>
            <Button onClick={() => void escalateNow()}>检查升级</Button>
            <Text type="secondary">
              阈值：
              {monitoring.rules
                .map(
                  (rule) =>
                    `${rule.name} ${rule.threshold}${rule.metric.endsWith('.percent') ? '%' : ''} × ${rule.consecutive}`,
                )
                .join('；') || '未配置'}
            </Text>
          </Space>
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
                render: (_, server) => diskText(server),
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
          <Text strong>活动告警</Text>
          <Table<OpsAlertInfo>
            size="small"
            rowKey="id"
            dataSource={monitoring.alerts}
            pagination={false}
            columns={[
              {
                title: '级别',
                dataIndex: 'severity',
                width: 90,
                render: (value) => (
                  <Tag color={value === 'critical' ? 'red' : 'orange'}>{value}</Tag>
                ),
              },
              { title: '服务器', dataIndex: 'server_id', width: 130 },
              {
                title: '规则',
                width: 180,
                render: (_, alert) => alert.rule_name || alert.metric,
              },
              {
                title: '指标',
                render: (_, alert) =>
                  `${alert.metric} ${
                    Object.keys(alert.dimensions || {}).length
                      ? JSON.stringify(alert.dimensions)
                      : ''
                  }`,
              },
              {
                title: '值/阈值',
                width: 120,
                render: (_, alert) =>
                  `${alert.value ?? '—'} / ${alert.threshold}`,
              },
              {
                title: '状态',
                width: 150,
                render: (_, alert) => (
                  <Space size={4}>
                    <Tag
                      color={
                        alert.condition_state === 'firing'
                          ? 'red'
                          : alert.condition_state === 'recovered'
                            ? 'green'
                            : 'default'
                      }
                    >
                      {alert.condition_state}
                    </Tag>
                    <Tag color={alert.workflow_state === 'open' ? 'blue' : 'default'}>
                      {alert.workflow_state}
                    </Tag>
                  </Space>
                ),
              },
              {
                title: '最近触发',
                width: 180,
                render: (_, alert) =>
                  alert.last_fired_at ? formatTime(alert.last_fired_at) : '—',
              },
              {
                title: '自动排查',
                width: 110,
                render: (_, alert) =>
                  alert.diagnostic_run_id ? (
                    <Tag color="purple" title={alert.diagnostic_run_id}>
                      已启动
                    </Tag>
                  ) : (
                    '—'
                  ),
              },
              {
                title: '操作',
                width: 150,
                render: (_, alert) => (
                  <Space size={4}>
                    <Button
                      size="small"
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
        </>
      )}
    </Space>
  )

  const reportsContent = (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="报表由指标、告警、隐患、备份与任务记录确定性聚合，不使用模型生成正文。"
        description="可用率按样本覆盖率估计；缺采不视为在线；MTTR 只统计有明确恢复时间的告警。"
      />
      <Space wrap>
        <Select
          style={{ width: 120 }}
          value={reportPeriod}
          onChange={(value) => setReportPeriod(value as OpsReportPeriod)}
          options={[
            { value: 'daily', label: '日报' },
            { value: 'weekly', label: '周报' },
            { value: 'monthly', label: '月报' },
          ]}
        />
        <Input
          style={{ width: 220 }}
          value={reportTimezone}
          onChange={(event) => setReportTimezone(event.target.value)}
          placeholder="时区，例如 Asia/Shanghai"
        />
        <Button icon={<ReloadOutlined />} loading={reportLoading} onClick={() => void loadReport()}>
          刷新
        </Button>
        <Button onClick={() => void exportReport('markdown')}>导出 Markdown</Button>
        <Button onClick={() => void exportReport('csv')}>导出 CSV</Button>
        {report ? <Text type="secondary">公式版本 {report.formula_version}</Text> : null}
      </Space>
      {report ? (
        <>
          <Space wrap size={[8, 8]}>
            <Tag color="blue">
              服务器 {report.coverage.servers_with_samples}/{report.coverage.servers}
            </Tag>
            <Tag>覆盖率 {(report.coverage.coverage_ratio * 100).toFixed(1)}%</Tag>
            <Tag>样本 {report.coverage.sample_count}</Tag>
            <Tag color={report.alerts.active_now ? 'red' : 'default'}>
              活动告警 {report.alerts.active_now}
            </Tag>
            <Tag>MTTR {formatDuration(report.alerts.mttr_seconds)}</Tag>
            <Tag color={report.findings.active_now ? 'orange' : 'default'}>
              活动隐患 {report.findings.active_now}
            </Tag>
            <Tag>备份 {report.backups.created}</Tag>
            <Tag>任务 {report.jobs.total}</Tag>
          </Space>
          {report.coverage.servers_missing.length ? (
            <Alert
              type="warning"
              showIcon
              message="部分服务器缺少样本"
              description={`缺采：${report.coverage.servers_missing.join('、')}。缺采不视为在线。`}
            />
          ) : null}
          <Text type="secondary">
            周期 {formatTime(report.start)} ~ {formatTime(report.end)} · 时区 {report.timezone}
          </Text>
          <Text strong>服务器覆盖与资源摘要</Text>
          <Table<OpsReport['servers'][number]>
            size="small"
            rowKey="server_id"
            dataSource={report.servers}
            pagination={false}
            columns={[
              { title: '服务器', dataIndex: 'server_id', width: 140 },
              {
                title: '样本/期望',
                width: 110,
                render: (_, item) => `${item.sample_count}/${item.expected_samples}`,
              },
              {
                title: '覆盖率',
                width: 100,
                render: (_, item) => `${(item.coverage_ratio * 100).toFixed(1)}%`,
              },
              {
                title: '最后采样',
                width: 170,
                render: (_, item) =>
                  item.last_sample_at ? formatTime(item.last_sample_at) : '未采样',
              },
              {
                title: '可用性',
                dataIndex: 'availability',
                width: 90,
                render: (value) => (
                  <Tag color={value === 'estimated' ? 'green' : 'default'}>
                    {value === 'estimated' ? '估计' : '未知'}
                  </Tag>
                ),
              },
              {
                title: 'CPU',
                width: 80,
                render: (_, item) => (item.cpu_avg === null ? '—' : `${item.cpu_avg.toFixed(1)}%`),
              },
              {
                title: '内存',
                width: 80,
                render: (_, item) =>
                  item.memory_avg === null ? '—' : `${item.memory_avg.toFixed(1)}%`,
              },
              {
                title: '磁盘最高',
                width: 110,
                render: (_, item) =>
                  item.disk_mounts.length
                    ? item.disk_mounts
                        .map((disk) => `${disk.mount} ${disk.value.toFixed(0)}%`)
                        .join('；')
                    : '—',
              },
              {
                title: '失败服务',
                width: 90,
                render: (_, item) =>
                  item.failed_services_max === null
                    ? '—'
                    : item.failed_services_max.toFixed(0),
              },
            ]}
          />
          <Text>
            告警：新增 {report.alerts.opened}，恢复 {report.alerts.recovered}，当前活动{' '}
            {report.alerts.active_now}；MTTR {formatDuration(report.alerts.mttr_seconds)}（
            {report.alerts.mttr_samples} 个有效恢复样本）。
          </Text>
          <Text>
            隐患：新增 {report.findings.opened}，解决 {report.findings.resolved}，当前活动{' '}
            {report.findings.active_now}。
          </Text>
          <Text>
            备份：新增 {report.backups.created}，校验通过 {report.backups.verified}，失败{' '}
            {report.backups.failed}，pin {report.backups.pinned}，共 {report.backups.total_bytes}{' '}
            字节。
          </Text>
          <Text>
            任务：成功 {report.jobs.succeeded}，部分成功 {report.jobs.partial}，失败{' '}
            {report.jobs.failed}，排队/运行 {report.jobs.running}。
          </Text>
          {report.notes.length ? (
            <Text type="secondary">{report.notes.join(' ')}</Text>
          ) : null}
        </>
      ) : (
        <Empty description="暂无报表数据" />
      )}
      <Text strong>容量预测</Text>
      <Space wrap>
        <Select
          style={{ width: 180 }}
          value={capacityMetric}
          onChange={setCapacityMetric}
          options={[
            { value: 'disk.percent', label: '磁盘使用率' },
            { value: 'inode.percent', label: 'inode 使用率' },
            { value: 'memory.percent', label: '内存使用率' },
            { value: 'swap.percent', label: 'Swap 使用率' },
            { value: 'services.failed_count', label: '失败服务数' },
          ]}
        />
        <InputNumber
          min={1}
          max={365}
          value={capacityDays}
          addonAfter="天"
          onChange={(value) => setCapacityDays(value ?? 30)}
        />
        <InputNumber
          min={0}
          max={100}
          value={capacityThreshold ?? undefined}
          placeholder="阈值"
          onChange={(value) => setCapacityThreshold(value ?? null)}
        />
        <Button loading={capacityLoading} onClick={() => void loadCapacity()}>
          预测
        </Button>
        <Button onClick={() => void exportCapacity()}>导出 Markdown</Button>
        {capacity ? (
          <Text type="secondary">
            阈值 {capacity.threshold} · 公式 {capacity.formula_version}
          </Text>
        ) : null}
      </Space>
      <Table<OpsCapacitySeries>
        size="small"
        rowKey={(item) => `${item.server_id}:${item.dimensions_key}`}
        loading={capacityLoading}
        dataSource={capacity?.series ?? []}
        pagination={false}
        locale={{ emptyText: '暂无容量样本' }}
        columns={[
          { title: '服务器', dataIndex: 'server_id', width: 140 },
          {
            title: '维度',
            width: 120,
            render: (_, item) =>
              String(item.dimensions.mount || item.dimensions.mountpoint || '—'),
          },
          {
            title: '当前值',
            width: 90,
            render: (_, item) => item.last_value.toFixed(2),
          },
          {
            title: '斜率/天',
            width: 100,
            render: (_, item) =>
              item.slope_per_day === null ? '—' : item.slope_per_day.toFixed(3),
          },
          {
            title: 'R²',
            width: 80,
            render: (_, item) => (item.r2 === null ? '—' : item.r2.toFixed(2)),
          },
          {
            title: '预计天数',
            width: 100,
            render: (_, item) =>
              item.days_to_threshold === null
                ? '—'
                : item.days_to_threshold.toFixed(1),
          },
          {
            title: '状态',
            dataIndex: 'status',
            width: 130,
            render: (value) => (
              <Tag color={capacityStatusColor(String(value))}>{value}</Tag>
            ),
          },
          {
            title: '说明',
            dataIndex: 'reason',
            ellipsis: true,
          },
        ]}
      />
      {capacity?.notes.length ? (
        <Text type="secondary">{capacity.notes.join(' ')}</Text>
      ) : null}
    </Space>
  )

  const checkSeverityColor = (severity: string) =>
    severity === 'critical' ? 'red' : severity === 'warning' ? 'orange' : 'blue'

  const findingStatusLabel: Record<string, string> = {
    open: '待处理',
    acknowledged: '已确认',
    investigating: '处理中',
    resolved: '已解决',
    suppressed: '已例外',
  }

  const checksContent = (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="巡检为确定性只读检查：内置命令采集、规则判定，不使用模型推理。"
        description="同一隐患按「规则 + 指纹」跨轮次去重；本轮未再命中的活动隐患会自动转为已解决。例外到期后自动失效。"
      />
      <Space wrap>
        <Button
          icon={<ReloadOutlined />}
          loading={checkLoading}
          onClick={() => void loadCheckData()}
        >
          刷新
        </Button>
        <Button
          type="primary"
          loading={checkScanning}
          onClick={() => void runCheckScan()}
        >
          立即巡检
        </Button>
        <Button onClick={() => setCheckRuleOpen(true)}>规则库</Button>
        <Button onClick={() => void openExceptionList()}>例外</Button>
        <Text type="secondary">
          {checkCoverage
            ? `规则 ${checkCoverage.summary.enabled_rules}/${checkCoverage.summary.rules} 启用 · 服务器 ${checkCoverage.summary.servers} 台 · 最后巡检 ${
                checkCoverage.last_checked_at
                  ? formatTime(checkCoverage.last_checked_at)
                  : '未执行'
              }`
            : '尚未加载巡检数据'}
        </Text>
      </Space>
      <Space wrap>
        <Select
          style={{ width: 140 }}
          value={findingStatusFilter}
          onChange={setFindingStatusFilter}
          options={[
            { value: 'active', label: '活动隐患' },
            { value: 'open', label: '待处理' },
            { value: 'acknowledged', label: '已确认' },
            { value: 'investigating', label: '处理中' },
            { value: 'resolved', label: '已解决' },
            { value: 'suppressed', label: '已例外' },
            { value: '', label: '全部状态' },
          ]}
        />
        <Select
          allowClear
          style={{ width: 140 }}
          placeholder="级别"
          value={findingSeverityFilter}
          onChange={setFindingSeverityFilter}
          options={[
            { value: 'critical', label: '严重' },
            { value: 'warning', label: '警告' },
            { value: 'info', label: '提示' },
          ]}
        />
        <Select
          allowClear
          style={{ width: 150 }}
          placeholder="分类"
          value={findingCategoryFilter}
          onChange={setFindingCategoryFilter}
          options={[
            { value: 'security_baseline', label: '安全基线' },
            { value: 'fault_sign', label: '故障征兆' },
            { value: 'anomaly', label: '异常行为' },
            { value: 'virus', label: '病毒特征' },
          ]}
        />
        <Select
          allowClear
          style={{ width: 180 }}
          placeholder="服务器"
          value={findingServerFilter}
          onChange={setFindingServerFilter}
          options={resources.map((item) => ({
            value: item.resource_id,
            label: item.resource_id,
          }))}
        />
        <Text type="secondary">
          活动隐患：
          {checkCoverage
            ? `${checkCoverage.summary.findings.active} 条（待处理 ${checkCoverage.summary.findings.open}）`
            : '—'}
        </Text>
      </Space>
      <Table<OpsFindingInfo>
        size="small"
        rowKey="id"
        loading={checkLoading}
        dataSource={findings}
        pagination={{ pageSize: 20, hideOnSinglePage: true }}
        locale={{ emptyText: '暂无隐患，或本轮巡检未发现问题' }}
        columns={[
          {
            title: '级别',
            dataIndex: 'severity',
            width: 90,
            render: (value) => (
              <Tag color={checkSeverityColor(String(value))}>{value}</Tag>
            ),
          },
          { title: '服务器', dataIndex: 'server_id', width: 130 },
          {
            title: '隐患',
            dataIndex: 'title',
            ellipsis: true,
            render: (value, record) => (
              <Space direction="vertical" size={0}>
                <Text>{value}</Text>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {record.category_title} · {record.rule_id}
                </Text>
              </Space>
            ),
          },
          {
            title: '状态',
            dataIndex: 'status',
            width: 120,
            render: (value) => (
              <Tag color={value === 'open' ? 'red' : value === 'resolved' ? 'green' : 'default'}>
                {findingStatusLabel[String(value)] || value}
              </Tag>
            ),
          },
          {
            title: '首次发现',
            dataIndex: 'first_seen_at',
            width: 170,
            render: (value) => (value ? formatTime(value) : '—'),
          },
          {
            title: '最近发现',
            dataIndex: 'last_seen_at',
            width: 170,
            render: (value) => (value ? formatTime(value) : '—'),
          },
          {
            title: '操作',
            width: 330,
            render: (_, record) => (
              <Space size={0} wrap>
                <Button type="link" size="small" onClick={() => void openFinding(record)}>
                  详情
                </Button>
                {record.status === 'open' ? (
                  <Button
                    type="link"
                    size="small"
                    onClick={() => void setFindingState(record, 'acknowledged')}
                  >
                    确认
                  </Button>
                ) : null}
                {['open', 'acknowledged'].includes(String(record.status)) ? (
                  <Button
                    type="link"
                    size="small"
                    onClick={() => void setFindingState(record, 'investigating')}
                  >
                    处理中
                  </Button>
                ) : null}
                {!['resolved', 'suppressed'].includes(String(record.status)) ? (
                  <Button
                    type="link"
                    size="small"
                    onClick={() => void setFindingState(record, 'resolved')}
                  >
                    已解决
                  </Button>
                ) : null}
                {record.status !== 'suppressed' ? (
                  <Button
                    type="link"
                    size="small"
                    danger
                    onClick={() => openException(record)}
                  >
                    例外
                  </Button>
                ) : null}
              </Space>
            ),
          },
        ]}
      />
      {checkCoverage ? (
        <>
          <Text strong>规则覆盖率</Text>
          <Table
            size="small"
            rowKey="rule_id"
            dataSource={checkCoverage.rules}
            pagination={{ pageSize: 10, hideOnSinglePage: true }}
            columns={[
              { title: '规则', dataIndex: 'name', ellipsis: true },
              { title: '分类', dataIndex: 'category_title', width: 110 },
              {
                title: '级别',
                dataIndex: 'severity',
                width: 80,
                render: (value) => (
                  <Tag color={checkSeverityColor(String(value))}>{value}</Tag>
                ),
              },
              {
                title: '状态',
                dataIndex: 'enabled',
                width: 80,
                render: (value) => (value ? <Tag color="green">启用</Tag> : <Tag>停用</Tag>),
              },
              {
                title: '通过/失败/跳过',
                width: 150,
                render: (_, rule) => `${rule.pass} / ${rule.fail} / ${rule.skipped}`,
              },
              {
                title: '覆盖服务器',
                dataIndex: 'servers_checked',
                width: 100,
              },
            ]}
          />
        </>
      ) : null}
    </Space>
  )

  const trendValues = (trendData?.points || []).map((item) => item.value_avg)
  const trendMin = trendValues.length ? Math.min(...trendValues) : 0
  const trendMax = trendValues.length ? Math.max(...trendValues) : 0
  const trendRange = trendMax - trendMin || 1
  const trendWidth = 760
  const trendHeight = 220
  const trendPad = 28
  const trendCoords = trendValues.map((value, index) => ({
    x:
      trendPad +
      (trendValues.length > 1
        ? (index * (trendWidth - 2 * trendPad)) / (trendValues.length - 1)
        : 0),
    y:
      trendHeight -
      trendPad -
      ((value - trendMin) / trendRange) * (trendHeight - 2 * trendPad),
  }))
  const trendPolyline = trendCoords.map((item) => `${item.x},${item.y}`).join(' ')

  return (
    <Drawer
      title="运维 Wiki 与控制台"
      width="min(1560px, 100vw)"
      open={open}
      onClose={onClose}
      destroyOnClose={false}
      styles={{ body: { padding: '12px 16px 16px' } }}
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Space wrap>
          <Text strong>项目</Text>
          <Select
            style={{ width: 240 }}
            value={workspaceId || undefined}
            onChange={setWorkspaceId}
            placeholder="选择项目"
            options={workspaces.map((item) => ({ value: item.id, label: item.name }))}
          />
          <Button icon={<ReloadOutlined />} onClick={() => void loadWorkspace()}>刷新</Button>
          <Select
            style={{ width: 220 }}
            placeholder="添加服务器到项目"
            value={undefined}
            onSelect={(value) => {
              if (value) void addResource(value)
            }}
            options={availableProjects.map((item) => ({
              value: item.alias,
              label: item.name && item.name !== item.alias ? `${item.name} · ${item.alias}` : item.alias,
            }))}
            suffixIcon={<PlusOutlined />}
          />
        </Space>
        {!workspaceId ? (
          <Empty description="请选择一个项目" />
        ) : (
          <Spin spinning={loading}>
            <Tabs
              activeKey={tab}
              onChange={setTab}
              items={[
                { key: 'wiki', label: 'Wiki', children: wikiContent },
                { key: 'monitoring', label: '监控', children: monitoringContent },
                { key: 'checks', label: '巡检', children: checksContent },
                { key: 'reports', label: '报表', children: reportsContent },
                {
                  key: 'data-sources',
                  label: '数据源',
                  children: (
                    <DataSourceSection
                      workspaceId={workspaceId}
                      servers={resources.map((item) => item.resource_id)}
                    />
                  ),
                },
                {
                  key: 'changes',
                  label: '变更',
                  children: (
                    <ChangeSection
                      workspaceId={workspaceId}
                      servers={resources.map((item) => item.resource_id)}
                    />
                  ),
                },
                {
                  key: 'auto-remediation',
                  label: '自动处置',
                  children: (
                    <RemediationSection
                      workspaceId={workspaceId}
                      servers={resources.map((item) => item.resource_id)}
                    />
                  ),
                },
                {
                  key: 'agent',
                  label: 'Agent 接入',
                  children: (
                    <AgentSection
                      workspaceId={workspaceId}
                      servers={resources.map((item) => item.resource_id)}
                    />
                  ),
                },
                { key: 'backups', label: '备份版本', children: backupContent },
                { key: 'jobs', label: '任务', children: jobsContent },
              ]}
            />
            <div style={{ marginTop: 12 }}>
              <Text type="secondary">
                项目服务器：{resources.map((item) => item.resource_id).join('、') || '尚未绑定'}
              </Text>
              {resources.length > 0 ? (
                <Button
                  type="link"
                  size="small"
                  onClick={() => void submitScan(resources[0].resource_id)}
                >
                  采集 {resources[0].resource_id}
                </Button>
              ) : null}
            </div>
          </Spin>
        )}
      </Space>
      <Modal
        open={Boolean(pendingAction)}
        title={actionTitle}
        okText="确认执行"
        cancelText="取消"
        okButtonProps={{ loading: actionLoading }}
        cancelButtonProps={{ disabled: actionLoading }}
        maskClosable={!actionLoading}
        closable={!actionLoading}
        onOk={() => void confirmAction()}
        onCancel={() => void cancelAction()}
      >
        <Alert
          type="warning"
          showIcon
          message="该操作将通过 Agent 工具执行；取消会拒绝本次审批。"
          description={pendingAction?.summary}
        />
        <Text type="secondary" style={{ display: 'block', marginTop: 12 }}>
          确认后立即执行，结果会写入审计日志。
        </Text>
      </Modal>
      <Modal
        title="告警升级策略"
        open={escalationOpen}
        onCancel={() => setEscalationOpen(false)}
        footer={null}
        width={900}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="告警触发后仍未确认时，按级别逐级升级到指定渠道"
            description="策略按触发线升序排列为第 1..N 级；告警确认、处理中、已解决或抑制后不再升级。项目级策略存在时覆盖全局策略。"
          />
          <Space wrap>
            <Input
              placeholder="策略名称，例如 15 分钟升级主管"
              style={{ width: 240 }}
              value={escName}
              onChange={(event) => setEscName(event.target.value)}
            />
            <Select
              value={escScope}
              onChange={(value) => setEscScope(value)}
              style={{ width: 150 }}
              options={[
                { value: 'project', label: '当前项目' },
                { value: 'global', label: '全局（所有项目）' },
              ]}
            />
            <InputNumber
              min={1}
              max={1440}
              value={escMinutes}
              addonAfter="分钟"
              onChange={(value) => setEscMinutes(value ?? 15)}
            />
            <Select
              mode="multiple"
              value={escChannelIds}
              onChange={(values) => setEscChannelIds(values)}
              placeholder="升级通知渠道"
              style={{ minWidth: 260 }}
              options={escChannels.map((channel) => ({
                value: channel.id,
                label: channel.name,
              }))}
            />
            <Button type="primary" loading={savingEscalation} onClick={() => void submitEscalation()}>
              {editingEscalationId ? '保存' : '新增策略'}
            </Button>
            {editingEscalationId && (
              <Button onClick={resetEscalationForm}>取消编辑</Button>
            )}
          </Space>
          <Table<OpsAlertEscalationInfo>
            size="small"
            rowKey="id"
            dataSource={escalations}
            pagination={false}
            locale={{ emptyText: '还没有升级策略' }}
            columns={[
              { title: '名称', dataIndex: 'name' },
              {
                title: '范围',
                width: 160,
                render: (_, rule) =>
                  rule.scope === 'global' ? (
                    <Tag>全局</Tag>
                  ) : (
                    <Tag color="blue">项目</Tag>
                  ),
              },
              {
                title: '触发线',
                width: 100,
                render: (_, rule) => `${rule.after_minutes} 分钟`,
              },
              {
                title: '渠道',
                render: (_, rule) =>
                  rule.channel_ids
                    .map(
                      (id) =>
                        escChannels.find((channel) => channel.id === id)?.name ?? id,
                    )
                    .join('、'),
              },
              {
                title: '状态',
                width: 90,
                render: (_, rule) =>
                  rule.enabled ? (
                    <Tag color="green">启用</Tag>
                  ) : (
                    <Tag>停用</Tag>
                  ),
              },
              {
                title: '操作',
                width: 140,
                render: (_, rule) => (
                  <Space size={0}>
                    <Button
                      size="small"
                      type="link"
                      onClick={() => editEscalation(rule)}
                    >
                      编辑
                    </Button>
                    <Popconfirm
                      title="删除升级策略"
                      description={`确定删除「${rule.name}」？`}
                      okText="删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void removeEscalation(rule.id)}
                    >
                      <Button size="small" type="link" danger>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </Modal>
      <Modal
        title="监控数据源（Prometheus / Zabbix）"
        open={sourcesOpen}
        onCancel={() => setSourcesOpen(false)}
        footer={null}
        width={1000}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="拉取即时指标，写入与 SSH 采样同一套指标表"
            description="Prometheus 使用 PromQL；Zabbix 使用 item key。实例/主机名会自动匹配服务器地址，匹配不到时用实例映射显式指定。同步后与 SSH 采样共用阈值、去重、通知与路由。"
          />
          <Space wrap>
            <Select
              style={{ width: 140 }}
              value={sourceKind}
              options={[
                { value: 'prometheus', label: 'Prometheus' },
                { value: 'zabbix', label: 'Zabbix' },
              ]}
              onChange={(value) => resetSourceForm(value as 'prometheus' | 'zabbix')}
            />
            <Input
              placeholder="名称，例如 生产 Prometheus"
              style={{ width: 220 }}
              value={sourceName}
              onChange={(event) => setSourceName(event.target.value)}
            />
            <Input
              placeholder={
                sourceKind === 'zabbix'
                  ? 'http://zabbix.example.com/zabbix'
                  : 'http://prom.example.com:9090'
              }
              style={{ width: 300 }}
              value={sourceUrl}
              onChange={(event) => setSourceUrl(event.target.value)}
            />
            <Input.Password
              placeholder={sourceKind === 'zabbix' ? 'API Token（可选）' : 'Bearer Token（可选）'}
              style={{ width: 220 }}
              value={sourceToken}
              onChange={(event) => setSourceToken(event.target.value)}
            />
          </Space>
          <Input.TextArea
            rows={5}
            placeholder={
              sourceKind === 'zabbix'
                ? 'item key，每行一条：metric=item key\ncpu.percent=system.cpu.util\nmemory.percent=vm.memory.utilization\ndisk.percent=vfs.fs.size[*,pused]'
                : 'PromQL，每行一条：metric=查询\ncpu.percent=100 - avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100'
            }
            value={sourceQueries}
            onChange={(event) => setSourceQueries(event.target.value)}
          />
          <Input.TextArea
            rows={2}
            placeholder={'实例映射（可选），每行 instance=服务器别名\n10.0.0.5:9100=web-1'}
            value={sourceInstanceMap}
            onChange={(event) => setSourceInstanceMap(event.target.value)}
          />
          <Space>
            <Button
              type="primary"
              loading={savingSource}
              onClick={() => void submitSource()}
            >
              {editingSourceId ? '保存数据源' : '新增数据源'}
            </Button>
            {editingSourceId && (
              <Button onClick={() => resetSourceForm()}>取消编辑</Button>
            )}
          </Space>
          {sourceTestText && (
            <Input.TextArea
              readOnly
              rows={Math.min(8, sourceTestText.split('\n').length + 1)}
              value={sourceTestText}
            />
          )}
          <Table<OpsMonitorSourceInfo>
            size="small"
            rowKey="id"
            dataSource={sources}
            pagination={false}
            locale={{ emptyText: '还没有数据源' }}
            columns={[
              {
                title: '名称',
                render: (_, source) => (
                  <Space size={4}>
                    {source.name}
                    {!source.enabled && <Tag>停用</Tag>}
                  </Space>
                ),
              },
              {
                title: '类型',
                dataIndex: 'kind',
                width: 110,
              },
              { title: '地址', dataIndex: 'base_url', ellipsis: true },
              {
                title: '查询',
                width: 120,
                render: (_, source) => `${Object.keys(source.queries).length} 条`,
              },
              {
                title: '状态',
                width: 180,
                render: (_, source) =>
                  source.last_status ? (
                    <Space size={4}>
                      <Tag color={source.last_status === 'ok' ? 'green' : 'red'}>
                        {source.last_status}
                      </Tag>
                      <Text type="secondary">
                        {source.last_checked_at
                          ? formatTime(source.last_checked_at)
                          : ''}
                      </Text>
                    </Space>
                  ) : (
                    <Text type="secondary">未同步</Text>
                  ),
              },
              {
                title: '操作',
                width: 240,
                render: (_, source) => (
                  <Space size={0}>
                    <Button
                      size="small"
                      type="link"
                      loading={busySourceId === source.id}
                      onClick={() => void testSource(source.id)}
                    >
                      测试
                    </Button>
                    <Button
                      size="small"
                      type="link"
                      loading={busySourceId === source.id}
                      onClick={() => void syncSource(source.id)}
                    >
                      同步
                    </Button>
                    <Button
                      size="small"
                      type="link"
                      onClick={() => editSource(source)}
                    >
                      编辑
                    </Button>
                    <Popconfirm
                      title="删除数据源"
                      description={`确定删除「${source.name}」？`}
                      okText="删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void removeSource(source.id)}
                    >
                      <Button size="small" type="link" danger>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </Modal>
      <Modal
        title="告警规则"
        open={ruleListOpen}
        onCancel={() => setRuleListOpen(false)}
        footer={null}
        width={1000}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Space wrap>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreateRule}>
              新增规则
            </Button>
            <Button onClick={() => void exportRules()}>导出</Button>
            <Button onClick={() => setRuleImportOpen(true)}>导入</Button>
            <Popconfirm
              title="删除所有自定义规则并恢复内置默认？"
              onConfirm={() => void resetRules()}
            >
              <Button danger>恢复默认</Button>
            </Popconfirm>
          </Space>
          <Table<OpsAlertRuleInfo>
            size="small"
            rowKey="id"
            dataSource={rules}
            pagination={false}
            columns={[
              {
                title: '名称',
                render: (_, rule) => (
                  <Space size={4}>
                    {rule.name}
                    {rule.builtin && <Tag>内置</Tag>}
                  </Space>
                ),
              },
              { title: '指标', dataIndex: 'metric', width: 160 },
              {
                title: '触发 / 恢复',
                width: 160,
                render: (_, rule) =>
                  `${rule.comparator} ${rule.threshold}${
                    rule.metric.endsWith('.percent') ? '%' : ''
                  } / ${rule.recovery_threshold ?? '—'}`,
              },
              { title: '连续', dataIndex: 'consecutive', width: 70 },
              {
                title: '级别',
                dataIndex: 'severity',
                width: 90,
                render: (value) => (
                  <Tag
                    color={
                      value === 'critical'
                        ? 'red'
                        : value === 'warning'
                          ? 'orange'
                          : 'blue'
                    }
                  >
                    {value}
                  </Tag>
                ),
              },
              {
                title: '范围',
                width: 150,
                render: (_, rule) =>
                  rule.workspace_id
                    ? rule.path_glob
                      ? `路径 ${rule.path_glob}`
                      : rule.server_id
                        ? `服务器 ${rule.server_id}`
                        : '项目'
                    : '全局',
              },
              {
                title: '启用',
                width: 80,
                render: (_, rule) => (
                  <Switch
                    size="small"
                    checked={rule.enabled}
                    onChange={(checked) => void toggleRule(rule, checked)}
                  />
                ),
              },
              {
                title: '操作',
                width: 150,
                render: (_, rule) => (
                  <Space size={4}>
                    <Button size="small" onClick={() => openEditRule(rule)}>
                      编辑
                    </Button>
                    {rule.builtin ? (
                      '—'
                    ) : (
                      <Popconfirm
                        title="删除该规则？"
                        onConfirm={() => void removeRule(rule)}
                      >
                        <Button size="small" danger>
                          删除
                        </Button>
                      </Popconfirm>
                    )}
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </Modal>
      <Modal
        title={editingRule ? '编辑告警规则' : '新增告警规则'}
        open={ruleEditOpen}
        onCancel={() => setRuleEditOpen(false)}
        onOk={() => void saveRule()}
        confirmLoading={ruleSaving}
        okText="保存"
        cancelText="取消"
        width={620}
      >
        <Form form={ruleForm} layout="vertical">
          <Form.Item
            name="name"
            label="名称"
            rules={[{ required: true, message: '请输入规则名称' }]}
          >
            <Input maxLength={100} />
          </Form.Item>
          <Form.Item name="metric" label="指标" rules={[{ required: true }]}>
            <Select options={METRIC_OPTIONS} />
          </Form.Item>
          <Space wrap>
            <Form.Item name="server_id" label="服务器（可选）">
              <Select
                allowClear
                style={{ width: 200 }}
                options={resources.map((item) => ({
                  value: item.resource_id,
                  label: item.resource_id,
                }))}
              />
            </Form.Item>
            <Form.Item name="path_glob" label="路径匹配（可选，匹配磁盘挂载点）">
              <Input style={{ width: 260 }} maxLength={500} placeholder="/data*" />
            </Form.Item>
          </Space>
          <Space wrap>
            <Form.Item name="comparator" label="比较符">
              <Select
                style={{ width: 80 }}
                options={[
                  { value: '>', label: '>' },
                  { value: '>=', label: '>=' },
                ]}
              />
            </Form.Item>
            <Form.Item
              name="threshold"
              label="触发阈值"
              rules={[{ required: true, message: '请输入阈值' }]}
            >
              <InputNumber style={{ width: 120 }} />
            </Form.Item>
            <Form.Item name="recovery_threshold" label="恢复阈值">
              <InputNumber style={{ width: 120 }} />
            </Form.Item>
            <Form.Item
              name="consecutive"
              label="连续次数"
              rules={[{ required: true }]}
            >
              <InputNumber min={1} max={30} style={{ width: 100 }} />
            </Form.Item>
          </Space>
          <Space wrap>
            <Form.Item name="severity" label="级别">
              <Select style={{ width: 120 }} options={SEVERITY_OPTIONS} />
            </Form.Item>
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Space>
        </Form>
      </Modal>
      <Modal
        title="导入告警规则"
        open={ruleImportOpen}
        onCancel={() => setRuleImportOpen(false)}
        onOk={() => void importRules()}
        confirmLoading={ruleImporting}
        okText="导入"
        cancelText="取消"
        width={720}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Text type="secondary">
            支持规则数组或 {`{ "rules": [...] }`}；字段与导出一致。
          </Text>
          <Input.TextArea
            rows={12}
            value={ruleImportText}
            onChange={(event) => setRuleImportText(event.target.value)}
            placeholder='[{"name":"CPU 高","metric":"cpu.percent","threshold":90,"consecutive":3,"severity":"warning","enabled":true}]'
          />
          <Space>
            <Switch
              checked={ruleImportReplace}
              onChange={setRuleImportReplace}
            />
            <Text>替换当前项目的自定义规则</Text>
          </Space>
        </Space>
      </Modal>
      <Modal
        title="备份差异"
        open={diffOpen}
        onCancel={() => setDiffOpen(false)}
        footer={null}
        width={900}
      >
        <pre style={{ maxHeight: 480, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
          {diffText || '暂无差异'}
        </pre>
      </Modal>
      <Modal
        title="清理计划"
        open={cleanupPlanOpen}
        onCancel={() => setCleanupPlanOpen(false)}
        onOk={() => {
          setCleanupPlanOpen(false)
          void requestAction({ action: 'cleanup', path: backupPath.trim() })
        }}
        okText="发起清理审批"
        cancelText="取消"
        width={760}
      >
        {cleanupPlan && cleanupPlan.items.length ? (
          <Space direction="vertical" style={{ width: '100%' }}>
            <Text>
              将删除 {cleanupPlan.items.length} 个版本，预计释放{' '}
              {Math.round(cleanupPlan.total_bytes / 1024)} KB
            </Text>
            <Table
              size="small"
              rowKey="backup_id"
              dataSource={cleanupPlan.items}
              pagination={false}
              columns={[
                { title: '版本', dataIndex: 'version', width: 80 },
                { title: '原因', dataIndex: 'reason', width: 100 },
                { title: '路径', dataIndex: 'path', ellipsis: true },
                {
                  title: '大小',
                  dataIndex: 'size_bytes',
                  width: 100,
                  render: (value) => `${Math.round(Number(value) / 1024)} KB`,
                },
              ]}
            />
          </Space>
        ) : (
          <Empty description="没有可清理的版本" />
        )}
      </Modal>
      <Modal
        title="备份规则"
        open={backupRuleListOpen}
        onCancel={() => setBackupRuleListOpen(false)}
        footer={null}
        width={1050}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreateBackupRule}>
            新增规则
          </Button>
          <Table<OpsBackupRuleInfo>
            size="small"
            rowKey="id"
            dataSource={backupRules}
            pagination={false}
            columns={[
              {
                title: '范围',
                width: 80,
                render: (_, rule) =>
                  rule.scope === 'path'
                    ? '路径'
                    : rule.scope === 'project'
                      ? '项目'
                      : '全局',
              },
              {
                title: '服务器 / 路径',
                render: (_, rule) =>
                  `${rule.server_id || '—'} ${rule.path_glob || ''}`.trim(),
              },
              { title: '类型', dataIndex: 'kind', width: 90 },
              { title: '位置', dataIndex: 'destination', width: 100 },
              {
                title: '保留',
                width: 140,
                render: (_, rule) =>
                  `${rule.retention_versions} 版 / ${rule.retention_days} 天`,
              },
              {
                title: '启用',
                width: 80,
                render: (_, rule) => (
                  <Switch
                    size="small"
                    checked={rule.enabled}
                    onChange={(checked) => void toggleBackupRule(rule, checked)}
                  />
                ),
              },
              {
                title: '操作',
                width: 150,
                render: (_, rule) => (
                  <Space size={4}>
                    <Button size="small" onClick={() => openEditBackupRule(rule)}>
                      编辑
                    </Button>
                    <Popconfirm
                      title="删除该备份规则？"
                      onConfirm={() => void removeBackupRule(rule)}
                    >
                      <Button size="small" danger>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </Modal>
      <Modal
        title={editingBackupRule ? '编辑备份规则' : '新增备份规则'}
        open={backupRuleEditOpen}
        onCancel={() => setBackupRuleEditOpen(false)}
        onOk={() => void saveBackupRule()}
        confirmLoading={backupRuleSaving}
        okText="保存"
        cancelText="取消"
        width={620}
      >
        <Form form={backupRuleForm} layout="vertical">
          <Form.Item name="server_id" label="服务器（留空为项目级）">
            <Select
              allowClear
              options={resources.map((item) => ({
                value: item.resource_id,
                label: item.resource_id,
              }))}
            />
          </Form.Item>
          <Form.Item name="path_glob" label="路径匹配（可选，例如 /opt/*.jar）">
            <Input maxLength={500} />
          </Form.Item>
          <Space wrap>
            <Form.Item name="kind" label="类型">
              <Select
                style={{ width: 120 }}
                options={[
                  { value: 'auto', label: '自动' },
                  { value: 'text', label: '文本' },
                  { value: 'artifact', label: '制品' },
                ]}
              />
            </Form.Item>
            <Form.Item name="destination" label="位置">
              <Select
                style={{ width: 130 }}
                options={[
                  { value: 'auto', label: '自动' },
                  { value: 'local', label: '本地加密' },
                  { value: 'same_dir', label: '同目录' },
                ]}
              />
            </Form.Item>
            <Form.Item name="retention_versions" label="保留版本">
              <InputNumber min={1} max={1000} style={{ width: 100 }} />
            </Form.Item>
            <Form.Item name="retention_days" label="保留天数">
              <InputNumber min={1} max={3650} style={{ width: 100 }} />
            </Form.Item>
            <Form.Item name="priority" label="优先级">
              <InputNumber min={0} max={10000} style={{ width: 100 }} />
            </Form.Item>
          </Space>
          <Form.Item name="enabled" label="启用" valuePropName="checked">
            <Switch />
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        title="Wiki 版本历史"
        open={versionOpen}
        onCancel={() => {
          setVersionOpen(false)
          setVersionContent(null)
        }}
        footer={null}
        width={900}
      >
        <Table
          size="small"
          rowKey="version"
          dataSource={pageDetail?.versions || []}
          pagination={false}
          columns={[
            { title: '版本', dataIndex: 'version', width: 80 },
            { title: '变更', dataIndex: 'change_kind', width: 100 },
            {
              title: 'Pin',
              width: 80,
              render: (_, record) => (
                <Switch
                  size="small"
                  checked={record.pinned}
                  onChange={(checked) =>
                    void pinVersion(record.version, checked)
                  }
                />
              ),
            },
            {
              title: '时间',
              dataIndex: 'created_at',
              width: 180,
              render: (value) => (value ? formatTime(value) : '—'),
            },
            {
              title: '操作',
              width: 160,
              render: (_, record) => (
                <Space size={4}>
                  <Button size="small" onClick={() => void viewVersion(record.version)}>
                    查看
                  </Button>
                  <Popconfirm
                    title={`恢复 v${record.version}？`}
                    onConfirm={() => void rollbackVersion(record.version)}
                  >
                    <Button size="small" danger>
                      恢复
                    </Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
        {versionContent !== null && (
          <pre
            style={{
              marginTop: 12,
              maxHeight: 360,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              background: '#fafafa',
              padding: 12,
            }}
          >
            {versionContent}
          </pre>
        )}
      </Modal>
      <Modal
        title="告警详情"
        open={alertDetailOpen}
        onCancel={() => setAlertDetailOpen(false)}
        footer={null}
        width={820}
      >
        {alertDetail ? (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Space wrap>
              <Tag color={alertDetail.severity === 'critical' ? 'red' : 'orange'}>
                {alertDetail.severity}
              </Tag>
              <Text strong>{alertDetail.rule_name || alertDetail.metric}</Text>
              <Tag>{alertDetail.condition_state}</Tag>
              <Tag>{alertDetail.workflow_state}</Tag>
            </Space>
            <Text>
              服务器：{alertDetail.server_id}；指标：{alertDetail.metric}{' '}
              {JSON.stringify(alertDetail.dimensions || {})}
            </Text>
            <Text>
              当前值：{alertDetail.value ?? '—'} / 阈值 {alertDetail.threshold}
            </Text>
            {(alertDetail.escalation_level ?? 0) > 0 && (
              <Text type="warning">
                已升级 {alertDetail.escalation_level} 级
                {alertDetail.last_escalated_at
                  ? `；最近升级：${formatTime(alertDetail.last_escalated_at)}`
                  : ''}
              </Text>
            )}
            <Text type="secondary">
              首次触发：
              {alertDetail.first_fired_at ? formatTime(alertDetail.first_fired_at) : '—'}
              ；最近触发：
              {alertDetail.last_fired_at ? formatTime(alertDetail.last_fired_at) : '—'}
              ；恢复：
              {alertDetail.recovered_at ? formatTime(alertDetail.recovered_at) : '—'}
            </Text>
            <Space wrap>
              <Button size="small" onClick={() => void setAlertWorkflow('acknowledged')}>
                确认
              </Button>
              <Button size="small" onClick={() => void setAlertWorkflow('investigating')}>
                处理中
              </Button>
              <Button size="small" onClick={() => void setAlertWorkflow('resolved')}>
                已解决
              </Button>
              <Button size="small" onClick={() => void setAlertWorkflow('suppressed')}>
                抑制
              </Button>
              <Button size="small" onClick={() => void setAlertWorkflow('open')}>
                重新打开
              </Button>
            </Space>
            <Card size="small" title="自动排查">
              {alertDetail.diagnostic ? (
                <Space direction="vertical" style={{ width: '100%' }}>
                  <Text>
                    Run：{alertDetail.diagnostic.run_id}；状态：
                    {alertDetail.diagnostic.status}
                    {alertDetail.diagnostic.finished_at
                      ? `；完成于 ${formatTime(alertDetail.diagnostic.finished_at)}`
                      : ''}
                  </Text>
                  {alertDetail.diagnostic.error ? (
                    <Alert type="error" showIcon message={alertDetail.diagnostic.error} />
                  ) : null}
                  {alertDetail.diagnostic.answer_preview ? (
                    <pre
                      style={{
                        whiteSpace: 'pre-wrap',
                        maxHeight: 260,
                        overflow: 'auto',
                        background: '#fafafa',
                        padding: 8,
                      }}
                    >
                      {alertDetail.diagnostic.answer_preview}
                    </pre>
                  ) : null}
                  <Button
                    size="small"
                    disabled={!onOpenSession}
                    onClick={() => {
                      if (alertDetail.diagnostic && onOpenSession) {
                        void onOpenSession(alertDetail.diagnostic.session_id)
                        onClose()
                      }
                    }}
                  >
                    打开排查会话
                  </Button>
                </Space>
              ) : (
                <Text type="secondary">未启动自动排查（开关关闭或模型未配置）。</Text>
              )}
            </Card>
          </Space>
        ) : null}
      </Modal>
      <Modal
        title={`指标趋势 · ${trendServer || ''}`}
        open={trendOpen}
        onCancel={() => setTrendOpen(false)}
        footer={null}
        width={860}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Space wrap>
            <Select
              style={{ width: 180 }}
              value={trendMetric}
              options={TREND_METRIC_OPTIONS}
              onChange={(value) => {
                setTrendMetric(value)
                if (trendServer) {
                  void loadTrend(trendServer, value, trendBucket, trendHours)
                }
              }}
            />
            <Select
              style={{ width: 110 }}
              value={trendBucket}
              options={[
                { value: 'hour', label: '按小时' },
                { value: 'day', label: '按天' },
              ]}
              onChange={(value) => {
                setTrendBucket(value as 'hour' | 'day')
                if (trendServer) {
                  void loadTrend(trendServer, trendMetric, value as 'hour' | 'day', trendHours)
                }
              }}
            />
            <Select
              style={{ width: 120 }}
              value={trendHours}
              options={[
                { value: 24, label: '最近 24h' },
                { value: 168, label: '最近 7 天' },
                { value: 720, label: '最近 30 天' },
              ]}
              onChange={(value) => {
                setTrendHours(value as number)
                if (trendServer) {
                  void loadTrend(trendServer, trendMetric, trendBucket, value as number)
                }
              }}
            />
          </Space>
          {trendData?.stale && (
            <Alert
              type="warning"
              showIcon
              message="采样缺口"
              description={`最后采样 ${
                trendData.last_sample_at ? formatTime(trendData.last_sample_at) : '未知'
              }，已超过 2 个采样间隔（${trendData.sample_interval_seconds}s）。`}
            />
          )}
          <Text type="secondary">
            最后采样：
            {trendData?.last_sample_at ? formatTime(trendData.last_sample_at) : '—'}
            ；数据点：{trendValues.length}
            {trendValues.length
              ? `；最小 ${trendMin.toFixed(1)} / 最大 ${trendMax.toFixed(1)}`
              : ''}
          </Text>
          {trendLoading ? (
            <Spin />
          ) : trendValues.length ? (
            <div style={{ overflowX: 'auto' }}>
              <svg width={trendWidth} height={trendHeight}>
                <line
                  x1={trendPad}
                  y1={trendHeight - trendPad}
                  x2={trendWidth - trendPad}
                  y2={trendHeight - trendPad}
                  stroke="#d9d9d9"
                />
                <line
                  x1={trendPad}
                  y1={trendPad}
                  x2={trendPad}
                  y2={trendHeight - trendPad}
                  stroke="#d9d9d9"
                />
                <polyline
                  points={trendPolyline}
                  fill="none"
                  stroke="#1677ff"
                  strokeWidth={2}
                />
                {trendCoords.map((point, index) => (
                  <circle
                    key={index}
                    cx={point.x}
                    cy={point.y}
                    r={2.5}
                    fill="#1677ff"
                  />
                ))}
                <text x={trendPad} y={trendPad - 8} fontSize={11}>
                  {trendMax.toFixed(1)}
                </text>
                <text
                  x={trendPad}
                  y={trendHeight - trendPad + 16}
                  fontSize={11}
                >
                  {trendMin.toFixed(1)}
                </text>
              </svg>
            </div>
          ) : (
            <Empty description="暂无聚合数据（小时/天聚合由 Worker 定期生成）" />
          )}
        </Space>
      </Modal>
      <Modal
        title={exceptionTarget ? `为隐患添加例外：${exceptionTarget.title}` : '添加隐患例外'}
        open={Boolean(exceptionTarget)}
        okText="确认例外"
        cancelText="取消"
        okButtonProps={{ loading: exceptionSaving }}
        onOk={() => void submitException()}
        onCancel={() => setExceptionTarget(null)}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="warning"
            showIcon
            message="例外只抑制这一条「规则 + 指纹」，不会关闭规则本身。"
            description="到期后自动失效；删除例外后隐患会在下一次巡检重新打开。"
          />
          <Input.TextArea
            rows={3}
            placeholder="填写例外原因，例如：该目录用于构建缓存，已由安全组隔离"
            value={exceptionReason}
            onChange={(event) => setExceptionReason(event.target.value)}
          />
          <Space>
            <Text>有效期</Text>
            <InputNumber
              min={0}
              max={3650}
              value={exceptionDays}
              addonAfter="天"
              onChange={(value) => setExceptionDays(value ?? 0)}
            />
            <Text type="secondary">0 表示长期有效</Text>
          </Space>
        </Space>
      </Modal>
      <Modal
        title="隐患例外"
        open={exceptionListOpen}
        onCancel={() => setExceptionListOpen(false)}
        footer={null}
        width={1000}
      >
        <Table<OpsFindingExceptionInfo>
          size="small"
          rowKey="id"
          dataSource={exceptionList}
          pagination={false}
          locale={{ emptyText: '还没有例外' }}
          columns={[
            { title: '服务器', dataIndex: 'server_id', width: 130 },
            { title: '规则', dataIndex: 'rule_id', width: 220, ellipsis: true },
            { title: '指纹', dataIndex: 'fingerprint', ellipsis: true },
            { title: '原因', dataIndex: 'reason', ellipsis: true },
            {
              title: '到期',
              dataIndex: 'expires_at',
              width: 170,
              render: (value) => (value ? formatTime(value) : '长期'),
            },
            {
              title: '操作',
              width: 90,
              render: (_, record) => (
                <Popconfirm
                  title="删除例外"
                  description="删除后该隐患会在下一次巡检重新打开。"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void removeException(record)}
                >
                  <Button size="small" type="link" danger>
                    删除
                  </Button>
                </Popconfirm>
              ),
            },
          ]}
        />
      </Modal>
      <Modal
        title="巡检规则库"
        open={checkRuleOpen}
        onCancel={() => setCheckRuleOpen(false)}
        footer={null}
        width={1180}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="内置规则可停用但不能删除；自定义规则按项目/服务器生效。"
            description="巡检命令固定为只读模板，规则只决定如何解释输出。"
          />
          <Space wrap>
            <Button type="primary" onClick={() => openCheckRuleEditor()}>
              新建规则
            </Button>
            <Button onClick={() => void exportCheckRules()}>导出</Button>
            <Button onClick={() => setCheckRuleImportOpen(true)}>导入</Button>
            <Popconfirm
              title="恢复默认规则"
              description="会删除当前项目的自定义规则，并重新启用全部内置规则。"
              okText="恢复"
              cancelText="取消"
              onConfirm={() => void resetCheckRules()}
            >
              <Button danger>恢复默认</Button>
            </Popconfirm>
          </Space>
          <Table<OpsCheckRuleInfo>
            size="small"
            rowKey="id"
            dataSource={checkRules}
            pagination={{ pageSize: 12, hideOnSinglePage: true }}
            columns={[
              {
                title: '规则',
                dataIndex: 'name',
                ellipsis: true,
                render: (value, record) => (
                  <Space direction="vertical" size={0}>
                    <Text>{value}</Text>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {record.id}
                    </Text>
                  </Space>
                ),
              },
              { title: '分类', dataIndex: 'category_title', width: 100 },
              {
                title: '级别',
                dataIndex: 'severity',
                width: 80,
                render: (value) => (
                  <Tag color={checkSeverityColor(String(value))}>{value}</Tag>
                ),
              },
              { title: '检查类型', dataIndex: 'check_type', width: 160 },
              {
                title: '标记',
                width: 120,
                render: (_, record) => (
                  <Space size={4}>
                    {record.builtin ? <Tag>内置</Tag> : <Tag color="blue">自定义</Tag>}
                    {record.heavy ? <Tag color="orange">重</Tag> : null}
                  </Space>
                ),
              },
              {
                title: '启用',
                width: 80,
                render: (_, record) => (
                  <Switch
                    size="small"
                    checked={record.enabled}
                    onChange={(checked) => void toggleCheckRule(record, checked)}
                  />
                ),
              },
              {
                title: '操作',
                width: 130,
                render: (_, record) => (
                  <Space size={0}>
                    <Button
                      size="small"
                      type="link"
                      onClick={() => openCheckRuleEditor(record)}
                    >
                      编辑
                    </Button>
                    {!record.builtin ? (
                      <Popconfirm
                        title="删除规则"
                        description={`确定删除「${record.name}」？`}
                        okText="删除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void removeCheckRule(record)}
                      >
                        <Button size="small" type="link" danger>
                          删除
                        </Button>
                      </Popconfirm>
                    ) : null}
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </Modal>
      <Modal
        title={editingCheckRule ? '编辑巡检规则' : '新建巡检规则'}
        open={checkRuleEditOpen}
        okText="保存"
        cancelText="取消"
        okButtonProps={{ loading: checkRuleSaving }}
        onOk={() => void saveCheckRule()}
        onCancel={() => setCheckRuleEditOpen(false)}
        width={720}
      >
        <Form form={checkRuleForm} layout="vertical">
          <Form.Item
            name="name"
            label="规则名称"
            rules={[{ required: true, message: '请输入规则名称' }]}
          >
            <Input maxLength={120} />
          </Form.Item>
          <Space size="middle" style={{ width: '100%' }} align="start">
            <Form.Item name="category" label="分类" style={{ width: 220 }}>
              <Select
                options={CHECK_CATEGORY_OPTIONS}
                disabled={Boolean(editingCheckRule?.builtin)}
              />
            </Form.Item>
            <Form.Item name="severity" label="级别" style={{ width: 160 }}>
              <Select options={SEVERITY_OPTIONS} />
            </Form.Item>
            <Form.Item
              name="check_type"
              label="检查类型"
              style={{ width: 260 }}
              rules={[{ required: true, message: '请选择检查类型' }]}
            >
              <Select
                showSearch
                optionFilterProp="label"
                options={CHECK_TYPE_OPTIONS}
                disabled={Boolean(editingCheckRule?.builtin)}
              />
            </Form.Item>
          </Space>
          <Form.Item
            name="params"
            label="参数（JSON 对象）"
            tooltip="例如磁盘阈值：{&quot;warning&quot;: 80, &quot;critical&quot;: 90}"
          >
            <Input.TextArea rows={5} spellCheck={false} />
          </Form.Item>
          <Form.Item name="description" label="说明">
            <Input.TextArea rows={2} />
          </Form.Item>
          <Form.Item name="remediation" label="修复建议">
            <Input.TextArea rows={2} />
          </Form.Item>
          <Space size="large">
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
            <Form.Item name="heavy" label="重检查（耗时较长）" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Space>
        </Form>
      </Modal>
      <Modal
        title="导入巡检规则"
        open={checkRuleImportOpen}
        okText="导入"
        cancelText="取消"
        okButtonProps={{ loading: checkRuleImporting }}
        onOk={() => void importCheckRules()}
        onCancel={() => setCheckRuleImportOpen(false)}
        width={760}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Text type="secondary">
            粘贴规则数组或 {'{ rules: [...] }'}。导入的规则会绑定到当前项目。
          </Text>
          <Input.TextArea
            rows={12}
            spellCheck={false}
            value={checkRuleImportText}
            onChange={(event) => setCheckRuleImportText(event.target.value)}
          />
          <Space>
            <Switch
              checked={checkRuleImportReplace}
              onChange={setCheckRuleImportReplace}
            />
            <Text>导入前删除当前项目的自定义规则</Text>
          </Space>
        </Space>
      </Modal>
      <Modal
        title="隐患详情"
        open={findingDetailOpen}
        onCancel={() => setFindingDetailOpen(false)}
        footer={null}
        width={960}
      >
        {findingDetail ? (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Space wrap>
              <Tag color={checkSeverityColor(findingDetail.finding.severity)}>
                {findingDetail.finding.severity}
              </Tag>
              <Tag>{findingStatusLabel[findingDetail.finding.status] || findingDetail.finding.status}</Tag>
              <Text strong>{findingDetail.finding.title}</Text>
            </Space>
            <Text type="secondary">
              {findingDetail.finding.server_id} · {findingDetail.finding.category_title} ·{' '}
              {findingDetail.finding.rule_id}
            </Text>
            <Text type="secondary">
              首次发现{' '}
              {findingDetail.finding.first_seen_at
                ? formatTime(findingDetail.finding.first_seen_at)
                : '—'}
              ；最近发现{' '}
              {findingDetail.finding.last_seen_at
                ? formatTime(findingDetail.finding.last_seen_at)
                : '—'}
              ；指纹 {findingDetail.finding.fingerprint}
            </Text>
            <Text strong>判定详情</Text>
            <Input.TextArea
              readOnly
              rows={6}
              spellCheck={false}
              value={JSON.stringify(findingDetail.finding.details, null, 2)}
            />
            <Text strong>最近检查记录</Text>
            <Table
              size="small"
              rowKey="id"
              dataSource={findingDetail.results}
              pagination={false}
              columns={[
                {
                  title: '状态',
                  dataIndex: 'status',
                  width: 90,
                  render: (value) => <Tag>{value}</Tag>,
                },
                { title: '结论', dataIndex: 'summary', ellipsis: true },
                {
                  title: '时间',
                  dataIndex: 'checked_at',
                  width: 170,
                  render: (value) => (value ? formatTime(value) : '—'),
                },
              ]}
            />
            {findingDetail.results.some((item) => item.evidence) ? (
              <>
                <Text strong>证据（已脱敏）</Text>
                <Input.TextArea
                  readOnly
                  rows={8}
                  spellCheck={false}
                  value={findingDetail.results
                    .map((item) => item.evidence)
                    .filter(Boolean)
                    .join('\n---\n')}
                />
              </>
            ) : null}
          </Space>
        ) : (
          <Empty description="未加载详情" />
        )}
      </Modal>
    </Drawer>
  )
}
