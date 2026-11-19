import { memo, useCallback, useEffect, useState } from 'react'
import { Button, Form, Select, Space, Table, Tag, Typography, message } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'

import {
  api,
  type OpsCheckCoverage,
  type OpsCheckRuleInfo,
  type OpsCheckRulePayload,
  type OpsFindingDetail,
  type OpsFindingExceptionInfo,
  type OpsFindingInfo,
  type OpsFindingStatus,
  type OpsResourceInfo,
} from '../../api'
import { formatTime } from '../../status'
import {
  EnumTag,
  FINDING_STATUS_LABELS,
  SEVERITY_LABELS,
  checkSeverityColor,
} from './shared'
import { ExceptionListModal } from './checks/ExceptionListModal'
import { ExceptionModal } from './checks/ExceptionModal'
import { FindingDetailModal } from './checks/FindingDetailModal'
import { RuleEditorModal } from './checks/RuleEditorModal'
import { RuleImportModal } from './checks/RuleImportModal'
import { RuleLibraryModal } from './checks/RuleLibraryModal'

const { Text } = Typography

interface Props {
  workspaceId: string | null
  resources: OpsResourceInfo[]
  onOpenServers: () => void
}

export const ChecksSection = memo(function ChecksSection({
  workspaceId,
  resources,
  onOpenServers,
}: Props) {
  const [checkCoverage, setCheckCoverage] = useState<OpsCheckCoverage | null>(null)
  const [coverageOpen, setCoverageOpen] = useState(false)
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
    void loadCheckData()
  }, [loadCheckData])

  // 巡检在后台执行；页面轮询任务状态，切走再回来会重新接上。
  const watchCheckScan = useCallback(
    async (jobId: string) => {
      setCheckScanning(true)
      try {
        for (let attempt = 0; attempt < 300; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 2000))
          const job = await api.getJob(jobId)
          if (job.status === 'queued' || job.status === 'running') continue
          const progress = (job.progress ?? {}) as {
            succeeded?: number
            failed?: number
          }
          if (job.status === 'failed') {
            message.error(`巡检失败：${job.error ?? '请稍后重试'}`)
          } else {
            message.success(
              `巡检完成：成功 ${progress.succeeded ?? 0} 台${
                progress.failed ? `，失败 ${progress.failed} 台` : ''
              }`,
            )
          }
          await loadCheckData()
          return
        }
        message.info('巡检仍在后台执行，可稍后刷新查看结果')
      } catch (error) {
        message.warning(`巡检任务仍在后台执行：${String(error)}`)
      } finally {
        setCheckScanning(false)
      }
    },
    [loadCheckData],
  )

  const runCheckScan = async () => {
    if (!workspaceId) return
    setCheckScanning(true)
    try {
      const job = await api.scanChecks(
        workspaceId,
        resources.map((item) => item.resource_id),
      )
      message.success(`巡检任务已提交：${job.id.slice(0, 8)}，后台执行中`)
      await loadCheckData()
      await watchCheckScan(job.id)
    } catch (error) {
      message.error(`创建巡检任务失败：${String(error)}`)
      setCheckScanning(false)
    }
  }

  useEffect(() => {
    if (!workspaceId) return
    let cancelled = false
    void (async () => {
      try {
        const jobs = await api.listJobs(workspaceId, 10)
        const active = jobs.find(
          (job) =>
            job.job_type === 'check_scan' &&
            (job.status === 'queued' || job.status === 'running'),
        )
        if (active && !cancelled) await watchCheckScan(active.id)
      } catch {
        // 任务列表不可用时不影响页面加载。
      }
    })()
    return () => {
      cancelled = true
    }
  }, [workspaceId, watchCheckScan])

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

  const lastCheckedAt = checkCoverage?.last_checked_at
  const staleDays =
    lastCheckedAt && Number.isFinite(Date.parse(lastCheckedAt))
      ? Math.floor((Date.now() - Date.parse(lastCheckedAt)) / 86_400_000)
      : null

  return (
    <>
    <div className="ops-stack">
      <div className="ops-toolbar">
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
        <span className="ops-toolbar-spacer" />
        <Button onClick={() => setCheckRuleOpen(true)}>规则库</Button>
        <Button onClick={() => void openExceptionList()}>例外</Button>
      </div>
      <div className="ops-kpi-row">
        <div className="ops-kpi">
          <span className="ops-kpi-label">活动隐患</span>
          <strong
            className={`ops-kpi-value${
              findings.some((item) => item.severity === 'critical') ? ' is-danger' : ''
            }`}
          >
            {findings.length}
          </strong>
          <span className="ops-kpi-sub">
            待处理 {checkCoverage?.summary.findings.open ?? 0} · 严重{' '}
            {findings.filter((item) => item.severity === 'critical').length}
          </span>
        </div>
        <div className="ops-kpi">
          <span className="ops-kpi-label">巡检规则</span>
          <strong className="ops-kpi-value">
            {checkCoverage?.summary.enabled_rules ?? 0}
          </strong>
          <span className="ops-kpi-sub">
            共 {checkCoverage?.summary.rules ?? 0} 条 · 停用{' '}
            {Math.max(
              0,
              (checkCoverage?.summary.rules ?? 0) -
                (checkCoverage?.summary.enabled_rules ?? 0),
            )}
          </span>
        </div>
        <div className="ops-kpi">
          <span className="ops-kpi-label">覆盖服务器</span>
          <strong className="ops-kpi-value">
            {checkCoverage?.summary.servers ?? 0}
          </strong>
          <span className="ops-kpi-sub">按当前工作区统计</span>
        </div>
        <div className="ops-kpi">
          <span className="ops-kpi-label">最后巡检</span>
          <strong className="ops-kpi-value is-text">
            {checkCoverage?.last_checked_at
              ? formatTime(checkCoverage.last_checked_at)
              : '未执行'}
          </strong>
          <span className={`ops-kpi-sub${staleDays !== null && staleDays >= 7 ? ' is-warning' : ''}`}>
            {checkScanning
              ? '巡检进行中…'
              : staleDays !== null && staleDays >= 7
                ? `${staleDays} 天未巡检，建议立即巡检`
                : '只读检查，不用模型'}
          </span>
        </div>
      </div>
      <div className="ops-section">
        <div className="ops-section-head">
          <span className="ops-section-title">活动隐患</span>
          <span
            className={`ops-section-count${
              findings.some((item) => item.severity === 'critical') ? ' is-danger' : ''
            }`}
          >
            {findings.length}
          </span>
          <div className="ops-section-actions">
            <Select
              style={{ width: 120 }}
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
              style={{ width: 110 }}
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
              style={{ width: 130 }}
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
              style={{ width: 160 }}
              placeholder="服务器"
              value={findingServerFilter}
              onChange={setFindingServerFilter}
              options={resources.map((item) => ({
                value: item.resource_id,
                label: item.resource_id,
              }))}
            />
          </div>
        </div>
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
                {FINDING_STATUS_LABELS[String(value)] || value}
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
      </div>
      {checkCoverage ? (
        <>
          <div className="ops-section">
            <div className="ops-section-head">
              <span className="ops-section-title">规则覆盖率</span>
              <span className="ops-section-count">{checkCoverage.rules.length}</span>
              <span className="ops-section-sub">
                每条规则在本轮巡检的通过 / 失败 / 跳过
              </span>
              <Button type="link" size="small" onClick={() => setCoverageOpen((value) => !value)}>
                {coverageOpen ? '收起' : '展开'}
              </Button>
              {checkCoverage.rules.length > 0 &&
              !checkCoverage.rules.some(
                (rule) => rule.pass + rule.fail + rule.skipped > 0,
              ) ? (
                /* 全是「未执行」时，光看 40 行 0/0/0 会以为程序坏了。
                   直接说清为什么没数据，并给出下一步动作。 */
                <span className="ops-section-note">
                  工作区里还没有服务器，规则尚未跑过
                  <Button
                    type="link"
                    size="small"
                    onClick={onOpenServers}
                  >
                    去添加
                  </Button>
                </span>
              ) : null}
            </div>
          {coverageOpen ? (
          <Table
            size="small"
            rowKey="rule_id"
            dataSource={checkCoverage.rules}
            pagination={{ pageSize: 10, hideOnSinglePage: true }}
            columns={[
              { title: '规则', dataIndex: 'name', ellipsis: true },
              {
                title: '分类',
                dataIndex: 'category_title',
                width: 110,
                render: (value: string) => (
                  <span className="ops-cell-muted">{value}</span>
                ),
              },
              {
                title: '级别',
                dataIndex: 'severity',
                width: 84,
                render: (value: string) => (
                  <EnumTag
                    value={value}
                    labels={SEVERITY_LABELS}
                    color={checkSeverityColor(value)}
                  />
                ),
              },
              {
                title: '状态',
                dataIndex: 'enabled',
                width: 76,
                render: (value: boolean) =>
                  value ? (
                    <Tag color="green" className="ops-enum-tag">
                      启用
                    </Tag>
                  ) : (
                    <Tag className="ops-enum-tag">停用</Tag>
                  ),
              },
              {
                /* 三合一的通过/失败/跳过原来以 "0 / 0 / 0" 平铺，
                   全都为 0 时完全看不出规则是否真的跑过。
                   改成三段着色的微条：通过的绿、失败的请求红、跳过灰。 */
                title: '通过 / 失败 / 跳过',
                width: 160,
                render: (_, rule) => {
                  const total = rule.pass + rule.fail + rule.skipped
                  if (!total) {
                    return <span className="ops-cell-muted">未执行</span>
                  }
                  return (
                    <span
                      className="ops-rule-bar"
                      title={`通过 ${rule.pass} · 失败 ${rule.fail} · 跳过 ${rule.skipped}`}
                    >
                      <span
                        className="ops-rule-seg is-pass"
                        style={{ flexGrow: rule.pass }}
                      />
                      <span
                        className="ops-rule-seg is-fail"
                        style={{ flexGrow: rule.fail }}
                      />
                      <span
                        className="ops-rule-seg is-skip"
                        style={{ flexGrow: rule.skipped }}
                      />
                      <span className="ops-rule-bar-text">
                        {rule.pass}/{rule.fail}/{rule.skipped}
                      </span>
                    </span>
                  )
                },
              },
              {
                title: '覆盖服务器',
                dataIndex: 'servers_checked',
                width: 100,
              },
            ]}
          />
          ) : null}
          </div>
        </>
      ) : null}
    </div>
      <ExceptionModal
        target={exceptionTarget}
        reason={exceptionReason}
        days={exceptionDays}
        saving={exceptionSaving}
        onReasonChange={setExceptionReason}
        onDaysChange={setExceptionDays}
        onOk={() => void submitException()}
        onClose={() => setExceptionTarget(null)}
      />
      <ExceptionListModal
        open={exceptionListOpen}
        items={exceptionList}
        onClose={() => setExceptionListOpen(false)}
        onRemove={(exception) => void removeException(exception)}
      />
      <RuleLibraryModal
        open={checkRuleOpen}
        rules={checkRules}
        onClose={() => setCheckRuleOpen(false)}
        onCreate={() => openCheckRuleEditor()}
        onExport={() => void exportCheckRules()}
        onOpenImport={() => setCheckRuleImportOpen(true)}
        onReset={() => void resetCheckRules()}
        onEdit={openCheckRuleEditor}
        onToggle={(rule, checked) => void toggleCheckRule(rule, checked)}
        onRemove={(rule) => void removeCheckRule(rule)}
      />
      <RuleEditorModal
        open={checkRuleEditOpen}
        editing={editingCheckRule}
        form={checkRuleForm}
        saving={checkRuleSaving}
        onOk={() => void saveCheckRule()}
        onCancel={() => setCheckRuleEditOpen(false)}
      />
      <RuleImportModal
        open={checkRuleImportOpen}
        text={checkRuleImportText}
        replace={checkRuleImportReplace}
        importing={checkRuleImporting}
        onTextChange={setCheckRuleImportText}
        onReplaceChange={setCheckRuleImportReplace}
        onOk={() => void importCheckRules()}
        onCancel={() => setCheckRuleImportOpen(false)}
      />
      <FindingDetailModal
        open={findingDetailOpen}
        detail={findingDetail}
        onClose={() => setFindingDetailOpen(false)}
      />
    </>
  )
})
