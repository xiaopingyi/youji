import { createChange, getRun, getSession } from '@ops-agent/core-db'

import type { ToolDeps, ToolHandler } from './types'

export function changeHandlers(deps: ToolDeps): Record<string, ToolHandler> {
  return {
    propose_batch_change: async (_tool, arguments_, { runId }) => {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      const workspaceId =
        String(arguments_.workspace_id ?? '').trim() || session?.workspaceId || ''
      if (!workspaceId) return { content: '缺少 workspace_id 或会话未绑定工作区', isError: true }
      const title = String(arguments_.title ?? '').trim()
      const toolName = String(arguments_.tool_name ?? '').trim()
      const baseArguments = (arguments_.arguments ?? {}) as Record<string, unknown>
      const servers = [
        ...new Set(
          (Array.isArray(arguments_.servers) ? arguments_.servers : [])
            .map((item) => String(item).trim())
            .filter(Boolean),
        ),
      ]
      if (!title || !toolName) return { content: 'title/tool_name 不能为空', isError: true }
      if (servers.length === 0) return { content: '批量变更至少需要一台服务器', isError: true }
      const verifyTool = String(arguments_.verify_tool_name ?? '').trim()
      const verifyArguments = (arguments_.verify_arguments ?? {}) as Record<string, unknown>
      const rollbackTool = String(arguments_.rollback_tool_name ?? '').trim()
      const rollbackArguments = (arguments_.rollback_arguments ?? {}) as Record<string, unknown>
      const summary = String(arguments_.summary ?? '').trim() || null
      const steps: Array<Record<string, unknown>> = []
      for (const server of servers) {
        steps.push({
          kind: 'forward',
          toolName,
          arguments: { ...baseArguments, host: server },
          summary: `${server}：${summary || toolName}`,
        })
        if (verifyTool) {
          steps.push({
            kind: 'verify',
            toolName: verifyTool,
            arguments: { ...verifyArguments, host: server },
            summary: `${server}：核验 ${verifyTool}`,
            readOnly: true,
          })
        }
        if (rollbackTool) {
          steps.push({
            kind: 'rollback',
            toolName: rollbackTool,
            arguments: { ...rollbackArguments, host: server },
            summary: `${server}：回滚 ${rollbackTool}`,
          })
        }
      }
      if (steps.length > 20) {
        return { content: '批量变更步骤不能超过 20 个', isError: true }
      }
      const change = createChange(deps.db, {
        workspaceId,
        title,
        summary,
        impact: String(arguments_.impact ?? '').trim() || null,
        source: 'agent',
        createdBy: 'agent',
        steps: steps as never,
      })
      return {
        content: JSON.stringify({
          change_id: change.id,
          title: change.title,
          status: change.status,
          risk_level: change.riskLevel,
          servers,
          step_count: steps.length,
          next: '已生成变更草稿。请在运维控制台 → 变更中检查计划并提交审批；审批通过后按服务器顺序串行执行。',
        }),
      }
    },
    upload_to_server: async (_tool, arguments_, { runId }) => {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      if (!session?.workspaceId) return { content: '当前会话未绑定工作区', isError: true }
      if (!deps.remoteTools) {
        return { content: '当前进程未启用远端上传能力', isError: true }
      }
      return deps.remoteTools.call(
        'upload_to_server',
        {
          host: String(arguments_.host ?? '').trim(),
          local_path: String(arguments_.local_path ?? '').trim(),
          remote_path: String(arguments_.remote_path ?? '').trim(),
          workspace_id: session.workspaceId,
          ...(arguments_.timeout_seconds !== undefined
            ? { timeout_seconds: arguments_.timeout_seconds }
            : {}),
        },
        { runId },
      )
    },
  }
}
