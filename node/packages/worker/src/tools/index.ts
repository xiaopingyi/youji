import type { AgentTool, ToolExecution } from '@ops-agent/core-agent'
import { getRun, getSession } from '@ops-agent/core-db'

import { loadCustomTools } from '../custom-tools'
import { executeLocalTool } from '../local-tools'
import type { McpToolSet } from '../mcp-runtime'
import { WEB_TOOL_NAMES, executeWorkspaceTool, workspaceRoot } from '../workspace'
import { changeHandlers } from './changes'
import { contextHandlers } from './context'
import { discoveryHandlers } from './discovery'
import { diagnosticHandlers, diagnosticConfigDigest } from './diagnostics'
import { memoryHandlers } from './memory'
import { taskHandlers } from './task'
import type { ToolDeps, ToolHandler } from './types'
import { wikiHandlers } from './wiki'

/**
 * 按名字分发工具调用。顺序与拆分前一致：
 * 专用处理器 → 配置工具 → 内置工具 → 本机工具 → 工作区工具 → MCP → custom__ → 远程工具。
 */
export function createToolDispatcher(deps: ToolDeps) {
  const handlers = new Map<string, ToolHandler>()
  for (const group of [
    discoveryHandlers(deps),
    diagnosticHandlers(deps),
    contextHandlers(deps),
    wikiHandlers(deps),
    memoryHandlers(deps),
    changeHandlers(deps),
    taskHandlers(deps),
  ]) {
    for (const [name, handler] of Object.entries(group)) handlers.set(name, handler)
  }

  return async (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
    runId: string | null = null,
    approvalId: string | null = null,
    mcp: McpToolSet | null = null,
  ): Promise<ToolExecution> => {
    if (approvalId && tool.name === 'authorize_diagnostic_scope') {
      const current = await diagnosticConfigDigest(deps)
      if (!tool.config_digest || current !== tool.config_digest)
        return { content: '诊断范围身份已变化，旧审批未执行，请重新授权', isError: true }
    }
    const handler = handlers.get(tool.name)
    if (handler) return handler(tool, arguments_, { runId, approvalId, mcp })
    const configExecute =
      deps.configTools.execute[tool.name] ?? deps.modelConfigTools?.execute[tool.name]
    if (configExecute) {
      try {
        return { content: await configExecute(arguments_) }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    }
    const builtin = deps.builtins[tool.name]
    if (builtin) {
      try {
        return { content: await builtin.execute(arguments_) }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    }
    if (deps.localToolNames.has(tool.name)) {
      try {
        return { content: await executeLocalTool(tool.name, arguments_) }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    }
    if (deps.workspaceToolNames.has(tool.name)) {
      try {
        return {
          content: await executeWorkspaceTool(
            tool.name,
            arguments_,
            WEB_TOOL_NAMES.has(tool.name) ? '' : workspaceRoot(deps.db, runId),
            {
              isCancelled: () => Boolean(runId && getRun(deps.db, runId)?.cancelRequested),
              db: deps.db,
              workspaceId: (() => {
                const run = runId ? getRun(deps.db, runId) : null
                return run ? (getSession(deps.db, run.sessionId)?.workspaceId ?? '') : ''
              })(),
            },
          ),
        }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    }
    if (mcp?.tools.some((item) => item.name === tool.name)) {
      return mcp.call(tool.name, arguments_)
    }
    if (tool.name.startsWith('custom__')) {
      const custom = loadCustomTools(deps.db, {
        ...(deps.decrypt ? { decrypt: deps.decrypt } : {}),
      })
      // 审批执行会重新加载配置：若定义已在两次加载之间变化，拒绝执行而不是改用新定义。
      if (approvalId) {
        const current = custom.tools.find((item) => item.name === tool.name)
        if (current && tool.config_digest && current.config_digest !== tool.config_digest) {
          return {
            content: '工具配置在审批后已变更，已拒绝执行；请重新发起审批',
            isError: true,
          }
        }
      }
      return custom.call(tool.name, arguments_)
    }
    if (deps.remoteTools) {
      return deps.remoteTools.call(tool.name, arguments_, { runId, approvalId })
    }
    return { content: `未知工具：${tool.name}`, isError: true }
  }
}
