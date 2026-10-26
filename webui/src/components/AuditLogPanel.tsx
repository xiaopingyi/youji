import { useCallback, useEffect, useState } from 'react'
import {
  Button,
  Descriptions,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import type { TableProps } from 'antd'
import {
  DownloadOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons'

import { api, type AuditLogInfo } from '../api'
import { formatTime } from '../status'

const { Text } = Typography

const CATEGORY_META: Record<string, { label: string; color: string }> = {
  execution: { label: '工具执行', color: 'blue' },
  approval: { label: '审批', color: 'gold' },
  permission: { label: '权限', color: 'orange' },
  configuration: { label: '配置', color: 'purple' },
  automation: { label: '自动化', color: 'cyan' },
  data_access: { label: '数据访问', color: 'geekblue' },
  lifecycle: { label: '生命周期', color: 'red' },
}

const OUTCOME_META: Record<string, { label: string; color: string }> = {
  succeeded: { label: '成功', color: 'green' },
  failed: { label: '失败', color: 'red' },
  requested: { label: '请求中', color: 'gold' },
  approved: { label: '已批准', color: 'green' },
  rejected: { label: '已拒绝', color: 'red' },
  cancelled: { label: '已取消', color: 'default' },
  expired: { label: '已过期', color: 'orange' },
}

const ACTION_LABELS: Record<string, string> = {
  'tool.requested': '工具请求',
  'tool.completed': '工具完成',
  'tool.failed': '工具失败',
  'approval.requested': '审批请求',
  'approval.approved': '审批通过',
  'approval.rejected': '审批拒绝',
  'permission.changed': '权限变更',
  'session.exported': '会话导出',
  'session.deleted': '会话删除',
  'session.stopped': '会话停止',
  'audit.exported': '审计导出',
  'run.budget_exceeded': '预算中断',
  'config.create': '配置新增',
  'config.update': '配置更新',
  'config.delete': '配置删除',
  'config.test': '连接测试',
  'config.detect': '服务探测',
  'config.discover': '服务探测',
  'config.set_default': '设为默认',
  'config.publish': '发布',
  'config.restore': '恢复',
  'config.confirm': '确认',
  'config.forget': '遗忘',
  'config.run': '触发任务',
  'config.execute': '执行操作',
}

const CATEGORY_OPTIONS = Object.entries(CATEGORY_META).map(([value, meta]) => ({
  value,
  label: meta.label,
}))

const OUTCOME_OPTIONS = Object.entries(OUTCOME_META).map(([value, meta]) => ({
  value,
  label: meta.label,
}))

interface Props {
  active: boolean
}

export function AuditLogPanel({ active }: Props) {
  const [items, setItems] = useState<AuditLogInfo[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [category, setCategory] = useState<string | undefined>()
  const [outcome, setOutcome] = useState<string | undefined>()
  const [query, setQuery] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [exporting, setExporting] = useState<'jsonl' | 'csv' | null>(null)
  const [selected, setSelected] = useState<AuditLogInfo | null>(null)

  const load = useCallback(async () => {
    if (!active) return
    setLoading(true)
    try {
      const result = await api.listAuditLogs({
        category,
        outcome,
        q: appliedQuery || undefined,
        page,
        limit: 20,
      })
      setItems(result.items)
      setTotal(result.total)
      if (result.items.length === 0 && page > 1 && result.total > 0) {
        setPage(Math.max(1, Math.ceil(result.total / result.limit)))
      }
    } catch (error) {
      console.error(error)
      message.error('审计日志加载失败')
    } finally {
      setLoading(false)
    }
  }, [active, appliedQuery, category, outcome, page])

  useEffect(() => {
    void load()
  }, [load])

  const applyQuery = () => {
    setPage(1)
    setAppliedQuery(query.trim())
  }

  const exportLogs = async (format: 'jsonl' | 'csv') => {
    setExporting(format)
    try {
      const blob = await api.exportAuditLogs(format, {
        category,
        outcome,
        q: appliedQuery || undefined,
      })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `audit-${new Date().toISOString().slice(0, 10)}.${format}`
      link.click()
      URL.revokeObjectURL(url)
      message.success(`已导出 ${format.toUpperCase()} 审计日志`)
      void load()
    } catch (error) {
      console.error(error)
      message.error('审计日志导出失败')
    } finally {
      setExporting(null)
    }
  }

  const columns: TableProps<AuditLogInfo>['columns'] = [
    {
      title: '时间',
      dataIndex: 'recorded_at',
      width: 170,
      render: (value: string | null) => (
        <Text type="secondary" style={{ fontSize: 11 }}>
          {formatTime(value)}
        </Text>
      ),
    },
    {
      title: '类型',
      dataIndex: 'category',
      width: 100,
      render: (value: string) => {
        const meta = CATEGORY_META[value] ?? { label: value, color: 'default' }
        return <Tag color={meta.color}>{meta.label}</Tag>
      },
    },
    {
      title: '动作',
      dataIndex: 'action',
      width: 150,
      render: (value: string) => {
        const label = ACTION_LABELS[value] ?? value
        return (
          <span className="audit-action">
            <span>{label}</span>
            {label !== value ? <small>{value}</small> : null}
          </span>
        )
      },
    },
    {
      title: '结果',
      dataIndex: 'outcome',
      width: 90,
      render: (value: string) => {
        const meta = OUTCOME_META[value] ?? { label: value, color: 'default' }
        return <Tag color={meta.color}>{meta.label}</Tag>
      },
    },
    {
      title: '摘要',
      dataIndex: 'summary',
      ellipsis: true,
      render: (value: string) => (
        <Tooltip title={value}>
          <span className="audit-summary-cell">{value || '—'}</span>
        </Tooltip>
      ),
    },
    {
      title: '操作者',
      dataIndex: 'actor_id',
      width: 160,
      render: (value: string, record) => (
        <span className="audit-actor">
          <span>{value}</span>
          <small>{record.device_id || '—'}</small>
        </span>
      ),
    },
    {
      title: '资源',
      dataIndex: 'resource_id',
      width: 150,
      render: (value: string | null, record) => (
        <span className="audit-resource">
          <span>{record.resource_type || '—'}</span>
          <small>{value || '—'}</small>
        </span>
      ),
    },
  ]

  return (
    <div className="audit-panel">
      <div className="audit-toolbar">
        <div className="audit-toolbar-left">
          <Input
            className="audit-search"
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索摘要、动作或资源"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onPressEnter={applyQuery}
          />
          <Select
            className="audit-filter"
            allowClear
            placeholder="全部类型"
            value={category}
            options={CATEGORY_OPTIONS}
            onChange={(value) => {
              setCategory(value)
              setPage(1)
            }}
          />
          <Select
            className="audit-filter"
            allowClear
            placeholder="全部结果"
            value={outcome}
            options={OUTCOME_OPTIONS}
            onChange={(value) => {
              setOutcome(value)
              setPage(1)
            }}
          />
          <Button size="small" icon={<SearchOutlined />} onClick={applyQuery}>
            查询
          </Button>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={() => void load()}
            loading={loading}
          >
            刷新
          </Button>
        </div>
        <Space size={6}>
          <Button
            size="small"
            icon={<DownloadOutlined />}
            loading={exporting === 'jsonl'}
            onClick={() => void exportLogs('jsonl')}
          >
            JSONL
          </Button>
          <Button
            size="small"
            icon={<DownloadOutlined />}
            loading={exporting === 'csv'}
            onClick={() => void exportLogs('csv')}
          >
            CSV
          </Button>
        </Space>
      </div>

      <div className="audit-meta">
        <span>共 {total} 条审计记录</span>
        <span>仅保存脱敏摘要和元数据，不记录完整会话内容</span>
      </div>

      <Table<AuditLogInfo>
        className="audit-table"
        size="small"
        rowKey="id"
        loading={loading}
        dataSource={items}
        columns={columns}
        scroll={{ x: 1000 }}
        locale={{ emptyText: '暂无审计记录' }}
        onRow={(record) => ({
          onClick: () => setSelected(record),
        })}
        pagination={{
          current: page,
          pageSize: 20,
          total,
          showSizeChanger: false,
          showTotal: (value) => `共 ${value} 条`,
          onChange: (next) => setPage(next),
        }}
      />

      <Modal
        title="审计详情"
        open={Boolean(selected)}
        footer={null}
        width={760}
        onCancel={() => setSelected(null)}
      >
        {selected ? (
          <div className="audit-detail">
            <div className="audit-detail-summary">{selected.summary || '—'}</div>
            <Descriptions
              size="small"
              bordered
              column={2}
              items={[
                {
                  key: 'time',
                  label: '记录时间',
                  children: formatTime(selected.recorded_at),
                },
                {
                  key: 'category',
                  label: '类型',
                  children: CATEGORY_META[selected.category]?.label ?? selected.category,
                },
                {
                  key: 'action',
                  label: '动作',
                  children:
                    ACTION_LABELS[selected.action] &&
                    ACTION_LABELS[selected.action] !== selected.action
                      ? `${ACTION_LABELS[selected.action]} (${selected.action})`
                      : selected.action,
                },
                {
                  key: 'outcome',
                  label: '结果',
                  children: OUTCOME_META[selected.outcome]?.label ?? selected.outcome,
                },
                {
                  key: 'actor',
                  label: '操作者',
                  children: `${selected.actor_id} / ${selected.device_id || '—'}`,
                },
                {
                  key: 'severity',
                  label: '级别',
                  children: selected.severity,
                },
                {
                  key: 'resource',
                  label: '资源',
                  children: `${selected.resource_type || '—'} / ${selected.resource_id || '—'}`,
                },
                {
                  key: 'source',
                  label: '来源',
                  children: selected.source,
                },
                {
                  key: 'session',
                  label: '会话',
                  children: selected.session_id || '—',
                },
                {
                  key: 'run',
                  label: '运行',
                  children: selected.run_id || '—',
                },
                {
                  key: 'request',
                  label: '请求 ID',
                  children: selected.request_id || '—',
                },
                {
                  key: 'error',
                  label: '错误码',
                  children: selected.error_code || '—',
                },
              ]}
            />
            {Object.keys(selected.changes || {}).length > 0 ? (
              <div className="audit-detail-block">
                <strong>变更</strong>
                <pre className="audit-json">
                  {JSON.stringify(selected.changes, null, 2)}
                </pre>
              </div>
            ) : null}
            {Object.keys(selected.metadata || {}).length > 0 ? (
              <div className="audit-detail-block">
                <strong>元数据</strong>
                <pre className="audit-json">
                  {JSON.stringify(selected.metadata, null, 2)}
                </pre>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>
    </div>
  )
}
