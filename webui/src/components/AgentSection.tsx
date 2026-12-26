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
  type OpsAgentInstallResult,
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
  const [installResult, setInstallResult] = useState<OpsAgentInstallResult | null>(null)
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
    const origin = typeof window === 'undefined' ? '' : window.location.origin
    const reachable =
      origin && !/^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(origin)
        ? origin
        : ''
    form.setFieldsValue({
      name: '',
      server_alias: servers[0],
      enrollment_ttl_hours: 24,
      server_url: reachable,
    })
    setFormOpen(true)
  }

  const submit = async () => {
    if (!workspaceId) return
    const values = await form.validateFields()
    const ttlLabel =
      values.enrollment_ttl_hours === 'never'
        ? '永不过期'
        : values.enrollment_ttl_hours === 1
          ? '1 小时'
          : values.enrollment_ttl_hours === 24
            ? '24 小时'
            : values.enrollment_ttl_hours === 168
              ? '7 天'
              : '30 天'
    Modal.confirm({
      title: '确认安装被控端？',
      width: 580,
      content: (
        <div className="agent-install-confirm">
          <p>
            服务器 <b>{values.server_alias}</b>，令牌有效期 <b>{ttlLabel}</b>。
          </p>
          <p>回连地址：<code>{values.server_url}</code></p>
          <p>将通过 SSH 执行以下操作：</p>
          <ul>
            <li>上传客户端到 /opt/ops-agent/agent-client.mjs</li>
            <li>写入 /etc/ops-agent/agent.env 和 systemd 服务 ops-agent-client.service</li>
            <li>启动并设为开机自启，然后等待心跳</li>
          </ul>
          <p className="agent-install-warning">
            会使用 sudo 写系统目录并启动服务；需要目标机有 Node.js、systemd 和 root / 免密 sudo。
          </p>
        </div>
      ),
      okText: '开始安装',
      cancelText: '取消',
      onOk: async () => {
        setSaving(true)
        try {
          const created = await api.createAgentEndpoint({
            workspace_id: workspaceId,
            name: values.name,
            server_alias: values.server_alias,
            enrollment_ttl_hours:
              values.enrollment_ttl_hours === 'never'
                ? 0
                : Number(values.enrollment_ttl_hours),
          })
          setFormOpen(false)
          const result = await api.installAgentEndpoint({
            endpoint_id: created.id,
            server_url: values.server_url,
            enrollment_token: created.enrollment_token,
          })
          setInstallResult(result)
          if (result.status !== 'installed') setTokenInfo(created)
          await load()
        } catch (error) {
          message.error(error instanceof Error ? error.message : '安装被控端失败')
        } finally {
          setSaving(false)
        }
      },
    })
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
    <div className="ops-stack">
      <div className="ops-toolbar">
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
          刷新
        </Button>
        <Button
          type="primary"
          icon={<PlusOutlined />}
          disabled={servers.length === 0}
          onClick={openCreate}
        >
          安装被控端
        </Button>
      </div>
      <div className="ops-section">
        <div className="ops-section-head">
          <span className="ops-section-title">被控端</span>
          <span className="ops-section-count">{endpoints.length}</span>
          <span className="ops-section-sub">可用服务器 {servers.length} 台</span>
        </div>
        <p className="ops-section-help">
          被控端是可选的反向连接通道：服务器只需能出网，不必开放入站端口；注册后该服务器的命令会自动走被控端，不再依赖 SSH。
          “安装被控端”会通过 SSH 自动上传客户端、写 systemd 服务并启动；目标机需要 Node.js、systemd 和 root / 免密 sudo。
        </p>
      {endpoints.length === 0 ? (
        <Empty
          className="ops-empty-card"
          description="当前项目还没有被控端。点击“安装被控端”填写回连地址后会自动安装并启动。"
        />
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
                    {record.enrollment_expires_at
                      ? formatTime(record.enrollment_expires_at)
                      : record.enrollment_prefix
                        ? '永不过期'
                        : '已完成'}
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
      </div>

      <Modal
        title="安装被控端"
        open={formOpen}
        onCancel={() => setFormOpen(false)}
        onOk={() => void submit()}
        confirmLoading={saving}
        okText="下一步"
        cancelText="取消"
        width={560}
        destroyOnClose
      >
        <p className="ops-form-hint">
          将通过 SSH 自动安装：上传客户端、写 systemd 服务并启动，然后等待心跳。需要目标机有 Node.js、systemd，并支持 root 或免密 sudo。
        </p>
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
          <Form.Item
            name="server_url"
            label="回连地址"
            rules={[
              { required: true, message: '请填写被控端能访问的 YOUJI 地址' },
              {
                pattern: /^https?:\/\//i,
                message: '必须以 http:// 或 https:// 开头',
              },
            ]}
            extra="目标服务器要能访问这个地址；不能填桌面端的 127.0.0.1。"
          >
            <Input placeholder="例如 https://ops.example.com 或 http://100.x.x.x:8899" />
          </Form.Item>
          <Form.Item name="enrollment_ttl_hours" label="注册令牌有效期">
            <Select
              options={[
                { value: 1, label: '1 小时' },
                { value: 24, label: '24 小时' },
                { value: 168, label: '7 天' },
                { value: 720, label: '30 天' },
                { value: 'never', label: '永不过期' },
              ]}
            />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="被控端安装结果"
        open={Boolean(installResult)}
        onCancel={() => setInstallResult(null)}
        footer={
          <Space>
            {installResult?.status === 'failed' ? (
              <Button
                onClick={() => {
                  setInstallResult(null)
                  setTokenInfo(tokenInfo)
                }}
              >
                查看注册令牌
              </Button>
            ) : null}
            <Button type="primary" onClick={() => setInstallResult(null)}>
              完成
            </Button>
          </Space>
        }
        width={720}
      >
        {installResult ? (
          <div className="agent-install-result">
            <div className="agent-install-result-head">
              <Tag color={installResult.status === 'installed' ? 'green' : 'red'}>
                {installResult.status === 'installed' ? '安装成功' : '安装失败'}
              </Tag>
              <span>
                {installResult.server_alias} · {installResult.server_url}
              </span>
            </div>
            {installResult.error ? (
              <p className="agent-install-error">{installResult.error}</p>
            ) : null}
            <div className="agent-install-paths">
              <div><span>客户端</span><code>{installResult.client_path}</code></div>
              <div><span>环境文件</span><code>{installResult.env_path}</code></div>
              <div><span>服务</span><code>{installResult.service_path}</code></div>
              <div><span>状态目录</span><code>{installResult.state_dir}</code></div>
            </div>
            <ol className="agent-install-steps">
              {installResult.steps.map((step) => (
                <li key={step.label} className={step.ok ? 'is-ok' : 'is-error'}>
                  <b>{step.label}</b>
                  <span>{step.detail}</span>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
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
          {jobsLoading ? (
            <Typography.Text type="secondary">加载中…</Typography.Text>
          ) : jobs.length === 0 ? (
            <Empty className="ops-empty-card" description="还没有任务记录" />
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
                              : value === 'cancelled'
                                ? 'default'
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
    </div>
  )
}
