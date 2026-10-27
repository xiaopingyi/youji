import { useEffect, useMemo, useState } from 'react'
import { Button, Tag } from 'antd'
import { CheckOutlined, CloseOutlined, DownOutlined, LoadingOutlined, RightOutlined, ThunderboltFilled, WarningOutlined } from '@ant-design/icons'

import type { RunEventInfo, RunInfo } from '../api'
import { UPDATE_PLAN_TOOL } from '../runPlan'
import { ACTIVE_STATUSES, STATUS_COLOR, STATUS_TEXT } from '../status'
import { ApprovalCard, ContextRefButton } from './Timeline'

/** 秒 → 44s / 12m / 1h12m，避免出现 4361s 这种读不出来的数字 */
function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`
  const totalMinutes = Math.floor(seconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0 ? `${hours}h` : `${hours}h${String(minutes).padStart(2, '0')}m`
}

interface InlineRunProcessProps {  run: RunInfo
  events: RunEventInfo[]
  deciding: string | null
  continuing: boolean
  canContinue: boolean
  onDecide: (
    approvalId: string,
    decision: 'approved' | 'rejected',
    leaseMinutes?: number,
  ) => void
  onOpenDetails: () => void
  onContinue: (compact: boolean) => void
  onOpenBudgetSettings: () => void
}

interface InlineStepGroup {
  key: string
  narration: string
  reasoningChars: number
  elapsedMs: number
  plannedTools: string[]
  calls: RunEventInfo[]
  results: Map<string, RunEventInfo>
}

function argumentsText(value: unknown): string {
  if (typeof value !== 'string') return JSON.stringify(value ?? {})
  try {
    const args = JSON.parse(value) as Record<string, unknown>
    return String(args.command ?? args.path ?? JSON.stringify(args))
  } catch {
    return value
  }
}

function eventCallKey(event: RunEventInfo): string {
  return String(event.payload.id ?? event.payload.call_id ?? event.seq)
}

function groupEvents(events: RunEventInfo[]): InlineStepGroup[] {
  const groups: InlineStepGroup[] = []
  let current: InlineStepGroup | null = null
  for (const event of events) {
    if (event.kind === 'agent_step') {
      current = {
        key: `step-${event.seq}`,
        narration: String(event.payload.narration ?? '').trim(),
        reasoningChars: Number(event.payload.reasoning_chars) || 0,
        elapsedMs: Number(event.payload.elapsed_ms) || 0,
        plannedTools: Array.isArray(event.payload.tools)
          ? event.payload.tools
              .map((item) => String(item))
              .filter((name) => name !== UPDATE_PLAN_TOOL)
          : [],
        calls: [],
        results: new Map(),
      }
      groups.push(current)
      continue
    }
    if (event.kind !== 'tool_call' && event.kind !== 'tool_result') continue
    if (String(event.payload.name || '') === UPDATE_PLAN_TOOL) continue
    if (!current) {
      current = {
        key: `legacy-${event.seq}`,
        narration: '',
        reasoningChars: 0,
        elapsedMs: 0,
        plannedTools: [],
        calls: [],
        results: new Map(),
      }
      groups.push(current)
    }
    if (event.kind === 'tool_call') current.calls.push(event)
    else current.results.set(eventCallKey(event), event)
  }
  return groups.filter((group) => group.calls.length > 0 || group.narration)
}

export function InlineRunProcess({ run, events, deciding, continuing, canContinue, onDecide, onOpenDetails, onContinue, onOpenBudgetSettings }: InlineRunProcessProps) {
  const running = ACTIVE_STATUSES.has(run.status)
  const hasSteps = useMemo(
    () => events.some((event) => event.kind === 'agent_step'),
    [events],
  )
  const [open, setOpen] = useState(running || hasSteps)
  const [expandedSteps, setExpandedSteps] = useState<Set<number>>(new Set())
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set())

  useEffect(() => {
    setOpen(running || hasSteps)
    setOpenGroups(new Set())
  }, [run.id])
  useEffect(() => { setExpandedSteps(new Set()) }, [run.id])
  useEffect(() => { if (running || hasSteps) setOpen(true) }, [running, hasSteps])

  const toggleStep = (seq: number) => {
    setExpandedSteps((prev) => {
      const next = new Set(prev)
      if (next.has(seq)) next.delete(seq)
      else next.add(seq)
      return next
    })
  }
  const toggleGroup = (key: string) => {
    setOpenGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const summary = useMemo(() => {
    const results = new Map(events.filter((event) => event.kind === 'tool_result' && String(event.payload.name || '') !== UPDATE_PLAN_TOOL).map((event) => [String(event.payload.id ?? event.payload.call_id), event]))
    const calls = events.filter((event) => event.kind === 'tool_call' && String(event.payload.name || '') !== UPDATE_PLAN_TOOL)
    const failures = [...results.values()].filter((event) => event.payload.ok === false).length
    const usage = [...events].reverse().find((event) => event.kind === 'context_usage')?.payload
    const budget = [...events].reverse().find((event) => event.kind === 'budget_exceeded')
    const startedAt = run.started_at ? Date.parse(run.started_at) : Number.NaN
    const finishedAt = run.finished_at ? Date.parse(run.finished_at) : Date.now()
    const elapsed = Number.isFinite(startedAt) ? Math.max(0, Math.round((finishedAt - startedAt) / 1000)) : 0
    const decided = new Map(events.filter((event) => event.kind === 'approval_decided').map((event) => [String(event.payload.approval_id), String(event.payload.decision)]))
    const pending = events.filter((event) => event.kind === 'approval_required' && !decided.has(String(event.payload.approval_id)))
    const incomplete = events.some((event) => event.kind === 'answer_incomplete')
    return { calls, results, failures, usage, budget, elapsed, pending, incomplete }
  }, [events, run.finished_at, run.started_at])

  const groups = useMemo(() => groupEvents(events), [events])
  const budgetReasons = Array.isArray(summary.budget?.payload.reasons)
    ? summary.budget.payload.reasons.map((item) => String(item))
    : []
  const contextPercent = Number(summary.usage?.percent ?? 0)
  const needsCompaction =
    budgetReasons.some((reason) =>
      /token|上下文|context/i.test(reason),
    ) || contextPercent >= 85
  const compacting = useMemo(() => {
    const latest = [...events]
      .reverse()
      .find(
        (event) =>
          event.kind === 'context_compacting' ||
          event.kind === 'context_compacted',
      )
    return running && latest?.kind === 'context_compacting'
  }, [events, running])
  const pendingCall = useMemo(() => {
    for (const group of groups) {
      for (const call of group.calls) {
        if (!group.results.has(eventCallKey(call))) return { group, call }
      }
    }
    return null
  }, [groups])
  const activeGroupKey = pendingCall?.group.key ?? (running ? groups[groups.length - 1]?.key : undefined)
  useEffect(() => {
    if (!activeGroupKey) return
    setOpenGroups((prev) => {
      if (prev.has(activeGroupKey)) return prev
      const next = new Set(prev)
      next.add(activeGroupKey)
      return next
    })
  }, [activeGroupKey])

  if (
    !running &&
    summary.calls.length === 0 &&
    groups.length === 0 &&
    summary.pending.length === 0 &&
    !summary.budget
  ) {
    return null
  }

  const activityLabel =
    run.status === 'waiting_approval'
      ? '等待审批'
      : run.status === 'waiting_client_tool'
        ? '等待客户端工具'
        : compacting
          ? '正在压缩上下文…'
          : pendingCall
            ? `执行 ${String(pendingCall.call.payload.name || '工具')}…`
            : '推理中…'

  return (
    <div className={`inline-run ${open ? 'is-open' : ''}`}>
      <button type="button" className="inline-run-summary" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {open ? <DownOutlined /> : <RightOutlined />}
        <span className="inline-run-icon">{running ? <LoadingOutlined spin /> : <ThunderboltFilled />}</span>
        <span className="inline-run-title">
          执行过程
          <small>
            {compacting
              ? '压缩上下文中'
              : events.length > 0
                ? `${summary.calls.length} 次工具调用`
                : running
                  ? '等待执行'
                  : '读取记录中'}
            {summary.elapsed > 0 ? ` · ${formatElapsed(summary.elapsed)}` : ''}
            {summary.usage && Number(summary.usage.run_tokens) > 0 ? ` · ${(Number(summary.usage.run_tokens) / 1000).toFixed(1)}k` : ''}
          </small>
        </span>
        {summary.failures > 0 && <Tag color="red">{summary.failures} 次失败</Tag>}
        {summary.incomplete && <Tag color="orange">未生成结论</Tag>}
        <Tag color={STATUS_COLOR[run.status]}>{STATUS_TEXT[run.status] || run.status}</Tag>
      </button>
      {open && (
        <div className="inline-run-body">
          <div className="inline-step-list">
            {groups.map((group) => {
              const groupResults = group.results
              const failures = group.calls.filter((call) => groupResults.get(eventCallKey(call))?.payload.ok === false).length
              const pending = group.calls.filter((call) => !groupResults.has(eventCallKey(call))).length
              const groupOpen = openGroups.has(group.key)
              return (
                <div className="inline-step-block" key={group.key}>
                  {group.narration && <div className="inline-step-note">{group.narration}</div>}
                  {group.calls.length > 0 ? (
                    <div className="inline-step-group">
                      <button
                        type="button"
                        className="inline-step-head"
                        aria-expanded={groupOpen}
                        onClick={() => toggleGroup(group.key)}
                      >
                        <span className={`inline-tool-status ${failures > 0 ? 'is-failed' : pending > 0 && running ? 'is-running' : 'is-success'}`}>
                          {failures > 0 ? <CloseOutlined /> : pending > 0 && running ? <LoadingOutlined spin /> : <CheckOutlined />}
                        </span>
                        <span className="inline-step-title">执行工具 {group.calls.length} 次</span>
                        {failures > 0 && <span className="inline-tool-badge is-failed">{failures} 次失败</span>}
                        {pending > 0 && running && <span className="inline-tool-badge is-running">执行中</span>}
                        <span className="inline-step-tail">
                          {group.reasoningChars > 0 && (
                            <span className="inline-step-thinking">
                              已思考 {(group.elapsedMs / 1000).toFixed(1)}s
                            </span>
                          )}
                          <span className="inline-tool-chevron">
                            {groupOpen ? <DownOutlined /> : <RightOutlined />}
                          </span>
                        </span>
                      </button>
                      {groupOpen && (
                        <div className="inline-step-tools">
                          <div className="inline-tool-list">
                            {group.calls.map((call) => {
                              const result = groupResults.get(eventCallKey(call))
                              const failed = result?.payload.ok === false
                              const command = argumentsText(call.payload.arguments)
                              const expanded = expandedSteps.has(call.seq)
                              return (
                                <div
                                  className={`inline-tool-step${failed ? ' is-failed' : ''}${expanded ? ' is-open' : ''}`}
                                  key={call.seq}
                                >
                                  <button
                                    type="button"
                                    className="inline-tool-row"
                                    aria-expanded={expanded}
                                    onClick={() => toggleStep(call.seq)}
                                  >
                                    <span className={`inline-tool-status ${failed ? 'is-failed' : result ? 'is-success' : running ? 'is-running' : ''}`}>
                                      {failed ? <CloseOutlined /> : result ? <CheckOutlined /> : running ? <LoadingOutlined spin /> : null}
                                    </span>
                                    <span className="inline-tool-name">{String(call.payload.name || '工具')}</span>
                                    <span className="inline-tool-command" title={command}>{command}</span>
                                    {failed && <span className="inline-tool-badge is-failed">失败</span>}
                                    {!result && running && <span className="inline-tool-badge is-running">执行中</span>}
                                    {!result && !running && <span className="inline-tool-badge">未完成</span>}
                                    <span className="inline-tool-chevron">
                                      {expanded ? <DownOutlined /> : <RightOutlined />}
                                    </span>
                                  </button>
                                  {expanded && (
                                    <div className={`inline-tool-output${failed ? ' is-failed' : ''}`}>
                                      <pre className="code">{result ? String(result.payload.content || '（无输出）') : '尚无结果'}</pre>
                                      {typeof result?.payload.ref === 'string' && result.payload.ref && (
                                        <ContextRefButton refId={result.payload.ref} sizeBytes={Number(result.payload.size_bytes) || undefined} />
                                      )}
                                    </div>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : group.plannedTools.length > 0 ? (
                    <div className="inline-step-empty">
                      准备执行：{group.plannedTools.join('、')}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
          {running && (
            <div className="inline-run-activity">
              <LoadingOutlined spin />
              <span>{activityLabel}</span>
              {summary.elapsed > 0 && <small>{summary.elapsed}s</small>}
            </div>
          )}
          <div className="inline-run-footer">
            <Button type="link" size="small" onClick={onOpenDetails}>
              在右侧查看完整运行 <RightOutlined />
            </Button>
          </div>
        </div>
      )}
      {running && summary.pending.map((event) => (
        <div className="inline-approval" key={event.seq}>
          <ApprovalCard event={event} decided={undefined} deciding={deciding} onDecide={onDecide} />
        </div>
      ))}
      {summary.budget && !running && (
        <div className="budget-stop-card">
          <WarningOutlined />
          <div>
            <strong>本次运行达到预算上限</strong>
            <span title={Array.isArray(summary.budget.payload.reasons) ? summary.budget.payload.reasons.join('；') : undefined}>
              {Array.isArray(summary.budget.payload.reasons) ? summary.budget.payload.reasons.join('；') : '已基于现有证据停止并总结'}
            </span>
          </div>
          {canContinue && (
            <Button
              type="primary"
              size="small"
              loading={continuing}
              onClick={() => onContinue(needsCompaction)}
            >
              {continuing
                ? needsCompaction
                  ? '正在压缩上下文…'
                  : '正在继续…'
                : needsCompaction
                  ? '压缩后继续'
                  : '继续'}
            </Button>
          )}
          <Button size="small" onClick={onOpenBudgetSettings}>调整预算</Button>
        </div>
      )}
    </div>
  )
}
