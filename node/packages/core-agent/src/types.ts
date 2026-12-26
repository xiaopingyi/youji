export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  /** 模型给出的参数不是合法 JSON 时保留原文，由循环作为工具错误回填。 */
  invalidArguments?: string
}

export type ThinkingBlock =
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'redacted_thinking'; data: string }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: ToolCall[]
  tool_call_id?: string
  name?: string
  /** Anthropic Extended Thinking 原始思考块（含 signature / redacted_thinking），多轮工具调用必须原样回传。 */
  thinking_blocks?: ThinkingBlock[]
  /** 内部来源标识；模型协议只序列化消息内容字段。 */
  sourceEventId?: number | null
  toolResultIsError?: boolean
}

export interface ChatUsage {
  inputTokens: number
  outputTokens: number
  /** 命中 Prompt Cache 的输入 token 数（Anthropic cache_read / OpenAI cached_tokens）。 */
  cachedInputTokens?: number
  /** 写入 Prompt Cache 的输入 token 数（Anthropic cache_creation_input_tokens）。 */
  cacheCreationTokens?: number
}

export interface ChatRequest {
  messages: ChatMessage[]
  tools?: AgentTool[]
  maxOutputTokens?: number
  temperature?: number
  signal?: AbortSignal
  answerOnly?: boolean
}

export interface ChatResponse {
  content: string | null
  thinking?: string | null
  thinkingBlocks?: ThinkingBlock[]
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
  /** 工具内容可信度声明；标注 untrusted 的内置工具（如容器/K8s 日志）同样触发不可信边界。 */
  content_trust?: 'trusted' | 'untrusted'
  /** 实际执行定义（如自定义 HTTP 的 method/url）的摘要；审批与租约据此锁定定义。 */
  config_digest?: string
}

export interface ToolExecution {
  content: string
  isError?: boolean
  executed?: boolean
  errorCode?: string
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

export type ToolCallState =
  | 'pending'
  | 'blocked'
  | 'waiting_approval'
  | 'waiting_client'
  | 'running'
  | 'completed'
  | 'unknown'

export interface ToolBatchStore {
  start(calls: ToolCall[], messages: ChatMessage[]): void
  update(
    call: ToolCall,
    state: ToolCallState,
    messages: ChatMessage[],
    fingerprint?: string,
    dependsOn?: string,
  ): void
  snapshot(): {
    messages: ChatMessage[]
    pending: Array<{ call: ToolCall; fingerprint?: string; dependsOn?: string }>
    uncertain: boolean
  } | null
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
  batchStore?: ToolBatchStore
  initialToolCalls?: Array<{ call: ToolCall; fingerprint?: string; dependsOn?: string }>
  maxParallelTools?: number
  resourceKey?: (tool: AgentTool, arguments_: Record<string, unknown>) => string
  contextBudgetTokens?: number
  maxOutputTokens?: number
  completionHint?: () => string | undefined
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
  refreshTools?: () => AgentTool[]
  /** 每轮调用模型前按预算整理消息；返回新数组时原地替换当前上下文。 */
  prepareMessages?: (
    messages: ChatMessage[],
    context?: {
      tools: AgentTool[]
      maxOutputTokens?: number
      /** 准备阶段的模型调用（如自动摘要）必须计入运行用量与预算。 */
      onUsage?: (usage: ChatUsage, latencyMs: number) => void
    },
  ) => Promise<ChatMessage[] | undefined>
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
  /** 审批恢复时沿用本次运行已消耗的用量与活动时长，预算不因恢复而归零。 */
  baseline?: {
    usage: ChatUsage
    steps: number
    toolCalls: number
    costUsd: number
    /** 已累计的活动时长（不含等待审批），恢复后继续在此基础上计时。 */
    activeSeconds?: number
  }
  /** 退避等待的实现，测试可替换。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 运行中实时纠偏队列：每轮模型调用前消费用户追加的纠偏指令并注入上下文。 */
  consumeSteering?: () => string[]
  signal?: AbortSignal
}

export interface AgentLoopResult {
  content: string | null
  steps: number
  toolCalls: number
  usage: ChatUsage
  /** 最终回答的结束原因；length/content_filter 表示回答不完整。 */
  finishReason?: string
  /** 本次运行累计的活动时长（含恢复基线，不含等待审批）。 */
  activeSeconds: number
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
