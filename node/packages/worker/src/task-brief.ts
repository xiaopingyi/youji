import { getRun, getSession, taskStates, type OpsDatabase } from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

/** 与 Python `core/task_state.render_task_brief` 对齐的稳定任务简报。 */
export function renderTaskBrief(state: {
  goal?: string | null
  constraints?: unknown[]
  decisions?: unknown[]
  plan?: unknown[]
  openQuestions?: unknown[]
  artifacts?: unknown[]
}): string {
  const lines: string[] = ['## 任务简报']
  if (state.goal) lines.push(`目标：${state.goal}`)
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

/** 运行对应的任务简报：没有 task_state 时至少注入会话标题作为目标，与 Python 一致。 */
export function taskBriefForRun(db: OpsDatabase, runId: string): string {
  const run = getRun(db, runId)
  if (!run) return ''
  const session = getSession(db, run.sessionId)
  if (!session) return ''
  const state = db.select().from(taskStates).where(eq(taskStates.sessionId, session.id)).get()
  const goal = String(state?.goal ?? '').trim() || String(session.title ?? '').trim()
  return renderTaskBrief({
    ...(state ?? {}),
    goal,
    constraints: state?.constraints ?? [],
    decisions: state?.decisions ?? [],
    plan: state?.plan ?? [],
    openQuestions: state?.openQuestions ?? [],
    artifacts: state?.artifacts ?? [],
  })
}
