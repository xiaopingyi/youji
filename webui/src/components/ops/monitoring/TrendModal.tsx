import { memo } from 'react'
import { Alert, Empty, Modal, Select, Space, Spin, Typography } from 'antd'

import type { OpsMetricTrend } from '../../../api'
import { formatTime } from '../../../status'

const { Text } = Typography

const TREND_METRIC_OPTIONS = [
  { value: 'cpu.percent', label: 'CPU 使用率 (%)' },
  { value: 'memory.percent', label: '内存使用率 (%)' },
  { value: 'load.1', label: '负载 1 分钟' },
  { value: 'services.failed_count', label: '失败服务数' },
  { value: 'sample.failed', label: '采样失败（不可达）' },
]

type Bucket = 'hour' | 'day'

interface Props {
  open: boolean
  server: string | null
  data: OpsMetricTrend | null
  loading: boolean
  metric: string
  bucket: Bucket
  hours: number
  onMetricChange: (value: string) => void
  onBucketChange: (value: Bucket) => void
  onHoursChange: (value: number) => void
  onReload: (
    server: string,
    metric: string,
    bucket: Bucket,
    hours: number,
  ) => void
  onClose: () => void
}

const TREND_WIDTH = 760
const TREND_HEIGHT = 220
const TREND_PAD = 28

export const TrendModal = memo(function TrendModal({
  open,
  server,
  data,
  loading,
  metric,
  bucket,
  hours,
  onMetricChange,
  onBucketChange,
  onHoursChange,
  onReload,
  onClose,
}: Props) {
  const trendValues = (data?.points || []).map((item) => item.value_avg)
  const trendMin = trendValues.length ? Math.min(...trendValues) : 0
  const trendMax = trendValues.length ? Math.max(...trendValues) : 0
  const trendRange = trendMax - trendMin || 1
  const trendWidth = TREND_WIDTH
  const trendHeight = TREND_HEIGHT
  const trendPad = TREND_PAD
  const trendCoords = trendValues.map((value, index) => ({
    x:
      trendPad +
      (trendValues.length > 1
        ? (index * (trendWidth - 2 * trendPad)) / (trendValues.length - 1)
        : 0),
    y:
      trendHeight -
      trendPad -
      ((value - trendMin) / trendRange) * (trendHeight - 2 * trendPad),
  }))
  const trendPolyline = trendCoords.map((item) => `${item.x},${item.y}`).join(' ')

  return (
      <Modal
        title={`指标趋势 · ${server || ''}`}
        open={open}
        onCancel={onClose}
        footer={null}
        width={860}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Space wrap>
            <Select
              style={{ width: 180 }}
              value={metric}
              options={TREND_METRIC_OPTIONS}
              onChange={(value) => {
                onMetricChange(value)
                if (server) {
                  onReload(server!, value, bucket, hours)
                }
              }}
            />
            <Select
              style={{ width: 110 }}
              value={bucket}
              options={[
                { value: 'hour', label: '按小时' },
                { value: 'day', label: '按天' },
              ]}
              onChange={(value) => {
                onBucketChange(value as 'hour' | 'day')
                if (server) {
                  onReload(server!, metric, value as 'hour' | 'day', hours)
                }
              }}
            />
            <Select
              style={{ width: 120 }}
              value={hours}
              options={[
                { value: 24, label: '最近 24h' },
                { value: 168, label: '最近 7 天' },
                { value: 720, label: '最近 30 天' },
              ]}
              onChange={(value) => {
                onHoursChange(value as number)
                if (server) {
                  onReload(server!, metric, bucket, value as number)
                }
              }}
            />
          </Space>
          {data?.stale && (
            <Alert
              type="warning"
              showIcon
              message="采样缺口"
              description={`最后采样 ${
                data.last_sample_at ? formatTime(data.last_sample_at) : '未知'
              }，已超过 2 个采样间隔（${data.sample_interval_seconds}s）。`}
            />
          )}
          <Text type="secondary">
            最后采样：
            {data?.last_sample_at ? formatTime(data.last_sample_at) : '—'}
            ；数据点：{trendValues.length}
            {trendValues.length
              ? `；最小 ${trendMin.toFixed(1)} / 最大 ${trendMax.toFixed(1)}`
              : ''}
          </Text>
          {loading ? (
            <Spin />
          ) : trendValues.length ? (
            <div style={{ overflowX: 'auto' }}>
              <svg width={trendWidth} height={trendHeight}>
                <line
                  x1={trendPad}
                  y1={trendHeight - trendPad}
                  x2={trendWidth - trendPad}
                  y2={trendHeight - trendPad}
                  stroke="#d9d9d9"
                />
                <line
                  x1={trendPad}
                  y1={trendPad}
                  x2={trendPad}
                  y2={trendHeight - trendPad}
                  stroke="#d9d9d9"
                />
                <polyline
                  points={trendPolyline}
                  fill="none"
                  stroke="#1677ff"
                  strokeWidth={2}
                />
                {trendCoords.map((point, index) => (
                  <circle
                    key={index}
                    cx={point.x}
                    cy={point.y}
                    r={2.5}
                    fill="#1677ff"
                  />
                ))}
                <text x={trendPad} y={trendPad - 8} fontSize={11}>
                  {trendMax.toFixed(1)}
                </text>
                <text
                  x={trendPad}
                  y={trendHeight - trendPad + 16}
                  fontSize={11}
                >
                  {trendMin.toFixed(1)}
                </text>
              </svg>
            </div>
          ) : (
            <Empty className="ops-empty-card" description="暂无聚合数据（小时/天聚合由 Worker 定期生成）" />
          )}
        </Space>
      </Modal>
  )
})
