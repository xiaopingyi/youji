import type { AgentTool, ToolExecution } from '@ops-agent/core-agent'
import { listMcpServers, type OpsDatabase } from '@ops-agent/core-db'
import { createMcpClient, createStdioTransport, type McpClient } from '@ops-agent/core-tools'

/** 已启用 MCP Server 的工具注册表：stdio 客户端常驻，按限定名分发调用。 */

export interface McpToolSet {
  tools: AgentTool[]
  call(name: string, args: Record<string, unknown>): Promise<ToolExecution>
  close(): void
}

/** 初始化封顶 10s，避免一个卡住的 Server 拖垮整次运行。 */
const INIT_TIMEOUT_MS = 10_000
const FAILURE_COOLDOWN_MS = 60_000
const failedAt = new Map<string, number>()

function withTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时`)), ms)
    task.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function loadServer(server: {
  id: string
  name: string
  command: string | null
  args: unknown
  allowedTools: unknown
  trustReadonlyAnnotations: boolean | null
  timeoutSeconds: number | null
}): Promise<{ server: { name: string }; client: McpClient; tools: AgentTool[] }> {
  const transport = createStdioTransport({
    command: server.command ?? '',
    args: (server.args as string[] | null) ?? [],
  })
  const client = createMcpClient({
    serverName: server.name,
    transport,
    timeoutMs: Math.max(1, Number(server.timeoutSeconds ?? 20)) * 1000,
  })
  try {
    await withTimeout(client.initialize(), INIT_TIMEOUT_MS, `MCP ${server.name} 初始化`)
    const infos = await withTimeout(
      client.listTools(),
      INIT_TIMEOUT_MS,
      `MCP ${server.name} 工具列表`,
    )
    const allowed = new Set((server.allowedTools as string[] | null) ?? [])
    const tools: AgentTool[] = []
    for (const info of infos) {
      if (allowed.size > 0 && !allowed.has(info.originalName)) continue
      const readOnly = info.readOnlyHint && server.trustReadonlyAnnotations !== false
      tools.push({
        name: info.name,
        description: info.description || `MCP ${server.name} / ${info.originalName}`,
        parameters: info.inputSchema,
        read_only: readOnly,
        destructive: false,
        requires_approval: !readOnly,
        executor: 'server',
      })
    }
    return { server: { name: server.name }, client, tools }
  } catch (error) {
    client.close()
    throw error
  }
}

export async function loadMcpTools(db: OpsDatabase): Promise<McpToolSet> {
  const clientsByServer = new Map<string, McpClient>()
  const tools: AgentTool[] = []

  const now = Date.now()
  const servers = listMcpServers(db).filter(
    (server) =>
      server.enabled &&
      server.command &&
      now - (failedAt.get(server.id) ?? 0) > FAILURE_COOLDOWN_MS,
  )
  const loaded = await Promise.allSettled(servers.map((server) => loadServer(server)))
  loaded.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      clientsByServer.set(result.value.server.name, result.value.client)
      tools.push(...result.value.tools)
      return
    }
    failedAt.set(servers[index]!.id, Date.now())
  })

  return {
    tools,
    async call(name, args) {
      const match = /^mcp__(.+?)__(.+)$/.exec(name)
      const serverName = match?.[1] ?? ''
      const client = clientsByServer.get(serverName)
      if (!client) return { content: `MCP 服务未就绪：${serverName}`, isError: true }
      try {
        const result = await client.callTool(name, args)
        return { content: result.content, isError: result.isError }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    },
    close() {
      for (const client of clientsByServer.values()) {
        try {
          client.close()
        } catch {
          // 已关闭时忽略。
        }
      }
      clientsByServer.clear()
    },
  }
}
