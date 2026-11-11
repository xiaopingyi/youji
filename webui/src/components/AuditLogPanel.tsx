import { useCallback, useEffect, useState } from 'react'
import {
  Button,
  Descriptions,
  Empty,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  message,
} from 'antd'
import {
  DownloadOutlined,
  LeftOutlined,
  ReloadOutlined,
  RightOutlined,
  SearchOutlined,
} from '@ant-design/icons'

import { api, type AuditLogInfo } from '../api'
import { formatTime } from '../status'

const CATEGORY_LABEL: Record<string, string> = {
  execution: '工具执行',
  approval: '审批',
  permission: '权限',
  configuration: '配置',
  automation: '自动化',
  data_access: '数据访问',
  lifecycle: '生命周期',
  security: '安全',
  ops: '运维',
}

const OUTCOME_META: Record<string, { label: string; tone: string }> = {
  succeeded: { label: '成功', tone: 'ok' },
  failed: { label: '失败', tone: 'bad' },
  requested: { label: '请求中', tone: 'warn' },
  approved: { label: '已批准', tone: 'ok' },
  rejected: { label: '已拒绝', tone: 'bad' },
  denied: { label: '已拦截', tone: 'warn' },
  cancelled: { label: '已取消', tone: 'muted' },
  expired: { label: '已过期', tone: 'warn' },
}

const SEVERITY_LABEL: Record<string, string> = {
  info: '信息',
  warning: '警告',
  error: '错误',
  critical: '严重',
}

const SOURCE_LABEL: Record<string, string> = {
  api: '接口',
  runtime: '运行时',
  scheduler: '定时任务',
  worker: '后台任务',
  desktop: '桌面端',
  cli: '命令行',
}

const ACTION_LABELS: Record<string, string> = {
  'tool.requested': '工具请求',
  'tool.completed': '工具完成',
  'tool.failed': '工具失败',
  'approval.requested': '审批请求',
  'approval.approved': '审批通过',
  'approval.rejected': '审批拒绝',
  'permission.changed': '权限变更',
  'permission.denied': '权限拦截',
  'api.auth_denied': '鉴权失败',
  'lease.created': '免审批租约',
  'session.exported': '会话导出',
  'session.deleted': '会话删除',
  'session.stopped': '会话停止',
  'audit.exported': '审计导出',
  'run.budget_exceeded': '预算中断',
  'tool_policy.updated': '命令策略更新',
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
  'command_policy.rule_created': '策略规则新增',
  'command_policy.rule_deleted': '策略规则删除',
  'command_policy.rule_toggled': '策略规则启停',
  'check.scan': '巡检扫描',
  'backup.pin': '备份保留',
  'backup.cleanup': '备份清理',
  'ops.backup.execute': '执行备份',
  'ops.backup.backup.requested': '备份请求',
  'ops.backup.restore.requested': '恢复请求',
  'ops.backup.delete.requested': '删除请求',
  'ops.backup.cleanup.requested': '清理请求',
}

const CATEGORY_OPTIONS = Object.entries(CATEGORY_LABEL).map(([value, label]) => ({
  value,
  label,
}))

const OUTCOME_OPTIONS = Object.entries(OUTCOME_META).map(([value, meta]) => ({
  value,
  label: meta.label,
}))

const PAGE_SIZE = 20

function clockOf(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function dayKeyOf(value: string | null): string {
  const date = value ? new Date(value) : new Date(Number.NaN)
  if (Number.isNaN(date.getTime())) return 'unknown'
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function dayLabel(key: string): string {
  if (key === 'unknown') return '时间未知'
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  if (key === dayKeyOf(today.toISOString())) return '今天'
  if (key === dayKeyOf(yesterday.toISOString())) return '昨天'
  const [year, month, day] = key.split('-')
  return `${year} 年 ${Number(month)} 月 ${Number(day)} 日`
}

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
        limit: PAGE_SIZE,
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

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const groups: { key: string; items: AuditLogInfo[] }[] = []
  for (const item of items) {
    const key = dayKeyOf(item.recorded_at)
    const last = groups[groups.length - 1]
    if (last && last.key === key) last.items.push(item)
    else groups.push({ key, items: [item] })
  }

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

      <p className="audit-note">
        仅保存脱敏摘要与元数据，不记录完整会话内容。
      </p>

      <Spin spinning={loading}>
        {items.length === 0
          ? !loading && (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="暂无审计记录"
              />
            )
          : (
              <div className="audit-flow">
                {groups.map((group) => (
                  <section className="audit-day" key={group.key}>
                    <header className="audit-day-head">
                      <span>{dayLabel(group.key)}</span>
                      <span>{group.items.length} 条</span>
                    </header>
                    {group.items.map((item) => {
                      const meta = OUTCOME_META[item.outcome] ?? {
                        label: item.outcome,
                        tone: 'muted',
                      }
                      const action = ACTION_LABELS[item.action] ?? item.action
                      const summary =
                        item.summary && !item.summary.includes(action)
                          ? item.summary
                          : ''
                      return (
                        <button
                          type="button"
                          className="audit-row"
                          key={item.id}
                          onClick={() => setSelected(item)}
                        >
                          <span className="audit-row-clock">
                            {clockOf(item.recorded_at) || '—'}
                          </span>
                          <span
                            className={`audit-row-dot is-${meta.tone}`}
                            aria-hidden="true"
                          />
                          <span className="audit-row-body">
                            <span className="audit-row-action">{action}</span>
                            {summary ? (
                              <span className="audit-row-summary">
                                {summary}
                              </span>
                            ) : null}
                          </span>
                          <span className="audit-row-cat">
                            {CATEGORY_LABEL[item.category] ?? item.category}
                          </span>
                          <span className={`audit-row-outcome is-${meta.tone}`}>
                            {meta.label}
                          </span>
                        </button>
                      )
                    })}
                  </section>
                ))}
              </div>
            )}
      </Spin>

      {total > 0 && (
        <div className="audit-foot">
          <span>
            共 {total} 条
            {totalPages > 1 ? ` · 第 ${page} / ${totalPages} 页` : ''}
          </span>
          <Space size={2}>
            <Button
              size="small"
              type="text"
              icon={<LeftOutlined />}
              aria-label="上一页"
              disabled={page <= 1 || loading}
              onClick={() => setPage((value) => Math.max(1, value - 1))}
            />
            <Button
              size="small"
              type="text"
              icon={<RightOutlined />}
              aria-label="下一页"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((value) => Math.min(totalPages, value + 1))}
            />
          </Space>
        </div>
      )}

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
                  key: 'outcome',
                  label: '结果',
                  children:
                    OUTCOME_META[selected.outcome]?.label ?? selected.outcome,
                },
                {
                  key: 'category',
                  label: '类型',
                  children:
                    CATEGORY_LABEL[selected.category] ?? selected.category,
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
                  key: 'severity',
                  label: '级别',
                  children: SEVERITY_LABEL[selected.severity] ?? selected.severity,
                },
                {
                  key: 'source',
                  label: '来源',
                  children: SOURCE_LABEL[selected.source] ?? selected.source,
                },
                {
                  key: 'actor',
                  label: '操作者',
                  children: `${selected.actor_id} / ${selected.device_id || '—'}`,
                },
                {
                  key: 'resource',
                  label: '资源',
                  children: `${selected.resource_type || '—'} / ${selected.resource_id || '—'}`,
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
