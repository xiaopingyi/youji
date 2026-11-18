export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  /** 模型给出的参数不是合法 JSON 时保留原文，由循环作为工具错误回填。 */
  invalidArguments?: string
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: ToolCall[]
  tool_call_id?: string
  name?: string
}

export interface ChatUsage {
  inputTokens: number
  outputTokens: number
}

export interface ChatRequest {
  messages: ChatMessage[]
  tools?: AgentTool[]
  maxOutputTokens?: number
  temperature?: number
  signal?: AbortSignal
}

export interface ChatResponse {
  content: string | null
  thinking?: string | null
  toolCalls: ToolCall[]
  usage: ChatUsage
  finishReason?: string
}

export interface ModelClient {
  chat(request: ChatRequest): Promise<ChatResponse>
}

export interface AgentTool {
  name: string
  description?: string
  parameters?: Record<string, unknown>
  read_only?: boolean
  destructive?: boolean
  requires_approval?: boolean
  /** 显式覆盖“写工具默认每次审批”的判定；内部低风险写入可设 false。 */
  always_ask?: boolean
  executor?: 'server' | 'client'
  /** 工具来源；mcp/custom_http 等第三方来源的返回内容视为不可信。 */
  source?: 'builtin' | 'mcp' | 'custom_http'
}

export interface ToolExecution {
  content: string
  isError?: boolean
}

export interface GateVerdict {
  effect: 'allow' | 'ask' | 'deny'
  code: string
  reason: string
}

export interface AgentEvent {
  kind: string
  payload: Record<string, unknown>
}

export interface AgentLoopOptions {
  model: ModelClient
  tools: AgentTool[]
  callTool: (tool: AgentTool, arguments_: Record<string, unknown>) => Promise<ToolExecution>
  evaluate?: (tool: AgentTool, arguments_: Record<string, unknown>) => GateVerdict
  messages: ChatMessage[]
  maxSteps?: number
  maxTotalTokens?: number
  maxActiveSeconds?: number
  maxToolCalls?: number
  maxCostUsd?: number
  pricing?: { inputPricePerMillion: number; outputPricePerMillion: number }
  /** 工具结果入上下文前的加工（大结果折叠为 ref）。 */
  transformToolResult?: (input: {
    toolName: string
    callId: string
    content: string
    isError: boolean
  }) => string
  /** 每轮调用前合并动态发现的工具（如 search_tools 命中）。 */
  dynamicTools?: () => AgentTool[]
  /** 每轮调用模型前按预算整理消息；返回新数组时原地替换当前上下文。 */
  prepareMessages?: (messages: ChatMessage[]) => Promise<ChatMessage[] | undefined>
  /** 工具调用参数归一化：例如会话只选定一台主机时自动补全 host。 */
  normalizeArguments?: (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ) => Record<string, unknown>
  /** 每轮调用前注入相关记忆/历史附件；返回新数组时原地替换当前上下文。 */
  enrichMessages?: (
    messages: ChatMessage[],
    meta: { step: number; toolCalls: number },
  ) => Promise<ChatMessage[] | undefined>
  onEvent?: (event: AgentEvent) => void
  /** 每次模型调用成功后回调，用于落 usage 记录。 */
  onUsage?: (usage: ChatUsage, latencyMs: number) => void
  /** 审批恢复时沿用本次运行已消耗的用量，预算不因恢复而归零。 */
  baseline?: { usage: ChatUsage; steps: number; toolCalls: number; costUsd: number }
  /** 退避等待的实现，测试可替换。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  signal?: AbortSignal
}

export interface AgentLoopResult {
  content: string | null
  steps: number
  toolCalls: number
  usage: ChatUsage
  stoppedReason:
    | 'answer'
    | 'approval_required'
    | 'client_tool_required'
    | 'tool_denied'
    | 'budget_exceeded'
    | 'max_steps'
    | 'error'
  error?: string
}

export const DEFAULT_MAX_STEPS = 100
export const DEFAULT_MAX_TOKENS = 200_000
