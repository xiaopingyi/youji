import { and, eq, inArray } from 'drizzle-orm'

import { approvals, type OpsDatabase } from '@ops-agent/core-db'
import { dangerousCommandReason } from '@ops-agent/core-safety'

/** 运行级执行计划：用户一次批准清单内命令，本运行内精确匹配后免审批。 */
export const COMMAND_PLAN_TOOL = 'propose_command_plan'
export const MAX_PLAN_COMMANDS = 30

const SHELL_TOOLS = new Set(['workspace_shell', 'run_shell'])
const WRITE_TOOLS = new Set(['workspace_write', 'remote_file_write'])

export interface PlannedCommand {
  tool: string
  host: string
  command: string
  path: string
  purpose: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 解析并校验计划清单；非法项直接丢弃，保证落库内容可执行、可匹配。 */
export function parsePlannedCommands(raw: unknown): PlannedCommand[] {
  const record = asRecord(raw)
  const list = Array.isArray(record?.commands) ? record.commands : []
  const commands: PlannedCommand[] = []
  for (const entry of list.slice(0, MAX_PLAN_COMMANDS)) {
    const item = asRecord(entry)
    if (!item) continue
    const tool = String(item.tool ?? '').trim()
    if (!SHELL_TOOLS.has(tool) && !WRITE_TOOLS.has(tool)) continue
    const command = String(item.command ?? '').trim()
    const path = String(item.path ?? '').trim()
    if (SHELL_TOOLS.has(tool) && !command) continue
    if (WRITE_TOOLS.has(tool) && !path) continue
    commands.push({
      tool,
      host: String(item.host ?? '').trim(),
      command,
      path,
      purpose: String(item.purpose ?? '').trim().slice(0, 200) || command || path,
    })
  }
  return commands
}

export function planSummary(arguments_: Record<string, unknown>): string {
  const commands = parsePlannedCommands(arguments_)
  return `执行计划：${commands.length} 项命令/文件写入`
}

/** 计划批准后返回给模型的提示：只描述状态，真正执行由模型按清单发起。 */
export function acknowledgePlan(arguments_: Record<string, unknown>): string {
  const commands = parsePlannedCommands(arguments_)
  if (commands.length === 0) {
    throw new Error('commands 至少包含一条有效的 Shell 命令或文件写入')
  }
  return `执行计划已通过（${commands.length} 项）。请按清单执行；清单外的命令仍会单独请求审批。`
}

/**
 * 查找本运行内已批准计划中的匹配项。
 * 只做精确匹配（工具 + 主机 + 命令/路径原文），并对灾难性命令直接放弃匹配。
 */
export function matchPlannedCommand(
  db: OpsDatabase,
  runId: string | null,
  toolName: string,
  arguments_: Record<string, unknown>,
): PlannedCommand | null {
  if (!runId) return null
  if (!SHELL_TOOLS.has(toolName) && !WRITE_TOOLS.has(toolName)) return null
  const command = String(arguments_.command ?? '').trim()
  const path = String(arguments_.path ?? '').trim()
  if (SHELL_TOOLS.has(toolName)) {
    if (!command || dangerousCommandReason(command)) return null
  } else if (!path) {
    return null
  }
  const host = String(arguments_.host ?? '').trim()
  const rows = db
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.runId, runId),
        eq(approvals.toolName, COMMAND_PLAN_TOOL),
        inArray(approvals.status, ['approved', 'executed']),
      ),
    )
    .all()
  for (const row of rows) {
    for (const item of parsePlannedCommands(row.arguments)) {
      if (item.tool !== toolName) continue
      if (SHELL_TOOLS.has(toolName)) {
        if (item.command !== command) continue
        if (item.host !== host) continue
        return item
      }
      if (item.host !== host) continue
      if (item.path === path) return item
    }
  }
  return null
}
