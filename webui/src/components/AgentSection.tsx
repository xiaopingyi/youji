import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Drawer,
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
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'

import {
  api,
  type OpsAgentEndpointCreated,
  type OpsAgentEndpointInfo,
  type OpsAgentJobInfo,
} from '../api'

const STATUS_LABELS: Record<string, { text: string; color: string }> = {
  pending: { text: '待注册', color: 'gold' },
  active: { text: '已连接', color: 'green' },
  disabled: { text: '已停用', color: 'default' },
}

function formatTime(value: string | null | undefined) {
  return value ? new Date(value).toLocaleString() : '—'
}

interface Props {
  workspaceId: string | null
  servers: string[]
}

export function AgentSection({ workspaceId, servers }: Props) {
  const [endpoints, setEndpoints] = useState<OpsAgentEndpointInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [tokenInfo, setTokenInfo] = useState<OpsAgentEndpointCreated | null>(null)
  const [jobsEndpoint, setJobsEndpoint] = useState<OpsAgentEndpointInfo | null>(null)
  const [jobs, setJobs] = useState<OpsAgentJobInfo[]>([])
  const [jobsLoading, setJobsLoading] = useState(false)
  const [form] = Form.useForm()

  const load = useCallback(async () => {
    if (!workspaceId) {
      setEndpoints([])
      return
    }
    setLoading(true)
    try {
      setEndpoints(await api.listAgentEndpoints(workspaceId))
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加载 Agent 端点失败')
    } finally {
      setLoading(false)
    }
  }, [workspaceId])

  useEffect(() => {
    void load()
  }, [load])

  const openCreate = () => {
    form.setFieldsValue({
      name: '',
      server_alias: servers[0],
      enrollment_ttl_hours: 24,
    })
    setFormOpen(true)
  }

  const submit = async () => {
    if (!workspaceId) return
    const values = await form.validateFields()
    setSaving(true)
    try {
      const created = await api.createAgentEndpoint({
        workspace_id: workspaceId,
        name: values.name,
        server_alias: values.server_alias,
        enrollment_ttl_hours: values.enrollment_ttl_hours,
      })
      setFormOpen(false)
      setTokenInfo(created)
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '创建 Agent 端点失败')
    } finally {
      setSaving(false)
    }
  }

  const toggleEnabled = async (record: OpsAgentEndpointInfo, enabled: boolean) => {
    setBusyId(record.id)
    try {
      await api.updateAgentEndpoint(record.id, { enabled })
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '更新端点状态失败')
    } finally {
      setBusyId(null)
    }
  }

  const rotate = async (record: OpsAgentEndpointInfo) => {
    setBusyId(record.id)
    try {
      const rotated = await api.rotateAgentEndpoint(record.id)
      setTokenInfo(rotated)
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '重新签发令牌失败')
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (record: OpsAgentEndpointInfo) => {
    setBusyId(record.id)
    try {
      await api.deleteAgentEndpoint(record.id)
      message.success('Agent 端点已删除')
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '删除端点失败')
    } finally {
      setBusyId(null)
    }
  }

  const openJobs = async (record: OpsAgentEndpointInfo) => {
    setJobsEndpoint(record)
    setJobs([])
    setJobsLoading(true)
    try {
      setJobs(await api.listAgentJobs(record.id))
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加载任务记录失败')
    } finally {
      setJobsLoading(false)
    }
  }

  const copyToken = async () => {
    if (!tokenInfo) return
    try {
      await navigator.clipboard.writeText(tokenInfo.enrollment_token)
      message.success('注册令牌已复制')
    } catch {
      message.warning('复制失败，请手动选择令牌')
    }
  }

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="常驻被控端（反向出网）"
        description="被控机主动轮询后端领取任务，不需要开放 SSH 入站。注册令牌只能使用一次，换取 24 小时会话令牌；数据库只保存令牌摘要。端点启用后，该服务器的远程命令优先走 Agent 通道；停用会显式报错，不会静默回退 SSH。任务有超时与输出上限，被控端还会执行本地拒绝规则。"
      />
      <Space wrap>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
          刷新
        </Button>
        <Button
          type="primary"
          icon={<PlusOutlined />}
          disabled={servers.length === 0}
          onClick={openCreate}
        >
          新建 Agent 端点
        </Button>
        <Typography.Text type="secondary">
          共 {endpoints.length} 个端点；可用服务器 {servers.length} 台
        </Typography.Text>
      </Space>
      {endpoints.length === 0 ? (
        <Empty description="当前项目还没有 Agent 端点。创建后把注册令牌交给被控机执行一次注册。" />
      ) : (
        <Table<OpsAgentEndpointInfo>
          size="small"
          rowKey="id"
          loading={loading}
          dataSource={endpoints}
          pagination={false}
          columns={[
            { title: '名称', dataIndex: 'name', width: 160 },
            {
              title: '服务器',
              width: 150,
              render: (_, record) => (
                <Space direction="vertical" size={0}>
                  <Tag>{record.server_alias}</Tag>
                  <Typography.Text type="secondary">
                    {record.hostname || '未上报主机名'}
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: '状态',
              width: 150,
              render: (_, record) => {
                const label = STATUS_LABELS[record.status] ?? {
                  text: record.status,
                  color: 'default',
                }
                return (
                  <Space direction="vertical" size={0}>
                    <Tag color={label.color}>{label.text}</Tag>
                    <Typography.Text type="secondary">
                      最近心跳 {formatTime(record.last_seen_at)}
                    </Typography.Text>
                  </Space>
                )
              },
            },
            {
              title: '令牌',
              width: 210,
              render: (_, record) => (
                <Space direction="vertical" size={0}>
                  <Typography.Text>
                    会话 {record.token_prefix ? `${record.token_prefix}…` : '—'}
                  </Typography.Text>
                  <Typography.Text type="secondary">
                    过期 {formatTime(record.token_expires_at)}
                  </Typography.Text>
                  <Typography.Text type="secondary">
                    注册 {record.enrollment_prefix ? `${record.enrollment_prefix}…` : '—'} ·{' '}
                    {formatTime(record.enrollment_expires_at)}
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: '版本',
              width: 130,
              render: (_, record) => (
                <Space direction="vertical" size={0}>
                  <span>{record.agent_version || '—'}</span>
                  <Typography.Text type="secondary">
                    {record.capabilities?.platform
                      ? String(record.capabilities.platform)
                      : '—'}
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: '操作',
              width: 320,
              render: (_, record) => (
                <Space wrap size={4}>
                  <Switch
                    size="small"
                    checked={record.status !== 'disabled'}
                    loading={busyId === record.id}
                    onChange={(checked) => void toggleEnabled(record, checked)}
                  />
                  <Button size="small" onClick={() => void openJobs(record)}>
                    任务
                  </Button>
                  <Button
                    size="small"
                    loading={busyId === record.id}
                    onClick={() => void rotate(record)}
                  >
                    重签令牌
                  </Button>
                  <Popconfirm
                    title="删除 Agent 端点"
                    description="会话令牌与任务记录会一并删除。"
                    onConfirm={() => void remove(record)}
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
        title="新建 Agent 端点"
        open={formOpen}
        onCancel={() => setFormOpen(false)}
        onOk={() => void submit()}
        confirmLoading={saving}
        width={560}
        destroyOnClose
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="name"
            label="端点名称"
            rules={[{ required: true, message: '请输入端点名称' }]}
          >
            <Input maxLength={120} placeholder="例如 边缘节点-01" />
          </Form.Item>
          <Form.Item
            name="server_alias"
            label="对应服务器"
            rules={[{ required: true, message: '请选择服务器' }]}
          >
            <Select options={servers.map((item) => ({ value: item, label: item }))} />
          </Form.Item>
          <Form.Item name="enrollment_ttl_hours" label="注册令牌有效期（小时）">
            <InputNumber min={1} max={168} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="注册令牌（只显示一次）"
        open={Boolean(tokenInfo)}
        onCancel={() => setTokenInfo(null)}
        footer={
          <Space>
            <Button onClick={() => void copyToken()}>复制令牌</Button>
            <Button type="primary" onClick={() => setTokenInfo(null)}>
              我已保存
            </Button>
          </Space>
        }
        width={620}
      >
        {tokenInfo && (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Alert
              type="warning"
              showIcon
              message="关闭后无法再次查看明文令牌"
              description="令牌只保存摘要。如果丢失，请使用「重签令牌」生成新的注册令牌；旧会话会立即失效。"
            />
            <Typography.Text copyable code style={{ wordBreak: 'break-all' }}>
              {tokenInfo.enrollment_token}
            </Typography.Text>
            <Typography.Text type="secondary">在被控机执行一次：</Typography.Text>
            <Typography.Paragraph
              copyable
              code
              style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}
            >
              {`python -m ops_agent.agent_client --server http://<后端地址> --enrollment-token ${tokenInfo.enrollment_token}`}
            </Typography.Paragraph>
            <Typography.Text type="secondary">
              注册成功后会话文件默认写入 ~/.ops-agent/agent/session.json（0600）。随后可直接运行
              `python -m ops_agent.agent_client`，或启用随包提供的 systemd 模板。
            </Typography.Text>
          </Space>
        )}
      </Modal>

      <Drawer
        title={
          jobsEndpoint ? `任务记录 · ${jobsEndpoint.name}` : '任务记录'
        }
        open={Boolean(jobsEndpoint)}
        onClose={() => setJobsEndpoint(null)}
        width={820}
        destroyOnClose
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="只保留脱敏后的任务元数据与截断输出"
            description="任务输出按创建时的上限截断；失败与超时会保留错误原因，便于排查。"
          />
          {jobsLoading ? (
            <Typography.Text type="secondary">加载中…</Typography.Text>
          ) : jobs.length === 0 ? (
            <Empty description="还没有任务记录" />
          ) : (
            <Table<OpsAgentJobInfo>
              size="small"
              rowKey="id"
              dataSource={jobs}
              pagination={{ pageSize: 20 }}
              columns={[
                {
                  title: '状态',
                  dataIndex: 'status',
                  width: 100,
                  render: (value: string) => (
                    <Tag
                      color={
                        value === 'succeeded'
                          ? 'green'
                          : value === 'timeout'
                            ? 'orange'
                            : value === 'failed'
                              ? 'red'
                              : 'blue'
                      }
                    >
                      {value}
                    </Tag>
                  ),
                },
                {
                  title: '命令',
                  dataIndex: 'command',
                  ellipsis: true,
                },
                {
                  title: '创建',
                  dataIndex: 'created_at',
                  width: 170,
                  render: (value) => formatTime(value),
                },
                {
                  title: '耗时/退出',
                  width: 120,
                  render: (_, record) => (
                    <Space direction="vertical" size={0}>
                      <Typography.Text>
                        {record.exit_code == null ? '—' : `退出码 ${record.exit_code}`}
                      </Typography.Text>
                      <Typography.Text type="secondary">
                        {record.truncated ? '输出已截断' : '输出完整'}
                      </Typography.Text>
                    </Space>
                  ),
                },
                {
                  title: '结果',
                  width: 240,
                  render: (_, record) => {
                    const text =
                      record.error ||
                      (record.stdout || record.stderr || '').trim() ||
                      '—'
                    return (
                      <Typography.Text ellipsis={{ tooltip: text }} style={{ maxWidth: 220 }}>
                        {text}
                      </Typography.Text>
                    )
                  },
                },
              ]}
            />
          )}
        </Space>
      </Drawer>
    </Space>
  )
}
