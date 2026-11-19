import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Tag, Progress } from 'antd'
import { CheckOutlined, CloseOutlined, DownOutlined, LoadingOutlined, RightOutlined, StopOutlined, WarningOutlined } from '@ant-design/icons'

import type { RunEventInfo, RunInfo } from '../api'
import {
  ASK_USER_QUESTION_TOOL,
  parseAskQuestionPayload,
  type PendingAskQuestion,
} from '../askQuestion'
import { UPDATE_PLAN_TOOL } from '../runPlan'
import { ACTIVE_STATUSES } from '../status'
import { ApprovalCard, ContextRefButton } from './Timeline'
import { AskUserQuestionCard } from './AskUserQuestionCard'
import { ConfigPlanCard } from './ConfigPlanCard'
import { LazyMarkdown } from './LazyMarkdown'
import { getRunOpen, rememberRunOpen } from '../app/runViewStore'

/** 秒 → 44s / 12m / 1h12m，避免出现 4361s 这种读不出来的数字 */
function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  if (value >= 1024 * 1024 * 1024) {
    return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`
  }
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${Math.round(value)} B`
}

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
    rememberRoots?: boolean,
    grantDirectory?: boolean,
    alwaysAllow?: boolean,
    silent?: boolean,
  ) => Promise<'ok' | 'stale' | 'error'> | void
  onContinue: (compact: boolean) => void
  onOpenBudgetSettings: () => void
  onSendMessage?: (text: string) => void
  renderInterjection?: (sourceRunIds: string[]) => ReactNode
}

interface InlineStepGroup {
  key: string
  narration: string
  /** 这一段之前累计的思考全文 */
  thinking: string
  /** 思考段的起始序号，用作折叠状态 key */
  thinkingSeq: number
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

/** 一行预览：优先第一段非空文本，去掉多行 */
function oneLinePreview(text: string): string {
  const line = text
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.length > 0)
  return line ? line.replace(/\s+/g, ' ') : ''
}

interface InlineInjectionMarker {
  key: string
  afterGroup: number
  sourceRunIds: string[]
}

const BATCH_APPROVAL_MAX = 5
const BATCH_BLOCKED_TOOLS = new Set(['workspace_shell', 'run_shell', 'run_command'])
const RISK_RANK: Record<string, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
}

function batchApprovalEligibility(pending: RunEventInfo[]): {
  eligible: boolean
  reason: string
} {
  if (pending.length < 2) return { eligible: false, reason: '当前只有一项待审批' }
  if (pending.length > BATCH_APPROVAL_MAX) {
    return {
      eligible: false,
      reason: `待审批 ${pending.length} 项，超过批量上限 ${BATCH_APPROVAL_MAX} 项`,
    }
  }
  const hosts = new Set<string>()
  for (const event of pending) {
    const payload = event.payload
    const tool = String(payload.tool ?? payload.name ?? '')
    if (BATCH_BLOCKED_TOOLS.has(tool)) {
      return { eligible: false, reason: '包含 Shell 命令，需要逐条确认' }
    }
    if (payload.dangerous === true) {
      return { eligible: false, reason: '包含危险操作，需要逐条确认' }
    }
    const level = String(payload.risk_level ?? '').toLowerCase()
    if (!(level in RISK_RANK) || RISK_RANK[level] > RISK_RANK.medium) {
      return { eligible: false, reason: '包含高风险或未知风险操作，需要逐条确认' }
    }
    const args =
      payload.arguments && typeof payload.arguments === 'object'
        ? (payload.arguments as Record<string, unknown>)
        : {}
    hosts.add(String(args.host ?? '').trim() || 'local')
  }
  if (hosts.size > 1) {
    return { eligible: false, reason: '涉及多台主机，需要逐条确认' }
  }
  return { eligible: true, reason: '' }
}

function groupEvents(events: RunEventInfo[]): {
  groups: InlineStepGroup[]
  injections: InlineInjectionMarker[]
} {
  const groups: InlineStepGroup[] = []
  const injections: InlineInjectionMarker[] = []
  let current: InlineStepGroup | null = null
  let pending: { seq: number; content: string } | null = null
  const createGroup = (key: string, thinkingSeq: number): InlineStepGroup => ({
    key,
    narration: '',
    thinking: '',
    thinkingSeq,
    reasoningChars: 0,
    elapsedMs: 0,
    plannedTools: [],
    calls: [],
    results: new Map(),
  })

  for (const event of events) {
    if (event.kind === 'user_injection') {
      injections.push({
        key: `inject-${event.seq}`,
        afterGroup: groups.length - 1,
        sourceRunIds: Array.isArray(event.payload.source_run_ids)
          ? event.payload.source_run_ids.map((item) => String(item))
          : [],
      })
      continue
    }
    if (event.kind === 'assistant_thinking') {
      const content = String(event.payload.content ?? '')
      pending =
        pending === null
          ? { seq: event.seq, content }
          : { seq: pending.seq, content }
      continue
    }
    if (event.kind === 'agent_step') {
      current = createGroup(`step-${event.seq}`, pending?.seq ?? event.seq)
      current.narration = String(event.payload.narration ?? '').trim()
      current.thinking = pending?.content ?? ''
      current.reasoningChars = Number(event.payload.reasoning_chars) || 0
      current.elapsedMs = Number(event.payload.elapsed_ms) || 0
      current.plannedTools = Array.isArray(event.payload.tools)
        ? event.payload.tools
            .map((item) => String(item))
            .filter((name) => name !== UPDATE_PLAN_TOOL)
        : []
      groups.push(current)
      pending = null
      continue
    }
    if (event.kind !== 'tool_call' && event.kind !== 'tool_result') continue
    if (String(event.payload.name || '') === UPDATE_PLAN_TOOL) continue
    // 上一批工具已结束、模型又产生新的思考后，新的工具调用必须另起一段；
    // 否则整个运行的所有工具都会挂到第一段里。
    if (!current || pending) {
      current = createGroup(
        pending ? `think-${pending.seq}` : `tool-${event.seq}`,
        pending?.seq ?? event.seq,
      )
      current.thinking = pending?.content ?? ''
      pending = null
      groups.push(current)
    }
    if (event.kind === 'tool_call') current.calls.push(event)
    else current.results.set(eventCallKey(event), event)
  }
  if (pending) {
    const tail = createGroup(`think-${pending.seq}`, pending.seq)
    tail.thinking = pending.content
    groups.push(tail)
  }
  const visible: InlineStepGroup[] = []
  const visibleIndexByOriginal = new Map<number, number>()
  groups.forEach((group, index) => {
    if (group.calls.length === 0 && !group.narration && !group.thinking) return
    visibleIndexByOriginal.set(index, visible.length)
    visible.push(group)
  })
  const mappedInjections = injections.map((marker) => {
    let after = marker.afterGroup
    while (after >= 0 && !visibleIndexByOriginal.has(after)) after -= 1
    return {
      ...marker,
      afterGroup: after >= 0 ? visibleIndexByOriginal.get(after)! : -1,
    }
  })
  return { groups: visible, injections: mappedInjections }
}

/** 折叠标题里的一行说明：提问工具展示问题本身，其它工具展示参数摘要。 */
function liveStepDetail(payload: { name?: unknown; arguments?: unknown }) {
  if (String(payload.name ?? '') === ASK_USER_QUESTION_TOOL) {
    const args = (payload.arguments ?? {}) as Record<string, unknown>
    const questions = Array.isArray(args.questions) ? args.questions : []
    const first = questions[0] as { header?: unknown; question?: unknown } | undefined
    const text = String(first?.question ?? first?.header ?? '').trim()
    return text ? oneLinePreview(text) : ''
  }
  return oneLinePreview(argumentsText(payload.arguments))
}

function toolLabel(name: unknown) {
  const value = String(name || '')
  if (['run_shell', 'run_command', 'workspace_shell'].includes(value)) {
    return '终端命令'
  }
  if (value === ASK_USER_QUESTION_TOOL) {
    return '向用户提问'
  }
  return value || '工具'
}

export function InlineRunProcess({ run, events, deciding, continuing, canContinue, onDecide, onContinue, onOpenBudgetSettings, onSendMessage, renderInterjection }: InlineRunProcessProps) {
  const running = ACTIVE_STATUSES.has(run.status)
  // 运行中默认展开、结束后自动收回；用户手动点过之后尊重用户选择
  const [runOpen, setRunOpen] = useState(() => getRunOpen(run.id) ?? running)
  const [expandedSteps, setExpandedSteps] = useState<Set<number>>(new Set())
  const [expandedNotes, setExpandedNotes] = useState<Set<string>>(new Set())
  const [answeredQuestions, setAnsweredQuestions] = useState<Set<string>>(
    new Set(),
  )
  const [batchDeciding, setBatchDeciding] = useState<
    'approved' | 'rejected' | null
  >(null)
  const userToggledRef = useRef(false)
  // 工具开始的本地时刻：事件不带时间戳，按到达时间估算运行时长
  const callStartedRef = useRef(new Map<number, number>())
  const [, setTick] = useState(0)

  useEffect(() => {
    setExpandedSteps(new Set())
    setAnsweredQuestions(new Set())
    userToggledRef.current = false
    callStartedRef.current.clear()
    const stored = getRunOpen(run.id)
    const next = stored ?? ACTIVE_STATUSES.has(run.status)
    setRunOpen(next)
    rememberRunOpen(run.id, next)
  }, [run.id])

  // 只有运行状态的「变化」才自动收放；挂载时的初始值由上面的 restore 决定，
  // 否则重新挂载会把用户手动展开的状态覆盖掉
  const runningRef = useRef(running)
  useEffect(() => {
    if (runningRef.current === running) return
    runningRef.current = running
    if (userToggledRef.current) return
    setRunOpen(running)
    rememberRunOpen(run.id, running)
  }, [running, run.id])

  const toggleRun = () => {
    userToggledRef.current = true
    setRunOpen((open) => {
      rememberRunOpen(run.id, !open)
      return !open
    })
  }

  // 运行中每秒刷新一次，驱动「运行中 · N 秒」与标题时长
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => {
      setTick((value) => value + 1)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [running])

  const toggleStep = (seq: number) => {
    setExpandedSteps((prev) => {
      const next = new Set(prev)
      if (next.has(seq)) next.delete(seq)
      else next.add(seq)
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
    // 重新发起审批会为同一 approval_id 追加新事件：只保留最新一条，避免过期卡与有效卡并排。
    const latestApprovals = new Map<string, RunEventInfo>()
    for (const event of events) {
      if (event.kind !== 'approval_required') continue
      const approvalId = String(event.payload.approval_id ?? '')
      if (approvalId) latestApprovals.set(approvalId, event)
    }
    const pending = [...latestApprovals.entries()]
      .filter(([approvalId]) => !decided.has(approvalId))
      .map(([, event]) => event)
    const incomplete = events.some((event) => event.kind === 'answer_incomplete')
    const errorEvent = [...events].reverse().find((event) => event.kind === 'error')
    return { calls, results, failures, usage, budget, elapsed, pending, incomplete, errorEvent }
  }, [events, run.finished_at, run.started_at])

  const batchEligibility = useMemo(
    () => batchApprovalEligibility(summary.pending),
    [summary.pending],
  )

  const { groups, injections } = useMemo(() => groupEvents(events), [events])

  // 运行中的输出预览（tool_output_delta 只保留每个工具的最新一条）
  const previewByCall = useMemo(() => {
    const map = new Map<string, string>()
    for (const event of events) {
      if (event.kind !== 'tool_output_delta') continue
      const callId = String(event.payload.id ?? '')
      if (callId) map.set(callId, String(event.payload.content ?? ''))
    }
    return map
  }, [events])

  const progressByCall = useMemo(() => {
    const map = new Map<string, Record<string, unknown>>()
    for (const event of events) {
      if (event.kind !== 'tool_progress') continue
      const callId = String(event.payload.id ?? '')
      if (callId) map.set(callId, event.payload)
    }
    return map
  }, [events])

  // 记录每个工具第一次出现（没有结果）的时刻，用来显示「运行中 · N 秒」
  useEffect(() => {
    const now = Date.now()
    for (const group of groups) {
      for (const call of group.calls) {
        if (
          !group.results.has(eventCallKey(call)) &&
          !callStartedRef.current.has(call.seq)
        ) {
          callStartedRef.current.set(call.seq, now)
        }
      }
    }
  }, [groups])
  const pendingQuestion = useMemo<PendingAskQuestion | null>(() => {
    const answered = new Set(
      events
        .filter((event) => event.kind === 'client_tool_result')
        .map((event) => String(event.payload.call_id ?? '')),
    )
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event.kind !== 'client_tool_required') continue
      if (String(event.payload.tool ?? '') !== ASK_USER_QUESTION_TOOL) continue
      const callId = String(event.payload.call_id ?? '')
      if (!callId || answered.has(callId)) continue
      const parsed = parseAskQuestionPayload(event.payload)
      if (parsed) return parsed
    }
    return null
  }, [events])
  const visibleQuestion =
    running &&
    pendingQuestion &&
    !answeredQuestions.has(pendingQuestion.callId)
      ? pendingQuestion
      : null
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
  const failureMessage = !running && run.status === 'failed' ? String(run.error || '').trim() : ''
  const failedWithError = failureMessage.length > 0
  const cancelled = !running && run.status === 'cancelled'
  const modelUnavailable =
    failedWithError &&
    (summary.errorEvent?.payload.model_unavailable === true ||
      failureMessage.includes('模型'))
  if (
    !running &&
    summary.calls.length === 0 &&
    groups.length === 0 &&
    summary.pending.length === 0 &&
    !summary.budget &&
    !failedWithError &&
    !cancelled
  ) {
    return null
  }

  const activityLabel =
    run.status === 'waiting_approval'
      ? '等待审批'
      : run.status === 'waiting_client_tool'
        ? visibleQuestion
          ? '等待你的回答'
          : '等待客户端工具'
        : compacting
          ? '正在压缩上下文…'
          : pendingCall
            ? `执行 ${String(pendingCall.call.payload.name || '工具')}…`
            : '推理中…'

  // 收起时的一行摘要：运行中显示「状态 · 正在执行的步骤 · 时长」
  const waitingState =
    run.status === 'waiting_approval' ||
    run.status === 'waiting_client_tool' ||
    compacting
  const liveStep = pendingCall ? toolLabel(pendingCall.call.payload.name) : ''
  const liveDetail = pendingCall ? liveStepDetail(pendingCall.call.payload) : ''
  const tokenCount = Number(summary.usage?.run_tokens ?? 0)
  const startedAtMs = run.started_at ? Date.parse(run.started_at) : Number.NaN
  const liveElapsed = Number.isFinite(startedAtMs)
    ? Math.max(
        0,
        Math.round(
          ((run.finished_at ? Date.parse(run.finished_at) : Date.now()) -
            startedAtMs) /
            1000,
        ),
      )
    : summary.elapsed

  return (
    <div className="inline-run-steps">
      {groups.length > 0 && (
        <div
          className={`inline-run inline-run-block${runOpen ? ' is-open' : ''}`}
        >
          <button
            type="button"
            className="inline-run-summary inline-run-header"
            aria-expanded={runOpen}
            onClick={toggleRun}
          >
            <span
              className={`inline-run-toggle${runOpen ? ' is-open' : ''}`}
              aria-hidden="true"
            >
              <span
                className={`inline-run-toggle-icon${runOpen ? ' is-open' : ''}`}
              >
                <DownOutlined />
              </span>
            </span>
            {running ? (
              <LoadingOutlined spin className="inline-run-spin" />
            ) : null}
            <span className="inline-run-title">
              {running ? (
                <>
                  {/* 标题带上正在执行的这一步，具体命令在展开的步骤行里 */}
                  <span className="inline-run-active-tool">
                    {waitingState
                      ? activityLabel
                      : liveStep
                        ? `正在执行中 · ${liveStep}`
                        : '正在执行中'}
                  </span>
                  {!waitingState && liveDetail && !runOpen ? (
                    <span
                      className="inline-run-active-detail"
                      title={liveDetail}
                    >
                      {liveDetail}
                    </span>
                  ) : null}
                  {liveElapsed > 0 && (
                    <small> · {formatElapsed(liveElapsed)}</small>
                  )}
                </>
              ) : (
                <>
                  {summary.calls.length > 0
                    ? `执行工具 ${summary.calls.length} 次`
                    : '已处理'}
                  {summary.failures > 0 && (
                    <small>，其中 {summary.failures} 次失败</small>
                  )}
                  {summary.elapsed > 0 && (
                    <small> · {formatElapsed(summary.elapsed)}</small>
                  )}
                  {tokenCount > 0 && (
                    <small> · {(tokenCount / 1000).toFixed(1)}k</small>
                  )}
                </>
              )}
            </span>
            {summary.incomplete && <Tag color="orange">未生成结论</Tag>}
          </button>
          <div className="inline-run-block-body">
      {groups.map((group, groupIndex) => {
        const thinkingLive =
          running && Boolean(group.thinking) && group.calls.length === 0
        const thinkingPreview =
          oneLinePreview(group.thinking) || '展开查看思考内容'
        const thinkingOpen = expandedSteps.has(group.thinkingSeq)
        return (
          <Fragment key={group.key}>
            {runOpen && group.thinking ? (
              <div
                className={`inline-tool-step inline-think-step${
                  thinkingOpen ? ' is-open' : ''
                }`}
              >
                <button
                  type="button"
                  className="inline-tool-row"
                  aria-expanded={thinkingOpen}
                  onClick={() => toggleStep(group.thinkingSeq)}
                >
                  <span
                    className={`inline-tool-status ${
                      thinkingLive ? 'is-running' : 'is-success'
                    }`}
                  >
                    {thinkingLive ? (
                      <LoadingOutlined spin />
                    ) : (
                      <CheckOutlined />
                    )}
                  </span>
                  <span className="inline-tool-name">
                    {thinkingLive ? '思考中' : '已思考'}
                  </span>
                  <span className="inline-tool-dot" aria-hidden="true">
                    ·
                  </span>
                  <span className="inline-tool-command" title={thinkingPreview}>
                    {thinkingPreview}
                  </span>
                  <span className="inline-tool-chevron">
                    {thinkingOpen ? <DownOutlined /> : <RightOutlined />}
                  </span>
                </button>
                {thinkingOpen && (
                  <div className="inline-tool-output">
                    <div className="thinking-content">{group.thinking}</div>
                  </div>
                )}
              </div>
            ) : null}
            {/* 旁白是该轮动手前说的话，排在工具行前面 */}
            {group.narration && (
              <div
                className={`run-step-output markdown-body${
                  group.narration.length > 240 && !expandedNotes.has(group.key)
                    ? ' is-clamped'
                    : ''
                }`}
                onClick={() => {
                  if (group.narration.length <= 240) return
                  setExpandedNotes((previous) => {
                    const next = new Set(previous)
                    if (next.has(group.key)) next.delete(group.key)
                    else next.add(group.key)
                    return next
                  })
                }}
              >
                <LazyMarkdown>{group.narration}</LazyMarkdown>
                {group.narration.length > 240 ? (
                  <span className="run-step-more">
                    {expandedNotes.has(group.key) ? '收起' : '…展开'}
                  </span>
                ) : null}
              </div>
            )}
            {runOpen &&
              group.calls.map((call) => {
              const result = group.results.get(eventCallKey(call))
              const failed = result?.payload.ok === false
              const command = argumentsText(call.payload.arguments)
              const expanded = expandedSteps.has(call.seq)
              const startedAt = callStartedRef.current.get(call.seq)
              const runningSeconds =
                !result && running && startedAt
                  ? Math.max(0, Math.round((Date.now() - startedAt) / 1000))
                  : 0
              const preview = result
                ? ''
                : previewByCall.get(String(call.payload.id ?? '')) ?? ''
              const progress = result
                ? undefined
                : progressByCall.get(String(call.payload.id ?? ''))
              return (
                <div
                  className={`inline-tool-step${failed ? ' is-failed' : ''}${
                    expanded ? ' is-open' : ''
                  }`}
                  key={call.seq}
                >
                  <button
                    type="button"
                    className="inline-tool-row"
                    aria-expanded={expanded}
                    onClick={() => toggleStep(call.seq)}
                  >
                    <span
                      className={`inline-tool-status ${
                        failed
                          ? 'is-failed'
                          : result
                            ? 'is-success'
                            : running
                              ? 'is-running'
                              : ''
                      }`}
                    >
                      {failed ? (
                        <CloseOutlined />
                      ) : result ? (
                        <CheckOutlined />
                      ) : running ? (
                        <LoadingOutlined spin />
                      ) : null}
                    </span>
                    <span className="inline-tool-name">
                      {toolLabel(call.payload.name)}
                    </span>
                    <span
                      className={`inline-tool-state${
                        failed ? ' is-failed' : ''
                      }`}
                    >
                      {failed
                        ? '失败'
                        : result
                          ? '已运行'
                          : running
                            ? runningSeconds > 0
                              ? `运行中 · ${runningSeconds}s`
                              : '运行中'
                            : '未完成'}
                    </span>
                    <span className="inline-tool-dot" aria-hidden="true">
                      ·
                    </span>
                    <span className="inline-tool-command" title={command}>
                      {command}
                    </span>
                    <span className="inline-tool-chevron">
                      {expanded ? <DownOutlined /> : <RightOutlined />}
                    </span>
                  </button>
                  {progress ? (
                    <div style={{ padding: '4px 12px 8px 34px' }}>
                      <Progress
                        percent={Number(progress.percent ?? 0)}
                        size="small"
                        status={
                          String(progress.phase ?? '') === 'done'
                            ? 'success'
                            : 'active'
                        }
                      />
                      <small style={{ opacity: 0.7 }}>
                        {String(progress.phase ?? '') === 'done'
                          ? '上传完成'
                          : String(progress.phase ?? '') === 'verifying'
                            ? '校验中'
                            : Number(progress.resumed_from ?? 0) > 0
                              ? '续传中'
                              : '上传中'}{' '}
                        · {formatBytes(Number(progress.uploaded ?? 0))} /{' '}
                        {formatBytes(Number(progress.total ?? 0))}
                        {Number(progress.resumed_from ?? 0) > 0
                          ? ` · 从 ${formatBytes(Number(progress.resumed_from))} 续传`
                          : ''}
                        {Number(progress.speed_bps ?? 0) > 0
                          ? ` · ${formatBytes(Number(progress.speed_bps))}/s`
                          : ''}
                        {String(progress.phase ?? '') === 'done' &&
                        progress.capabilities &&
                        typeof progress.capabilities === 'object' ? (
                          <span style={{ marginLeft: 6 }}>
                            {(progress.capabilities as { random_write?: boolean }).random_write ? '随机写 ' : ''}
                            {(progress.capabilities as { append?: boolean }).append ? '追加 ' : ''}
                            {(progress.capabilities as { posix_rename?: boolean }).posix_rename ? '原子重命名' : ''}
                          </span>
                        ) : null}
                      </small>
                    </div>
                  ) : null}
                  {preview ? (
                    <div className="inline-tool-preview">
                      <div className="inline-tool-preview-label">最新输出预览</div>
                      <pre className="inline-tool-preview-body">
                        {preview.length > 1200
                          ? `…${preview.slice(-1200)}`
                          : preview}
                      </pre>
                    </div>
                  ) : null}
                  {expanded && (
                    <div
                      className={`inline-tool-output${
                        failed ? ' is-failed' : ''
                      }`}
                    >
                      <pre className="code">
                        {result
                          ? String(result.payload.content || '（无输出）')
                          : '尚无结果'}
                      </pre>
                      {typeof result?.payload.ref === 'string' &&
                        result.payload.ref && (
                          <ContextRefButton
                            refId={result.payload.ref}
                            sizeBytes={
                              Number(result.payload.size_bytes) || undefined
                            }
                          />
                        )}
                    </div>
                  )}
                  {String(call.payload.name) === 'config_plan' &&
                    result &&
                    result.payload.ok !== false && (
                      <ConfigPlanCard
                        content={String(result.payload.content || '')}
                        onSendMessage={onSendMessage}
                      />
                    )}
                </div>
              )
            })}
            {runOpen && group.calls.length === 0 && group.plannedTools.length > 0 ? (
              <div className="inline-step-empty">
                准备执行：{group.plannedTools.join('、')}
              </div>
            ) : null}
            {injections
              .filter((marker) => marker.afterGroup === groupIndex)
              .map((marker) => (
                <Fragment key={marker.key}>
                  {renderInterjection?.(marker.sourceRunIds)}
                </Fragment>
              ))}
          </Fragment>
        )
      })}
              {injections
                .filter((marker) => marker.afterGroup === -1)
                .map((marker) => (
                  <Fragment key={marker.key}>
                    {renderInterjection?.(marker.sourceRunIds)}
                  </Fragment>
                ))}
            </div>
        </div>
      )}
      {/* 收起时插话仍然可见，不能跟着执行过程一起藏起来 */}
      {!runOpen &&
        injections.map((marker) => (
          <Fragment key={marker.key}>
            {renderInterjection?.(marker.sourceRunIds)}
          </Fragment>
        ))}
      {failedWithError && (
        <div className={`run-failure${modelUnavailable ? ' is-model' : ''}`}>
          <WarningOutlined />
          <div>
            <strong>{modelUnavailable ? '模型暂不可用' : '运行失败'}</strong>
            <span title={failureMessage}>{failureMessage}</span>
          </div>
        </div>
      )}
      {cancelled && (
        <div className="run-cancelled">
          <StopOutlined />
          <span>已停止本次回复</span>
        </div>
      )}
      {visibleQuestion && (
        <AskUserQuestionCard
          key={visibleQuestion.callId}
          runId={run.id}
          callId={visibleQuestion.callId}
          questions={visibleQuestion.questions}
          onSubmitted={() =>
            setAnsweredQuestions((previous) => {
              const next = new Set(previous)
              next.add(visibleQuestion.callId)
              return next
            })
          }
        />
      )}
      {running && groups.length === 0 && (
        <div className="inline-run-activity">
          <LoadingOutlined spin />
          <span>{activityLabel}</span>
          {summary.elapsed > 0 && <small>{summary.elapsed}s</small>}
        </div>
      )}
      {running && summary.pending.length > 1 ? (
        <div className="inline-approval-batch">
          <span>{summary.pending.length} 项待审批</span>
          {!batchEligibility.eligible ? (
            <small className="inline-approval-batch-hint">
              {batchEligibility.reason}
            </small>
          ) : null}
          <div className="inline-approval-batch-actions">
            {batchEligibility.eligible ? (
              <Button
                size="small"
                type="primary"
                loading={batchDeciding === 'approved'}
                disabled={batchDeciding !== null}
                onClick={() => {
                  if (!batchEligibility.eligible) return
                  setBatchDeciding('approved')
                  void (async () => {
                    try {
                      for (const event of summary.pending) {
                        const approvalId = String(event.payload.approval_id ?? '')
                        if (!approvalId) continue
                        // 批处理里兄弟审批可能已被恢复流程作废，静默跳过，不打断整批。
                        await Promise.resolve(
                          onDecide(approvalId, 'approved', 0, false, false, false, true),
                        ).catch(() => undefined)
                      }
                    } finally {
                      setBatchDeciding(null)
                    }
                  })()
                }}
              >
                全部批准
              </Button>
            ) : null}
            <Button
              size="small"
              loading={batchDeciding === 'rejected'}
              disabled={batchDeciding !== null}
              onClick={() => {
                setBatchDeciding('rejected')
                void (async () => {
                  try {
                    for (const event of summary.pending) {
                      const approvalId = String(event.payload.approval_id ?? '')
                      if (!approvalId) continue
                      await Promise.resolve(
                        onDecide(approvalId, 'rejected', 0, false, false, false, true),
                      ).catch(() => undefined)
                    }
                  } finally {
                    setBatchDeciding(null)
                  }
                })()
              }}
            >
              全部拒绝
            </Button>
          </div>
        </div>
      ) : null}
      {running &&
        summary.pending.map((event) => (
          <div className="inline-approval" key={event.seq}>
            <ApprovalCard
              event={event}
              decided={undefined}
              deciding={deciding}
              onDecide={onDecide}
            />
          </div>
        ))}
      {summary.budget && !running && (
        <div className="budget-stop-card">
          <WarningOutlined />
          <div>
            <strong>本次运行达到预算上限</strong>
            <span
              title={
                Array.isArray(summary.budget.payload.reasons)
                  ? summary.budget.payload.reasons.join('；')
                  : undefined
              }
            >
              {Array.isArray(summary.budget.payload.reasons)
                ? summary.budget.payload.reasons.join('；')
                : '已基于现有证据停止并总结'}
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
          <Button size="small" onClick={onOpenBudgetSettings}>
            调整预算
          </Button>
        </div>
      )}
    </div>
  )
}
