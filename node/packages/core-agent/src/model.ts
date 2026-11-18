import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ChatUsage,
  ModelClient,
  ToolCall,
} from './types'

export class ModelRequestError extends Error {
  readonly status?: number
  readonly code?: string
  /** 服务端 Retry-After 指定的等待时间。 */
  readonly retryAfterMs?: number

  constructor(
    message: string,
    options: { status?: number; code?: string; retryAfterMs?: number } = {},
  ) {
    super(message)
    this.name = 'ModelRequestError'
    this.status = options.status
    this.code = options.code
    this.retryAfterMs = options.retryAfterMs
  }
}

export interface OpenAIClientOptions {
  baseUrl: string
  model: string
  apiKey?: string
  fetchImpl?: typeof fetch
  reasoningEffort?: string
  /** 思考预算；OpenAI 协议作为扩展字段发送，Anthropic 协议开启 extended thinking。 */
  reasoningBudgetTokens?: number
  extraBody?: Record<string, unknown>
  /** 单次请求总时长上限；0 表示流式不限（由空闲超时兜底），非流式默认 10 分钟。 */
  timeoutMs?: number
  /** 发出请求到收到响应头的上限。 */
  connectTimeoutMs?: number
  /** 流式响应两次数据之间允许的最长静默。 */
  idleTimeoutMs?: number
}

const DEFAULT_CHAT_TIMEOUT_MS = 600_000
const DEFAULT_CONNECT_TIMEOUT_MS = 60_000
const DEFAULT_IDLE_TIMEOUT_MS = 180_000

export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

/** 为一次请求组合取消、总时长、连接与空闲超时；超时以 ModelRequestError 作为中止原因。 */
function requestTimers(
  request: ChatRequest,
  options: { totalMs: number; connectMs: number; idleMs: number },
) {
  const controller = new AbortController()
  const signals: AbortSignal[] = [controller.signal]
  if (request.signal) signals.push(request.signal)
  let timer: ReturnType<typeof setTimeout> | null = null
  let total: ReturnType<typeof setTimeout> | null = null
  const fail = (message: string, code: string) => {
    if (!controller.signal.aborted) controller.abort(new ModelRequestError(message, { code }))
  }
  const arm = (ms: number, message: string, code: string) => {
    if (timer) clearTimeout(timer)
    timer = ms > 0 ? setTimeout(() => fail(message, code), ms) : null
  }
  if (options.totalMs > 0) {
    total = setTimeout(
      () => fail(`模型请求超过 ${Math.round(options.totalMs / 1000)} 秒未完成`, 'request_timeout'),
      options.totalMs,
    )
  }
  arm(
    options.connectMs,
    `模型服务 ${Math.round(options.connectMs / 1000)} 秒内没有响应`,
    'connect_timeout',
  )
  return {
    signal: signals.length === 1 ? controller.signal : AbortSignal.any(signals),
    /** 收到响应头或新数据后重置为空闲计时。 */
    touch: () =>
      arm(
        options.idleMs,
        `模型流式输出已静默 ${Math.round(options.idleMs / 1000)} 秒`,
        'stream_idle_timeout',
      ),
    /** 把内部超时的中止原因还原成明确的错误。 */
    rethrow: (error: unknown): never => {
      if (controller.signal.aborted && !request.signal?.aborted) throw controller.signal.reason
      throw error
    },
    done: () => {
      if (timer) clearTimeout(timer)
      if (total) clearTimeout(total)
    },
  }
}

interface RawToolCall {
  id?: string
  index?: number
  function?: { name?: string; arguments?: string }
}

interface RawChoice {
  message?: {
    content?: string | null
    reasoning_content?: string | null
    reasoning?: string | null
    tool_calls?: RawToolCall[]
  }
  finish_reason?: string
}

interface RawCompletion {
  choices?: RawChoice[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

function endpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`
}

function toolCall(id: string, name: string, raw: string | undefined): ToolCall {
  if (!raw || !raw.trim()) return { id, name, arguments: {} }
  try {
    const parsed = JSON.parse(raw)
    return { id, name, arguments: parsed && typeof parsed === 'object' ? parsed : {} }
  } catch {
    return { id, name, arguments: {}, invalidArguments: raw }
  }
}

function parseToolCalls(raw: RawToolCall[] | undefined): ToolCall[] {
  return (raw ?? []).map((item, index) =>
    toolCall(String(item.id ?? `call_${index}`), String(item.function?.name ?? ''), item.function?.arguments),
  )
}

function parseUsage(raw: RawCompletion['usage']): ChatUsage {
  return {
    inputTokens: Number(raw?.prompt_tokens ?? 0),
    outputTokens: Number(raw?.completion_tokens ?? 0),
  }
}

function messagePayload(message: ChatMessage): Record<string, unknown> {
  const payload: Record<string, unknown> = { role: message.role, content: message.content }
  if (message.tool_calls?.length) {
    payload.tool_calls = message.tool_calls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    }))
  }
  if (message.tool_call_id) payload.tool_call_id = message.tool_call_id
  if (message.name) payload.name = message.name
  return payload
}

function buildBody(
  request: ChatRequest,
  options: OpenAIClientOptions,
  stream: boolean,
  includeUsage = false,
): Record<string, unknown> {
  return {
    model: options.model,
    messages: request.messages.map(messagePayload),
    ...(request.tools?.length
      ? {
          tools: request.tools.map((tool) => ({
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description ?? '',
              parameters: tool.parameters ?? { type: 'object', properties: {} },
            },
          })),
        }
      : {}),
    ...(request.maxOutputTokens ? { max_tokens: request.maxOutputTokens } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
    stream,
    ...(stream && includeUsage ? { stream_options: { include_usage: true } } : {}),
    ...((options.reasoningBudgetTokens ?? 0) > 0
      ? { reasoning_budget_tokens: options.reasoningBudgetTokens }
      : {}),
    ...(options.extraBody ?? {}),
  }
}

async function errorFrom(response: Response): Promise<ModelRequestError> {
  let detail = ''
  try {
    detail = (await response.text()).slice(0, 500)
  } catch {
    detail = ''
  }
  const code =
    response.status === 401
      ? 'unauthorized'
      : response.status === 429
        ? 'rate_limited'
        : response.status >= 500
          ? 'upstream_error'
          : 'request_failed'
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
  return new ModelRequestError(`模型请求失败（${response.status}）${detail ? `：${detail}` : ''}`, {
    status: response.status,
    code,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  })
}

export interface StreamingClient extends ModelClient {
  chatStream(
    request: ChatRequest,
    onDelta: (delta: { content?: string; thinking?: string }) => void,
  ): Promise<ChatResponse>
}

export function createOpenAIClient(options: OpenAIClientOptions): StreamingClient {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 0
  const connectMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const idleMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  // 部分 OpenAI 兼容网关不认 stream_options；被拒一次后本客户端不再发送。
  let includeUsage = true

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`

  async function chat(request: ChatRequest): Promise<ChatResponse> {
    const timers = requestTimers(request, {
      totalMs: timeoutMs || DEFAULT_CHAT_TIMEOUT_MS,
      connectMs: 0,
      idleMs: 0,
    })
    try {
      const response = await fetchImpl(endpoint(options.baseUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify(buildBody(request, options, false)),
        signal: timers.signal,
      })
      if (!response.ok) throw await errorFrom(response)
      const payload = (await response.json()) as RawCompletion
      const choice = payload.choices?.[0]
      const message = choice?.message
      return {
        content: message?.content ?? null,
        thinking: message?.reasoning_content ?? message?.reasoning ?? null,
        toolCalls: parseToolCalls(message?.tool_calls),
        usage: parseUsage(payload.usage),
        finishReason: choice?.finish_reason,
      }
    } catch (error) {
      return timers.rethrow(error)
    } finally {
      timers.done()
    }
  }

  async function openStream(request: ChatRequest, timers: ReturnType<typeof requestTimers>) {
    const send = () =>
      fetchImpl(endpoint(options.baseUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify(buildBody(request, options, true, includeUsage)),
        signal: timers.signal,
      })
    let response = await send()
    if (!response.ok && includeUsage && response.status === 400) {
      const error = await errorFrom(response)
      if (!/stream_options|include_usage/i.test(error.message)) throw error
      includeUsage = false
      response = await send()
    }
    if (!response.ok) throw await errorFrom(response)
    return response
  }

  async function chatStream(
    request: ChatRequest,
    onDelta: (delta: { content?: string; thinking?: string }) => void,
  ): Promise<ChatResponse> {
    const timers = requestTimers(request, { totalMs: timeoutMs, connectMs, idleMs })
    try {
      const response = await openStream(request, timers)
      timers.touch()
      return await readOpenAIStream(response, onDelta, timers.touch)
    } catch (error) {
      return timers.rethrow(error)
    } finally {
      timers.done()
    }
  }

  return { chat, chatStream }
}

async function readOpenAIStream(
  response: Response,
  onDelta: (delta: { content?: string; thinking?: string }) => void,
  touch: () => void,
): Promise<ChatResponse> {
  {
    const reader = response.body?.getReader()
    if (!reader) throw new ModelRequestError('模型没有返回流式响应', { code: 'empty_stream' })

    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    let thinking = ''
    const calls = new Map<number, { id: string; name: string; arguments: string }>()
    let finishReason: string | undefined
    const usage: ChatUsage = { inputTokens: 0, outputTokens: 0 }

    const handleLine = (line: string): void => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) return
      const data = trimmed.slice(5).trim()
      if (!data || data === '[DONE]') return
      let chunk: {
        choices?: Array<{
          delta?: {
            content?: string
            reasoning_content?: string
            reasoning?: string
            tool_calls?: RawToolCall[]
          }
          finish_reason?: string
        }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }
      try {
        chunk = JSON.parse(data)
      } catch {
        return
      }
      if (chunk.usage) {
        usage.inputTokens = Number(chunk.usage.prompt_tokens ?? usage.inputTokens)
        usage.outputTokens = Number(chunk.usage.completion_tokens ?? usage.outputTokens)
      }
      const choice = chunk.choices?.[0]
      if (!choice) return
      const delta = choice.delta ?? {}
      if (delta.content) {
        content += delta.content
        onDelta({ content: delta.content })
      }
      const reasoning = delta.reasoning_content ?? delta.reasoning
      if (reasoning) {
        thinking += reasoning
        // 事件契约是“到目前为止的全文”，历史折叠只保留最后一条快照。
        onDelta({ thinking })
      }
      for (const item of delta.tool_calls ?? []) {
        const index = Number(item.index ?? calls.size)
        const current = calls.get(index) ?? { id: '', name: '', arguments: '' }
        if (item.id) current.id = item.id
        if (item.function?.name) current.name = item.function.name
        if (item.function?.arguments) current.arguments += item.function.arguments
        calls.set(index, current)
      }
      if (choice.finish_reason) finishReason = choice.finish_reason
    }

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      touch()
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        handleLine(buffer.slice(0, index))
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
      }
    }
    if (buffer) handleLine(buffer)

    const toolCalls: ToolCall[] = [...calls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, value], index) => toolCall(value.id || `call_${index}`, value.name, value.arguments))

    return {
      content: content || null,
      thinking: thinking || null,
      toolCalls,
      usage,
      finishReason,
    }
  }
}

export interface AnthropicClientOptions extends OpenAIClientOptions {
  anthropicVersion?: string
  maxOutputTokens?: number
}

interface AnthropicTextBlock {
  type: 'text'
  text?: string
}
interface AnthropicThinkingBlock {
  type: 'thinking'
  thinking?: string
}
interface AnthropicToolUseBlock {
  type: 'tool_use'
  id?: string
  name?: string
  input?: Record<string, unknown>
}
type AnthropicBlock = AnthropicTextBlock | AnthropicThinkingBlock | AnthropicToolUseBlock

interface AnthropicResponse {
  content?: AnthropicBlock[]
  stop_reason?: string
  usage?: { input_tokens?: number; output_tokens?: number }
}

const ANTHROPIC_STOP_REASONS: Record<string, string> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  tool_use: 'tool_calls',
  max_tokens: 'length',
  pause_turn: 'stop',
  refusal: 'content_filter',
}

function anthropicEndpoint(baseUrl: string): string {
  const base = (baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '')
  return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
}

function anthropicText(content: AnthropicBlock[] | undefined): string {
  return (content ?? [])
    .filter((block): block is AnthropicTextBlock => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
}

function anthropicThinking(content: AnthropicBlock[] | undefined): string {
  return (content ?? [])
    .filter((block): block is AnthropicThinkingBlock => block.type === 'thinking')
    .map((block) => block.thinking ?? '')
    .join('')
}

type AnthropicMessage = { role: 'user' | 'assistant'; content: unknown }

function mergeSameRole(messages: AnthropicMessage[]): AnthropicMessage[] {
  const merged: AnthropicMessage[] = []
  for (const message of messages) {
    const previous = merged[merged.length - 1]
    if (previous && previous.role === message.role) {
      const before = previous.content
      const after = message.content
      if (typeof before === 'string' && typeof after === 'string') {
        previous.content = `${before}\n${after}`
      } else {
        previous.content = [
          ...(typeof before === 'string'
            ? [{ type: 'text', text: before }]
            : (before as unknown[])),
          ...(typeof after === 'string' ? [{ type: 'text', text: after }] : (after as unknown[])),
        ]
      }
      continue
    }
    merged.push({ role: message.role, content: message.content })
  }
  return merged
}

function anthropicMessages(messages: ChatMessage[]): {
  system: string
  messages: AnthropicMessage[]
} {
  const system: string[] = []
  const converted: AnthropicMessage[] = []
  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content) system.push(message.content)
      continue
    }
    if (message.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: message.tool_call_id ?? '',
        content: message.content ?? '',
      }
      const previous = converted[converted.length - 1]
      if (
        previous &&
        previous.role === 'user' &&
        Array.isArray(previous.content) &&
        previous.content.every(
          (item) =>
            item && typeof item === 'object' && (item as { type?: string }).type === 'tool_result',
        )
      ) {
        ;(previous.content as unknown[]).push(block)
      } else {
        converted.push({ role: 'user', content: [block] })
      }
      continue
    }
    if (message.role === 'assistant') {
      const blocks: unknown[] = []
      if (message.content) blocks.push({ type: 'text', text: message.content })
      for (const call of message.tool_calls ?? []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments ?? {} })
      }
      if (blocks.length > 0) converted.push({ role: 'assistant', content: blocks })
      continue
    }
    if (message.content) converted.push({ role: 'user', content: message.content })
  }
  return { system: system.join('\n\n'), messages: mergeSameRole(converted) }
}

function anthropicTools(tools: ChatRequest['tools']): Array<Record<string, unknown>> {
  return (tools ?? []).map((tool) => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    input_schema: tool.parameters ?? { type: 'object', properties: {} },
  }))
}

const ANTHROPIC_EFFORT_BUDGETS: Record<string, number> = {
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
}

function anthropicBody(
  request: ChatRequest,
  options: AnthropicClientOptions,
): Record<string, unknown> {
  const converted = anthropicMessages(request.messages)
  const maxTokens = Math.max(1, request.maxOutputTokens ?? options.maxOutputTokens ?? 4096)
  const payload: Record<string, unknown> = {
    model: options.model,
    max_tokens: maxTokens,
    messages: converted.messages,
  }
  if (converted.system) payload.system = converted.system
  if (request.temperature !== undefined) payload.temperature = request.temperature
  const tools = anthropicTools(request.tools)
  if (tools.length > 0) payload.tools = tools
  if (options.extraBody) Object.assign(payload, options.extraBody)
  const explicit = Number(options.reasoningBudgetTokens ?? 0)
  let budget =
    explicit > 0
      ? explicit
      : (ANTHROPIC_EFFORT_BUDGETS[String(options.reasoningEffort ?? '').toLowerCase()] ?? 0)
  // 强度档位按输出上限收敛，避免把 max_tokens 顶到模型上限之外。
  if (budget > 0 && explicit <= 0 && maxTokens > 1024) budget = Math.min(budget, maxTokens - 1024)
  if (budget > 0 && !('thinking' in payload)) {
    payload.thinking = { type: 'enabled', budget_tokens: budget }
  }
  const thinking = payload.thinking as { type?: string } | undefined
  if (thinking?.type === 'enabled') {
    payload.max_tokens = Math.max(Number(payload.max_tokens), budget > 0 ? budget + 1024 : 1024)
    // Anthropic 扩展思考只接受 temperature=1。
    if (payload.temperature !== undefined && payload.temperature !== 1) payload.temperature = 1
  }
  return payload
}

function anthropicResponse(payload: AnthropicResponse): ChatResponse {
  const blocks = payload.content ?? []
  const toolCalls: ToolCall[] = blocks
    .filter((block): block is AnthropicToolUseBlock => block.type === 'tool_use')
    .map((block, index) => ({
      id: String(block.id ?? `call_${index}`),
      name: String(block.name ?? ''),
      arguments: block.input ?? {},
    }))
  return {
    content: anthropicText(blocks) || null,
    thinking: anthropicThinking(blocks) || null,
    toolCalls,
    usage: {
      inputTokens: Number(payload.usage?.input_tokens ?? 0),
      outputTokens: Number(payload.usage?.output_tokens ?? 0),
    },
    finishReason: ANTHROPIC_STOP_REASONS[String(payload.stop_reason ?? '')] ?? 'stop',
  }
}

async function anthropicErrorFrom(response: Response): Promise<ModelRequestError> {
  let detail = ''
  try {
    const text = await response.text()
    try {
      const body = JSON.parse(text) as { error?: { message?: string }; message?: string }
      detail = String(body.error?.message ?? body.message ?? text)
    } catch {
      detail = text
    }
  } catch {
    detail = ''
  }
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
  return new ModelRequestError(
    `模型请求失败（${response.status}）${detail ? `：${detail.slice(0, 500)}` : ''}`,
    {
      status: response.status,
      code:
        response.status === 429
          ? 'rate_limited'
          : response.status >= 500
            ? 'upstream_error'
            : 'model_request_failed',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    },
  )
}

export function createAnthropicClient(options: AnthropicClientOptions): StreamingClient {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 0
  const connectMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const idleMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'anthropic-version': options.anthropicVersion ?? '2023-06-01',
  }
  if (options.apiKey) headers['x-api-key'] = options.apiKey

  async function chat(request: ChatRequest): Promise<ChatResponse> {
    const timers = requestTimers(request, {
      totalMs: timeoutMs || DEFAULT_CHAT_TIMEOUT_MS,
      connectMs: 0,
      idleMs: 0,
    })
    try {
      const response = await fetchImpl(anthropicEndpoint(options.baseUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify(anthropicBody(request, options)),
        signal: timers.signal,
      })
      if (!response.ok) throw await anthropicErrorFrom(response)
      return anthropicResponse((await response.json()) as AnthropicResponse)
    } catch (error) {
      return timers.rethrow(error)
    } finally {
      timers.done()
    }
  }

  async function chatStream(
    request: ChatRequest,
    onDelta: (delta: { content?: string; thinking?: string }) => void,
  ): Promise<ChatResponse> {
    const timers = requestTimers(request, { totalMs: timeoutMs, connectMs, idleMs })
    try {
      const response = await fetchImpl(anthropicEndpoint(options.baseUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...anthropicBody(request, options), stream: true }),
        signal: timers.signal,
      })
      if (!response.ok) throw await anthropicErrorFrom(response)
      timers.touch()
      return await readAnthropicStream(response, onDelta, timers.touch)
    } catch (error) {
      return timers.rethrow(error)
    } finally {
      timers.done()
    }
  }

  return { chat, chatStream }
}

async function readAnthropicStream(
  response: Response,
  onDelta: (delta: { content?: string; thinking?: string }) => void,
  touch: () => void,
): Promise<ChatResponse> {
  {
    const reader = response.body?.getReader()
    if (!reader) throw new ModelRequestError('模型没有返回流式响应', { code: 'empty_stream' })
    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    let thinking = ''
    let finishReason = 'stop'
    let inputTokens = 0
    let outputTokens = 0
    const tools = new Map<number, { id: string; name: string; arguments: string }>()
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      touch()
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (!raw || raw === '[DONE]') continue
        let event: Record<string, unknown>
        try {
          event = JSON.parse(raw) as Record<string, unknown>
        } catch {
          continue
        }
        const kind = String(event.type ?? '')
        if (kind === 'message_start') {
          const message = (event.message ?? {}) as AnthropicResponse
          inputTokens = Number(message.usage?.input_tokens ?? 0)
        } else if (kind === 'content_block_start') {
          const index = Number(event.index ?? 0)
          const block = (event.content_block ?? {}) as AnthropicToolUseBlock
          if (block.type === 'tool_use') {
            tools.set(index, {
              id: String(block.id ?? `call_${index}`),
              name: String(block.name ?? ''),
              arguments: '',
            })
          }
        } else if (kind === 'content_block_delta') {
          const index = Number(event.index ?? 0)
          const delta = (event.delta ?? {}) as Record<string, unknown>
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            content += delta.text
            onDelta({ content: delta.text })
          } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            thinking += delta.thinking
            onDelta({ thinking })
          } else if (delta.type === 'input_json_delta') {
            const tool = tools.get(index)
            if (tool && typeof delta.partial_json === 'string') tool.arguments += delta.partial_json
          }
        } else if (kind === 'message_delta') {
          const usage = (event.usage ?? {}) as { output_tokens?: number }
          outputTokens = Number(usage.output_tokens ?? outputTokens)
          const stop = String(
            (event.delta as { stop_reason?: string } | undefined)?.stop_reason ?? '',
          )
          if (stop) finishReason = ANTHROPIC_STOP_REASONS[stop] ?? 'stop'
        }
      }
    }
    return {
      content: content || null,
      thinking: thinking || null,
      toolCalls: [...tools.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, tool]) => toolCall(tool.id, tool.name, tool.arguments)),
      usage: { inputTokens, outputTokens },
      finishReason,
    }
  }
}

export function createModelClient(
  options: AnthropicClientOptions & { protocol?: string },
): StreamingClient {
  return options.protocol === 'anthropic'
    ? createAnthropicClient(options)
    : createOpenAIClient(options)
}
