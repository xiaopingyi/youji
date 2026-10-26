import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  Drawer,
  Empty,
  Modal,
  Segmented,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  DollarOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'

import {
  api,
  type EvalResultInfo,
  type EvalRunInfo,
  type UsageAlerts,
  type UsageSummary,
} from '../api'
import { formatTime } from '../status'
import { AuditLogPanel } from './AuditLogPanel'

const { Text } = Typography

interface Props {
  open: boolean
  onClose: () => void
}

const RANGES = [
  { label: '7 天', value: 7 },
  { label: '14 天', value: 14 },
  { label: '30 天', value: 30 },
]

const MODEL_COLORS = [
  '#4f6bff',
  '#745cff',
  '#12b76a',
  '#f59e0b',
  '#06b6d4',
  '#e5484d',
]

function compact(value: number | null | undefined): string {
  const number = Number(value ?? 0)
  if (number >= 1_000_000_000) return `${(number / 1_000_000_000).toFixed(2)}B`
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(2)}M`
  if (number >= 1000) return `${(number / 1000).toFixed(1)}k`
  return String(number)
}

function duration(value: number | null | undefined): string {
  const number = Number(value ?? 0)
  if (number >= 60_000) return `${(number / 60_000).toFixed(1)} min`
  if (number >= 1000) return `${(number / 1000).toFixed(1)} s`
  return `${Math.round(number)} ms`
}

function money(value: number | null | undefined): string {
  return `$${Number(value ?? 0).toFixed(4)}`
}

function percent(value: number, total: number): string {
  if (!total) return '0%'
  return `${Math.round((value / total) * 100)}%`
}

function variantHit(
  summary: Record<string, unknown> | undefined,
  key: 'A' | 'B',
): number | null {
  const stat = summary?.[key] as { hit_rate?: number } | undefined
  return typeof stat?.hit_rate === 'number' ? stat.hit_rate : null
}


function smoothPath(
  points: Array<{ x: number; y: number }>,
  floor: number,
): string {
  if (points.length === 0) return ''
  if (points.length === 1) return `M ${points[0].x},${points[0].y}`
  let path = `M ${points[0].x},${points[0].y}`
  for (let index = 0; index < points.length - 1; index += 1) {
    const previous = points[Math.max(0, index - 1)]
    const current = points[index]
    const next = points[index + 1]
    const after = points[Math.min(points.length - 1, index + 2)]
    const control1 = {
      x: current.x + (next.x - previous.x) / 6,
      y: Math.min(
        floor,
        Math.max(0, current.y + (next.y - previous.y) / 6),
      ),
    }
    const control2 = {
      x: next.x - (after.x - current.x) / 6,
      y: Math.min(floor, Math.max(0, next.y - (after.y - current.y) / 6)),
    }
    path += ` C ${control1.x},${control1.y} ${control2.x},${control2.y} ${next.x},${next.y}`
  }
  return path
}

function TrendChart({ data }: { data: UsageSummary['by_day'] }) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(720)

  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const update = () => setWidth(element.clientWidth || 720)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const height = 168
  const padX = 10
  const padTop = 12
  const padBottom = 8
  const innerW = Math.max(1, width - padX * 2)
  const innerH = height - padTop - padBottom
  const max = Math.max(1, ...data.flatMap((item) => [item.calls, item.runs]))
  const pointX = (index: number) =>
    data.length <= 1
      ? padX + innerW / 2
      : padX + (index / (data.length - 1)) * innerW
  const pointY = (value: number) =>
    padTop + innerH - (Math.min(value, max) / max) * innerH
  const callsPoints = data.map((item, index) => ({
    x: pointX(index),
    y: pointY(item.calls),
  }))
  const runsPoints = data.map((item, index) => ({
    x: pointX(index),
    y: pointY(item.runs),
  }))
  const callsPath = smoothPath(callsPoints, height - padBottom)
  const runsPath = smoothPath(runsPoints, height - padBottom)
  const area =
    callsPoints.length > 0
      ? `${callsPath} L ${callsPoints[callsPoints.length - 1].x},${height - padBottom} L ${callsPoints[0].x},${height - padBottom} Z`
      : ''
  const labelStep = Math.max(1, Math.ceil(data.length / 7))
  const showDots = data.length <= 16

  return (
    <div className="monitor-trend-chart" ref={containerRef}>
      <svg
        width={width}
        height={height}
        role="img"
        aria-label="调用趋势折线图"
      >
        <defs>
          <linearGradient id="monitorCallsFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#4f6bff" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#4f6bff" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75, 1].map((ratio) => (
          <line
            key={ratio}
            x1={padX}
            x2={width - padX}
            y1={padTop + innerH * (1 - ratio)}
            y2={padTop + innerH * (1 - ratio)}
            stroke="#eef0f4"
            strokeWidth={1}
          />
        ))}
        {area && <path d={area} fill="url(#monitorCallsFill)" />}
        {data.length > 0 && (
          <path
            d={runsPath}
            fill="none"
            stroke="#a99cff"
            strokeWidth={1.5}
            strokeDasharray="4 4"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}
        {data.length > 0 && (
          <path
            d={callsPath}
            fill="none"
            stroke="#4f6bff"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}
        {data.map((item, index) => (
          <circle
            key={item.date}
            cx={pointX(index)}
            cy={pointY(item.calls)}
            r={showDots || index === 0 || index === data.length - 1 ? 3 : 2}
            fill="#fff"
            stroke="#4f6bff"
            strokeWidth={1.5}
          >
            <title>{`${item.date}\n调用 ${item.calls} 次 · Token ${item.total_tokens}\n运行 ${item.runs} 次 · 失败 ${item.failed_runs} 次`}</title>
          </circle>
        ))}
      </svg>
      <div className="monitor-chart-labels">
        {data.map((item, index) =>
          index % labelStep === 0 || index === data.length - 1 ? (
            <span
              key={item.date}
              style={{ left: `${(pointX(index) / width) * 100}%` }}
            >
              {item.date.slice(5)}
            </span>
          ) : null,
        )}
      </div>
    </div>
  )
}

export function DashboardDrawer({ open, onClose }: Props) {
  const [days, setDays] = useState(7)
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [alerts, setAlerts] = useState<UsageAlerts | null>(null)
  const [evaluations, setEvaluations] = useState<EvalRunInfo[]>([])
  const [evalOpen, setEvalOpen] = useState(false)
  const [evalTitle, setEvalTitle] = useState('')
  const [evalResults, setEvalResults] = useState<EvalResultInfo[]>([])
  const [reloadAt, setReloadAt] = useState(0)
  const [activeTab, setActiveTab] = useState<'monitor' | 'audit'>('monitor')

  const refresh = useCallback(async () => {
    try {
      const [summaryData, alertData, evalList] = await Promise.all([
        api.getUsageSummary(days),
        api.getUsageAlerts(),
        api.listEvaluations(),
      ])
      setSummary(summaryData)
      setAlerts(alertData)
      setEvaluations(evalList)
    } catch (error) {
      console.error(error)
      message.error('监控数据加载失败')
    }
  }, [days])

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh, reloadAt])

  const openEval = useCallback(async (item: EvalRunInfo) => {
    setEvalTitle(item.name)
    setEvalOpen(true)
    setEvalResults([])
    try {
      const detail = await api.getEvaluation(item.id)
      setEvalResults(detail.results)
    } catch (error) {
      console.error(error)
      message.error('评测明细加载失败')
    }
  }, [])

  const totals = summary?.totals
  const runStats = summary?.run_stats
  const totalRuns = runStats?.total ?? 0
  const finishedRuns =
    (runStats?.succeeded ?? 0) +
    (runStats?.failed ?? 0) +
    (runStats?.cancelled ?? 0)
  const successRate = finishedRuns
    ? (runStats?.succeeded ?? 0) / finishedRuns
    : 0
  const totalCalls = totals?.calls ?? 0
  const maxLatency = Math.max(
    1,
    ...(summary?.by_model ?? []).map((item) => item.avg_latency_ms),
  )

  const modelShares = useMemo(() => {
    const models = summary?.by_model ?? []
    const colored = models.map((item, index) => ({
      ...item,
      color: MODEL_COLORS[index % MODEL_COLORS.length],
    }))
    if (colored.length <= 5) return colored
    const rest = colored.slice(4)
    return [
      ...colored.slice(0, 4),
      {
        model: `其他 ${rest.length} 个模型`,
        calls: rest.reduce((sum, item) => sum + item.calls, 0),
        total_tokens: rest.reduce((sum, item) => sum + item.total_tokens, 0),
        avg_latency_ms: 0,
        cost_usd: rest.reduce((sum, item) => sum + item.cost_usd, 0),
        color: MODEL_COLORS[4],
      },
    ]
  }, [summary])

  const donutGradient = useMemo(() => {
    if (!totalCalls || modelShares.length === 0) return '#eef1f6'
    let cursor = 0
    const stops = modelShares.map((item) => {
      const start = cursor
      cursor += (item.calls / totalCalls) * 100
      return `${item.color} ${start}% ${cursor}%`
    })
    return `conic-gradient(${stops.join(', ')})`
  }, [modelShares, totalCalls])

  const failedRuns = alerts?.failed_runs ?? []

  const evalColumns = [
    { title: '用例', dataIndex: 'case_name' },
    {
      title: '变体',
      dataIndex: 'variant',
      width: 80,
      render: (value: string) => <Tag>{value}</Tag>,
    },
    {
      title: '命中',
      dataIndex: 'hit',
      width: 90,
      render: (value: boolean) => (
        <Tag color={value ? 'green' : 'red'}>{value ? '命中' : '未命中'}</Tag>
      ),
    },
    { title: 'Token', dataIndex: 'total_tokens', width: 100 },
    {
      title: '耗时',
      dataIndex: 'latency_ms',
      width: 100,
      render: (value: number) => duration(value),
    },
    {
      title: '错误',
      dataIndex: 'error',
      render: (value: string | null) =>
        value ? <Text type="danger">{value}</Text> : '—',
    },
  ]

  const monitor = (
    <div className="monitor-page">
      <section className="monitor-kpis">
        <div className="monitor-kpi">
          <span className="monitor-kpi-icon is-blue">
            <ThunderboltOutlined />
          </span>
          <span className="monitor-kpi-label">模型调用</span>
          <strong>{compact(totalCalls)}</strong>
          <small>
            真实 {compact(totals?.provider_calls)} · 估算{' '}
            {compact(totals?.estimated_calls)}
          </small>
        </div>
        <div className="monitor-kpi">
          <span className="monitor-kpi-icon is-purple">
            <ThunderboltOutlined />
          </span>
          <span className="monitor-kpi-label">Token 总量</span>
          <strong>{compact(totals?.total_tokens)}</strong>
          <small>
            输入 {compact(totals?.prompt_tokens)} · 输出{' '}
            {compact(totals?.completion_tokens)}
          </small>
        </div>
        <div className="monitor-kpi">
          <span className="monitor-kpi-icon is-green">
            <CheckCircleOutlined />
          </span>
          <span className="monitor-kpi-label">运行成功率</span>
          <strong>{finishedRuns ? `${Math.round(successRate * 100)}%` : '—'}</strong>
          <small>
            成功 {runStats?.succeeded ?? 0} · 失败 {runStats?.failed ?? 0}
          </small>
        </div>
        <div className="monitor-kpi">
          <span className="monitor-kpi-icon is-orange">
            <ClockCircleOutlined />
          </span>
          <span className="monitor-kpi-label">平均延迟</span>
          <strong>{duration(totals?.avg_latency_ms)}</strong>
          <small>P95 {duration(totals?.p95_latency_ms)}</small>
        </div>
        <div className="monitor-kpi">
          <span className="monitor-kpi-icon is-slate">
            <DollarOutlined />
          </span>
          <span className="monitor-kpi-label">估算费用</span>
          <strong>{money(totals?.cost_usd)}</strong>
          <small>
            {totals?.cost_usd ? '按已配置单价估算' : '尚未配置模型单价'}
          </small>
        </div>
      </section>

      <div className="monitor-grid">
        <section className="monitor-card monitor-card-wide">
          <header className="monitor-card-head">
            <div>
              <h3>调用趋势</h3>
              <p>近 {days} 天模型调用与会话运行</p>
            </div>
            <div className="monitor-legend">
              <span>
                <i className="is-calls" /> 调用
              </span>
              <span>
                <i className="is-runs" /> 运行
              </span>
            </div>
          </header>
          {(summary?.by_day ?? []).length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无调用记录" />
          ) : (
            <TrendChart data={summary?.by_day ?? []} />
          )}
        </section>

        <section className="monitor-card">
          <header className="monitor-card-head">
            <div>
              <h3>运行结果</h3>
              <p>成功、失败与取消的分布</p>
            </div>
            <strong className="monitor-rate">
              {finishedRuns ? `${Math.round(successRate * 100)}%` : '—'}
            </strong>
          </header>
          {totalRuns === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无运行记录" />
          ) : (
            <>
              <div className="monitor-stack">
                {[
                  { key: 'succeeded', label: '成功', color: '#12b76a' },
                  { key: 'failed', label: '失败', color: '#e5484d' },
                  { key: 'cancelled', label: '取消', color: '#98a2b3' },
                  { key: 'active', label: '进行中', color: '#4f6bff' },
                ].map((segment) => {
                  const value =
                    runStats?.[segment.key as keyof typeof runStats] ?? 0
                  return value > 0 ? (
                    <span
                      key={segment.key}
                      style={{
                        width: `${(Number(value) / totalRuns) * 100}%`,
                        background: segment.color,
                      }}
                      title={`${segment.label} ${value}`}
                    />
                  ) : null
                })}
              </div>
              <div className="monitor-stack-legend">
                <span>
                  <i style={{ background: '#12b76a' }} /> 成功{' '}
                  {runStats?.succeeded ?? 0}
                </span>
                <span>
                  <i style={{ background: '#e5484d' }} /> 失败{' '}
                  {runStats?.failed ?? 0}
                </span>
                <span>
                  <i style={{ background: '#98a2b3' }} /> 取消{' '}
                  {runStats?.cancelled ?? 0}
                </span>
                <span>
                  <i style={{ background: '#4f6bff' }} /> 进行中{' '}
                  {runStats?.active ?? 0}
                </span>
              </div>
            </>
          )}
        </section>

        <section className="monitor-card">
          <header className="monitor-card-head">
            <div>
              <h3>模型分布</h3>
              <p>按调用次数统计</p>
            </div>
          </header>
          {modelShares.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无模型调用" />
          ) : (
            <div className="monitor-donut-row">
              <div
                className="monitor-donut"
                style={{ background: donutGradient }}
              >
                <div className="monitor-donut-center">
                  <strong>{compact(totalCalls)}</strong>
                  <span>次调用</span>
                </div>
              </div>
              <div className="monitor-donut-legend">
                {modelShares.map((item) => (
                  <div key={item.model}>
                    <i style={{ background: item.color }} />
                    <span title={item.model}>{item.model}</span>
                    <small>{percent(item.calls, totalCalls)}</small>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className="monitor-card">
          <header className="monitor-card-head">
            <div>
              <h3>模型延迟</h3>
              <p>平均响应时间对比</p>
            </div>
          </header>
          {modelShares.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无延迟数据" />
          ) : (
            <div className="monitor-latency">
              {(summary?.by_model ?? []).map((item) => (
                <div className="monitor-latency-row" key={item.model}>
                  <span className="monitor-latency-name" title={item.model}>
                    {item.model}
                  </span>
                  <div className="monitor-latency-track">
                    <span
                      style={{
                        width: `${Math.max(
                          3,
                          (item.avg_latency_ms / maxLatency) * 100,
                        )}%`,
                      }}
                    />
                  </div>
                  <small>{duration(item.avg_latency_ms)}</small>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="monitor-card">
          <header className="monitor-card-head">
            <div>
              <h3>失败运行</h3>
              <p>近期失败任务与错误摘要</p>
            </div>
            {failedRuns.length > 0 && <Tag color="red">{failedRuns.length}</Tag>}
          </header>
          {failedRuns.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={`近 ${days} 天没有失败运行`}
            />
          ) : (
            <div className="monitor-failures">
              {failedRuns.slice(0, 5).map((run) => (
                <div className="monitor-failure-row" key={run.id}>
                  <div className="monitor-failure-question" title={run.question}>
                    {run.question}
                  </div>
                  {run.error && (
                    <div className="monitor-failure-error" title={run.error}>
                      {run.error}
                    </div>
                  )}
                  <small>{formatTime(run.finished_at)}</small>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="monitor-card">
          <header className="monitor-card-head">
            <div>
              <h3>A/B 评测</h3>
              <p>提示词或智能体版本对比</p>
            </div>
          </header>
          {evaluations.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="暂无评测记录"
            />
          ) : (
            <div className="monitor-evals">
              {evaluations.slice(0, 4).map((item) => {
                const hitA = variantHit(item.summary, 'A')
                const hitB = variantHit(item.summary, 'B')
                return (
                  <div className="monitor-eval-row" key={item.id}>
                    <div className="monitor-eval-name" title={item.name}>
                      {item.name}
                    </div>
                    <div className="monitor-eval-bars">
                      {hitA !== null && (
                        <span>
                          A <i style={{ width: `${hitA * 100}%` }} />
                          {Math.round(hitA * 100)}%
                        </span>
                      )}
                      {hitB !== null && (
                        <span>
                          B <i style={{ width: `${hitB * 100}%` }} />
                          {Math.round(hitB * 100)}%
                        </span>
                      )}
                    </div>
                    <Button size="small" type="link" onClick={() => void openEval(item)}>
                      明细
                    </Button>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>

      <section className="monitor-card">
        <header className="monitor-card-head">
          <div>
            <h3>模型明细</h3>
            <p>调用量、Token、费用与延迟</p>
          </div>
        </header>
        <Table
          size="small"
          rowKey="model"
          pagination={false}
          dataSource={summary?.by_model ?? []}
          locale={{ emptyText: '暂无调用记录' }}
          className="monitor-table"
          columns={[
            {
              title: '模型',
              dataIndex: 'model',
              render: (value: string) => (
                <span className="settings-mono">{value}</span>
              ),
            },
            {
              title: '调用',
              dataIndex: 'calls',
              width: 100,
              render: (value: number) => (
                <Space size={6}>
                  <span>{value}</span>
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    {percent(value, totalCalls)}
                  </Text>
                </Space>
              ),
            },
            {
              title: 'Token',
              dataIndex: 'total_tokens',
              width: 120,
              render: (value: number) => compact(value),
            },
            {
              title: '费用',
              dataIndex: 'cost_usd',
              width: 110,
              render: (value: number) => money(value),
            },
            {
              title: '平均延迟',
              dataIndex: 'avg_latency_ms',
              width: 120,
              render: (value: number) => duration(value),
            },
          ]}
        />
      </section>

      {summary?.top_errors?.length ? (
        <section className="monitor-card">
          <header className="monitor-card-head">
            <div>
              <h3>高频错误</h3>
              <p>失败运行的错误聚类</p>
            </div>
          </header>
          <div className="monitor-errors">
            {summary.top_errors.map((item) => (
              <div className="monitor-error-row" key={item.error}>
                <span>{item.error}</span>
                <Tag>{item.count} 次</Tag>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  )

  return (
    <>
      <Drawer
        title="监控与审计"
        width={1180}
        open={open}
        onClose={onClose}
        extra={
          <Space size={8}>
            {activeTab === 'monitor' && (
              <Segmented
                size="small"
                value={days}
                options={RANGES}
                onChange={(value) => setDays(Number(value))}
              />
            )}
            <Button
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => setReloadAt((value) => value + 1)}
            >
              刷新
            </Button>
          </Space>
        }
      >
        <Tabs
          activeKey={activeTab}
          onChange={(key) => setActiveTab(key as 'monitor' | 'audit')}
          items={[
            { key: 'monitor', label: '运行监控', children: monitor },
            {
              key: 'audit',
              label: '审计日志',
              children: <AuditLogPanel active={activeTab === 'audit'} />,
            },
          ]}
        />
      </Drawer>

      <Modal
        title={`评测明细 · ${evalTitle}`}
        open={evalOpen}
        onCancel={() => setEvalOpen(false)}
        footer={<Button onClick={() => setEvalOpen(false)}>关闭</Button>}
        width={860}
      >
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={evalResults}
          columns={evalColumns}
        />
      </Modal>
    </>
  )
}
