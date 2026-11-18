import { useCallback, useEffect, useMemo, useState } from 'react'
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
  Statistic,
  Switch,
  Table,
  Tag,
  Typography,
  message,
} from 'antd'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'

import {
  api,
  type OpsDataSourceInfo,
  type OpsDataSourceKind,
  type OpsDataSourceMetrics,
  type OpsDataSourcePayload,
  type OpsDataSourceQueryResult,
  type OpsQueryExecutionInfo,
  type OpsWorkspaceDataSourceMetrics,
} from '../api'

const KIND_OPTIONS: { value: OpsDataSourceKind; label: string; port: number | null }[] = [
  { value: 'postgres', label: 'PostgreSQL', port: 5432 },
  { value: 'mysql', label: 'MySQL / MariaDB', port: 3306 },
  { value: 'redis', label: 'Redis', port: 6379 },
  { value: 'sqlite', label: 'SQLite 本地文件', port: null },
]

const KIND_HINTS: Record<OpsDataSourceKind, string> = {
  postgres: '主机名或 IP，例如 db.internal',
  mysql: '主机名或 IP，例如 db.internal',
  redis: '主机名或 IP，例如 cache.internal',
  sqlite: '服务器上的绝对路径，例如 /opt/app/data.db',
}

const STATUS_COLORS: Record<string, string> = {
  ok: 'green',
  error: 'red',
}

interface Props {
  workspaceId: string | null
  servers: string[]
}

function formatCell(value: unknown) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export function DataSourceSection({ workspaceId, servers }: Props) {
  const [sources, setSources] = useState<OpsDataSourceInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<OpsDataSourceInfo | null>(null)
  const [form] = Form.useForm()
  const kind = Form.useWatch('kind', form) as OpsDataSourceKind | undefined

  const [consoleSource, setConsoleSource] = useState<OpsDataSourceInfo | null>(null)
  const [statement, setStatement] = useState('')
  const [paramsText, setParamsText] = useState('')
  const [maxRows, setMaxRows] = useState(200)
  const [timeoutSeconds, setTimeoutSeconds] = useState(15)
  const [running, setRunning] = useState(false)
  const [queryError, setQueryError] = useState('')
  const [result, setResult] = useState<OpsDataSourceQueryResult | null>(null)
  const [executions, setExecutions] = useState<OpsQueryExecutionInfo[]>([])
  const [metricsSource, setMetricsSource] = useState<OpsDataSourceInfo | null>(null)
  const [metrics, setMetrics] = useState<OpsDataSourceMetrics | null>(null)
  const [metricsHours, setMetricsHours] = useState(24)
  const [metricsLoading, setMetricsLoading] = useState(false)
  const [overviewOpen, setOverviewOpen] = useState(false)
  const [overview, setOverview] = useState<OpsWorkspaceDataSourceMetrics | null>(null)
  const [overviewHours, setOverviewHours] = useState(24)
  const [overviewLoading, setOverviewLoading] = useState(false)

  const load = useCallback(async () => {
    if (!workspaceId) {
      setSources([])
      return
    }
    setLoading(true)
    try {
      setSources(await api.listDataSources(workspaceId))
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加载数据源失败')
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
      kind: 'postgres',
      endpoint: '',
      port: 5432,
      database: '',
      username: '',
      password: '',
      server_id: undefined,
      enabled: true,
      redisDatabase: 0,
    })
    setFormOpen(true)
  }

  const openEdit = (record: OpsDataSourceInfo) => {
    setEditing(record)
    form.setFieldsValue({
      name: record.name,
      kind: record.kind,
      endpoint: record.endpoint,
      port: record.port ?? undefined,
      database: record.database ?? '',
      username: record.username ?? '',
      password: '',
      server_id: record.server_id ?? undefined,
      enabled: record.enabled,
      redisDatabase:
        typeof record.options?.database === 'number'
          ? record.options.database
          : Number(record.options?.database ?? 0) || 0,
    })
    setFormOpen(true)
  }

  const submit = async () => {
    if (!workspaceId) return
    const values = await form.validateFields()
    const payload: OpsDataSourcePayload = {
      name: values.name,
      workspace_id: workspaceId,
      kind: values.kind,
      endpoint: values.endpoint,
      port: values.port ?? null,
      database: values.database || null,
      username: values.username || null,
      password: values.password ? values.password : undefined,
      server_id: values.server_id || null,
      enabled: values.enabled ?? true,
      options:
        values.kind === 'redis'
          ? { database: Number(values.redisDatabase ?? 0) }
          : {},
    }
    setSaving(true)
    try {
      if (editing) {
        await api.updateDataSource(editing.id, payload)
        message.success('数据源已更新')
      } else {
        await api.createDataSource(payload)
        message.success('数据源已创建')
      }
      setFormOpen(false)
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存数据源失败')
    } finally {
      setSaving(false)
    }
  }

  const testSource = async (record: OpsDataSourceInfo) => {
    setBusyId(record.id)
    try {
      const outcome = await api.testDataSource(record.id)
      message.success(`连接成功，延迟 ${outcome.latency_ms} ms`)
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '连接失败')
      await load()
    } finally {
      setBusyId(null)
    }
  }

  const removeSource = async (record: OpsDataSourceInfo) => {
    setBusyId(record.id)
    try {
      await api.deleteDataSource(record.id)
      message.success('数据源已删除')
      await load()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '删除数据源失败')
    } finally {
      setBusyId(null)
    }
  }

  const openConsole = async (record: OpsDataSourceInfo) => {
    setConsoleSource(record)
    setResult(null)
    setQueryError('')
    setParamsText('')
    setMaxRows(200)
    setTimeoutSeconds(15)
    setStatement(
      record.kind === 'redis'
        ? 'INFO'
        : record.kind === 'sqlite'
          ? 'SELECT name FROM sqlite_master WHERE type = \'table\''
          : record.kind === 'mysql'
            ? 'SHOW TABLES'
            : 'SELECT table_schema, table_name FROM information_schema.tables LIMIT 50',
    )
    try {
      setExecutions(await api.listQueryExecutions(record.id))
    } catch {
      setExecutions([])
    }
  }

  const runQuery = async () => {
    if (!consoleSource) return
    setQueryError('')
    let params: Record<string, unknown> = {}
    if (paramsText.trim()) {
      try {
        const parsed = JSON.parse(paramsText)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('参数必须是 JSON 对象')
        }
        params = parsed as Record<string, unknown>
      } catch (error) {
        setQueryError(
          error instanceof Error ? `参数 JSON 无效：${error.message}` : '参数 JSON 无效',
        )
        return
      }
    }
    setRunning(true)
    try {
      const outcome = await api.queryDataSource(consoleSource.id, {
        statement,
        params,
        max_rows: maxRows,
        timeout_seconds: timeoutSeconds,
      })
      setResult(outcome)
      setExecutions(await api.listQueryExecutions(consoleSource.id))
      await load()
    } catch (error) {
      setResult(null)
      setQueryError(error instanceof Error ? error.message : '查询失败')
      try {
        setExecutions(await api.listQueryExecutions(consoleSource.id))
      } catch {
        // 历史加载失败不覆盖查询错误。
      }
      await load()
    } finally {
      setRunning(false)
    }
  }

  const loadMetrics = async (record: OpsDataSourceInfo, hours: number) => {
    setMetricsLoading(true)
    try {
      setMetrics(await api.getDataSourceMetrics(record.id, hours))
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加载性能观测失败')
    } finally {
      setMetricsLoading(false)
    }
  }

  const openMetrics = async (record: OpsDataSourceInfo) => {
    setMetricsSource(record)
    setMetrics(null)
    setMetricsHours(24)
    await loadMetrics(record, 24)
  }

  const loadOverview = async (hours: number) => {
    if (!workspaceId) return
    setOverviewLoading(true)
    try {
      setOverview(await api.getWorkspaceDataSourceMetrics(workspaceId, hours))
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加载性能概览失败')
    } finally {
      setOverviewLoading(false)
    }
  }

  const openOverview = async () => {
    setOverviewOpen(true)
    setOverviewHours(24)
    await loadOverview(24)
  }

  const resultColumns = useMemo(
    () =>
      (result?.columns ?? []).map((column, index) => ({
        title: column,
        dataIndex: index,
        key: `${column}-${index}`,
        ellipsis: true,
        render: (value: unknown) => formatCell(value),
      })),
    [result],
  )

  const resultRows = useMemo(
    () =>
      (result?.rows ?? []).map((row, index) => {
        const entry: Record<string, unknown> = { __key: index }
        row.forEach((value, columnIndex) => {
          entry[columnIndex] = value
        })
        return entry
      }),
    [result],
  )

  const isSqlite = kind === 'sqlite'
  const isRedis = kind === 'redis'

  return (
    <div className="ops-stack">
      <div className="ops-toolbar">
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
          刷新
        </Button>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
          新建连接
        </Button>
        <span className="ops-toolbar-spacer" />
        <Button loading={overviewLoading} onClick={() => void openOverview()}>
          性能概览
        </Button>
      </div>
      <div className="ops-section">
        <div className="ops-section-head">
          <span className="ops-section-title">数据库连接</span>
          <span className="ops-section-count">{sources.length}</span>
          <span className="ops-section-sub">只读查询，单次最多返回 200 行</span>
        </div>
      {sources.length === 0 ? (
        <Empty className="ops-empty-card" description="当前项目还没有数据库连接" />
      ) : (
        <Table<OpsDataSourceInfo>
          size="small"
          rowKey="id"
          loading={loading}
          dataSource={sources}
          pagination={false}
          columns={[
            { title: '名称', dataIndex: 'name', width: 160 },
            {
              title: '类型',
              dataIndex: 'kind_label',
              width: 130,
              render: (value) => <Tag>{value}</Tag>,
            },
            {
              title: '地址',
              width: 240,
              render: (_, record) =>
                record.kind === 'sqlite'
                  ? record.endpoint
                  : `${record.endpoint}${record.port ? `:${record.port}` : ''}${
                      record.database ? `/${record.database}` : ''
                    }`,
            },
            {
              title: '项目服务器',
              dataIndex: 'server_id',
              width: 120,
              render: (value) => value || '—',
            },
            {
              title: '状态',
              width: 130,
              render: (_, record) => (
                <Space direction="vertical" size={0}>
                  <Tag color={STATUS_COLORS[record.last_status ?? ''] ?? 'default'}>
                    {record.last_status === 'ok'
                      ? '连接正常'
                      : record.last_status === 'error'
                        ? '连接失败'
                        : '未检测'}
                  </Tag>
                  {!record.enabled && <Tag>已停用</Tag>}
                </Space>
              ),
            },
            {
              title: '操作',
              width: 300,
              render: (_, record) => (
                <Space wrap size={4}>
                  <Button
                    size="small"
                    loading={busyId === record.id}
                    onClick={() => void testSource(record)}
                  >
                    测试
                  </Button>
                  <Button size="small" onClick={() => void openConsole(record)}>
                    查询
                  </Button>
                  <Button size="small" onClick={() => void openMetrics(record)}>
                    性能
                  </Button>
                  <Button size="small" onClick={() => openEdit(record)}>
                    编辑
                  </Button>
                  <Popconfirm
                    title="删除数据源"
                    description="执行记录会一并删除，查询结果本来就不落库。"
                    onConfirm={() => void removeSource(record)}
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
        title={editing ? '编辑数据源' : '新建连接'}
        open={formOpen}
        onCancel={() => setFormOpen(false)}
        onOk={() => void submit()}
        confirmLoading={saving}
        destroyOnClose
        width={560}
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="name"
            label="名称"
            rules={[{ required: true, message: '请输入名称' }]}
          >
            <Input maxLength={100} placeholder="例如 订单库（只读）" />
          </Form.Item>
          <Form.Item name="kind" label="类型" rules={[{ required: true }]}>
            <Select
              options={KIND_OPTIONS.map((item) => ({
                value: item.value,
                label: item.label,
              }))}
              onChange={(value: OpsDataSourceKind) => {
                const option = KIND_OPTIONS.find((item) => item.value === value)
                form.setFieldValue('port', option?.port ?? undefined)
              }}
            />
          </Form.Item>
          <Form.Item
            name="endpoint"
            label={isSqlite ? '数据库文件绝对路径' : '主机'}
            rules={[{ required: true, message: '请输入地址' }]}
          >
            <Input maxLength={500} placeholder={KIND_HINTS[kind ?? 'postgres']} />
          </Form.Item>
          {!isSqlite && (
            <Form.Item name="port" label="端口">
              <InputNumber min={1} max={65535} style={{ width: '100%' }} />
            </Form.Item>
          )}
          {!isRedis && !isSqlite && (
            <Form.Item name="database" label="数据库名">
              <Input maxLength={200} placeholder="例如 orders" />
            </Form.Item>
          )}
          {!isSqlite && (
            <Form.Item name="username" label="用户名">
              <Input maxLength={200} placeholder="建议使用只读账号" />
            </Form.Item>
          )}
          {!isSqlite && (
            <Form.Item
              name="password"
              label={editing?.password_set ? '密码（留空保持不变）' : '密码'}
            >
              <Input.Password
                maxLength={500}
                placeholder={editing?.password_set ? '已保存，留空不修改' : '仅保存密文'}
              />
            </Form.Item>
          )}
          {isRedis && (
            <Form.Item name="redisDatabase" label="Redis 数据库编号">
              <InputNumber min={0} max={15} style={{ width: '100%' }} />
            </Form.Item>
          )}
          <Form.Item name="server_id" label="关联项目服务器（可选）">
            <Select
              allowClear
              placeholder="不关联也可以"
              options={servers.map((item) => ({ value: item, label: item }))}
            />
          </Form.Item>
          <Form.Item name="enabled" label="启用" valuePropName="checked">
            <Switch />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        title={
          consoleSource
            ? `查询控制台 · ${consoleSource.name}（${consoleSource.kind_label}）`
            : '查询控制台'
        }
        open={Boolean(consoleSource)}
        onClose={() => setConsoleSource(null)}
        width={820}
        destroyOnClose
      >
        {consoleSource && (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Alert
              type="warning"
              showIcon
              message="只读"
              description={
                consoleSource.kind === 'redis'
                  ? 'Redis 只放行 PING/INFO/SCAN/GET/HGET/LRANGE 等只读命令；KEYS、MONITOR、EVAL、写入命令会被拒绝。'
                  : '一次只能执行一条只读语句；多语句、写入关键字、危险函数会被拒绝。'
              }
            />
            <Input.TextArea
              value={statement}
              onChange={(event) => setStatement(event.target.value)}
              autoSize={{ minRows: 4, maxRows: 10 }}
              placeholder={
                consoleSource.kind === 'redis'
                  ? 'SCAN 0 COUNT 20'
                  : 'SELECT * FROM orders LIMIT 20'
              }
            />
            <Space wrap>
              <Typography.Text>参数 JSON（可选）</Typography.Text>
              <Input
                value={paramsText}
                onChange={(event) => setParamsText(event.target.value)}
                style={{ width: 320 }}
                placeholder='{"id": 1}'
              />
            </Space>
            <Space wrap>
              <Typography.Text>最多行数</Typography.Text>
              <InputNumber
                min={1}
                max={1000}
                value={maxRows}
                onChange={(value) => setMaxRows(Number(value ?? 200))}
              />
              <Typography.Text>超时（秒）</Typography.Text>
              <InputNumber
                min={1}
                max={60}
                value={timeoutSeconds}
                onChange={(value) => setTimeoutSeconds(Number(value ?? 15))}
              />
              <Button
                type="primary"
                loading={running}
                disabled={!statement.trim()}
                onClick={() => void runQuery()}
              >
                执行
              </Button>
            </Space>
            {queryError && (
              <Alert type="error" showIcon message="查询失败" description={queryError} />
            )}
            {result && (
              <Space direction="vertical" size="small" style={{ width: '100%' }}>
                <Space wrap>
                  <Tag color={result.truncated ? 'orange' : 'green'}>
                    {result.row_count} 行
                    {result.truncated ? '（已截断）' : ''}
                  </Tag>
                  <Tag>{result.elapsed_ms} ms</Tag>
                  <Typography.Text type="secondary" code>
                    {result.statement}
                  </Typography.Text>
                </Space>
                <Table
                  size="small"
                  rowKey="__key"
                  dataSource={resultRows}
                  columns={resultColumns}
                  pagination={false}
                  scroll={{ x: 'max-content' }}
                />
              </Space>
            )}
            <Typography.Title level={5} style={{ marginBottom: 0 }}>
              执行记录
            </Typography.Title>
            <Table<OpsQueryExecutionInfo>
              size="small"
              rowKey="id"
              dataSource={executions}
              pagination={{ pageSize: 8, hideOnSinglePage: true }}
              columns={[
                {
                  title: '时间',
                  dataIndex: 'created_at',
                  width: 180,
                  render: (value) =>
                    value ? new Date(value).toLocaleString() : '—',
                },
                {
                  title: '状态',
                  dataIndex: 'status',
                  width: 90,
                  render: (value) => (
                    <Tag color={value === 'succeeded' ? 'green' : 'red'}>
                      {value === 'succeeded' ? '成功' : '失败'}
                    </Tag>
                  ),
                },
                {
                  title: '语句',
                  dataIndex: 'statement',
                  ellipsis: true,
                },
                { title: '行数', dataIndex: 'row_count', width: 80 },
                {
                  title: '耗时',
                  dataIndex: 'elapsed_ms',
                  width: 90,
                  render: (value) => `${value} ms`,
                },
                {
                  title: '错误',
                  dataIndex: 'error',
                  width: 200,
                  ellipsis: true,
                  render: (value) => value || '—',
                },
              ]}
            />
          </Space>
        )}
      </Drawer>

      <Drawer
        title={
          metricsSource
            ? `性能观测 · ${metricsSource.name}（${metricsSource.kind_label}）`
            : '性能观测'
        }
        open={Boolean(metricsSource)}
        onClose={() => setMetricsSource(null)}
        width={860}
        destroyOnClose
      >
        {metricsSource && (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Space wrap>
              <Typography.Text>时间窗口</Typography.Text>
              <Select
                value={metricsHours}
                style={{ width: 140 }}
                options={[
                  { value: 24, label: '最近 24 小时' },
                  { value: 168, label: '最近 7 天' },
                  { value: 720, label: '最近 30 天' },
                ]}
                onChange={(value: number) => {
                  setMetricsHours(value)
                  void loadMetrics(metricsSource, value)
                }}
              />
              <Typography.Text type="secondary">
                慢查询阈值 {metrics?.slow_threshold_ms ?? 1000} ms
              </Typography.Text>
            </Space>
            {metricsLoading && <Typography.Text type="secondary">加载中…</Typography.Text>}
            {!metricsLoading && metrics && (
              <>
                <Space wrap size="large">
                  <Statistic title="执行次数" value={metrics.summary.total} />
                  <Statistic
                    title="成功率"
                    value={
                      metrics.summary.success_rate == null
                        ? '—'
                        : `${Math.round(metrics.summary.success_rate * 1000) / 10}%`
                    }
                  />
                  <Statistic
                    title="P50 延迟"
                    value={metrics.summary.p50_elapsed_ms ?? '—'}
                    suffix={metrics.summary.p50_elapsed_ms == null ? '' : 'ms'}
                  />
                  <Statistic
                    title="P95 延迟"
                    value={metrics.summary.p95_elapsed_ms ?? '—'}
                    suffix={metrics.summary.p95_elapsed_ms == null ? '' : 'ms'}
                  />
                  <Statistic title="慢查询" value={metrics.summary.slow_count} />
                  <Statistic title="返回行数" value={metrics.summary.rows_returned} />
                </Space>
                {metrics.last_error && (
                  <Alert
                    type="error"
                    showIcon
                    message="最近一次失败"
                    description={`${metrics.last_error}${
                      metrics.last_error_at
                        ? `（${new Date(metrics.last_error_at).toLocaleString()}）`
                        : ''
                    }`}
                  />
                )}
                <Typography.Title level={5} style={{ marginBottom: 0 }}>
                  趋势
                </Typography.Title>
                {metrics.trend.length === 0 ? (
                  <Empty description="窗口内没有执行记录" />
                ) : (
                  <Table
                    size="small"
                    rowKey="bucket_start"
                    dataSource={metrics.trend}
                    pagination={false}
                    columns={[
                      {
                        title: metrics.bucket_seconds === 3600 ? '小时' : '日期',
                        dataIndex: 'bucket_start',
                        render: (value) => new Date(value).toLocaleString(),
                      },
                      { title: '执行', dataIndex: 'total', width: 80 },
                      { title: '失败', dataIndex: 'failed', width: 80 },
                      {
                        title: '平均延迟',
                        dataIndex: 'avg_elapsed_ms',
                        width: 110,
                        render: (value) => (value == null ? '—' : `${value} ms`),
                      },
                      {
                        title: 'P95',
                        dataIndex: 'p95_elapsed_ms',
                        width: 100,
                        render: (value) => (value == null ? '—' : `${value} ms`),
                      },
                      { title: '返回行数', dataIndex: 'rows_returned', width: 100 },
                    ]}
                  />
                )}
                <Typography.Title level={5} style={{ marginBottom: 0 }}>
                  高频语句（已脱敏）
                </Typography.Title>
                {metrics.top_statements.length === 0 ? (
                  <Empty description="窗口内没有语句统计" />
                ) : (
                  <Table
                    size="small"
                    rowKey="statement"
                    dataSource={metrics.top_statements}
                    pagination={false}
                    columns={[
                      { title: '语句', dataIndex: 'statement', ellipsis: true },
                      { title: '次数', dataIndex: 'count', width: 80 },
                      { title: '失败', dataIndex: 'failed', width: 80 },
                      {
                        title: '平均延迟',
                        dataIndex: 'avg_elapsed_ms',
                        width: 110,
                        render: (value) => (value == null ? '—' : `${value} ms`),
                      },
                      {
                        title: 'P95',
                        dataIndex: 'p95_elapsed_ms',
                        width: 100,
                        render: (value) => (value == null ? '—' : `${value} ms`),
                      },
                    ]}
                  />
                )}
              </>
            )}
          </Space>
        )}
      </Drawer>

      <Drawer
        title="数据源性能概览"
        open={overviewOpen}
        onClose={() => setOverviewOpen(false)}
        width={860}
        destroyOnClose
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Space wrap>
            <Typography.Text>时间窗口</Typography.Text>
            <Select
              value={overviewHours}
              style={{ width: 140 }}
              options={[
                { value: 24, label: '最近 24 小时' },
                { value: 168, label: '最近 7 天' },
                { value: 720, label: '最近 30 天' },
              ]}
              onChange={(value: number) => {
                setOverviewHours(value)
                void loadOverview(value)
              }}
            />
            {overview && (
              <Typography.Text type="secondary">
                共 {overview.summary.total} 次执行 · 失败 {overview.summary.failed}
              </Typography.Text>
            )}
          </Space>
          {overviewLoading ? (
            <Typography.Text type="secondary">加载中…</Typography.Text>
          ) : !overview || overview.sources.length === 0 ? (
            <Empty description="当前项目没有数据源" />
          ) : (
            <Table
              size="small"
              rowKey="data_source_id"
              dataSource={overview.sources}
              pagination={false}
              columns={[
                { title: '数据源', dataIndex: 'name', width: 160 },
                { title: '类型', dataIndex: 'kind', width: 100 },
                { title: '执行', dataIndex: 'total', width: 80 },
                {
                  title: '成功率',
                  dataIndex: 'success_rate',
                  width: 100,
                  render: (value: number | null) =>
                    value == null ? '—' : `${Math.round(value * 1000) / 10}%`,
                },
                {
                  title: 'P95',
                  dataIndex: 'p95_elapsed_ms',
                  width: 100,
                  render: (value: number | null) =>
                    value == null ? '—' : `${value} ms`,
                },
                { title: '慢查询', dataIndex: 'slow_count', width: 90 },
                { title: '返回行数', dataIndex: 'rows_returned', width: 100 },
              ]}
            />
          )}
        </Space>
      </Drawer>
    </div>
  )
}
