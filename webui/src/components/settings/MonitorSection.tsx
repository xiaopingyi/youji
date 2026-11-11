import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Empty, Segmented, Spin, Tooltip, message } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'

import { api, type UsageSummary } from '../../api'
import type { SettingsController } from './useSettingsController'

type Metric = 'cost' | 'tokens' | 'calls'
type BreakdownMode = 'model' | 'session'
type DayPoint = UsageSummary['by_day'][number]

const RANGES = [
  { label: '7 天', value: 7 },
  { label: '14 天', value: 14 },
  { label: '30 天', value: 30 },
]

const METRICS: { label: string; value: Metric }[] = [
  { label: '费用', value: 'cost' },
  { label: 'Token', value: 'tokens' },
  { label: '调用', value: 'calls' },
]

const BREAKDOWNS: { label: string; value: BreakdownMode }[] = [
  { label: '模型', value: 'model' },
  { label: '会话', value: 'session' },
]

function compact(value: number | null | undefined): string {
  const number = Number(value ?? 0)
  if (number >= 1_000_000_000) return `${(number / 1_000_000_000).toFixed(2)}B`
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(2)}M`
  if (number >= 1000) return `${(number / 1000).toFixed(1)}k`
  return String(number)
}

function count(value: number | null | undefined): string {
  return Number(value ?? 0).toLocaleString('en-US')
}

function money(value: number | null | undefined): string {
  const number = Number(value ?? 0)
  if (!number) return '$0.00'
  if (number < 0.01) return `$${number.toFixed(4)}`
  if (number < 1000) return `$${number.toFixed(2)}`
  return `$${number.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}

function latency(value: number | null | undefined): string {
  const number = Number(value ?? 0)
  if (!number) return '—'
  if (number >= 1000) return `${(number / 1000).toFixed(1)}s`
  return `${Math.round(number)}ms`
}

function budgetTokens(value: number | null | undefined): string {
  const number = Number(value ?? 0)
  if (!number) return '不限'
  return number >= 1000 ? `${compact(number)} Token` : `${number} Token`
}

function budgetSeconds(value: number | null | undefined): string {
  const number = Number(value ?? 0)
  if (!number) return '不限时长'
  if (number >= 60) return `${Math.round(number / 60)} 分钟`
  return `${number} 秒`
}

function metricOf(day: DayPoint, metric: Metric): number {
  if (metric === 'cost') return day.cost_usd
  if (metric === 'tokens') return day.total_tokens
  return day.calls
}

function formatMetric(value: number, metric: Metric): string {
  if (metric === 'cost') return money(value)
  if (metric === 'tokens') return compact(value)
  return count(Math.round(value))
}

function localDateKey(date: Date): string {
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function localMonthDay(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value.slice(5, 10)
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${month}-${day}`
}

/**
 * 用量概览按三个问题组织：花了多少（数字条）→ 花在哪（趋势 + 去向）→ 够不够（运行与预算）。
 * 失败运行/积压审批属于运行态提示，不在这里重复。
 */
export function MonitorSection({ c }: { c: SettingsController }) {
  const [days, setDays] = useState(7)
  const [metric, setMetric] = useState<Metric>('cost')
  const [mode, setMode] = useState<BreakdownMode>('model')
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const metricTouched = useRef(false)

  const load = useCallback(async () => {
    setLoading(true)
    setFailed(false)
    try {
      const usage = await api.getUsageSummary(
        days,
        -new Date().getTimezoneOffset(),
      )
      setSummary(usage)
      if (
        !metricTouched.current &&
        usage.totals.cost_usd === 0 &&
        usage.totals.calls > 0
      ) {
        setMetric('tokens')
      }
    } catch (error) {
      console.error(error)
      setFailed(true)
      message.error('用量数据加载失败')
    } finally {
      setLoading(false)
    }
  }, [days])

  useEffect(() => {
    void load()
  }, [load])

  const data = summary && summary.days === days ? summary : null

  const series = useMemo(() => {
    if (!data) return []
    const byDate = new Map(data.by_day.map((item) => [item.date, item]))
    const now = new Date()
    return Array.from({ length: days }, (_, index) => {
      const date = new Date(now)
      date.setDate(now.getDate() - (days - 1 - index))
      const key = localDateKey(date)
      return (
        byDate.get(key) ?? {
          date: key,
          calls: 0,
          total_tokens: 0,
          estimated_calls: 0,
          cost_usd: 0,
          runs: 0,
          failed_runs: 0,
        }
      )
    })
  }, [data, days])

  if (!data && loading) {
    return (
      <div className="usage-panel usage-loading">
        <Spin size="small" />
      </div>
    )
  }

  if (!data) {
    return (
      <div className="usage-panel usage-loading">
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={failed ? '用量数据加载失败' : '暂无用量数据'}
        >
          <Button size="small" onClick={() => void load()}>
            重试
          </Button>
        </Empty>
      </div>
    )
  }

  const totals = data.totals
  const runStats = data.run_stats
  const finished =
    runStats.succeeded + runStats.failed + runStats.cancelled
  const successRate = finished
    ? Math.round((runStats.succeeded / finished) * 100)
    : null
  const hasUsage = totals.calls > 0 || runStats.total > 0

  const maxValue = Math.max(1, ...series.map((day) => metricOf(day, metric)))
  const labelStep = days <= 7 ? 1 : days <= 14 ? 2 : 5

  const costBase = totals.cost_usd
  const tokenBase = totals.total_tokens
  const shareByCost = costBase > 0
  const shareBase = shareByCost ? costBase : tokenBase
  const shareOf = (row: { cost: number; tokens: number }) =>
    shareBase
      ? Math.max(
          0,
          Math.min(100, ((shareByCost ? row.cost : row.tokens) / shareBase) * 100),
        )
      : 0

  const sourceRows =
    mode === 'model'
      ? data.by_model.map((item) => ({
          key: `model:${item.model}`,
          label: item.model,
          hint: '',
          calls: item.calls,
          tokens: item.total_tokens,
          cost: item.cost_usd,
        }))
      : data.by_session.map((item) => ({
          key: `session:${item.session_id}`,
          label: item.title,
          hint: item.last_used_at ? localMonthDay(item.last_used_at) : '',
          calls: item.calls,
          tokens: item.total_tokens,
          cost: item.cost_usd,
        }))
  const sortedRows = [...sourceRows].sort((a, b) =>
    shareByCost ? b.cost - a.cost : b.tokens - a.tokens,
  )
  const visibleRows = sortedRows.slice(0, 6)
  const restRows = sortedRows.slice(6)
  const restRow = restRows.length
    ? {
        key: 'rest',
        label: `其余 ${restRows.length} 个${mode === 'model' ? '模型' : '会话'}`,
        hint: '',
        calls: restRows.reduce((sum, row) => sum + row.calls, 0),
        tokens: restRows.reduce((sum, row) => sum + row.tokens, 0),
        cost: restRows.reduce((sum, row) => sum + row.cost, 0),
      }
    : null

  const budget = c.defaults
  const failureReasons = data.top_errors.slice(0, 3)
  const estimatedCalls = totals.estimated_calls
  const providerCalls = totals.provider_calls

  return (
    <div className="usage-panel">
      <div className="usage-toolbar">
        <Segmented
          size="small"
          value={days}
          onChange={(value) => setDays(Number(value))}
          options={RANGES}
        />
        <span className="usage-toolbar-spacer" />
        <Tooltip title="刷新">
          <Button
            size="small"
            type="text"
            aria-label="刷新用量"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void load()}
          />
        </Tooltip>
      </div>

      <section className="usage-figures">
        <div className="usage-figure">
          <strong className="usage-figure-value">{money(totals.cost_usd)}</strong>
          <span className="usage-figure-label">本期费用</span>
          <span className="usage-figure-sub">
            {totals.cost_usd ? '按模型单价估算' : '未配置模型单价'}
          </span>
        </div>
        <div className="usage-figure">
          <strong className="usage-figure-value">
            {compact(totals.total_tokens)}
          </strong>
          <span className="usage-figure-label">Token 消耗</span>
          <span className="usage-figure-sub">
            输入 {compact(totals.prompt_tokens)} · 输出{' '}
            {compact(totals.completion_tokens)}
          </span>
        </div>
        <div className="usage-figure">
          <strong className="usage-figure-value">{count(totals.calls)}</strong>
          <span className="usage-figure-label">模型调用</span>
          <span className="usage-figure-sub">
            {estimatedCalls
              ? `服务商 ${count(providerCalls)} · 估算 ${count(estimatedCalls)}`
              : '全部来自服务商返回'}
          </span>
        </div>
        <div className="usage-figure">
          <strong className="usage-figure-value">
            {successRate === null ? '—' : `${successRate}%`}
          </strong>
          <span className="usage-figure-label">运行成功率</span>
          <span className="usage-figure-sub">共 {count(runStats.total)} 次运行</span>
        </div>
      </section>

      <section className="usage-section">
        <header className="usage-section-head">
          <span className="usage-section-title">趋势</span>
          <Segmented
            size="small"
            value={metric}
            onChange={(value) => {
              metricTouched.current = true
              setMetric(value as Metric)
            }}
            options={METRICS}
          />
        </header>
        {hasUsage ? (
          <div className="usage-chart">
            <div className="usage-chart-axis" aria-hidden="true">
              <span>{formatMetric(maxValue, metric)}</span>
              <span>{formatMetric(maxValue / 2, metric)}</span>
              <span>0</span>
            </div>
            <div className="usage-chart-main">
              <div className="usage-chart-plot">
                <div className="usage-chart-grid" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </div>
                <div className="usage-bars">
                  {series.map((day) => {
                    const value = metricOf(day, metric)
                    return (
                      <Tooltip
                        key={day.date}
                        mouseEnterDelay={0.05}
                        title={
                          <div className="usage-tip">
                            <strong>{day.date}</strong>
                            <span>
                              {formatMetric(day.cost_usd, 'cost')} ·{' '}
                              {compact(day.total_tokens)} Token · {count(day.calls)}{' '}
                              次调用
                            </span>
                            <span>
                              运行 {count(day.runs)} 次 · 失败 {count(day.failed_runs)}{' '}
                              次
                            </span>
                          </div>
                        }
                      >
                        <div className="usage-bar">
                          <i
                            className={value ? undefined : 'is-empty'}
                            style={{
                              height: value
                                ? `${Math.max(3, (value / maxValue) * 100)}%`
                                : '2px',
                            }}
                          />
                        </div>
                      </Tooltip>
                    )
                  })}
                </div>
              </div>
              <div className="usage-chart-labels">
                {series.map((day, index) => (
                  <span key={day.date}>
                    {index % labelStep === 0 || index === series.length - 1
                      ? day.date.slice(5)
                      : ''}
                  </span>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="这段时间还没有调用记录"
          />
        )}
        {metric === 'cost' && hasUsage && !costBase ? (
          <p className="usage-hint">
            未配置模型单价，费用为 $0；可在「模型服务」中填写输入/输出单价。
          </p>
        ) : null}
      </section>

      <section className="usage-section">
        <header className="usage-section-head">
          <span className="usage-section-title">去向</span>
          <div className="usage-section-tools">
            <span className="usage-section-note">
              {shareByCost
                ? `${sortedRows.length} 个${mode === 'model' ? '模型' : '会话'} · 按费用`
                : `${sortedRows.length} 个${mode === 'model' ? '模型' : '会话'} · 按 Token`}
            </span>
            <Segmented
              size="small"
              value={mode}
              onChange={(value) => setMode(value as BreakdownMode)}
              options={BREAKDOWNS}
            />
          </div>
        </header>
        {visibleRows.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              mode === 'model' ? '暂无模型调用' : '暂无会话用量'
            }
          />
        ) : (
          <div
            className={`usage-breakdown${costBase > 0 ? '' : ' is-no-cost'}`}
          >
            <div className="usage-breakdown-head">
              <span>名称</span>
              <span className="is-share">占比</span>
              {costBase > 0 ? <span>费用</span> : null}
              <span className="is-tokens">Token</span>
              <span>调用</span>
            </div>
            {[...visibleRows, ...(restRow ? [restRow] : [])].map((row) => (
              <div className="usage-breakdown-row" key={row.key}>
                <span className="usage-breakdown-name" title={row.label}>
                  {row.label}
                  {row.hint ? <em>{row.hint}</em> : null}
                </span>
                <span className="usage-breakdown-track">
                  <i style={{ width: `${Math.max(1, shareOf(row))}%` }} />
                </span>
                {costBase > 0 ? (
                  <span className="usage-breakdown-value is-cost">
                    {money(row.cost)}
                  </span>
                ) : null}
                <span className="usage-breakdown-value is-tokens">
                  {compact(row.tokens)}
                </span>
                <span className="usage-breakdown-value">{count(row.calls)}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="usage-section">
        <header className="usage-section-head">
          <span className="usage-section-title">运行与预算</span>
        </header>
        <div className="usage-facts">
          <div className="usage-fact">
            <span className="usage-fact-label">运行质量</span>
            <span className="usage-fact-value">
              成功 {count(runStats.succeeded)} · 失败 {count(runStats.failed)} ·
              取消 {count(runStats.cancelled)}
              {runStats.active ? ` · 进行中 ${count(runStats.active)}` : ''} ·
              延迟 p95 {latency(totals.p95_latency_ms)}
            </span>
          </div>
          {runStats.failed > 0 && failureReasons.length > 0 ? (
            <div className="usage-fact">
              <span className="usage-fact-label">失败原因</span>
              <span className="usage-fact-value usage-fact-reasons">
                {failureReasons.map((item) => (
                  <Tooltip key={item.error} title={item.error}>
                    <span className="usage-fact-reason">
                      {item.error.length > 28
                        ? `${item.error.slice(0, 28)}…`
                        : item.error}{' '}
                      ×{item.count}
                    </span>
                  </Tooltip>
                ))}
              </span>
            </div>
          ) : null}
          <div className="usage-fact">
            <span className="usage-fact-label">调用口径</span>
            <span className="usage-fact-value">
              {estimatedCalls
                ? `服务商返回 ${count(providerCalls)} 次 · 按字符估算 ${count(estimatedCalls)} 次`
                : '全部来自服务商返回的用量'}
            </span>
          </div>
          <div className="usage-fact">
            <span className="usage-fact-label">单次运行</span>
            <span className="usage-fact-value">
              {budget
                ? [
                    budget.run_max_total_tokens
                      ? budgetTokens(budget.run_max_total_tokens)
                      : 'Token 不限',
                    budget.run_max_active_seconds
                      ? budgetSeconds(budget.run_max_active_seconds)
                      : '时长不限',
                    budget.run_max_tool_calls
                      ? `${budget.run_max_tool_calls} 次工具`
                      : '工具不限',
                    budget.run_max_cost_usd
                      ? `$${budget.run_max_cost_usd.toFixed(2)}`
                      : '费用不限',
                  ].join(' · ')
                : '预算尚未加载'}
            </span>
            <Button
              className="usage-fact-action"
              type="link"
              size="small"
              onClick={() => c.setSection('approval')}
            >
              调整
            </Button>
          </div>
        </div>
        <p className="usage-footnote">
          费用按「模型服务」中的输入/输出单价估算；单次运行的 Token、时长、工具次数与费用上限在「运行与审批」中配置。
        </p>
      </section>
    </div>
  )
}
