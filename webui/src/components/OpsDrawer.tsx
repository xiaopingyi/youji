import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  List,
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
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

import {
  api,
  type OpsActionPayload,
  type OpsAlertInfo,
  type OpsAlertRuleInfo,
  type OpsAlertRulePayload,
  type OpsBackupInfo,
  type OpsJobInfo,
  type OpsMetricInfo,
  type OpsMonitoringInfo,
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
}

function statusColor(status: string) {
  if (status === 'succeeded') return 'green'
  if (status === 'failed') return 'red'
  if (status === 'partial') return 'orange'
  if (status === 'running') return 'blue'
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

const SEVERITY_OPTIONS = [
  { value: 'info', label: '提示' },
  { value: 'warning', label: '警告' },
  { value: 'critical', label: '严重' },
]

export function OpsDrawer({
  open,
  onClose,
  workspaces,
  defaultWorkspaceId,
  projects,
}: Props) {
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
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
  const [monitoring, setMonitoring] = useState<OpsMonitoringInfo | null>(null)
  const [monitoringLoading, setMonitoringLoading] = useState(false)
  const [rules, setRules] = useState<OpsAlertRuleInfo[]>([])
  const [ruleListOpen, setRuleListOpen] = useState(false)
  const [ruleEditOpen, setRuleEditOpen] = useState(false)
  const [editingRule, setEditingRule] = useState<OpsAlertRuleInfo | null>(null)
  const [ruleSaving, setRuleSaving] = useState(false)
  const [ruleForm] = Form.useForm()
  const [loading, setLoading] = useState(false)
  const [jobLoading, setJobLoading] = useState(false)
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

  const projectPages = useMemo(
    () => pages.filter((item) => item.scope_type === 'project'),
    [pages],
  )
  const serverPages = useMemo(
    () => pages.filter((item) => item.scope_type === 'server'),
    [pages],
  )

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
    pendingAction?.action === 'restore'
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
    <div style={{ display: 'flex', gap: 16, minHeight: 420 }}>
      <div style={{ width: 260, borderRight: '1px solid #f0f0f0', paddingRight: 12 }}>
        <Space direction="vertical" size="small" style={{ width: '100%' }}>
          <Text type="secondary">项目页</Text>
          <List
            size="small"
            dataSource={projectPages}
            locale={{ emptyText: '尚未生成' }}
            renderItem={(item) => (
              <List.Item
                style={{ cursor: 'pointer', background: selectedPage === item.id ? '#f5f7ff' : undefined }}
                onClick={() => setSelectedPage(item.id)}
              >
                <Text strong={selectedPage === item.id}>{item.title}</Text>
              </List.Item>
            )}
          />
          <Text type="secondary" style={{ marginTop: 12 }}>服务器页</Text>
          <List
            size="small"
            dataSource={serverPages}
            locale={{ emptyText: '尚未采集' }}
            renderItem={(item) => (
              <List.Item
                style={{ cursor: 'pointer', background: selectedPage === item.id ? '#f5f7ff' : undefined }}
                onClick={() => setSelectedPage(item.id)}
              >
                <div>
                  <Text strong={selectedPage === item.id}>{item.title}</Text>
                  {item.freshness_at ? (
                    <div><Text type="secondary" style={{ fontSize: 12 }}>{formatTime(item.freshness_at)}</Text></div>
                  ) : null}
                </div>
              </List.Item>
            )}
          />
        </Space>
      </div>
      <div style={{ flex: 1, overflow: 'auto', maxHeight: 'calc(100vh - 220px)' }}>
        {pageDetail ? (
          <Card
            size="small"
            title={pageDetail.title}
            extra={<Tag>v{pageDetail.current_version}</Tag>}
          >
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{pageDetail.content_md}</ReactMarkdown>
            <Card size="small" title="人工备注" style={{ marginTop: 16 }}>
              <Input.TextArea
                rows={4}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="备注与采集事实分开保存；支持 Markdown"
              />
              <Space style={{ marginTop: 8 }}>
                <Button onClick={() => void saveNote()}>保存备注</Button>
              </Space>
            </Card>
            <div style={{ marginTop: 12 }}>
              <Text type="secondary">
                版本：{pageDetail.versions.map((item) => `v${item.version}`).join('、')}
              </Text>
            </div>
          </Card>
        ) : (
          <Empty description="选择左侧页面查看确定性事实" />
        )}
      </div>
    </div>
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
        <Button
          disabled={!backupPath.trim()}
          onClick={() =>
            void requestAction({ action: 'cleanup', path: backupPath.trim() })
          }
        >
          清理过期版本
        </Button>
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
            width: 120,
            render: (_value, record) => (
              <Space size={0}>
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
              `${String(item.dimensions.mount || '?')} ${Number(item.value).toFixed(0)}%`,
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
                width: 90,
                render: (_, alert) =>
                  alert.workflow_state === 'open' ? (
                    <Button
                      size="small"
                      onClick={() => void acknowledgeAlert(alert.id)}
                    >
                      确认
                    </Button>
                  ) : (
                    '—'
                  ),
              },
            ]}
          />
        </>
      )}
    </Space>
  )

  return (
    <Drawer
      title="运维 Wiki 与控制台"
      width={1080}
      open={open}
      onClose={onClose}
      destroyOnClose={false}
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
        title="告警规则"
        open={ruleListOpen}
        onCancel={() => setRuleListOpen(false)}
        footer={null}
        width={1000}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreateRule}>
            新增规则
          </Button>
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
                width: 80,
                render: (_, rule) => (rule.workspace_id ? '项目' : '全局'),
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
    </Drawer>
  )
}
