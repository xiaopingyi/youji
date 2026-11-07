import { memo, useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Empty,
  Input,
  InputNumber,
  Select,
  Table,
  Tag,
  message,
} from 'antd'
import { ReloadOutlined } from '@ant-design/icons'

import {
  api,
  type OpsCapacity,
  type OpsCapacitySeries,
  type OpsReport,
  type OpsReportPeriod,
} from '../../api'
import { formatTime } from '../../status'
import {
  capacityStatusColor,
  diskCell,
  diskIsNoise,
  downloadText,
  fetchText,
  formatDuration,
} from './shared'

interface Props {
  workspaceId: string | null
}

export const ReportsSection = memo(function ReportsSection({
  workspaceId,
}: Props) {
  const [reportPeriod, setReportPeriod] = useState<OpsReportPeriod>('daily')
  const [reportTimezone, setReportTimezone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  )
  const [report, setReport] = useState<OpsReport | null>(null)
  const [reportLoading, setReportLoading] = useState(false)
  const [capacityMetric, setCapacityMetric] = useState('disk.percent')
  const [capacityDays, setCapacityDays] = useState(30)
  const [capacityThreshold, setCapacityThreshold] = useState<number | null>(null)
  const [capacity, setCapacity] = useState<OpsCapacity | null>(null)
  const [capacityLoading, setCapacityLoading] = useState(false)

  const loadReport = useCallback(async () => {
    if (!workspaceId) {
      setReport(null)
      return
    }
    setReportLoading(true)
    try {
      setReport(await api.getReport(workspaceId, reportPeriod, reportTimezone))
    } catch (error) {
      message.error(`加载报表失败：${String(error)}`)
    } finally {
      setReportLoading(false)
    }
  }, [workspaceId, reportPeriod, reportTimezone])

  const loadCapacity = useCallback(async () => {
    if (!workspaceId) {
      setCapacity(null)
      return
    }
    setCapacityLoading(true)
    try {
      setCapacity(
        await api.getCapacity(workspaceId, {
          metric: capacityMetric,
          days: capacityDays,
          threshold: capacityThreshold,
        }),
      )
    } catch (error) {
      message.error(`加载容量预测失败：${String(error)}`)
    } finally {
      setCapacityLoading(false)
    }
  }, [workspaceId, capacityMetric, capacityDays, capacityThreshold])

  useEffect(() => {
    void loadReport()
  }, [loadReport])

  useEffect(() => {
    void loadCapacity()
  }, [loadCapacity])

  const exportReport = async (format: 'markdown' | 'csv') => {
    if (!workspaceId) return
    try {
      const content = await fetchText(
        `/api/ops/projects/${encodeURIComponent(workspaceId)}/reports/export?${new URLSearchParams(
          { period: reportPeriod, timezone: reportTimezone, format },
        ).toString()}`,
      )
      downloadText(
        content,
        `ops-report-${reportPeriod}.${format === 'csv' ? 'csv' : 'md'}`,
        format === 'csv'
          ? 'text/csv;charset=utf-8'
          : 'text/markdown;charset=utf-8',
      )
    } catch (error) {
      message.error(`导出报表失败：${String(error)}`)
    }
  }

  const exportCapacity = async () => {
    if (!workspaceId) return
    try {
      const params = new URLSearchParams({
        metric: capacityMetric,
        days: String(capacityDays),
      })
      if (capacityThreshold !== null) {
        params.set('threshold', String(capacityThreshold))
      }
      const content = await fetchText(
        `/api/ops/projects/${encodeURIComponent(workspaceId)}/capacity/export?${params.toString()}`,
      )
      downloadText(
        content,
        `ops-capacity-${capacityMetric.replace(/\./g, '-')}.md`,
        'text/markdown;charset=utf-8',
      )
    } catch (error) {
      message.error(`导出容量预测失败：${String(error)}`)
    }
  }

  return (
    <div className="ops-stack">
      <div className="ops-toolbar">
        <Select
          style={{ width: 120 }}
          value={reportPeriod}
          onChange={(value) => setReportPeriod(value as OpsReportPeriod)}
          options={[
            { value: 'daily', label: '日报' },
            { value: 'weekly', label: '周报' },
            { value: 'monthly', label: '月报' },
          ]}
        />
        <Input
          style={{ width: 200 }}
          value={reportTimezone}
          onChange={(event) => setReportTimezone(event.target.value)}
          placeholder="时区，例如 Asia/Shanghai"
        />
        <Button icon={<ReloadOutlined />} loading={reportLoading} onClick={() => void loadReport()}>
          刷新
        </Button>
        <span className="ops-toolbar-spacer" />
        <Button onClick={() => void exportReport('markdown')}>导出 Markdown</Button>
        <Button onClick={() => void exportReport('csv')}>导出 CSV</Button>
      </div>
      {/* 没有样本时也要有骨架：数字位显示占位符，别让整页只剩一个空态 */}
      <div className="ops-kpi-row">
        <div className="ops-kpi">
          <span className="ops-kpi-label">采样覆盖率</span>
          <strong className={`ops-kpi-value${report ? '' : ' is-empty'}`}>
            {report ? `${(report.coverage.coverage_ratio * 100).toFixed(1)}%` : '—'}
          </strong>
          <span className="ops-kpi-sub">
            {report
              ? `服务器 ${report.coverage.servers_with_samples}/${report.coverage.servers} · 样本 ${report.coverage.sample_count}`
              : '本周期内没有采样'}
          </span>
        </div>
        <div className="ops-kpi">
          <span className="ops-kpi-label">活动告警</span>
          <strong
            className={`ops-kpi-value${
              report ? (report.alerts.active_now ? ' is-danger' : '') : ' is-empty'
            }`}
          >
            {report ? report.alerts.active_now : '—'}
          </strong>
          <span className="ops-kpi-sub">
            {report
              ? `新增 ${report.alerts.opened} · MTTR ${formatDuration(report.alerts.mttr_seconds)}`
              : '—'}
          </span>
        </div>
        <div className="ops-kpi">
          <span className="ops-kpi-label">活动隐患</span>
          <strong
            className={`ops-kpi-value${
              report ? (report.findings.active_now ? ' is-warn' : '') : ' is-empty'
            }`}
          >
            {report ? report.findings.active_now : '—'}
          </strong>
          <span className="ops-kpi-sub">
            {report
              ? `新增 ${report.findings.opened} · 解决 ${report.findings.resolved}`
              : '—'}
          </span>
        </div>
        <div className="ops-kpi">
          <span className="ops-kpi-label">备份 / 任务</span>
          <strong className={`ops-kpi-value${report ? '' : ' is-empty'}`}>
            {report ? `${report.backups.created} / ${report.jobs.total}` : '—'}
          </strong>
          <span className="ops-kpi-sub">
            {report
              ? `备份失败 ${report.backups.failed} · 任务失败 ${report.jobs.failed}`
              : '—'}
          </span>
        </div>
      </div>
      {report ? (
        <>
          {report.coverage.servers_missing.length ? (
            <Alert
              type="warning"
              showIcon
              message="部分服务器缺少样本"
              description={`缺采：${report.coverage.servers_missing.join('、')}。缺采不视为在线。`}
            />
          ) : null}
          <div className="ops-section">
            <div className="ops-section-head">
              <span className="ops-section-title">服务器覆盖与资源摘要</span>
              <span className="ops-section-count">{report.servers.length}</span>
              <span className="ops-section-sub">
                {formatTime(report.start)} ~ {formatTime(report.end)} · {report.timezone} · 公式{' '}
                {report.formula_version}
              </span>
            </div>
          <Table<OpsReport['servers'][number]>
            size="small"
            rowKey="server_id"
            dataSource={report.servers}
            pagination={false}
            columns={[
              { title: '服务器', dataIndex: 'server_id', width: 140 },
              {
                title: '样本/期望',
                width: 110,
                render: (_, item) => `${item.sample_count}/${item.expected_samples}`,
              },
              {
                title: '覆盖率',
                width: 100,
                render: (_, item) => `${(item.coverage_ratio * 100).toFixed(1)}%`,
              },
              {
                title: '最后采样',
                width: 170,
                render: (_, item) =>
                  item.last_sample_at ? formatTime(item.last_sample_at) : '未采样',
              },
              {
                title: '可用性',
                dataIndex: 'availability',
                width: 90,
                render: (value) => (
                  <Tag color={value === 'estimated' ? 'green' : 'default'}>
                    {value === 'estimated' ? '估计' : '未知'}
                  </Tag>
                ),
              },
              {
                title: 'CPU',
                width: 80,
                render: (_, item) => (item.cpu_avg === null ? '—' : `${item.cpu_avg.toFixed(1)}%`),
              },
              {
                title: '内存',
                width: 80,
                render: (_, item) =>
                  item.memory_avg === null ? '—' : `${item.memory_avg.toFixed(1)}%`,
              },
              {
                title: '磁盘最高',
                width: 160,
                render: (_, item) =>
                  diskCell(
                    item.disk_mounts
                      .filter((disk) => !diskIsNoise(disk.mount))
                      .sort((a, b) => b.value - a.value),
                  ),
              },
              {
                title: '失败服务',
                width: 90,
                render: (_, item) =>
                  item.failed_services_max === null
                    ? '—'
                    : item.failed_services_max.toFixed(0),
              },
            ]}
          />
          </div>
          {/* 四段流水账改成四行事实，标签对齐后比读长句快 */}
          <div className="ops-section">
            <div className="ops-section-head">
              <span className="ops-section-title">周期明细</span>
              <span className="ops-section-sub">本周期内的新增、恢复与积压</span>
            </div>
            <div className="ops-fact-list">
              <div className="ops-fact-row">
                <span className="ops-fact-label">告警</span>
                <span className="ops-fact-value">
                  新增 <strong>{report.alerts.opened}</strong> · 恢复{' '}
                  <strong>{report.alerts.recovered}</strong> · 当前活动{' '}
                  <strong>{report.alerts.active_now}</strong> · MTTR{' '}
                  <strong>{formatDuration(report.alerts.mttr_seconds)}</strong>
                  {`（${report.alerts.mttr_samples} 个有效恢复样本）`}
                </span>
              </div>
              <div className="ops-fact-row">
                <span className="ops-fact-label">隐患</span>
                <span className="ops-fact-value">
                  新增 <strong>{report.findings.opened}</strong> · 解决{' '}
                  <strong>{report.findings.resolved}</strong> · 当前活动{' '}
                  <strong>{report.findings.active_now}</strong>
                </span>
              </div>
              <div className="ops-fact-row">
                <span className="ops-fact-label">备份</span>
                <span className="ops-fact-value">
                  新增 <strong>{report.backups.created}</strong> · 校验通过{' '}
                  <strong>{report.backups.verified}</strong> · 失败{' '}
                  <strong>{report.backups.failed}</strong> · pin{' '}
                  <strong>{report.backups.pinned}</strong> · 共{' '}
                  <strong>{report.backups.total_bytes}</strong> 字节
                </span>
              </div>
              <div className="ops-fact-row">
                <span className="ops-fact-label">任务</span>
                <span className="ops-fact-value">
                  成功 <strong>{report.jobs.succeeded}</strong> · 部分成功{' '}
                  <strong>{report.jobs.partial}</strong> · 失败{' '}
                  <strong>{report.jobs.failed}</strong> · 排队/运行{' '}
                  <strong>{report.jobs.running}</strong>
                </span>
              </div>
            </div>
          </div>
        </>
      ) : (
        <Empty className="ops-empty-card" description="暂无报表数据" />
      )}
      <div className="ops-section">
        <div className="ops-section-head">
          <span className="ops-section-title">容量预测</span>
          <span className="ops-section-sub">
            {capacity
              ? `阈值 ${capacity.threshold} · 公式 ${capacity.formula_version}`
              : '按历史斜率推算触达阈值的天数'}
          </span>
          <div className="ops-section-actions">
            <Select
              style={{ width: 170 }}
              value={capacityMetric}
              onChange={setCapacityMetric}
              options={[
                { value: 'disk.percent', label: '磁盘使用率' },
                { value: 'inode.percent', label: 'inode 使用率' },
                { value: 'memory.percent', label: '内存使用率' },
                { value: 'swap.percent', label: 'Swap 使用率' },
                { value: 'services.failed_count', label: '失败服务数' },
              ]}
            />
            <InputNumber
              min={1}
              max={365}
              value={capacityDays}
              addonAfter="天"
              onChange={(value) => setCapacityDays(value ?? 30)}
            />
            <InputNumber
              min={0}
              max={100}
              style={{ width: 100 }}
              value={capacityThreshold ?? undefined}
              placeholder="阈值"
              onChange={(value) => setCapacityThreshold(value ?? null)}
            />
            <Button loading={capacityLoading} onClick={() => void loadCapacity()}>
              预测
            </Button>
            <Button onClick={() => void exportCapacity()}>导出 Markdown</Button>
          </div>
        </div>
      <Table<OpsCapacitySeries>
        size="small"
        rowKey={(item) => `${item.server_id}:${item.dimensions_key}`}
        loading={capacityLoading}
        dataSource={capacity?.series ?? []}
        pagination={false}
        locale={{ emptyText: '暂无容量样本' }}
        columns={[
          { title: '服务器', dataIndex: 'server_id', width: 140 },
          {
            title: '维度',
            width: 120,
            render: (_, item) =>
              String(item.dimensions.mount || item.dimensions.mountpoint || '—'),
          },
          {
            title: '当前值',
            width: 90,
            render: (_, item) => item.last_value.toFixed(2),
          },
          {
            title: '斜率/天',
            width: 100,
            render: (_, item) =>
              item.slope_per_day === null ? '—' : item.slope_per_day.toFixed(3),
          },
          {
            title: 'R²',
            width: 80,
            render: (_, item) => (item.r2 === null ? '—' : item.r2.toFixed(2)),
          },
          {
            title: '预计天数',
            width: 100,
            render: (_, item) =>
              item.days_to_threshold === null
                ? '—'
                : item.days_to_threshold.toFixed(1),
          },
          {
            title: '状态',
            dataIndex: 'status',
            width: 130,
            render: (value) => (
              <Tag color={capacityStatusColor(String(value))}>{value}</Tag>
            ),
          },
          {
            title: '说明',
            dataIndex: 'reason',
            ellipsis: true,
          },
        ]}
      />
      </div>
    </div>
  )
})
