import {
  getWorkspace,
  listApprovals,
  listRuns,
  listSessionEvents,
  type OpsDatabase,
  type SessionRow,
} from '@ops-agent/core-db'

import { redactText } from './redaction'

/** 会话导出：对齐 Python `core/session_export.build_session_markdown`。 */

const MAX_EVENT_CHARS = 8000
const MAX_TOOL_ARG_CHARS = 2000

const STATUS_TEXT: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '等待审批',
  waiting_client_tool: '等待客户端工具',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  budget_exceeded: '预算用尽',
}

const ROLE_TEXT: Record<string, string> = {
  user: '用户',
  assistant: '助手',
  system: '系统',
  tool: '工具',
}

function clip(value: string, limit = MAX_EVENT_CHARS): string {
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n\n…（内容过长，已截断，原始长度 ${value.length} 字符）`
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue)
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      result[key] = /pass|pwd|secret|token|api[_-]?key|authorization|private[_-]?key/i.test(key)
        ? '[REDACTED]'
        : redactValue(item)
    }
    return result
  }
  return value
}

function jsonText(value: unknown, limit = MAX_TOOL_ARG_CHARS): string {
  let text: string
  try {
    text = JSON.stringify(redactValue(value), null, 2)
  } catch {
    text = String(value)
  }
  return clip(redactText(text), limit)
}

function eventBlocks(event: {
  kind: string
  role: string
  content: string
  toolName: string | null
  payload: unknown
}): string[] {
  const payload = (event.payload ?? {}) as Record<string, unknown>
  const content = redactText(event.content || String(payload.content ?? event.content ?? ''))
  if (event.kind === 'message') {
    if (!content) return []
    return [`### ${ROLE_TEXT[event.role] ?? '记录'}`, '', content, '']
  }
  if (event.kind === 'agent_step') {
    const narration = String(payload.narration ?? '').trim()
    if (!narration) return []
    return ['### 过程说明', '', redactText(narration), '']
  }
  if (event.kind === 'tool_call') {
    const calls = Array.isArray(payload.tool_calls) ? payload.tool_calls : null
    if (calls) {
      return calls.flatMap((call) => {
        const record = call as { function?: { name?: string; arguments?: unknown } }
        const name = record.function?.name ?? 'tool'
        let arguments_: unknown = record.function?.arguments
        if (typeof arguments_ === 'string') {
          try {
            arguments_ = JSON.parse(arguments_)
          } catch {
            // 保留原始字符串
          }
        }
        return [`### 工具调用 · \`${name}\``, '', '````json', jsonText(arguments_), '````', '']
      })
    }
    const name = String(payload.name ?? event.toolName ?? 'tool')
    if (!content && payload.arguments === undefined) return []
    return [
      `### 工具调用 · \`${name}\``,
      '',
      '````json',
      jsonText(payload.arguments ?? content),
      '````',
      '',
    ]
  }
  if (event.kind === 'tool_result') {
    const name = String(payload.name ?? event.toolName ?? '工具')
    const ok = payload.ok
    const text = content || (ok === undefined ? '' : ok ? '成功' : '失败')
    return [`### 工具结果 · \`${name}\``, '', '````text', clip(text), '````', '']
  }
  if (event.kind === 'compaction') {
    return content ? ['### 上下文摘要', '', content, ''] : []
  }
  return []
}

export function buildSessionMarkdown(
  db: OpsDatabase,
  session: SessionRow,
  workspaceName?: string | null,
): string {
  const lines = [`# ${redactText(session.title || '未命名会话')}`, '']
  lines.push(`- 会话 ID：\`${session.id}\``)
  lines.push(`- 创建时间：${session.createdAt ?? ''}`)
  const workspace =
    workspaceName ?? (session.workspaceId ? getWorkspace(db, session.workspaceId)?.name : null)
  if (workspace) lines.push(`- 工作区：${redactText(workspace)}`)
  if (session.lastRunStatus) {
    lines.push(
      `- 最近运行：${STATUS_TEXT[session.lastRunStatus] ?? session.lastRunStatus} · ${session.lastRunAt ?? ''}`,
    )
  }
  lines.push(`- 导出时间：${new Date().toISOString().slice(0, 19).replace('T', ' ')}`, '')

  const runs = listRuns(db, session.id)
  if (runs.length > 0) {
    lines.push('## 运行记录', '')
    for (const run of runs) {
      lines.push(
        `- ${run.createdAt} · ${STATUS_TEXT[run.status] ?? run.status} · ${redactText(run.question)}`,
      )
      if (run.error) lines.push(`  - 错误：${redactText(run.error)}`)
    }
    lines.push('')
  }

  lines.push('## 对话与操作', '')
  const events = listSessionEvents(db, session.id)
  const blocks = events.flatMap((event) => eventBlocks(event))
  if (blocks.length === 0) lines.push('_该会话还没有对话记录。_', '')
  else lines.push(...blocks)

  const approvalLines: string[] = []
  for (const run of runs) {
    for (const approval of listApprovals(db, run.id)) {
      let line = `- **${approval.toolName}** · ${approval.status}`
      if (approval.summary) line += ` · ${redactText(approval.summary)}`
      if (approval.decidedBy) line += ` · ${redactText(approval.decidedBy)}`
      if (approval.decidedAt) line += ` · ${approval.decidedAt}`
      approvalLines.push(line, '', '  ````json', jsonText(approval.arguments ?? {}), '  ````', '')
    }
  }
  if (approvalLines.length > 0) lines.push('## 审批记录', '', ...approvalLines)

  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

export function sessionExportFilename(title: string | null | undefined): string {
  const cleaned = redactText(title || '运维会话')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  return `${cleaned || '运维会话'}-${stamp}.md`
}
