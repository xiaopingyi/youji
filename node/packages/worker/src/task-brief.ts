import { getRun, getSession, taskStates, type OpsDatabase } from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

/** 稳定任务简报，也用于渲染与当前任务分离的会话背景。 */
export function renderTaskBrief(
  state: {
    goal?: string | null
    longTermGoal?: string | null
    constraints?: unknown[]
    decisions?: unknown[]
    plan?: unknown[]
    openQuestions?: unknown[]
    artifacts?: unknown[]
  },
  heading = '## 任务简报',
): string {
  const lines: string[] = [heading]
  if (state.goal) lines.push(`目标：${state.goal}`)
  if (state.longTermGoal) lines.push(`会话长期目标（背景）：${state.longTermGoal}`)
  const constraints = (state.constraints ?? [])
    .map((item) =>
      typeof item === 'object' && item !== null
        ? String((item as { text?: unknown }).text ?? '').trim()
        : String(item ?? '').trim(),
    )
    .filter(Boolean)
  if (constraints.length > 0) {
    lines.push('约束：', ...constraints.map((text) => `- ${text}`))
  }
  const decisions = (state.decisions ?? [])
    .filter(
      (item) =>
        typeof item !== 'object' ||
        item === null ||
        (item as { status?: unknown }).status !== 'superseded',
    )
    .map((item) =>
      typeof item === 'object' && item !== null
        ? String((item as { text?: unknown }).text ?? '').trim()
        : String(item ?? '').trim(),
    )
    .filter(Boolean)
  if (decisions.length > 0) {
    lines.push('已确认：', ...decisions.map((text) => `- ${text}`))
  }
  const plan = state.plan ?? []
  if (plan.length > 0) {
    lines.push('当前计划：')
    for (const item of plan) {
      const status =
        typeof item === 'object' && item !== null
          ? String((item as { status?: unknown }).status ?? 'pending')
          : 'pending'
      const title =
        typeof item === 'object' && item !== null
          ? String((item as { title?: unknown }).title ?? '')
          : String(item ?? '')
      lines.push(`- ${{ completed: '✓', in_progress: '●' }[status] ?? '○'} ${title}`)
    }
  }
  const questions = state.openQuestions ?? []
  if (questions.length > 0) {
    lines.push('未决事项：')
    for (const item of questions) {
      if (typeof item === 'object' && item !== null) {
        const record = item as { tool?: unknown; type?: unknown; summary?: unknown }
        const label = String(record.tool ?? record.type ?? '待处理')
        const summary = String(record.summary ?? '')
        lines.push(`- ${label}：${summary}`.replace(/：$/, ''))
      } else {
        lines.push(`- ${String(item)}`)
      }
    }
  }
  const artifacts = state.artifacts ?? []
  if (artifacts.length > 0) {
    lines.push('产物：')
    for (const item of artifacts) {
      if (typeof item === 'object' && item !== null) {
        const record = item as { label?: unknown; ref?: unknown; type?: unknown; server?: unknown }
        const label = String(record.label ?? record.ref ?? record.type ?? '')
        const server = record.server ? `（${String(record.server)}）` : ''
        const text = `${label}${server}`.trim()
        if (text) lines.push(`- ${text}`)
      } else if (String(item).trim()) {
        lines.push(`- ${String(item).trim()}`)
      }
    }
  }
  return lines.length === 1 ? '' : lines.join('\n')
}

export function taskBriefForSession(db: OpsDatabase, sessionId: string): string {
  const state = db.select().from(taskStates).where(eq(taskStates.sessionId, sessionId)).get()
  return state ? renderTaskBrief(state) : ''
}

/** 当前问题决定运行目标；仅同一运行恢复时继承计划和未决事项。 */
export function taskBriefForRun(db: OpsDatabase, runId: string): string {
  const run = getRun(db, runId)
  if (!run) return ''
  const session = getSession(db, run.sessionId)
  if (!session) return ''
  const state = db.select().from(taskStates).where(eq(taskStates.sessionId, session.id)).get()
  const sameRun = state?.lastRunId === run.id
  const question = run.question.trim()
  const current = renderTaskBrief({
    goal:
      question.length > 1000 ? `${question.slice(0, 1000)}…（完整当前问题见用户消息）` : question,
    plan: sameRun ? state?.plan : [],
    openQuestions: sameRun ? state?.openQuestions : [],
  })
  const background = renderTaskBrief(
    {
      longTermGoal: session.goalMode
        ? String(state?.goal ?? '').trim() || String(session.title ?? '').trim()
        : null,
      constraints: state?.constraints,
      decisions: state?.decisions,
      artifacts: state?.artifacts,
    },
    '## 会话背景（不代表当前待执行任务或授权）',
  )
  return [current, background].filter(Boolean).join('\n\n')
}
