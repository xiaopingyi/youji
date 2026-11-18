export interface McpTransport {
  send(message: unknown): void
  onMessage(handler: (message: unknown) => void): void
  close(): void
}

export interface McpToolInfo {
  name: string
  originalName: string
  serverName: string
  description: string
  inputSchema: Record<string, unknown>
  readOnlyHint: boolean
}

export interface McpCallResult {
  content: string
  isError: boolean
}

export interface McpClientOptions {
  serverName: string
  transport: McpTransport
  timeoutMs?: number
  protocolVersion?: string
}

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface McpClient {
  initialize(): Promise<void>
  listTools(): Promise<McpToolInfo[]>
  callTool(name: string, arguments_: Record<string, unknown>): Promise<McpCallResult>
  close(): void
}

function qualifiedName(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`
}

export function createMcpClient(options: McpClientOptions): McpClient {
  const { serverName, transport } = options
  const timeoutMs = options.timeoutMs ?? 10_000
  const protocolVersion = options.protocolVersion ?? '2024-11-05'
  const pending = new Map<number, Pending>()
  let nextId = 1
  let closed = false

  transport.onMessage((raw) => {
    if (closed) return
    const message = raw as JsonRpcMessage
    if (!message || message.id === undefined || message.id === null) return
    const id = typeof message.id === 'number' ? message.id : Number(message.id)
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    if (message.error) {
      entry.reject(new Error(message.error.message || `MCP 错误 ${message.error.code ?? ''}`))
      return
    }
    entry.resolve(message.result)
  })

  function send(message: Record<string, unknown>): void {
    if (closed) throw new Error('MCP 客户端已关闭')
    transport.send({ jsonrpc: '2.0', ...message })
  }

  function request(method: string, params?: unknown): Promise<unknown> {
    if (closed) return Promise.reject(new Error('MCP 客户端已关闭'))
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP 请求超时：${method}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        send({ id, method, ...(params !== undefined ? { params } : {}) })
      } catch (error) {
        pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  return {
    async initialize() {
      await request('initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'ops-agent', version: '0.1.0' },
      })
      send({ method: 'notifications/initialized' })
    },

    async listTools() {
      const result = (await request('tools/list')) as {
        tools?: Array<{
          name?: string
          description?: string
          inputSchema?: Record<string, unknown>
          annotations?: { readOnlyHint?: boolean }
        }>
      }
      return (result.tools ?? []).map((tool) => {
        const originalName = String(tool.name ?? '')
        return {
          name: qualifiedName(serverName, originalName),
          originalName,
          serverName,
          description: String(tool.description ?? ''),
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
          readOnlyHint: Boolean(tool.annotations?.readOnlyHint),
        }
      })
    },

    async callTool(name, arguments_) {
      const prefix = `mcp__${serverName}__`
      const originalName = name.startsWith(prefix) ? name.slice(prefix.length) : name
      const result = (await request('tools/call', {
        name: originalName,
        arguments: arguments_,
      })) as {
        content?: Array<{ type?: string; text?: string }>
        isError?: boolean
      }
      const content = (result.content ?? [])
        .map((item) => (typeof item.text === 'string' ? item.text : JSON.stringify(item)))
        .join('\n')
      return { content, isError: Boolean(result.isError) }
    },

    close() {
      if (closed) return
      closed = true
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error('MCP 客户端已关闭'))
        pending.delete(id)
      }
      transport.close()
    },
  }
}
