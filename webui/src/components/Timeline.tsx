import { useEffect, useState } from 'react'
import { Button, Modal, Space, Spin, Tag, Timeline as AntTimeline, Typography, message } from 'antd'

import { api, type RunEventInfo } from '../api'
import { toolDisplayName } from '../extensions/registry'
import { STATUS_TEXT, formatTime } from '../status'

const { Text } = Typography

const EVENT_COLOR: Record<string, string> = {
  status: 'gray',
  tool_call: 'blue',
  tool_result: 'green',
  answer: 'green',
  error: 'red',
  approval_required: 'orange',
  approval_decided: 'geekblue',
  client_tool_required: 'purple',
  client_tool_result: 'green',
  subagent_started: 'cyan',
  subagent_finished: 'cyan',
  context_compacting: 'gold',
  context_compacted: 'gold',
  budget_exceeded: 'red',
  user_injection: 'purple',
}

export function ContextRefButton({ refId, sizeBytes }: { refId: string; sizeBytes?: number }) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [content, setContent] = useState('')

  const show = async () => {
    setOpen(true)
    setLoading(true)
    try {
      const info = await api.getContextRef(refId)
      setContent(info.content)
    } catch (error) {
      message.error(`读取完整输出失败：${String(error)}`)
      setContent('')
    } finally {
      setLoading(false)
    }
  }

  const label = sizeBytes ? `查看完整输出（${(sizeBytes / 1024).toFixed(1)} KB）` : '查看完整输出'
  return (
    <>
      <Button type="link" size="small" onClick={() => void show()}>
        {label}
      </Button>
      <Modal
        open={open}
        onCancel={() => setOpen(false)}
        footer={null}
        width={860}
        title={`工具结果原文 · ${refId}`}
      >
        {loading ? (
          <Spin />
        ) : (
          <pre className="code context-ref-content">{content || '（无内容）'}</pre>
        )}
      </Modal>
    </>
  )
}

type DecideHandler = (
  approvalId: string,
  decision: 'approved' | 'rejected',
  leaseMinutes?: number,
) => void

interface TimelineProps {
  events: RunEventInfo[]
  onDecide: DecideHandler
  deciding: string | null
}

function EventBody({ event }: { event: RunEventInfo }) {
  const payload = event.payload
  switch (event.kind) {
    case 'status': {
      const status = String(payload.status ?? '')
      return (
        <span className="event-title">
          状态更新：<Tag>{STATUS_TEXT[status] ?? status}</Tag>
        </span>
      )
    }
    case 'tool_call':
      return (
        <div className="event-title">
          {payload.subagent ? (
            <Tag color="cyan">
              子智能体 {String((payload.subagent as { name?: string }).name ?? '')}
            </Tag>
          ) : null}
          调用工具{' '}
          <Text strong>{toolDisplayName(String(payload.name ?? ''))}</Text>
          <pre className="code">{String(payload.arguments ?? '')}</pre>
        </div>
      )
    case 'tool_result':
      return (
        <div className="event-title">
          {payload.subagent ? (
            <Tag color="cyan">
              子智能体 {String((payload.subagent as { name?: string }).name ?? '')}
            </Tag>
          ) : null}
          工具结果{' '}
          <Tag color={payload.ok ? 'green' : 'red'}>{payload.ok ? '成功' : '失败'}</Tag>
          <pre className="code">{String(payload.content ?? '')}</pre>
          {payload.ref ? (
            <ContextRefButton
              refId={String(payload.ref)}
              sizeBytes={Number(payload.size_bytes) || undefined}
            />
          ) : null}
        </div>
      )
    case 'context_compacting':
      return (
        <div className="event-title">
          <Tag color="gold">上下文压缩</Tag>
          正在压缩 {String(payload.event_count ?? 0)} 条较早事件…
        </div>
      )
    case 'context_compacted':
      return (
        <div
          className="event-title"
          title={String(payload.summary ?? '')}
        >
          <Tag color="gold">上下文压缩</Tag>
          已将 {String(payload.event_count ?? 0)} 条较早事件压缩为
          {payload.method === 'llm' ? '模型摘要' : '确定性摘要'}；原文仍保留在会话事件中
        </div>
      )
    case 'budget_exceeded': {
      const reasons = Array.isArray(payload.reasons)
        ? payload.reasons.map((item) => String(item))
        : []
      const usage = (payload.usage ?? {}) as Record<string, unknown>
      return (
        <div className="event-title">
          <Tag color="red">运行预算用尽</Tag>
          {reasons.join('；')}
          {Number(usage.total_tokens) > 0 ? (
            <div className="event-subtext">
              Token {String(usage.total_tokens)} · 工具 {String(usage.tool_calls ?? 0)} 次
              · 时长 {Number(usage.active_seconds ?? 0).toFixed(1)}s
              {Number(usage.cost_usd) > 0
                ? ` · 估算 $${Number(usage.cost_usd).toFixed(4)}`
                : ''}
            </div>
          ) : null}
        </div>
      )
    }
    case 'user_injection':
      return (
        <div className="event-title">
          <Tag color="purple">用户插话</Tag>
          已把等待中的消息注入当前运行
        </div>
      )
    case 'plan_updated': {
      const items = Array.isArray(payload.items) ? payload.items : []
      return (
        <div className="event-title">
          <Tag color="blue">待办更新</Tag>
          <div className="run-plan-timeline">
            {items.map((item, index) => {
              const record =
                item && typeof item === 'object'
                  ? (item as Record<string, unknown>)
                  : {}
              const status = String(record.status || 'pending')
              return (
                <div className={`run-plan-item is-${status}`} key={`${index}-${String(record.title || '')}`}>
                  <span className="run-plan-item-icon">
                    {status === 'completed' ? '✓' : status === 'in_progress' ? '●' : '○'}
                  </span>
                  <span className="run-plan-item-title">{String(record.title || '')}</span>
                </div>
              )
            })}
          </div>
        </div>
      )
    }
    case 'agent_step': {
      const tools = Array.isArray(payload.tools)
        ? payload.tools.map((item) => String(item)).filter(Boolean)
        : []
      const reasoningChars = Number(payload.reasoning_chars) || 0
      return (
        <div className="event-title">
          <Tag color="blue">步骤 {String(payload.step ?? '')}</Tag>
          {String(payload.narration ?? '') || '调用下一批工具'}
          <div className="event-subtext">
            {tools.length > 0 ? `计划工具：${tools.join('、')}` : '无计划工具'}
            {reasoningChars > 0
              ? ` · 思考 ${(Number(payload.elapsed_ms) / 1000).toFixed(1)}s`
              : ''}
          </div>
        </div>
      )
    }
    case 'client_tool_required':
      return (
        <div className="event-title">
          <Tag color="purple">客户端工具</Tag>
          请求执行 <Text strong>{String(payload.tool ?? '')}</Text>
          <pre className="code">{JSON.stringify(payload.arguments ?? {}, null, 2)}</pre>
        </div>
      )
    case 'client_tool_result':
      return (
        <div className="event-title">
          <Tag color="purple">客户端工具</Tag>
          返回结果 <Tag color={payload.ok ? 'green' : 'red'}>{payload.ok ? '成功' : '失败'}</Tag>
          <pre className="code">{String(payload.content ?? '')}</pre>
        </div>
      )
    case 'subagent_started':
      return (
        <div className="event-title">
          <Tag color="cyan">子智能体开始</Tag>
          <Text strong>
            {String((payload.subagent as { name?: string } | undefined)?.name ?? '')}
          </Text>
          <div style={{ marginTop: 4 }}>{String(payload.task ?? '')}</div>
        </div>
      )
    case 'subagent_finished':
      return (
        <div className="event-title">
          <Tag color="cyan">子智能体结束</Tag>
          <Tag color={payload.ok ? 'green' : 'red'}>{payload.ok ? '成功' : '失败'}</Tag>
          <pre className="code">
            {String(payload.answer_preview ?? payload.error ?? '')}
          </pre>
        </div>
      )
    case 'answer':
      return <span className="event-title">生成最终回答</span>
    case 'answer_retry':
      return (
        <div className="event-title">
          <Tag color={payload.ok ? 'green' : 'orange'}>
            {payload.ok ? '补生成最终结论' : '补生成结论失败'}
          </Tag>
          {payload.ok
            ? `已生成 ${String(payload.content_chars ?? 0)} 字`
            : String(payload.error ?? '')}
          {Number(payload.reasoning_chars) > 0
            ? ` · 思考 ${String(payload.reasoning_chars)} 字`
            : ''}
        </div>
      )
    case 'answer_incomplete':
      return (
        <div className="event-title">
          <Tag color="orange">未生成最终结论</Tag>
          已改为展示本次运行的工具摘要
        </div>
      )
    case 'approval_decided': {
      const decision = String(payload.decision ?? '')
      return (
        <span className="event-title">
          审批结果{' '}
          <Tag color={decision === 'approved' ? 'green' : 'red'}>
            {decision === 'approved' ? '已批准' : '已拒绝'}
          </Tag>
        </span>
      )
    }
    case 'error':
      return (
        <div className="event-title">
          <Tag color="red">错误</Tag>
          {String(payload.message ?? '')}
        </div>
      )
    default:
      return <span className="event-title">{event.kind}</span>
  }
}

export function ApprovalCard({
  event,
  decided,
  deciding,
  onDecide,
}: {
  event: RunEventInfo
  decided: string | undefined
  deciding: string | null
  onDecide: TimelineProps['onDecide']
}) {
  const payload = event.payload
  const approvalId = String(payload.approval_id ?? '')
  const isDeciding = deciding === approvalId
  const othersDeciding = deciding !== null && !isDeciding
  const lease = payload.lease as
    | { eligible?: boolean; minutes?: number; label?: string }
    | undefined
  const leaseEligible = Boolean(lease?.eligible)
  const leaseMinutes = Number(lease?.minutes) || 30
  const expiresAt = payload.expires_at
    ? Date.parse(String(payload.expires_at))
    : Number.NaN
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!Number.isFinite(expiresAt) || decided) return
    const timer = window.setInterval(() => setNow(Date.now()), 15000)
    return () => window.clearInterval(timer)
  }, [decided, expiresAt])
  const expired = !decided && Number.isFinite(expiresAt) && expiresAt <= now
  const policy = payload.policy as
    | { decision?: string; code?: string; reason?: string }
    | undefined
  const policyAsk = policy?.decision === 'ask'
  const approvalRiskLevel = String(payload.risk_level ?? '')
  const approvalRiskLabel = String(payload.risk_label ?? '')
  const approvalRiskSource = String(payload.risk_source ?? '')
  const approvalRiskGuidance = String(payload.risk_guidance ?? '')
  const riskReview = payload.risk_review as
    | {
        status?: string
        advisory?: boolean
        risk?: string
        risk_raw?: string
        summary?: string
        categories?: string[]
        evidence?: string[]
        recommendation?: string
        confidence?: string
        history_count?: number
        model?: string
        latency_ms?: number
        error?: string
      }
    | undefined
  const riskMeta: Record<string, { label: string; color: string }> = {
    none: { label: '无风险', color: 'green' },
    low: { label: '低风险', color: 'lime' },
    medium: { label: '中风险', color: 'orange' },
    high: { label: '高风险', color: 'red' },
    critical: { label: '非常危险', color: 'magenta' },
    unknown: { label: '未知', color: 'default' },
  }
  const risk = riskMeta[riskReview?.risk ?? 'unknown'] ?? riskMeta.unknown
  const approvalRisk =
    riskMeta[approvalRiskLevel] ??
    (payload.dangerous ? riskMeta.critical : riskMeta.medium)
  const riskSourceLabel: Record<string, string> = {
    policy: '策略判定',
    'policy+ai': '策略 + AI',
  }
  const recommendationLabel: Record<string, string> = {
    allow: '可放行',
    ask: '建议审批',
    deny: '建议拒绝',
  }
  return (
    <div className={`approval-card ${payload.dangerous ? 'approval-card-danger' : ''}`}>
      <div className="event-title">
        <Tag color={payload.dangerous ? 'red' : policyAsk ? 'geekblue' : 'warning'}>
          {payload.dangerous
            ? '灾难性命令二次确认'
            : policyAsk
              ? '命令策略审批'
              : '需要审批'}
        </Tag>
        {String(payload.summary ?? '')}
      </div>
      {approvalRiskLevel ? (
        <div className="approval-risk-head">
          <Tag color={approvalRisk.color}>
            综合风险：{approvalRiskLabel || approvalRisk.label}
          </Tag>
          <small>
            {riskSourceLabel[approvalRiskSource] ?? approvalRiskSource}
            {approvalRiskGuidance ? ` · ${approvalRiskGuidance}` : ''}
          </small>
        </div>
      ) : null}
      {policyAsk && policy?.reason ? (
        <Text type="secondary" style={{ fontSize: 12 }}>
          策略原因：{policy.reason}
        </Text>
      ) : null}
      {riskReview ? (
        <div className={`approval-risk is-${riskReview.risk ?? 'unknown'}`}>
          <div className="approval-risk-head">
            <Tag color={risk.color}>AI 风险：{risk.label}</Tag>
            <small>
              {riskReview.status === 'ok'
                ? `${riskReview.model ?? '审查模型'} · ${riskReview.latency_ms ?? 0} ms${
                    riskReview.history_count
                      ? ` · 参考 ${riskReview.history_count} 条历史`
                      : ''
                  } · 仅供参考`
                : 'AI 风险审查不可用，请人工核对'}
            </small>
          </div>
          {riskReview.summary ? (
            <p className="approval-risk-summary">{riskReview.summary}</p>
          ) : null}
          {riskReview.categories?.length ? (
            <div className="approval-risk-tags">
              {riskReview.categories.map((item) => (
                <Tag key={item} color="volcano">
                  {item}
                </Tag>
              ))}
            </div>
          ) : null}
          {riskReview.evidence?.length ? (
            <ul className="approval-risk-evidence">
              {riskReview.evidence.map((item, index) => (
                <li key={`${item}-${index}`}>
                  <code>{item}</code>
                </li>
              ))}
            </ul>
          ) : null}
          {riskReview.recommendation ? (
            <small className="approval-risk-recommend">
              AI 建议：
              {recommendationLabel[riskReview.recommendation] ??
                riskReview.recommendation}
              （最终以人工审批为准）
            </small>
          ) : null}
          {riskReview.error ? (
            <small className="approval-risk-error">{riskReview.error}</small>
          ) : null}
        </div>
      ) : null}
      {payload.dangerous ? (
        <Text type="danger" style={{ fontSize: 12 }}>
          该命令可能不可逆，请再次核对主机和完整命令。
        </Text>
      ) : null}
      {payload.arguments ? (
        <pre className="code">{JSON.stringify(payload.arguments, null, 2)}</pre>
      ) : null}
      {payload.expires_at ? (
        <Text type={expired ? 'danger' : 'secondary'} style={{ fontSize: 12 }}>
          {expired ? '已于' : '有效至'} {formatTime(String(payload.expires_at))}
          {expired ? ' 过期' : ''}
        </Text>
      ) : null}
      {leaseEligible ? (
        <div className="approval-lease">
          <Text type="secondary" style={{ fontSize: 12 }}>
            可授权同类操作 {leaseMinutes} 分钟：{String(lease?.label ?? '')}
          </Text>
        </div>
      ) : null}
      <div style={{ marginTop: 8 }}>
        {decided ? (
          <Tag color={decided === 'approved' ? 'green' : 'red'}>
            {decided === 'approved' ? '已批准' : '已拒绝'}
          </Tag>
        ) : expired ? (
          <Space size={8} wrap>
            <Tag color="default">已过期</Tag>
            <Text type="secondary" style={{ fontSize: 12 }}>
              审批已过期，任务无法继续，请停止当前任务后重新发起
            </Text>
          </Space>
        ) : (
          <Space size={8} wrap>
            <Button
              size="small"
              type="primary"
              loading={isDeciding}
              disabled={othersDeciding}
              onClick={() => onDecide(approvalId, 'approved', 0)}
            >
              仅本次批准
            </Button>
            {leaseEligible ? (
              <Button
                size="small"
                loading={isDeciding}
                disabled={othersDeciding}
                onClick={() => onDecide(approvalId, 'approved', leaseMinutes)}
              >
                允许 {leaseMinutes} 分钟
              </Button>
            ) : null}
            <Button
              size="small"
              danger
              loading={isDeciding}
              disabled={othersDeciding}
              onClick={() => onDecide(approvalId, 'rejected')}
            >
              拒绝
            </Button>
          </Space>
        )}
      </div>
    </div>
  )
}

export function Timeline({ events, onDecide, deciding }: TimelineProps) {
  if (events.length === 0) {
    return <Text type="secondary">等待事件…</Text>
  }
  const decidedById = new Map<string, string>()
  for (const event of events) {
    if (event.kind === 'approval_decided') {
      decidedById.set(
        String(event.payload.approval_id ?? ''),
        String(event.payload.decision ?? ''),
      )
    }
  }
  const items = events
    .filter((event) => event.kind !== 'context_usage')
    .map((event) => ({
    color: EVENT_COLOR[event.kind] ?? 'gray',
    children:
      event.kind === 'approval_required' ? (
        <ApprovalCard
          event={event}
          decided={decidedById.get(String(event.payload.approval_id ?? ''))}
          deciding={deciding}
          onDecide={onDecide}
        />
      ) : (
        <EventBody event={event} />
      ),
  }))
  return <AntTimeline items={items} className="run-timeline" />
}
