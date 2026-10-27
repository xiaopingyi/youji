import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'

import {
  api,
  type OpsAlertRuleInfo,
  type OpsRemediationPolicyInfo,
  type OpsRemediationPolicyPayload,
} from '../api'

const TOOL_PRESETS: {
  value: string
  label: string
  args: Record<string, unknown>
}[] = [
  {
    value: 'restart_service',
    label: '重启 systemd 服务',
    args: { service: '' },
  },
  {
    value: 'docker_container_action',
    label: '重启 Docker 容器',
    args: { container: '', action: 'restart' },
  },
  {
    value: 'k8s_rollout',
    label: '重启 K8s Deployment',
    args: { deployment: '', action: 'restart', namespace: 'default' },
  },
]

const VERIFY_PRESETS = [
  { value: 'check_service_status', label: '核验：服务状态', args: { service: '' } },
  { value: 'check_disk_usage', label: '核验：磁盘使用率', args: {} },
]

const METRIC_OPTIONS = [
  { value: 'cpu.percent', label: 'CPU 使用率 (%)' },
  { value: 'memory.percent', label: '内存使用率 (%)' },
  { value: 'disk.percent', label: '磁盘使用率 (%)' },
  { value: 'load.1', label: '负载 1 分钟' },
  { value: 'services.failed_count', label: '失败服务数' },
  { value: 'sample.failed', label: '采样失败（不可达）' },
]

interface Props {
  workspaceId: string | null
  servers: string[]
}

export function RemediationSection({ workspaceId, servers }: Props) {
  const [policies, setPolicies] = useState<OpsRemediationPolicyInfo[]>([])
  const [rules, setRules] = useState<OpsAlertRuleInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<OpsRemediationPolicyInfo | null>(null)
  const [form] = Form.useForm()
  const toolName = Form.useWatch('tool_name', form) as string | undefined
  const dryRun = Form.useWatch('dry_run', form) as boolean | undefined
  const autoApprove = Form.useWatch('auto_approve', form) as boolean | undefined

  const load = useCallback(async () => {
    if (!workspaceId) {
      setPolicies([])
      setRules([])
      return
    }
    setLoading(true)
    try {
      const [policyList, ruleList] = await Promise.all([
        api.listRemediationPolicies(workspaceId),
        api.listAlertRules(workspaceId),
      ])
      setPolicies(policyList)
      setRules(ruleList)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加载自动处置策略失败')
    } finally {
      setLoading(false)
    }
  }, [workspaceId])

  useEffect(() => {
    void load()
  }, [load])

  const openCreate = () => {
    setEditing(null)
    form.setFieldsValue({
      name: '',
      server_id: servers[0],
      rule_id: undefined,
      metric: undefined,
      tool_name: 'restart_service',
      argumentsText: JSON.stringify({ service: '' }, null, 2),
      rollbackToolName: 'restart_service',
      rollbackArgumentsText: JSON.stringify({ service: '' }, null, 2),
      verify_tool_name: undefined,
      verifyArgumentsText: '{}',
      dry_run: true,
      auto_approve: false,
      enabled: true,
      max_attempts_per_hour: 1,
      cooldown_minutes: 30,
      allowed_start_hour: 0,
      allowed_end_hour: 24,
    })
    setFormOpen(true)
  }

  const openEdit = (record: OpsRemediationPolicyInfo) => {
    setEditing(record)
    form.setFieldsValue({
      name: record.name,
      server_id: record.server_id ?? undefined,
      rule_id: record.rule_id ?? undefined,
      metric: record.metric ?? undefined,
      tool_name: record.tool_name,
      argumentsText: JSON.stringify(record.arguments ?? {}, null, 2),
      rollbackToolName: record.rollback_tool_name,
      rollbackArgumentsText: JSON.stringify(record.rollback_arguments ?? {}, null, 2),
      verify_tool_name: record.verify_tool_name ?? undefined,
      verifyArgumentsText: JSON.stringify(record.verify_arguments ?? {}, null, 2),
      dry_run: record.dry_run,
      auto_approve: record.auto_approve,
      enabled: record.enabled,
      max_attempts_per_hour: record.max_attempts_per_hour,
      cooldown_minutes: record.cooldown_minutes,
      allowed_start_hour: record.allowed_start_hour,
      allowed_end_hour: record.allowed_end_hour,
    })
    setFormOpen(true)
  }

  const parseObject = (text: string, label: string) => {
    try {
      const parsed = JSON.parse(text || '{}')
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('必须是 JSON 对象')
      }
      return parsed as Record<string, unknown>
    } catch (error) {
      message.error(
        `${label} JSON 无效：${error instanceof Error ? error.message : '解析失败'}`,
      )
      return null
    }
  }

  const submit = async () => {
    if (!workspaceId) return
    const values = await form.validateFields()
    const args = parseObject(values.argumentsText, '执行参数')
    const rollbackArgs = parseObject(values.rollbackArgumentsText, '回滚参数')
    const verifyArgs = parseObject(values.verifyArgumentsText, '核验参数')
    if (!args || !rollbackArgs || !verifyArgs) return
    const payload: OpsRemediationPolicyPayload = {
      workspace_id: workspaceId,
      name: values.name,
      server_id: values.server_id,
      rule_id: values.rule_id || null,
      metric: values.rule_id ? null : values.metric || null,
      tool_name: values.tool_name,
      arguments: args,
      rollback_tool_name: values.rollbackToolName,
      rollback_arguments: rollbackArgs,
      verify_tool_name: values.verify_tool_name || null,
      verify_arguments: values.verify_tool_name ? verifyArgs : {},
      dry_run: values.dry_run,
      auto_approve: values.dry_run ? false : values.auto_approve,
      enabled: values.enabled,
      max_attempts_per_hour: values.max_attempts_per_hour,
      cooldown_minutes: values.cooldown_minutes,
      allowed_start_hour: values.allowed_start_hour,
      allowed_end_hour: values.allowed_end_hour,
    }
    setSaving(true)
    try {
      if (editing) {
        await api.updateRemediationPolicy(editing.id, payload)
        message.success('自动处置策略已更新')
      } else {
        await api.createRemediationPolicy(payload)
        message.success('自动处置策略已创建')
      }
      setFormOpen(false)
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存策略失败')
    } finally {
      setSaving(false)
    }
  }

  const toggleEnabled = async (record: OpsRemediationPolicyInfo, enabled: boolean) => {
    setBusyId(record.id)
    try {
      await api.updateRemediationPolicy(record.id, { enabled })
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '更新状态失败')
    } finally {
      setBusyId(null)
    }
  }

  const resetPolicy = async (record: OpsRemediationPolicyInfo) => {
    setBusyId(record.id)
    try {
      await api.resetRemediationPolicy(record.id)
      message.success('熔断已重置')
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '重置失败')
    } finally {
      setBusyId(null)
    }
  }

  const removePolicy = async (record: OpsRemediationPolicyInfo) => {
    setBusyId(record.id)
    try {
      await api.deleteRemediationPolicy(record.id)
      message.success('自动处置策略已删除')
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '删除策略失败')
    } finally {
      setBusyId(null)
    }
  }

  const ruleName = (ruleId: string | null) =>
    rules.find((item) => item.id === ruleId)?.name ?? ruleId ?? '—'

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Alert
        type="warning"
        showIcon
        message="受限自动处置"
        description="默认 dry-run，只创建变更草稿等待人工审批。只有关闭 dry-run 并打开自动批准，且通过冷却时间、每小时次数、允许时段与熔断约束后才会自动执行。自动处置只允许重启类动作，必须绑定具体服务器、告警规则与回滚步骤；所有动作仍进入统一变更中心并写审计。"
      />
      <Space wrap>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
          刷新
        </Button>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
          新建策略
        </Button>
        <Typography.Text type="secondary">
          共 {policies.length} 条策略；可用服务器 {servers.length} 台
        </Typography.Text>
      </Space>
      {policies.length === 0 ? (
        <Typography.Text type="secondary">当前项目还没有自动处置策略。</Typography.Text>
      ) : (
        <Table<OpsRemediationPolicyInfo>
          size="small"
          rowKey="id"
          loading={loading}
          dataSource={policies}
          pagination={false}
          columns={[
            { title: '名称', dataIndex: 'name', width: 170 },
            {
              title: '触发条件',
              width: 200,
              render: (_, record) => (
                <Space direction="vertical" size={0}>
                  <span>
                    {record.rule_id ? `规则：${ruleName(record.rule_id)}` : '—'}
                  </span>
                  {record.metric && (
                    <Typography.Text type="secondary">
                      指标：{record.metric}
                    </Typography.Text>
                  )}
                </Space>
              ),
            },
            {
              title: '动作',
              width: 200,
              render: (_, record) => (
                <Space direction="vertical" size={0}>
                  <Tag color="orange">{record.tool_name}</Tag>
                  <Typography.Text type="secondary">
                    回滚：{record.rollback_tool_name}
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: '模式',
              width: 150,
              render: (_, record) => (
                <Space direction="vertical" size={0}>
                  <Tag color={record.dry_run ? 'blue' : 'red'}>
                    {record.dry_run ? 'Dry-run' : '真实执行'}
                  </Tag>
                  <Typography.Text type="secondary">
                    {record.auto_approve ? '自动批准' : '人工审批'}
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: '限制',
              width: 170,
              render: (_, record) => (
                <Space direction="vertical" size={0}>
                  <span>
                    {record.max_attempts_per_hour} 次/小时 · 冷却{' '}
                    {record.cooldown_minutes} 分钟
                  </span>
                  <Typography.Text type="secondary">
                    时段 {record.allowed_start_hour}:00–{record.allowed_end_hour}:00
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: '状态',
              width: 160,
              render: (_, record) => (
                <Space direction="vertical" size={0}>
                  <Tag color={record.enabled ? 'green' : 'default'}>
                    {record.enabled ? '启用' : '停用'}
                  </Tag>
                  {record.consecutive_failures > 0 && (
                    <Typography.Text type="danger">
                      连续失败 {record.consecutive_failures}
                    </Typography.Text>
                  )}
                  {record.disabled_reason && (
                    <Tooltip title={record.disabled_reason}>
                      <Typography.Text type="danger" ellipsis>
                        {record.disabled_reason}
                      </Typography.Text>
                    </Tooltip>
                  )}
                </Space>
              ),
            },
            {
              title: '操作',
              width: 240,
              render: (_, record) => (
                <Space wrap size={4}>
                  <Switch
                    size="small"
                    checked={record.enabled}
                    loading={busyId === record.id}
                    onChange={(checked) => void toggleEnabled(record, checked)}
                  />
                  <Button size="small" onClick={() => openEdit(record)}>
                    编辑
                  </Button>
                  <Button
                    size="small"
                    loading={busyId === record.id}
                    onClick={() => void resetPolicy(record)}
                  >
                    重置熔断
                  </Button>
                  <Popconfirm
                    title="删除自动处置策略"
                    onConfirm={() => void removePolicy(record)}
                  >
                    <Button size="small" danger loading={busyId === record.id}>
                      删除
                    </Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      )}

      <Modal
        title={editing ? '编辑自动处置策略' : '新建自动处置策略'}
        open={formOpen}
        onCancel={() => setFormOpen(false)}
        onOk={() => void submit()}
        confirmLoading={saving}
        width={680}
        destroyOnClose
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="name"
            label="策略名称"
            rules={[{ required: true, message: '请输入策略名称' }]}
          >
            <Input maxLength={120} placeholder="例如 磁盘告警重启应用服务" />
          </Form.Item>
          <Form.Item
            name="server_id"
            label="目标服务器"
            rules={[{ required: true, message: '请选择服务器' }]}
          >
            <Select options={servers.map((item) => ({ value: item, label: item }))} />
          </Form.Item>
          <Form.Item name="rule_id" label="绑定告警规则">
            <Select
              allowClear
              placeholder="选择规则或只绑定指标"
              options={rules.map((item) => ({
                value: item.id,
                label: `${item.name}（${item.metric}）`,
              }))}
            />
          </Form.Item>
          <Form.Item name="metric" label="或绑定指标">
            <Select allowClear options={METRIC_OPTIONS} />
          </Form.Item>
          <Form.Item
            name="tool_name"
            label="自动动作（仅允许重启类）"
            rules={[{ required: true }]}
          >
            <Select
              options={TOOL_PRESETS.map((item) => ({
                value: item.value,
                label: item.label,
              }))}
              onChange={(value: string) => {
                const preset = TOOL_PRESETS.find((item) => item.value === value)
                if (preset) {
                  form.setFieldValue(
                    'argumentsText',
                    JSON.stringify(preset.args, null, 2),
                  )
                }
              }}
            />
          </Form.Item>
          <Form.Item
            name="argumentsText"
            label="执行参数 JSON（host 由目标服务器自动填充）"
            rules={[{ required: true }]}
          >
            <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} />
          </Form.Item>
          {toolName === 'docker_container_action' && (
            <Alert
              type="info"
              showIcon
              message="容器动作只允许 restart；stop/remove 会被策略拒绝。"
            />
          )}
          <Form.Item
            name="rollbackToolName"
            label="回滚工具（必填）"
            rules={[{ required: true }]}
          >
            <Select
              options={TOOL_PRESETS.map((item) => ({
                value: item.value,
                label: item.label,
              }))}
            />
          </Form.Item>
          <Form.Item
            name="rollbackArgumentsText"
            label="回滚参数 JSON"
            rules={[{ required: true }]}
          >
            <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} />
          </Form.Item>
          <Form.Item name="verify_tool_name" label="核验工具（可选，只读）">
            <Select
              allowClear
              options={VERIFY_PRESETS.map((item) => ({
                value: item.value,
                label: item.label,
              }))}
              onChange={(value: string | undefined) => {
                const preset = VERIFY_PRESETS.find((item) => item.value === value)
                form.setFieldValue(
                  'verifyArgumentsText',
                  JSON.stringify(preset?.args ?? {}, null, 2),
                )
              }}
            />
          </Form.Item>
          <Form.Item name="verifyArgumentsText" label="核验参数 JSON">
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} />
          </Form.Item>
          <Space wrap size="large">
            <Form.Item name="dry_run" label="Dry-run" valuePropName="checked">
              <Switch />
            </Form.Item>
            <Form.Item
              name="auto_approve"
              label="自动批准并执行"
              valuePropName="checked"
            >
              <Switch disabled={Boolean(dryRun)} />
            </Form.Item>
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Space>
          {!dryRun && autoApprove && (
            <Alert
              type="error"
              showIcon
              message="真实自动执行"
              description="告警触发后将自动批准并执行变更，仅受冷却时间、每小时次数、允许时段与熔断约束。请确认回滚步骤与核验步骤可用。"
            />
          )}
          <Space wrap size="large" style={{ marginTop: 12 }}>
            <Form.Item name="max_attempts_per_hour" label="每小时最多次数">
              <InputNumber min={1} max={10} />
            </Form.Item>
            <Form.Item name="cooldown_minutes" label="冷却（分钟）">
              <InputNumber min={1} max={1440} />
            </Form.Item>
            <Form.Item name="allowed_start_hour" label="允许开始小时">
              <InputNumber min={0} max={24} />
            </Form.Item>
            <Form.Item name="allowed_end_hour" label="允许结束小时">
              <InputNumber min={0} max={24} />
            </Form.Item>
          </Space>
        </Form>
      </Modal>
    </Space>
  )
}
