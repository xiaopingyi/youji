import { useEffect, useMemo, useState } from 'react'
import { Button, Checkbox, Modal, Progress, Space, Spin, Tag, Timeline as AntTimeline, Typography, message } from 'antd'
import { RightOutlined } from '@ant-design/icons'

import { api, type RunEventInfo } from '../api'
import { toolDisplayName } from '../extensions/registry'
import { STATUS_TEXT, formatTime } from '../status'

const { Text } = Typography

const EVENT_COLOR: Record<string, string> = {
  status: 'gray',
  tool_call: 'blue',
  tool_progress: 'blue',
  tool_result: 'green',
  answer: 'green',
  error: 'red',
  approval_required: 'orange',
  approval_decided: 'geekblue',
  client_tool_required: 'purple',
  client_tool_result: 'green',
  subagent_dispatched: 'cyan',
  subagent_started: 'cyan',
  subagent_finished: 'cyan',
  context_compacting: 'gold',
  context_compacted: 'gold',
  budget_exceeded: 'red',
  user_injection: 'purple',
  injection_queued: 'purple',
  queue_moved: 'gray',
  task_state_error: 'red',
}

const TIMELINE_PREVIEW = 12

// 状态心跳、最终回答、审批结果在聊天区已有；轨迹只留有证据价值的步骤
const HIDDEN_TRACE_KINDS = new Set([
  'context_usage',
  'status',
  'answer',
  'plan_updated',
  'approval_decided',
  // 思考段在聊天区的执行过程里按段展示，右侧轨迹只留有证据价值的步骤
  'assistant_thinking',
])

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

type DecideOutcome = 'ok' | 'stale' | 'error'
type DecideHandler = (
  approvalId: string,
  decision: 'approved' | 'rejected',
  leaseMinutes?: number,
  rememberRoots?: boolean,
  grantDirectory?: boolean,
  alwaysAllow?: boolean,
  silent?: boolean,
) => Promise<DecideOutcome> | void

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
    case 'tool_progress': {
      const percent = Number(payload.percent ?? 0)
      const phase = String(payload.phase ?? 'uploading')
      const uploaded = Number(payload.uploaded ?? 0)
      const total = Number(payload.total ?? 0)
      const resumed = Number(payload.resumed_from ?? 0)
      const capabilities = payload.capabilities as
        | { random_write?: boolean; append?: boolean; posix_rename?: boolean }
        | undefined
      const label =
        phase === 'done'
          ? '上传完成'
          : phase === 'verifying'
            ? '校验中'
            : resumed > 0
              ? '续传中'
              : '上传中'
      return (
        <div className="event-title">
          <Tag color={phase === 'done' ? 'green' : 'blue'}>{label}</Tag>
          <span>
            {String(payload.host ?? '')}:{String(payload.remote_path ?? '')}
          </span>
          <Progress
            percent={percent}
            size="small"
            status={phase === 'done' ? 'success' : 'active'}
            style={{ marginTop: 6 }}
          />
          <Text type="secondary" style={{ fontSize: 12 }}>
            {formatByteSize(uploaded)} / {formatByteSize(total)}
            {resumed > 0 ? ` · 从 ${formatByteSize(resumed)} 续传` : ''}
          </Text>
          {phase === 'done' && capabilities ? (
            <Space size={4} wrap>
              {capabilities.random_write ? <Tag>随机写</Tag> : null}
              {capabilities.append ? <Tag>追加</Tag> : null}
              {capabilities.posix_rename ? <Tag>原子重命名</Tag> : null}
            </Space>
          ) : null}
        </div>
      )
    }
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
    case 'limit_reached': {
      return (
        <div className="event-title">
          <Tag color="orange">回合上限</Tag>
          已达到模型回合上限，已基于已完成步骤生成总结
        </div>
      )
    }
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
    case 'subagent_dispatched':
      return (
        <div className="event-title">
          <Tag color="cyan">后台子智能体已派发</Tag>
          {String(payload.agent_name || '')}
          {payload.child_run_id ? (
            <div className="event-subtext">
              child_run_id：{String(payload.child_run_id)}
            </div>
          ) : null}
        </div>
      )
    case 'task_state_error':
      return (
        <div className="event-title">
          <Tag color="red">TaskState 异常</Tag>
          {String(payload.stage ?? '')}：{String(payload.error ?? '')}
        </div>
      )
    case 'injection_queued':
      return (
        <div className="event-title">
          <Tag color="purple">插话已排队</Tag>
          将在此次工具执行结束后送达模型
          {payload.preview ? (
            <div className="event-subtext">{String(payload.preview)}</div>
          ) : null}
        </div>
      )
    case 'user_injection':
      return (
        <div className="event-title">
          <Tag color="purple">用户插话</Tag>
          已把等待中的消息注入当前运行
        </div>
      )
    case 'queue_moved':
      return (
        <div className="event-title">
          <Tag>排队调整</Tag>
          已{String(payload.direction) === 'up' ? '上移' : '下移'}这条等待消息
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
    case 'answer_incomplete': {
      const reason = String(payload.reason ?? '')
      if (reason === 'output_truncated') {
        return (
          <div className="event-title">
            <Tag color="orange">回答被截断</Tag>
            已达到模型输出上限，以上结论不完整
          </div>
        )
      }
      if (reason === 'output_filtered') {
        return (
          <div className="event-title">
            <Tag color="orange">输出被拦截</Tag>
            回答未完整生成，请调整问题后重试
          </div>
        )
      }
      return (
        <div className="event-title">
          <Tag color="orange">未生成最终结论</Tag>
          已改为展示本次运行的工具摘要
        </div>
      )
    }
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
    | { eligible?: boolean; minutes?: number; label?: string; kind?: string }
    | undefined
  const leaseEligible = Boolean(lease?.eligible)
  const leaseMinutes = Number(lease?.minutes) || 30
  const leaseExactCommand = lease?.kind === 'exact_command'
  const expiresAt = payload.expires_at
    ? Date.parse(String(payload.expires_at))
    : Number.NaN
  const rawArgs = payload.arguments
  const rawCommand =
    typeof rawArgs === 'string'
      ? rawArgs
      : rawArgs && typeof rawArgs === 'object'
        ? String((rawArgs as Record<string, unknown>).command ?? '')
        : ''
  const toolName = String(payload.tool_name ?? payload.tool ?? '')
  const isFileMutationTool = [
    'remote_file_write',
    'remote_file_patch',
    'local_write',
    'upload_to_server',
  ].includes(toolName)
  const initialPolicy = payload.policy as { outside_paths?: string[] } | undefined
  const defaultOpen = Boolean(
    payload.dangerous ||
      isFileMutationTool ||
      rawCommand.includes('\n') ||
      (Array.isArray(initialPolicy?.outside_paths) && initialPolicy.outside_paths.length > 0),
  )
  const [open, setOpen] = useState(defaultOpen)
  const [stale, setStale] = useState(false)
  const [reopened, setReopened] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!Number.isFinite(expiresAt) || decided) return
    const timer = window.setInterval(() => setNow(Date.now()), 15000)
    return () => window.clearInterval(timer)
  }, [decided, expiresAt])
  const expired = !decided && Number.isFinite(expiresAt) && expiresAt <= now
  const submit = async (
    decision: 'approved' | 'rejected',
    minutes = 0,
    remember = false,
    grantDirectory = false,
    alwaysAllow = false,
  ) => {
    const outcome = await Promise.resolve(
      onDecide(approvalId, decision, minutes, remember, grantDirectory, alwaysAllow),
    )
    if (outcome === 'stale') setStale(true)
  }
  const policy = payload.policy as
    | {
        decision?: string
        code?: string
        reason?: string
        outside_paths?: string[]
        suggested_roots?: string[]
        target_host?: string
      }
    | undefined
  const policyAsk = policy?.decision === 'ask'
  const outsidePaths = Array.isArray(policy?.outside_paths)
    ? policy.outside_paths.map(String)
    : []
  const suggestedRoots = Array.isArray(policy?.suggested_roots)
    ? policy.suggested_roots.map(String)
    : []
  const [rememberRoots, setRememberRoots] = useState(false)
  const localGrantTool = [
    'local_list',
    'local_read',
    'local_write',
    'upload_to_server',
  ].includes(String(payload.tool_name ?? payload.tool ?? ''))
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
        intent?: string
        why_approval?: string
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
  const argsValue = payload.arguments
  const commandText =
    typeof argsValue === 'string'
      ? argsValue
      : argsValue && typeof argsValue === 'object'
        ? String((argsValue as Record<string, unknown>).command ?? '')
        : ''
  const targetHost =
    policy?.target_host ||
    (argsValue && typeof argsValue === 'object'
      ? String(
          (argsValue as Record<string, unknown>).host ??
            (argsValue as Record<string, unknown>).target ??
            '',
        )
      : '')
  const commandLineCount = commandText
    ? commandText.split('\n').filter((line) => line.trim()).length
    : 0
  const eventTool = String(payload.tool_name ?? payload.tool ?? payload.name ?? '')
  const planCommands =
    eventTool === 'propose_command_plan' &&
    argsValue &&
    typeof argsValue === 'object' &&
    Array.isArray((argsValue as Record<string, unknown>).commands)
      ? ((argsValue as Record<string, unknown>).commands as unknown[])
          .filter(
            (item): item is Record<string, unknown> =>
              Boolean(item) && typeof item === 'object',
          )
          .slice(0, 30)
          .map((item) => ({
            tool: String(item.tool ?? ''),
            host: String(item.host ?? ''),
            command: String(item.command ?? ''),
            path: String(item.path ?? ''),
            purpose: String(item.purpose ?? ''),
          }))
      : []
  return (
    <div className={`approval-card ${payload.dangerous ? 'approval-card-danger' : ''}`}>
      <div className="approval-head">
        <Tag
          color={
            payload.dangerous
              ? 'red'
              : payload.diagnostic_scope_extension
                ? 'geekblue'
                : payload.diagnostic_scope
                  ? 'cyan'
                  : policyAsk
                    ? 'geekblue'
                    : 'warning'
          }
        >
          {payload.dangerous
            ? '灾难性命令二次确认'
            : payload.diagnostic_scope_extension
              ? '只读范围扩展'
              : payload.diagnostic_scope
                ? '只读范围授权'
                : planCommands.length
                  ? '执行计划审批'
                  : policyAsk
                    ? '命令策略审批'
                    : '需要审批'}
        </Tag>
        {approvalRiskLevel ? (
          <Tag color={approvalRisk.color}>
            {approvalRiskLabel || approvalRisk.label}
          </Tag>
        ) : null}
        {targetHost ? <Tag color="blue">@{targetHost}</Tag> : null}
        {decided ? (
          <Tag color={decided === 'approved' ? 'green' : 'red'}>
            {decided === 'approved' ? '已批准' : '已拒绝'}
          </Tag>
        ) : expired ? (
          <Tag color="default">已过期</Tag>
        ) : stale ? (
          <Tag color="default">审批已失效</Tag>
        ) : null}
        <Button
          type="link"
          size="small"
          className="approval-toggle"
          onClick={() => setOpen((value) => !value)}
        >
          {open
            ? '收起'
            : isFileMutationTool
              ? '查看变更'
              : commandText
                ? '查看命令'
                : '查看参数'}
        </Button>
      </div>
      {payload.dangerous ? (
        <Text type="danger" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
          该命令可能不可逆，请核对目标主机和完整命令后再决定。
        </Text>
      ) : null}
      {riskReview && riskReview.status !== 'unavailable' && (riskReview.intent || riskReview.summary) ? (
        <div className="approval-intent">
          <div className="approval-intent-text">
            {riskReview.intent || riskReview.summary}
          </div>
          {riskReview.why_approval ? (
            <div className="approval-intent-why">
              为什么要确认：{riskReview.why_approval}
            </div>
          ) : null}
        </div>
      ) : null}
      {commandText || (payload.summary && (!riskReview?.intent || riskReview.status === 'unavailable')) ? (
        <div
          className="approval-command"
          title={commandText || String(payload.summary ?? '')}
        >
          {commandLineCount > 1
            ? `${oneLine(commandText, 110)}（共 ${commandLineCount} 行，见下方完整命令）`
            : oneLine(commandText || payload.summary, 110)}
        </div>
      ) : null}
      {planCommands.length ? (
        <div className="approval-plan">
          <Text type="secondary" style={{ fontSize: 12 }}>
            批准后本运行内清单命令自动放行；清单外或命令不一致时仍需单独审批。
          </Text>
          <div className="approval-plan-list">
            {planCommands.map((item, index) => (
              <div className="approval-plan-item" key={`${item.tool}-${index}`}>
                <span className="approval-plan-index">{index + 1}</span>
                <div className="approval-plan-body">
                  <div className="approval-plan-purpose">
                    {item.purpose || item.command || item.path}
                  </div>
                  <code className="approval-plan-cmd">
                    {item.tool}
                    {item.host ? ` @${item.host}` : ''} · {item.command || item.path}
                  </code>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {open ? (
        <>
          {policyAsk && policy?.reason ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              策略原因：{policy.reason}
            </Text>
          ) : null}
          {outsidePaths.length ? (
            <div className="approval-outside">
              <Text type="warning" style={{ fontSize: 12 }}>
                超出{policy?.target_host ? ` ${policy.target_host} ` : '该服务器'}
                已配置的可读目录：{outsidePaths.join('、')}
              </Text>
              {suggestedRoots.length ? (
                <Checkbox
                  checked={rememberRoots}
                  onChange={(event) => setRememberRoots(event.target.checked)}
                >
                  <Text style={{ fontSize: 12 }}>
                    记住这些目录（{suggestedRoots.join('、')}）
                  </Text>
                </Checkbox>
              ) : (
                <Text type="secondary" style={{ fontSize: 12 }}>
                  批准后仅本次运行放行。
                </Text>
              )}
            </div>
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
              {riskReview.summary && !riskReview.intent ? (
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
          {payload.arguments ? (
            <ApprovalArgumentsPreview
              toolName={toolName}
              targetHost={targetHost}
              argumentsValue={payload.arguments}
            />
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
                可授权 {leaseMinutes} 分钟：{String(lease?.label ?? '')}
              </Text>
            </div>
          ) : null}
        </>
      ) : null}
      {decided ? null : stale ? (
        <div className="approval-actions">
          <Text type="secondary" style={{ fontSize: 12 }}>
            审批已失效（已处理、已过期或任务已停止）。继续任务后会基于已有结果重新发起审批
          </Text>
        </div>
      ) : expired ? (
        <div className="approval-actions">
          <Text type="secondary" style={{ fontSize: 12 }}>
            {reopened
              ? '已重新发起审批，请在新的审批卡中处理'
              : '审批已过期，可重新发起，不需要停止任务'}
          </Text>
          {!reopened ? (
            <Button
              size="small"
              onClick={() => {
                void api
                  .reopenApproval(approvalId)
                  .then(() => {
                    setReopened(true)
                    message.success('已重新发起审批')
                  })
                  .catch((error: unknown) => {
                    message.error(
                      `重新发起失败：${
                        error instanceof Error ? error.message : String(error)
                      }`,
                    )
                  })
              }}
            >
              重新发起审批
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="approval-actions">
          <Space size={8} wrap>
            <Button
              size="small"
              type="primary"
              className="approval-approve"
              loading={isDeciding}
              disabled={othersDeciding}
              onClick={() => void submit('approved', 0, rememberRoots)}
            >
              {payload.diagnostic_scope_extension === true
                ? '批准并扩展只读范围'
                : payload.diagnostic_scope === true
                  ? '批准本任务只读范围'
                  : planCommands.length
                ? '批准并按计划执行'
                : localGrantTool
                  ? '允许并授权本任务目录'
                  : '仅本次批准'}
            </Button>
            {localGrantTool ? (
              <Button
                size="small"
                loading={isDeciding}
                disabled={othersDeciding}
                onClick={() => void submit('approved', 0, rememberRoots, false, true)}
              >
                始终允许此目录
              </Button>
            ) : null}
            {leaseEligible ? (
              <Button
                size="small"
                loading={isDeciding}
                disabled={othersDeciding}
                onClick={() => void submit('approved', leaseMinutes)}
              >
                {leaseExactCommand
                  ? `重复此命令 ${leaseMinutes} 分钟`
                  : `允许 ${leaseMinutes} 分钟`}
              </Button>
            ) : null}
            <Button
              size="small"
              danger
              loading={isDeciding}
              disabled={othersDeciding}
              onClick={() => void submit('rejected')}
            >
              拒绝
            </Button>
          </Space>
        </div>
      )}
    </div>
  )
}

function ApprovalArgumentsPreview({
  toolName,
  targetHost,
  argumentsValue,
}: {
  toolName: string
  targetHost?: string
  argumentsValue: unknown
}) {
  if (!argumentsValue || typeof argumentsValue !== 'object') {
    return (
      <pre className="code approval-code">
        {typeof argumentsValue === 'string'
          ? argumentsValue
          : JSON.stringify(argumentsValue, null, 2)}
      </pre>
    )
  }

  const args = argumentsValue as Record<string, unknown>
  const filePath = String(args.path ?? args.remote_path ?? args.file_path ?? '').trim()
  const host = String(args.host ?? targetHost ?? '').trim()
  const oldText =
    typeof args.old_text === 'string'
      ? args.old_text
      : typeof args.old_string === 'string'
        ? args.old_string
        : typeof args.search === 'string'
          ? args.search
          : null
  const newText =
    typeof args.new_text === 'string'
      ? args.new_text
      : typeof args.new_string === 'string'
        ? args.new_string
        : typeof args.replace === 'string'
          ? args.replace
          : null

  // 1. 文件补丁 Diff 视图：清晰区分删除行与新增行，不再把换行转义成 \n
  if (oldText !== null && newText !== null) {
    const oldLines = oldText.split('\n')
    const newLines = newText.split('\n')
    return (
      <div className="approval-preview">
        {(host || filePath) && (
          <div className="approval-preview-head">
            <span>{host ? `@${host}` : '文件补丁'}</span>
            {filePath ? <code>{filePath}</code> : null}
            <small>
              -{oldLines.length} / +{newLines.length} 行
            </small>
          </div>
        )}
        <div className="approval-diff">
          {oldLines.map((line, index) => (
            <div className="approval-diff-line is-del" key={`del-${index}`}>
              <span className="approval-diff-sign">-</span>
              <span>{line || ' '}</span>
            </div>
          ))}
          {newLines.map((line, index) => (
            <div className="approval-diff-line is-add" key={`add-${index}`}>
              <span className="approval-diff-sign">+</span>
              <span>{line || ' '}</span>
            </div>
          ))}
        </div>
      </div>
    )
  }

  // 2. 整文件写入视图：原样多行代码预览（带路径与行数），方便人工核对配置
  if (typeof args.content === 'string' && (filePath || toolName.includes('write'))) {
    const lines = args.content.split('\n')
    const maxPreviewLines = 160
    const truncated = lines.length > maxPreviewLines
    const previewBody = truncated
      ? `${lines.slice(0, maxPreviewLines).join('\n')}\n…（共 ${lines.length} 行，已截断其余 ${lines.length - maxPreviewLines} 行）`
      : args.content
    return (
      <div className="approval-preview">
        <div className="approval-preview-head">
          <span>{host ? `@${host}` : '写入文件'}</span>
          {filePath ? <code>{filePath}</code> : null}
          <small>{lines.length} 行</small>
        </div>
        <pre className="code approval-code">{previewBody}</pre>
      </div>
    )
  }

  // 3. Shell 命令视图：直接展示完整未转义命令文本
  if (typeof args.command === 'string' && args.command.trim()) {
    return (
      <div className="approval-preview">
        {host ? (
          <div className="approval-preview-head">
            <span>@{host}</span>
            <small>{toolName || '命令'}</small>
          </div>
        ) : null}
        <pre className="code approval-code">{args.command}</pre>
      </div>
    )
  }

  return (
    <pre className="code approval-code">
      {JSON.stringify(redactSensitiveArgs(argumentsValue), null, 2)}
    </pre>
  )
}

const TIMELINE_SENSITIVE_KEY_RE =
  /(?:api[_-]?key|password|passwd|pwd|secret|token|private[_-]?key|otp[_-]?secret)/i

function redactSensitiveArgs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitiveArgs)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (TIMELINE_SENSITIVE_KEY_RE.test(key) && typeof item === 'string' && item.trim()) {
      const trimmed = item.trim()
      out[key] = trimmed.length <= 4 ? '****' : `****${trimmed.slice(-4)}`
    } else {
      out[key] = redactSensitiveArgs(item)
    }
  }
  return out
}

function formatByteSize(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${Math.round(value)} B`
}

function oneLine(value: unknown, limit = 90) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  const line =
    (text || '')
      .split('\n')
      .map((item) => item.trim())
      .find(Boolean) ?? ''
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

interface TraceSummary {
  title: string
  meta: string
  expandable: boolean
  defaultOpen: boolean
}

function traceSummary(event: RunEventInfo): TraceSummary {
  const payload = event.payload
  switch (event.kind) {
    case 'approval_required':
      return {
        title: '需审批',
        meta: oneLine(payload.summary ?? '', 70) || '已记录审批请求',
        expandable: false,
        defaultOpen: false,
      }
    case 'tool_call':
      return {
        title: `调用 ${toolDisplayName(String(payload.name ?? ''))}`,
        meta: oneLine(redactSensitiveArgs(payload.arguments)),
        expandable: true,
        defaultOpen: false,
      }
    case 'tool_progress':
      return {
        title: '上传进度',
        meta: `${String(payload.remote_path ?? '')} ${String(payload.percent ?? 0)}%`,
        expandable: false,
        defaultOpen: false,
      }
    case 'tool_result':
      return {
        title: `工具结果 · ${payload.ok ? '成功' : '失败'}`,
        meta: oneLine(payload.content),
        expandable: true,
        defaultOpen: false,
      }
    case 'agent_step':
      return {
        title: `步骤 ${String(payload.step ?? '')}`,
        meta: oneLine(payload.narration) || '调用下一批工具',
        expandable: true,
        defaultOpen: false,
      }
    case 'error':
      return {
        title: '错误',
        meta: oneLine(payload.message),
        expandable: true,
        defaultOpen: true,
      }
    case 'limit_reached':
      return {
        title: '回合上限，已总结',
        meta: `已完成 ${String(payload.steps ?? '')} 步`,
        expandable: false,
        defaultOpen: false,
      }
    case 'budget_exceeded':
      return {
        title: '运行预算用尽',
        meta: Array.isArray(payload.reasons) ? payload.reasons.join('；') : '',
        expandable: false,
        defaultOpen: false,
      }
    case 'context_compacting':
    case 'context_compacted':
      return {
        title: '上下文压缩',
        meta: `涉及 ${String(payload.event_count ?? 0)} 条较早事件`,
        expandable: false,
        defaultOpen: false,
      }
    case 'subagent_started':
    case 'subagent_finished':
      return {
        title: event.kind === 'subagent_started' ? '子智能体开始' : '子智能体结束',
        meta: oneLine(
          (payload.subagent as { name?: string } | undefined)?.name ?? '',
        ),
        expandable: true,
        defaultOpen: false,
      }
    default:
      return {
        title: event.kind,
        meta: oneLine(payload.message ?? payload.narration ?? ''),
        expandable: true,
        defaultOpen: false,
      }
  }
}

function TraceEvent({ event }: { event: RunEventInfo }) {
  const summary = traceSummary(event)
  const [open, setOpen] = useState(summary.defaultOpen)
  return (
    <div className={`trace-event${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="trace-row"
        disabled={!summary.expandable}
        onClick={() => summary.expandable && setOpen((value) => !value)}
      >
        <span className="trace-title">{summary.title}</span>
        {summary.meta ? <span className="trace-meta">{summary.meta}</span> : null}
        {summary.expandable ? <RightOutlined className="trace-chevron" /> : null}
      </button>
      {open && summary.expandable ? (
        <div className="trace-detail">
          <EventBody event={event} />
        </div>
      ) : null}
    </div>
  )
}

export function Timeline({ events }: { events: RunEventInfo[] }) {
  const [showAll, setShowAll] = useState(false)
  const visible = useMemo(() => {
    const filtered = events.filter((event) => !HIDDEN_TRACE_KINDS.has(event.kind))
    if (showAll || filtered.length <= TIMELINE_PREVIEW) return filtered
    // 默认只看最近若干条，但审批记录不能因为折叠而消失
    const approvals = filtered.filter((event) => event.kind === 'approval_required')
    const tail = filtered.slice(-TIMELINE_PREVIEW)
    const seen = new Set<number>()
    return [...approvals, ...tail]
      .filter((event) => {
        if (seen.has(event.seq)) return false
        seen.add(event.seq)
        return true
      })
      .sort((left, right) => left.seq - right.seq)
  }, [events, showAll])
  const total = useMemo(
    () => events.filter((event) => !HIDDEN_TRACE_KINDS.has(event.kind)).length,
    [events],
  )
  if (events.length === 0) {
    return <Text type="secondary">等待事件…</Text>
  }
  const items = visible.map((event) => ({
    color: EVENT_COLOR[event.kind] ?? 'gray',
    children: <TraceEvent event={event} />,
  }))
  return (
    <>
      <AntTimeline items={items} className="run-timeline" />
      {total > TIMELINE_PREVIEW ? (
        <div className="run-timeline-more">
          {showAll ? (
            <Button type="link" size="small" onClick={() => setShowAll(false)}>
              收起，只看最近 {TIMELINE_PREVIEW} 条
            </Button>
          ) : (
            <Button type="link" size="small" onClick={() => setShowAll(true)}>
              展开全部 {total} 条
            </Button>
          )}
        </div>
      ) : null}
    </>
  )
}
