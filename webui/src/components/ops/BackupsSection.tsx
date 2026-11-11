import { memo, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Empty,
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
  Typography,
  message,
} from 'antd'
import { PlusOutlined } from '@ant-design/icons'

import {
  api,
  type OpsActionPayload,
  type OpsBackupInfo,
  type OpsBackupRuleInfo,
  type OpsBackupRulePayload,
  type OpsCleanupPlan,
  type OpsResourceInfo,
} from '../../api'
import { formatTime } from '../../status'
import { fetchText, statusColor } from './shared'

const { Text } = Typography

interface Props {
  workspaceId: string | null
  resources: OpsResourceInfo[]
}

export const BackupsSection = memo(function BackupsSection({
  workspaceId,
  resources,
}: Props) {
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
  const [actionLoading, setActionLoading] = useState(false)
  const [pendingAction, setPendingAction] = useState<{
    approvalId: string
    summary: string
    action: OpsActionPayload['action']
  } | null>(null)
  useEffect(() => {
    setBackupServer((current) =>
      current && resources.some((item) => item.resource_id === current)
        ? current
        : resources[0]?.resource_id || null,
    )
  }, [resources])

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

  return (
    <>
    <div className="ops-stack">
      <div className="ops-toolbar">
        <Select
          style={{ width: 200 }}
          placeholder="选择服务器"
          value={backupServer || undefined}
          onChange={setBackupServer}
          options={resources.map((item) => ({
            value: item.resource_id,
            label: item.role ? `${item.resource_id} · ${item.role}` : item.resource_id,
          }))}
        />
        <span className="ops-toolbar-field">
          <Input
            style={{ width: '100%' }}
            placeholder="远程文件绝对路径，例如 /opt/app/app.jar"
            value={backupPath}
            onChange={(event) => setBackupPath(event.target.value)}
          />
        </span>
        <Button onClick={() => void loadBackups()}>查询版本</Button>
        <Button type="primary" disabled={!backupPath.trim()} onClick={createBackup}>
          创建备份
        </Button>
        <Button disabled={!backupPath.trim()} onClick={() => void openCleanupPlan()}>
          预览清理
        </Button>
        <Button onClick={openBackupRules}>备份规则</Button>
      </div>
      <div className="ops-section">
        <div className="ops-section-head">
          <span className="ops-section-title">版本列表</span>
          <span className="ops-section-count">{backups.length}</span>
          <span className="ops-section-sub">
            {backupPath.trim() ? backupPath.trim() : '选好服务器与路径后查询历史版本'}
          </span>
        </div>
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
      </div>
    </div>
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
          确认后立即执行，结果会写入审计记录。
        </Text>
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
    </>
  )
})
