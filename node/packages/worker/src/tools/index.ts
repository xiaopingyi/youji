import type { AgentTool, ToolExecution } from '@ops-agent/core-agent'
import { getRun, getSession } from '@ops-agent/core-db'

import { loadCustomTools } from '../custom-tools'
import { executeLocalTool } from '../local-tools'
import type { McpToolSet } from '../mcp-runtime'
import { WEB_TOOL_NAMES, executeWorkspaceTool, workspaceRoot } from '../workspace'
import { changeHandlers } from './changes'
import { contextHandlers } from './context'
import { discoveryHandlers } from './discovery'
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
    const handler = handlers.get(tool.name)
    if (handler) return handler(tool, arguments_, { runId, approvalId, mcp })
    const configExecute = deps.configTools.execute[tool.name]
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
            WEB_TOOL_NAMES.has(tool.name)
              ? ''
              : workspaceRoot(deps.db, runId),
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
      return loadCustomTools(deps.db, {
        ...(deps.decrypt ? { decrypt: deps.decrypt } : {}),
      }).call(tool.name, arguments_)
    }
    if (deps.remoteTools) {
      return deps.remoteTools.call(tool.name, arguments_, { runId, approvalId })
    }
    return { content: `未知工具：${tool.name}`, isError: true }
  }
}
