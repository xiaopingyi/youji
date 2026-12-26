import type { AgentTool, ToolExecution } from '@ops-agent/core-agent'
import type { RemoteAgentTools } from '@ops-agent/core-app'
import type { OpsDatabase } from '@ops-agent/core-db'
import type { createBuiltinTools } from '@ops-agent/core-tools'
import type { OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'

import type { buildConfigTools } from '../config-tools'
import type { buildModelConfigTools } from '../model-config-tools'
import type { McpToolSet } from '../mcp-runtime'

/** 单次工具调用的运行上下文：由 buildRunRuntime 在每次调用时传入。 */
export interface ToolCallContext {
  runId: string | null
  approvalId: string | null
  mcp: McpToolSet | null
}

export type ToolHandler = (
  tool: AgentTool,
  args: Record<string, unknown>,
  ctx: ToolCallContext,
) => Promise<ToolExecution>

/** 处理器共享依赖：对应原先 callTool 闭包捕获的变量，每个 runtime 一份。 */
export interface ToolDeps {
  db: OpsDatabase
  tools: AgentTool[]
  discoveredTools: Map<string, AgentTool>
  builtins: ReturnType<typeof createBuiltinTools>
  configTools: ReturnType<typeof buildConfigTools>
  modelConfigTools?: ReturnType<typeof buildModelConfigTools>
  localToolNames: Set<string>
  workspaceToolNames: Set<string>
  memory?: OpsMemoryRuntime
  remoteTools?: RemoteAgentTools
  decrypt?: (value: string) => string
  scanWorkspace?: (input: {
    workspaceId: string
    servers?: string[]
  }) => Promise<{ id?: unknown; status?: unknown }>
}
