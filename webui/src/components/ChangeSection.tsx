import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Drawer,
  Empty,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  message,
} from 'antd'
import { MinusCircleOutlined, PlusOutlined, ReloadOutlined, SwapOutlined } from '@ant-design/icons'

import {
  api,
  type OpsChangeBatchPayload,
  type OpsChangeInfo,
  type OpsChangePayload,
  type OpsChangeStepInfo,
  type OpsChangeStepKind,
} from '../api'

interface ToolPreset {
  value: string
  label: string
  kind: OpsChangeStepKind
  args: Record<string, unknown>
}

const TOOL_PRESETS: ToolPreset[] = [
  {
    value: 'run_shell',
    label: '执行 Shell 脚本',
    kind: 'forward',
    args: { host: '', command: '', timeout_seconds: 60 },
  },
  {
    value: 'restart_service',
    label: '重启服务',
    kind: 'forward',
    args: { host: '', service: '' },
  },
  {
    value: 'remote_file_write',
    label: '写入远程文件',
    kind: 'forward',
    args: { host: '', path: '', content: '' },
  },
  {
    value: 'remote_file_delete',
    label: '删除远程文件',
    kind: 'forward',
    args: { host: '', path: '' },
  },
  {
    value: 'file_backup_restore',
    label: '恢复备份',
    kind: 'rollback',
    args: { host: '', backup_id: '' },
  },
  {
    value: 'file_backup_cleanup',
    label: '清理过期备份',
    kind: 'forward',
    args: { host: '', path: '' },
  },
  {
    value: 'docker_container_action',
    label: 'Docker 容器操作',
    kind: 'forward',
    args: { host: '', container: '', action: 'restart' },
  },
  {
    value: 'k8s_rollout',
    label: 'K8s 重启/扩缩',
    kind: 'forward',
    args: { host: '', deployment: '', action: 'restart' },
  },
  {
    value: 'k8s_delete_pod',
    label: '删除 Pod',
    kind: 'forward',
    args: { host: '', pod: '' },
  },
  {
    value: 'check_service_status',
    label: '核验：服务状态',
    kind: 'verify',
    args: { host: '', service: '' },
  },
  {
    value: 'check_disk_usage',
    label: '核验：磁盘使用率',
    kind: 'verify',
    args: { host: '' },
  },
  {
    value: 'run_command',
    label: '核验：只读命令',
    kind: 'verify',
    args: { host: '', command: '' },
  },
]

const STATUS_LABELS: Record<string, string> = {
  draft: '草稿',
  awaiting_approval: '等待审批',
  executing: '执行中',
  verifying: '核验中',
  succeeded: '已成功',
  failed: '失败',
  executing_unknown: '状态未知',
  rollback_required: '需要回滚',
  awaiting_rollback_approval: '等待回滚审批',
  rolling_back: '回滚中',
  rollback_verified: '回滚已核验',
  cancelled: '已取消',
  pending: '待处理',
  approved: '已批准',
  rejected: '已拒绝',
  skipped: '已跳过',
  unknown: '状态未知',
}

const STATUS_COLORS: Record<string, string> = {
  draft: 'default',
  awaiting_approval: 'gold',
  executing: 'blue',
  verifying: 'blue',
  succeeded: 'green',
  failed: 'red',
  executing_unknown: 'volcano',
  rollback_required: 'orange',
  awaiting_rollback_approval: 'gold',
  rolling_back: 'blue',
  rollback_verified: 'green',
  cancelled: 'default',
  pending: 'default',
  approved: 'green',
  rejected: 'red',
  skipped: 'default',
  unknown: 'volcano',
}

const RISK_COLORS: Record<string, string> = {
  none: 'green',
  low: 'green',
  medium: 'gold',
  high: 'orange',
  critical: 'red',
}

const RISK_LABELS: Record<string, string> = {
  none: '无风险',
  low: '低风险',
  medium: '中风险',
  high: '高风险',
  critical: '非常危险',
}

const KIND_LABELS: Record<string, string> = {
  forward: '执行',
  verify: '核验',
  rollback: '回滚',
}

interface Props {
  workspaceId: string | null
  servers: string[]
}

export function ChangeSection({ workspaceId, servers }: Props) {
  const [items, setItems] = useState<OpsChangeInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const [detail, setDetail] = useState<OpsChangeInfo | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const [form] = Form.useForm()
  const [batchForm] = Form.useForm()

  const load = useCallback(async () => {
    if (!workspaceId) {
      setItems([])
      return
    }
    setLoading(true)
    try {
      setItems(await api.listChanges(workspaceId))
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加载变更失败')
    } finally {
      setLoading(false)
    }
  }, [workspaceId])

  useEffect(() => {
    void load()
  }, [load])

  const openCreate = () => {
    form.setFieldsValue({
      title: '',
      summary: '',
      impact: '',
      steps: [
        {
          kind: 'forward',
          tool_name: 'restart_service',
          summary: '重启服务',
          argumentsText: JSON.stringify({ host: '', service: '' }, null, 2),
        },
      ],
    })
    setCreateOpen(true)
  }

  const openBatch = () => {
    batchForm.setFieldsValue({
      title: '',
      summary: '',
      tool_name: 'restart_service',
      argumentsText: JSON.stringify({ service: '' }, null, 2),
      servers: servers.slice(0, 2),
      verify_tool_name: 'check_service_status',
      verifyArgumentsText: JSON.stringify({ service: '' }, null, 2),
      rollbackToolName: 'restart_service',
      rollbackArgumentsText: JSON.stringify({ service: '' }, null, 2),
    })
    setBatchOpen(true)
  }

  const submitBatch = async () => {
    if (!workspaceId) return
    const values = await batchForm.validateFields()
    let args: Record<string, unknown>
    let verifyArgs: Record<string, unknown>
    let rollbackArgs: Record<string, unknown>
    try {
      args = JSON.parse(values.argumentsText || '{}')
      verifyArgs = JSON.parse(values.verifyArgumentsText || '{}')
      rollbackArgs = JSON.parse(values.rollbackArgumentsText || '{}')
    } catch {
      message.error('参数不是合法 JSON')
      return
    }
    if (!values.servers?.length) {
      message.error('请选择至少一台服务器')
      return
    }
    const payload: OpsChangeBatchPayload = {
      workspace_id: workspaceId,
      title: values.title,
      summary: values.summary || null,
      tool_name: values.tool_name,
      arguments: args,
      servers: values.servers,
      verify_tool_name: values.verify_tool_name || null,
      verify_arguments: values.verify_tool_name ? verifyArgs : {},
      rollback_tool_name: values.rollbackToolName || null,
      rollback_arguments: values.rollbackToolName ? rollbackArgs : {},
    }
    setSaving(true)
    try {
      const created = await api.createBatchChange(payload)
      message.success(`批量变更已创建（${values.servers.length} 台服务器）`)
      setBatchOpen(false)
      await load()
      await openDetail(created)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '创建批量变更失败')
    } finally {
      setSaving(false)
    }
  }

  const openDetail = async (change: OpsChangeInfo) => {
    setDetail(change)
    setDetailOpen(true)
    try {
      setDetail(await api.getChange(change.id))
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加载变更详情失败')
    }
  }

  const runAction = async (
    change: OpsChangeInfo,
    action: () => Promise<OpsChangeInfo>,
    successText: string,
  ) => {
    setBusyId(change.id)
    try {
      const updated = await action()
      setDetail(updated)
      await load()
      message.success(`${successText}（${STATUS_LABELS[updated.status] ?? updated.status}）`)
    } catch (error) {
      message.error(error instanceof Error ? error.message : `${successText}失败`)
    } finally {
      setBusyId(null)
    }
  }

  const submitCreate = async () => {
    if (!workspaceId) return
    const values = await form.validateFields()
    const steps = []
    for (const [index, item] of (values.steps ?? []).entries()) {
      let args: Record<string, unknown>
      try {
        args = JSON.parse(item.argumentsText || '{}')
      } catch {
        message.error(`第 ${index + 1} 步参数不是合法 JSON`)
        return
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        message.error(`第 ${index + 1} 步参数必须是 JSON 对象`)
        return
      }
      steps.push({
        kind: item.kind,
        tool_name: item.tool_name,
        arguments: args,
        summary: item.summary || undefined,
      })
    }
    const payload: OpsChangePayload = {
      workspace_id: workspaceId,
      title: values.title,
      summary: values.summary || null,
      impact: values.impact || null,
      steps,
    }
    setSaving(true)
    try {
      const created = await api.createChange(payload)
      message.success('变更计划已创建')
      setCreateOpen(false)
      await load()
      await openDetail(created)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '创建变更失败')
    } finally {
      setSaving(false)
    }
  }

  const deleteChange = async (change: OpsChangeInfo) => {
    setBusyId(change.id)
    try {
      await api.deleteChange(change.id)
      message.success('变更已删除')
      setDetailOpen(false)
      setDetail(null)
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '删除变更失败')
    } finally {
      setBusyId(null)
    }
  }

  const renderActions = (change: OpsChangeInfo) => (
    <Space wrap size={4}>
      <Button size="small" onClick={() => void openDetail(change)}>
        详情
      </Button>
      {change.status === 'draft' && (
        <Button
          size="small"
          type="primary"
          loading={busyId === change.id}
          onClick={() =>
            void runAction(
              change,
              () => api.submitChange(change.id),
              '已提交审批',
            )
          }
        >
          提交审批
        </Button>
      )}
      {change.status === 'awaiting_approval' && (
        <Button
          size="small"
          type="primary"
          loading={busyId === change.id}
          onClick={() =>
            void runAction(
              change,
              () => api.executeChange(change.id),
              '执行完成',
            )
          }
        >
          执行
        </Button>
      )}
      {['draft', 'awaiting_approval'].includes(change.status) && (
        <Button
          size="small"
          onClick={() =>
            void runAction(change, () => api.cancelChange(change.id), '已取消')
          }
        >
          取消
        </Button>
      )}
      {['rollback_required', 'failed', 'executing_unknown'].includes(
        change.status,
      ) && (
        <Button
          size="small"
          danger
          onClick={() =>
            void runAction(
              change,
              () => api.requestChangeRollback(change.id),
              '已提交回滚审批',
            )
          }
        >
          回滚
        </Button>
      )}
      {change.status === 'awaiting_rollback_approval' && (
        <Button
          size="small"
          danger
          loading={busyId === change.id}
          onClick={() =>
            void runAction(
              change,
              () => api.executeChangeRollback(change.id),
              '回滚执行完成',
            )
          }
        >
          执行回滚
        </Button>
      )}
      {['draft', 'cancelled'].includes(change.status) && (
        <Popconfirm
          title="删除变更"
          onConfirm={() => void deleteChange(change)}
        >
          <Button size="small" danger>
            删除
          </Button>
        </Popconfirm>
      )}
    </Space>
  )

  return (
    <div className="ops-stack">
      <div className="ops-toolbar">
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
          刷新
        </Button>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
          新建变更
        </Button>
        <Button onClick={openBatch} disabled={servers.length === 0}>
          批量操作
        </Button>
      </div>
      <div className="ops-section">
        <div className="ops-section-head">
          <span className="ops-section-title">变更记录</span>
          <span className="ops-section-count">{items.length}</span>
          <span className="ops-section-sub">执行与回滚需审批，核验步骤只读</span>
        </div>
      {items.length === 0 ? (
        /* 空态不是"什么都没有"，而是"第一次该做什么"：
           说明这块会装什么、第一件事怎么做，并把主操作放进来 */
        <div className="ops-empty-guide">
          <span className="ops-empty-guide-icon">
            <SwapOutlined />
          </span>
          <div className="ops-empty-guide-copy">
            <div className="ops-empty-guide-title">还没有变更记录</div>
            <div className="ops-empty-guide-desc">
              变更用于记录「谁在什么时间改了哪台机器」。发起后会走审批，
              执行结果与回滚点都会留档，便于事后追溯。
            </div>
          </div>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            发起第一个变更
          </Button>
        </div>
      ) : (
        <Table<OpsChangeInfo>
          size="small"
          rowKey="id"
          loading={loading}
          dataSource={items}
          pagination={{ pageSize: 10, hideOnSinglePage: true }}
          columns={[
            { title: '标题', dataIndex: 'title', width: 200 },
            {
              title: '状态',
              dataIndex: 'status',
              width: 130,
              render: (value) => (
                <Tag color={STATUS_COLORS[value] ?? 'default'}>
                  {STATUS_LABELS[value] ?? value}
                </Tag>
              ),
            },
            {
              title: '风险',
              dataIndex: 'risk_level',
              width: 110,
              render: (value) => (
                <Tag color={RISK_COLORS[value] ?? 'default'}>
                  {RISK_LABELS[value] ?? value}
                </Tag>
              ),
            },
            {
              title: '步骤',
              width: 80,
              render: (_, record) => record.steps.length,
            },
            { title: '创建人', dataIndex: 'created_by', width: 110 },
            {
              title: '创建时间',
              dataIndex: 'created_at',
              width: 180,
              render: (value) =>
                value ? new Date(value).toLocaleString() : '—',
            },
            { title: '操作', width: 260, render: (_, record) => renderActions(record) },
          ]}
        />
      )}
      </div>

      <Modal
        title="新建变更"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void submitCreate()}
        confirmLoading={saving}
        width={720}
        destroyOnClose
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="title"
            label="标题"
            rules={[{ required: true, message: '请输入标题' }]}
          >
            <Input maxLength={200} placeholder="例如 重启订单服务并核验" />
          </Form.Item>
          <Form.Item name="summary" label="说明">
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} maxLength={2000} />
          </Form.Item>
          <Form.Item name="impact" label="预计影响">
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} maxLength={2000} />
          </Form.Item>
          <Typography.Text type="secondary">
            执行/回滚步骤需要审批；核验步骤只允许只读工具。参数使用 JSON 对象。
          </Typography.Text>
          <Form.List name="steps">
            {(fields, { add, remove }) => (
              <Space direction="vertical" size="small" style={{ width: '100%' }}>
                {fields.map((field) => (
                  <Space
                    key={field.key}
                    align="start"
                    style={{ width: '100%' }}
                    wrap
                  >
                    <Form.Item
                      name={[field.name, 'kind']}
                      rules={[{ required: true }]}
                      style={{ width: 110, marginBottom: 4 }}
                    >
                      <Select
                        options={[
                          { value: 'forward', label: '执行' },
                          { value: 'verify', label: '核验' },
                          { value: 'rollback', label: '回滚' },
                        ]}
                      />
                    </Form.Item>
                    <Form.Item
                      name={[field.name, 'tool_name']}
                      rules={[{ required: true }]}
                      style={{ width: 190, marginBottom: 4 }}
                    >
                      <Select
                        options={TOOL_PRESETS.map((item) => ({
                          value: item.value,
                          label: item.label,
                        }))}
                        onChange={(value: string) => {
                          const preset = TOOL_PRESETS.find(
                            (item) => item.value === value,
                          )
                          if (!preset) return
                          form.setFieldValue(
                            ['steps', field.name, 'kind'],
                            preset.kind,
                          )
                          form.setFieldValue(
                            ['steps', field.name, 'argumentsText'],
                            JSON.stringify(preset.args, null, 2),
                          )
                        }}
                      />
                    </Form.Item>
                    <Form.Item
                      name={[field.name, 'summary']}
                      style={{ width: 170, marginBottom: 4 }}
                    >
                      <Input placeholder="步骤说明" />
                    </Form.Item>
                    <Form.Item
                      name={[field.name, 'argumentsText']}
                      rules={[{ required: true, message: '请输入 JSON 参数' }]}
                      style={{ width: 360, marginBottom: 4 }}
                    >
                      <Input.TextArea
                        autoSize={{ minRows: 2, maxRows: 6 }}
                        placeholder='{"host": "web-1", "service": "app.service"}'
                      />
                    </Form.Item>
                    <Button
                      type="text"
                      danger
                      icon={<MinusCircleOutlined />}
                      onClick={() => remove(field.name)}
                    />
                  </Space>
                ))}
                <Button
                  type="dashed"
                  icon={<PlusOutlined />}
                  onClick={() =>
                    add({
                      kind: 'forward',
                      tool_name: 'restart_service',
                      summary: '',
                      argumentsText: JSON.stringify(
                        { host: servers[0] ?? '', service: '' },
                        null,
                        2,
                      ),
                    })
                  }
                  block
                >
                  添加步骤
                </Button>
              </Space>
            )}
          </Form.List>
        </Form>
      </Modal>

      <Modal
        title="批量操作（多主机串行）"
        open={batchOpen}
        onCancel={() => setBatchOpen(false)}
        onOk={() => void submitBatch()}
        confirmLoading={saving}
        width={680}
        destroyOnClose
      >
        <Alert
          type="info"
          showIcon
          message="每台服务器生成一组执行/核验/回滚步骤"
          description="服务器顺序即执行顺序，重复别名只保留一次；执行阶段串行，第一台失败会停止后续服务器并如实显示部分成功。"
          style={{ marginBottom: 12 }}
        />
        <Form form={batchForm} layout="vertical">
          <Form.Item
            name="title"
            label="标题"
            rules={[{ required: true, message: '请输入标题' }]}
          >
            <Input maxLength={200} placeholder="例如 批量重启订单服务" />
          </Form.Item>
          <Form.Item name="summary" label="说明">
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} maxLength={2000} />
          </Form.Item>
          <Form.Item
            name="servers"
            label="目标服务器（按顺序执行）"
            rules={[{ required: true, message: '请选择服务器' }]}
          >
            <Select
              mode="multiple"
              options={servers.map((item) => ({ value: item, label: item }))}
            />
          </Form.Item>
          <Form.Item
            name="tool_name"
            label="执行工具"
            rules={[{ required: true }]}
          >
            <Select
              options={TOOL_PRESETS.filter((item) => item.kind === 'forward').map(
                (item) => ({ value: item.value, label: item.label }),
              )}
              onChange={(value: string) => {
                const preset = TOOL_PRESETS.find((item) => item.value === value)
                if (preset) {
                  batchForm.setFieldValue(
                    'argumentsText',
                    JSON.stringify(preset.args, null, 2),
                  )
                }
              }}
            />
          </Form.Item>
          <Form.Item
            name="argumentsText"
            label="执行参数 JSON（host 自动按服务器填充）"
            rules={[{ required: true }]}
          >
            <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} />
          </Form.Item>
          <Form.Item name="verify_tool_name" label="核验工具（可选，只读）">
            <Select
              allowClear
              options={[
                { value: 'check_service_status', label: '核验：服务状态' },
                { value: 'check_disk_usage', label: '核验：磁盘使用率' },
              ]}
            />
          </Form.Item>
          <Form.Item name="verifyArgumentsText" label="核验参数 JSON">
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} />
          </Form.Item>
          <Form.Item name="rollbackToolName" label="回滚工具（可选）">
            <Select
              allowClear
              options={TOOL_PRESETS.filter((item) => item.kind !== 'verify').map(
                (item) => ({ value: item.value, label: item.label }),
              )}
            />
          </Form.Item>
          <Form.Item name="rollbackArgumentsText" label="回滚参数 JSON">
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        title={detail ? `变更详情 · ${detail.title}` : '变更详情'}
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        width={860}
        destroyOnClose
      >
        {!detail ? (
          <Empty description="暂无详情" />
        ) : (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Space wrap>
              <Tag color={STATUS_COLORS[detail.status] ?? 'default'}>
                {STATUS_LABELS[detail.status] ?? detail.status}
              </Tag>
              <Tag color={RISK_COLORS[detail.risk_level] ?? 'default'}>
                {RISK_LABELS[detail.risk_level] ?? detail.risk_level}
              </Tag>
              <Typography.Text type="secondary">
                创建人 {detail.created_by}
                {detail.policy_revision != null
                  ? ` · 策略修订 ${detail.policy_revision}`
                  : ''}
              </Typography.Text>
              {renderActions(detail)}
            </Space>
            {detail.error && (
              <Alert type="error" showIcon message={detail.error} />
            )}
            {detail.summary && <Typography.Paragraph>{detail.summary}</Typography.Paragraph>}
            {detail.impact && (
              <Typography.Paragraph type="secondary">
                预计影响：{detail.impact}
              </Typography.Paragraph>
            )}
            <Table<OpsChangeStepInfo>
              size="small"
              rowKey="id"
              dataSource={detail.steps}
              pagination={false}
              columns={[
                { title: '#', dataIndex: 'sequence', width: 50 },
                {
                  title: '类型',
                  dataIndex: 'kind',
                  width: 70,
                  render: (value) => KIND_LABELS[value] ?? value,
                },
                { title: '工具', dataIndex: 'tool_name', width: 170 },
                { title: '说明', dataIndex: 'summary', ellipsis: true },
                {
                  title: '状态',
                  dataIndex: 'status',
                  width: 100,
                  render: (value) => (
                    <Tag color={STATUS_COLORS[value] ?? 'default'}>
                      {STATUS_LABELS[value] ?? value}
                    </Tag>
                  ),
                },
                {
                  title: '结果 / 错误',
                  width: 240,
                  ellipsis: true,
                  render: (_, record) => record.error || record.result_content || '—',
                },
              ]}
            />
            <Typography.Title level={5} style={{ marginBottom: 0 }}>
              步骤参数
            </Typography.Title>
            {detail.steps.map((step) => (
              <div key={`args-${step.id}`}>
                <Typography.Text strong>
                  #{step.sequence} {step.tool_name}
                </Typography.Text>
                <pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                  {JSON.stringify(step.arguments, null, 2)}
                </pre>
              </div>
            ))}
          </Space>
        )}
      </Drawer>
    </div>
  )
}
