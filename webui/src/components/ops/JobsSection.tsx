import { memo } from 'react'
import { Button, Table, Tooltip } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'

import type { OpsJobInfo } from '../../api'
import { formatTime } from '../../status'
import {
  EnumTag,
  JOB_STATUS_LABELS,
  JOB_TYPE_LABELS,
  formatDuration,
  statusColor,
} from './shared'

interface Props {
  jobs: OpsJobInfo[]
  loading: boolean
  onRefresh: () => void
  onScan: () => void
}

export const JobsSection = memo(function JobsSection({
  jobs,
  loading,
  onRefresh,
  onScan,
}: Props) {
  return (
    <div className="ops-stack">
      <div className="ops-toolbar">
        <Button icon={<ReloadOutlined />} onClick={onRefresh}>
          刷新
        </Button>
        <Button type="primary" loading={loading} onClick={onScan}>
          采集全部服务器
        </Button>
      </div>
      <div className="ops-section">
        <div className="ops-section-head">
          <span className="ops-section-title">任务队列</span>
          <span className="ops-section-count">{jobs.length}</span>
          <span className="ops-section-sub">
            采集、巡检、备份等后台任务的执行状态
          </span>
        </div>
        <Table<OpsJobInfo>
          size="small"
          rowKey="id"
          dataSource={jobs}
          pagination={false}
          columns={[
            {
              title: '类型',
              dataIndex: 'job_type',
              width: 130,
              render: (value: string) => (
                <EnumTag value={value} labels={JOB_TYPE_LABELS} />
              ),
            },
            {
              title: '状态',
              dataIndex: 'status',
              width: 100,
              render: (value: string) => (
                <EnumTag
                  value={value}
                  labels={JOB_STATUS_LABELS}
                  color={statusColor(value)}
                />
              ),
            },
            {
              title: '进度',
              dataIndex: 'progress',
              width: 90,
              render: (value: Record<string, unknown>) => {
                if (!value || !value.planned)
                  return <span className="ops-cell-muted">—</span>
                const done = Number(value.done ?? 0)
                const planned = Number(value.planned)
                const failedCount = Number(value.failed ?? 0)
                return (
                  <span className="ops-progress-cell">
                    <span className="ops-progress-bar">
                      <span
                        className={`ops-progress-fill${failedCount ? ' is-fail' : ''}`}
                        style={{
                          width: `${Math.min(100, (done / planned) * 100)}%`,
                        }}
                      />
                    </span>
                    <span className="ops-progress-text">
                      {done}/{planned}
                    </span>
                  </span>
                )
              },
            },
            {
              title: '耗时',
              width: 90,
              render: (_, job) => {
                if (!job.started_at)
                  return <span className="ops-cell-muted">—</span>
                const end = job.finished_at
                  ? new Date(job.finished_at).getTime()
                  : Date.now()
                const sec =
                  (end - new Date(job.started_at).getTime()) / 1000
                return (
                  <span className="ops-cell-mono">{formatDuration(sec)}</span>
                )
              },
            },
            {
              title: '创建时间',
              dataIndex: 'created_at',
              width: 150,
              render: (value: string) =>
                value ? (
                  <span className="ops-cell-mono">{formatTime(value)}</span>
                ) : (
                  <span className="ops-cell-muted">—</span>
                ),
            },
            {
              /* 失败任务最想知道「为什么失败」。后端 error 为空时，
                 从 progress.servers 里捞每台主机的失败原因，不让这一列留白 */
              title: '失败原因',
              render: (_, job) => {
                const reason =
                  job.error ||
                  (job.result as Record<string, unknown> | null)?.error ||
                  (
                    ((job.progress as Record<string, unknown>)?.servers ||
                      (job.result as Record<string, unknown> | null)
                        ?.servers ||
                      []) as Array<Record<string, unknown>>
                  )
                    .map((item) => item.error)
                    .filter(Boolean)
                    .join('；')
                if (!reason) {
                  return job.status === 'failed' ||
                    job.status === 'partial' ? (
                    <Tooltip title="后端未记录具体原因，可到「用量与审计 → 审计记录」查看该批次详情">
                      <span className="ops-cell-warn">未记录原因</span>
                    </Tooltip>
                  ) : (
                    <span className="ops-cell-muted">—</span>
                  )
                }
                return (
                  <Tooltip title={String(reason)}>
                    <span className="ops-cell-error">{String(reason)}</span>
                  </Tooltip>
                )
              },
            },
          ]}
        />
      </div>
    </div>
  )
})
