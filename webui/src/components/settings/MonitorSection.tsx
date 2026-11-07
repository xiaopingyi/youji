import { useCallback, useEffect, useState } from 'react'
import { Button, Empty, Segmented, Tooltip, message } from 'antd'
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  DollarOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
  WarningOutlined,
} from '@ant-design/icons'

import { api, type UsageAlerts, type UsageSummary } from '../../api'
import type { SettingsController } from './useSettingsController'

function compact(value: number | null | undefined): string {
  const number = Number(value ?? 0)
  if (number >= 1_000_000_000) return `${(number / 1_000_000_000).toFixed(2)}B`
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(2)}M`
  if (number >= 1000) return `${(number / 1000).toFixed(1)}k`
  return String(number)
}

function money(value: number | null | undefined): string {
  const number = Number(value ?? 0)
  if (!number) return '$0.00'
  if (number < 0.01) return `$${number.toFixed(4)}`
  return `$${number.toFixed(2)}`
}

const RANGES = [
  { label: '7 天', value: 7 },
  { label: '14 天', value: 14 },
  { label: '30 天', value: 30 },
]

/**
 * 用量与计费：先回答「花了多少、花在哪、有没有异常」；
 * 完整报表与审计日志仍在监控抽屉里，这里只做概览与入口。
 */
export function MonitorSection({ c }: { c: SettingsController }) {
  const [days, setDays] = useState(7)
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [alerts, setAlerts] = useState<UsageAlerts | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [usage, alert] = await Promise.all([
        api.getUsageSummary(days),
        api.getUsageAlerts(),
      ])
      setSummary(usage)
      setAlerts(alert)
    } catch (error) {
      console.error(error)
      message.error('用量数据加载失败')
    } finally {
      setLoading(false)
    }
  }, [days])

  useEffect(() => {
    void load()
  }, [load])

  const totals = summary?.totals
  const runStats = summary?.run_stats
  const finished =
    (runStats?.succeeded ?? 0) +
    (runStats?.failed ?? 0) +
    (runStats?.cancelled ?? 0)
  const successRate = finished
    ? Math.round(((runStats?.succeeded ?? 0) / finished) * 100)
    : null
  const failedRuns = alerts?.failed_runs ?? []
  const staleApprovals = alerts?.stale_approvals ?? []
  const pendingCount = failedRuns.length + staleApprovals.length

  const byDay = summary?.by_day ?? []
  const maxTokens = Math.max(1, ...byDay.map((item) => item.total_tokens))
  const avgTokens = byDay.length
    ? Math.round(
        byDay.reduce((sum, item) => sum + item.total_tokens, 0) / byDay.length,
      )
    : 0
  const labelStep = Math.max(1, Math.ceil(byDay.length / 7))
  const models = (summary?.by_model ?? []).slice(0, 4)
  const modelMax = Math.max(1, ...models.map((item) => item.total_tokens))

  if (!loading && !summary) {
    return (
      <div className="usage-panel">
        <Empty description="暂无用量数据" />
      </div>
    )
  }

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

      <section className="usage-kpis">
        <div className="usage-kpi">
          <span className="usage-kpi-label">
            <ThunderboltOutlined /> 近 {days} 天 Token
          </span>
          <strong className="usage-kpi-value">
            {compact(totals?.total_tokens)}
          </strong>
          <span className="usage-kpi-meta">
            输入 {compact(totals?.prompt_tokens)} · 输出{' '}
            {compact(totals?.completion_tokens)}
          </span>
        </div>
        <div className="usage-kpi">
          <span className="usage-kpi-label">
            <DollarOutlined /> 估算费用
          </span>
          <strong className="usage-kpi-value">{money(totals?.cost_usd)}</strong>
          <span className="usage-kpi-meta">
            {totals?.cost_usd ? '按模型单价估算' : '尚未配置模型单价'}
          </span>
        </div>
        <div className="usage-kpi">
          <span className="usage-kpi-label">
            <CheckCircleOutlined /> 运行成功率
          </span>
          <strong className="usage-kpi-value">
            {successRate === null ? '—' : `${successRate}%`}
          </strong>
          <span className="usage-kpi-meta">
            成功 {runStats?.succeeded ?? 0} · 失败 {runStats?.failed ?? 0} · 共{' '}
            {runStats?.total ?? 0} 次
          </span>
        </div>
        <div className="usage-kpi">
          <span className="usage-kpi-label">
            <ClockCircleOutlined /> 需要关注
          </span>
          <strong className="usage-kpi-value">{pendingCount}</strong>
          <span className="usage-kpi-meta">
            失败运行 {failedRuns.length} · 积压审批 {staleApprovals.length}
          </span>
        </div>
      </section>

      <section className="usage-card">
        <header className="usage-card-head">
          <div>
            <h3>Token 消耗趋势</h3>
            <p>按天统计，悬停查看当天调用与失败</p>
          </div>
          <span className="usage-card-legend">
            峰值 {compact(maxTokens)} · 日均 {compact(avgTokens)}
          </span>
        </header>
        {byDay.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="这段时间还没有调用记录"
          />
        ) : (
          <>
            <div className="usage-chart">
              <div className="usage-chart-axis" aria-hidden="true">
                <span>{compact(maxTokens)}</span>
                <span>{compact(maxTokens / 2)}</span>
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
                    {byDay.map((item) => (
                      <div
                        key={item.date}
                        className="usage-bar"
                        title={`${item.date}\nToken ${item.total_tokens}\n调用 ${item.calls} 次 · 运行 ${item.runs} 次\n失败 ${item.failed_runs} 次`}
                      >
                        <i
                          className={item.total_tokens ? undefined : 'is-empty'}
                          style={{
                            height: item.total_tokens
                              ? `${Math.max(
                                  3,
                                  (item.total_tokens / maxTokens) * 100,
                                )}%`
                              : '2px',
                          }}
                        />
                      </div>
                    ))}
                  </div>
                </div>
                <div className="usage-chart-labels">
                  {byDay.map((item, index) => (
                    <span key={item.date}>
                      {index % labelStep === 0 ||
                      index === byDay.length - 1
                        ? item.date.slice(5)
                        : ''}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </>
        )}
      </section>

      <div className="usage-grid">
        <section className="usage-card">
          <header className="usage-card-head">
            <div>
              <h3>模型分布</h3>
              <p>按 Token 占比，最多显示 4 个</p>
            </div>
          </header>
          {models.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="暂无模型调用"
            />
          ) : (
            <div className="usage-models">
              {models.map((item) => (
                <div key={item.model} className="usage-model-row">
                  <span className="usage-model-name" title={item.model}>
                    {item.model}
                  </span>
                  <span className="usage-model-track">
                    <i
                      style={{
                        width: `${Math.max(
                          2,
                          (item.total_tokens / modelMax) * 100,
                        )}%`,
                      }}
                    />
                  </span>
                  <span className="usage-model-value">
                    {compact(item.total_tokens)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="usage-card">
          <header className="usage-card-head">
            <div>
              <h3>需要关注</h3>
              <p>失败运行与长时间未处理的审批</p>
            </div>
            {pendingCount > 0 && (
              <span className="usage-card-legend">共 {pendingCount} 条</span>
            )}
          </header>
          {pendingCount === 0 ? (
            <div className="usage-clear">
              <CheckCircleOutlined />
              <span>最近没有失败运行或积压审批</span>
            </div>
          ) : (
            <div className="usage-alerts">
              {failedRuns.slice(0, 3).map((item) => (
                <div key={item.id} className="usage-alert-row">
                  <span className="usage-alert-icon is-danger">
                    <WarningOutlined />
                  </span>
                  <span className="usage-alert-text" title={item.question}>
                    {item.question || '未命名运行'}
                    {item.error ? ` · ${item.error}` : ''}
                  </span>
                  <span className="usage-alert-tag">失败</span>
                </div>
              ))}
              {staleApprovals.slice(0, 3).map((item) => (
                <div key={item.id} className="usage-alert-row">
                  <span className="usage-alert-icon is-warning">
                    <ClockCircleOutlined />
                  </span>
                  <span className="usage-alert-text" title={item.summary}>
                    {item.summary || '待审批操作'}
                  </span>
                  <span className="usage-alert-tag">待审批</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <p className="usage-footnote">
        费用按模型单价估算，单价在「模型服务」中维护；单次运行的 Token、时长与费用上限在「运行与审批」中配置。
      </p>
    </div>
  )
}
