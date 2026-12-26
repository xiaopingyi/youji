import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ChatUsage,
  ModelClient,
  ThinkingBlock,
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
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
  }
}

function endpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`
}

function toolCall(id: string, name: string, raw: string | undefined): ToolCall {
  if (!raw || !raw.trim()) return { id, name, arguments: {} }
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { id, name, arguments: parsed as Record<string, unknown> }
    }
    return { id, name, arguments: {}, invalidArguments: raw }
  } catch {
    return { id, name, arguments: {}, invalidArguments: raw }
  }
}

function parseToolCalls(raw: RawToolCall[] | undefined): ToolCall[] {
  return (raw ?? []).map((item, index) =>
    toolCall(
      String(item.id ?? `call_${index}`),
      String(item.function?.name ?? ''),
      item.function?.arguments,
    ),
  )
}

function parseUsage(raw: RawCompletion['usage']): ChatUsage {
  const cached = Number(raw?.prompt_tokens_details?.cached_tokens ?? 0)
  return {
    inputTokens: Number(raw?.prompt_tokens ?? 0),
    outputTokens: Number(raw?.completion_tokens ?? 0),
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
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

/**
 * 严格的 OpenAI 兼容网关（vLLM、DeepSeek、Qwen、Mistral 等）要求 system 消息只能出现在开头。
 * 中断恢复或上下文压缩注入的非首条 system 消息统一合并到首条 system，避免 400 BadRequestError。
 */
function normalizeOpenAIMessages(messages: ChatMessage[]): ChatMessage[] {
  const systemParts: string[] = []
  const rest: ChatMessage[] = []
  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content?.trim()) systemParts.push(message.content)
      continue
    }
    rest.push(message)
  }
  if (systemParts.length === 0) return rest
  return [{ role: 'system', content: systemParts.join('\n\n') }, ...rest]
}

function buildBody(
  request: ChatRequest,
  options: OpenAIClientOptions,
  stream: boolean,
  includeUsage = false,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: options.model,
    messages: normalizeOpenAIMessages(request.messages).map(messagePayload),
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
    ...(request.maxOutputTokens ? { max_tokens: request.maxOutputTokens } : {}),
  }
  if (request.answerOnly) {
    delete payload.tools
    delete payload.tool_choice
    delete payload.functions
    delete payload.function_call
    delete payload.parallel_tool_calls
    if (
      options.reasoningEffort ||
      (typeof payload.reasoning_effort === 'string' && payload.reasoning_effort)
    ) {
      payload.reasoning_effort = 'low'
    }
    if (
      typeof payload.reasoning_budget_tokens === 'number' &&
      payload.reasoning_budget_tokens > 0
    ) {
      payload.reasoning_budget_tokens = Math.min(payload.reasoning_budget_tokens, 1024)
    }
  }
  return payload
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

interface SSEFrame {
  event: string
  data: string
}

/** 按帧聚合 data 行；兼容 CRLF、跨 chunk 的 UTF-8 和省略末尾空行的网关。 */
async function readSSE(
  response: Response,
  touch: () => void,
  handleFrame: (frame: SSEFrame) => boolean,
): Promise<void> {
  const reader = response.body?.getReader()
  if (!reader) throw new ModelRequestError('模型没有返回流式响应', { code: 'empty_stream' })
  const decoder = new TextDecoder()
  let buffer = ''
  let event = ''
  let data: string[] = []
  let stopped = false
  let ended = false
  const dispatch = () => {
    if (event || data.length) stopped = handleFrame({ event, data: data.join('\n') })
    event = ''
    data = []
  }
  const line = (value: string) => {
    if (!value) return dispatch()
    const colon = value.indexOf(':')
    const field = colon < 0 ? value : value.slice(0, colon)
    let text = colon < 0 ? '' : value.slice(colon + 1)
    if (text.startsWith(' ')) text = text.slice(1)
    if (field === 'event') event = text
    else if (field === 'data') data.push(text)
  }
  const consume = (eof: boolean) => {
    while (!stopped) {
      const index = buffer.search(/[\r\n]/)
      if (index < 0) break
      if (!eof && buffer[index] === '\r' && index === buffer.length - 1) break
      const size = buffer[index] === '\r' && buffer[index + 1] === '\n' ? 2 : 1
      const value = buffer.slice(0, index)
      buffer = buffer.slice(index + size)
      line(value)
    }
    if (eof && !stopped) {
      if (buffer) line(buffer)
      if (!stopped) dispatch()
    }
  }
  try {
    while (!stopped) {
      const { done, value } = await reader.read()
      if (done) {
        ended = true
        buffer += decoder.decode()
        consume(true)
        break
      }
      touch()
      buffer += decoder.decode(value, { stream: true })
      consume(false)
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

const STREAM_ERROR_TYPES: Record<string, { code: string; status: number }> = {
  rate_limit_error: { code: 'rate_limited', status: 429 },
  rate_limit_exceeded: { code: 'rate_limited', status: 429 },
  rate_limited: { code: 'rate_limited', status: 429 },
  overloaded_error: { code: 'upstream_error', status: 529 },
  api_error: { code: 'upstream_error', status: 500 },
  server_error: { code: 'upstream_error', status: 500 },
  internal_server_error: { code: 'upstream_error', status: 500 },
  upstream_error: { code: 'upstream_error', status: 502 },
  timeout_error: { code: 'request_timeout', status: 408 },
  request_timeout: { code: 'request_timeout', status: 408 },
  authentication_error: { code: 'unauthorized', status: 401 },
  invalid_api_key: { code: 'unauthorized', status: 401 },
  unauthorized: { code: 'unauthorized', status: 401 },
  permission_error: { code: 'request_failed', status: 403 },
  invalid_request_error: { code: 'request_failed', status: 400 },
  not_found_error: { code: 'request_failed', status: 404 },
  request_too_large: { code: 'request_failed', status: 413 },
}

function streamErrorFrom(payload: unknown, response: Response): ModelRequestError {
  const body = record(payload)
  const error = record(body.error)
  const rawCode = error.code ?? error.type ?? body.code ?? body.type
  const type = typeof rawCode === 'string' && rawCode !== 'error' ? rawCode : ''
  const mapped =
    STREAM_ERROR_TYPES[type] ?? STREAM_ERROR_TYPES[String(error.type ?? body.type ?? '')]
  const rawStatus = error.status ?? error.status_code ?? body.status ?? body.status_code ?? rawCode
  const numericStatus = Number(rawStatus)
  const explicitStatus =
    Number.isInteger(numericStatus) && numericStatus >= 400 && numericStatus <= 599
      ? numericStatus
      : undefined
  const status = explicitStatus ?? mapped?.status
  let code = mapped?.code ?? (type || 'request_failed')
  // 显式状态优先于 timeout 类型推断，不能把客户端错误变成自动重试。
  if (explicitStatus !== undefined && explicitStatus !== 408 && code === 'request_timeout') {
    code = 'request_failed'
  }
  const detail =
    error.message ??
    body.message ??
    (typeof body.error === 'string' ? body.error : typeof payload === 'string' ? payload : '')
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
  return new ModelRequestError(
    `模型流式请求失败${detail ? `：${String(detail).slice(0, 500)}` : ''}`,
    {
      code,
      ...(status !== undefined ? { status } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    },
  )
}

function streamPayload(frame: SSEFrame, response: Response): Record<string, unknown> | null {
  let payload: unknown
  try {
    payload = JSON.parse(frame.data)
  } catch {
    if (frame.event === 'error') throw streamErrorFrom(frame.data, response)
    if (!frame.data.trim()) return null
    throw new ModelRequestError('模型流式响应包含无效数据帧', { code: 'invalid_stream' })
  }
  const body = record(payload)
  if (frame.event === 'error' || body.type === 'error' || 'error' in body) {
    throw streamErrorFrom(payload, response)
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ModelRequestError('模型流式响应包含无效数据帧', { code: 'invalid_stream' })
  }
  return body
}

const OPENAI_FINISH_REASONS = new Set([
  'stop',
  'length',
  'tool_calls',
  'content_filter',
  'function_call',
])

async function readOpenAIStream(
  response: Response,
  onDelta: (delta: { content?: string; thinking?: string }) => void,
  touch: () => void,
): Promise<ChatResponse> {
  let content = ''
  let thinking = ''
  const calls = new Map<number, { id: string; name: string; arguments: string }>()
  let finishReason: string | undefined
  let completed = false
  let received = false
  const usage: ChatUsage = { inputTokens: 0, outputTokens: 0 }

  await readSSE(response, touch, (frame) => {
    if (frame.event !== 'error' && frame.data.trim() === '[DONE]') {
      completed = true
      return true
    }
    const payload = streamPayload(frame, response)
    if (!payload) return false
    received = true
    const chunk = payload as {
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
    if (chunk.usage) {
      usage.inputTokens = Number(chunk.usage.prompt_tokens ?? usage.inputTokens)
      usage.outputTokens = Number(chunk.usage.completion_tokens ?? usage.outputTokens)
    }
    const choice = chunk.choices?.[0]
    if (!choice) return false
    const delta = choice.delta ?? {}
    if (
      OPENAI_FINISH_REASONS.has(finishReason ?? '') &&
      (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls?.length)
    ) {
      throw new ModelRequestError('模型在完成信号后继续返回输出', { code: 'invalid_stream' })
    }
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
      const index =
        item.index !== undefined
          ? Number(item.index)
          : !item.id && calls.size > 0
            ? Math.max(...calls.keys())
            : calls.size
      const current = calls.get(index) ?? { id: '', name: '', arguments: '' }
      if (item.id) current.id = item.id
      if (item.function?.name) {
        current.name =
          current.name && item.function.name !== current.name
            ? `${current.name}${item.function.name}`
            : item.function.name
      }
      if (item.function?.arguments) current.arguments += item.function.arguments
      calls.set(index, current)
    }
    if (choice.finish_reason) finishReason = choice.finish_reason
    return false
  })
  // 兼容省略 [DONE] 的网关，但 finish_reason 后仍读取 usage/error，不能提前成功。
  if (!completed && !OPENAI_FINISH_REASONS.has(finishReason ?? '')) {
    throw new ModelRequestError('模型流式响应未完整结束', {
      code: received ? 'incomplete_stream' : 'empty_stream',
    })
  }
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

export interface AnthropicClientOptions extends OpenAIClientOptions {
  anthropicVersion?: string
  maxOutputTokens?: number
  /** 默认启用 Anthropic ephemeral Prompt Caching 断点（系统提示词、工具列表、历史前缀）。 */
  promptCaching?: boolean
}

interface AnthropicTextBlock {
  type: 'text'
  text?: string
}
interface AnthropicThinkingBlock {
  type: 'thinking'
  thinking?: string
  signature?: string
}
interface AnthropicRedactedThinkingBlock {
  type: 'redacted_thinking'
  data?: string
}
interface AnthropicToolUseBlock {
  type: 'tool_use'
  id?: string
  name?: string
  input?: Record<string, unknown>
}
type AnthropicBlock =
  | AnthropicTextBlock
  | AnthropicThinkingBlock
  | AnthropicRedactedThinkingBlock
  | AnthropicToolUseBlock

interface AnthropicResponse {
  content?: AnthropicBlock[]
  stop_reason?: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
  }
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
      for (const block of message.thinking_blocks ?? []) {
        if (block.type === 'thinking') {
          blocks.push({
            type: 'thinking',
            thinking: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
          })
        } else if (block.type === 'redacted_thinking') {
          blocks.push({ type: 'redacted_thinking', data: block.data })
        }
      }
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

const EPHEMERAL_CACHE = { type: 'ephemeral' } as const
const PROMPT_CACHE_MIN_SYSTEM_CHARS = 1024

function applyMessageCacheBreakpoint(messages: AnthropicMessage[]): AnthropicMessage[] {
  if (messages.length < 3) return messages
  const targetIndex = messages.length - 2
  const target = messages[targetIndex]!
  const cloned = [...messages]
  if (typeof target.content === 'string') {
    cloned[targetIndex] = {
      ...target,
      content: [{ type: 'text', text: target.content, cache_control: EPHEMERAL_CACHE }],
    }
    return cloned
  }
  if (Array.isArray(target.content) && target.content.length > 0) {
    const blocks = [...target.content]
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const block = blocks[i] as Record<string, unknown> | null
      if (!block || typeof block !== 'object') continue
      if (block.type === 'thinking' || block.type === 'redacted_thinking') continue
      blocks[i] = { ...block, cache_control: EPHEMERAL_CACHE }
      cloned[targetIndex] = { ...target, content: blocks }
      return cloned
    }
  }
  return messages
}

function anthropicBody(
  request: ChatRequest,
  options: AnthropicClientOptions,
): Record<string, unknown> {
  const cachingEnabled = options.promptCaching !== false
  const converted = anthropicMessages(request.messages)
  const maxTokens = Math.max(1, request.maxOutputTokens ?? options.maxOutputTokens ?? 4096)
  const payload: Record<string, unknown> = {
    model: options.model,
    max_tokens: maxTokens,
    messages: cachingEnabled ? applyMessageCacheBreakpoint(converted.messages) : converted.messages,
  }
  if (converted.system) {
    payload.system =
      cachingEnabled && converted.system.length >= PROMPT_CACHE_MIN_SYSTEM_CHARS
        ? [{ type: 'text', text: converted.system, cache_control: EPHEMERAL_CACHE }]
        : converted.system
  }
  if (request.temperature !== undefined) payload.temperature = request.temperature
  const tools = anthropicTools(request.tools)
  if (tools.length > 0) {
    if (cachingEnabled) {
      tools[tools.length - 1] = { ...tools[tools.length - 1]!, cache_control: EPHEMERAL_CACHE }
    }
    payload.tools = tools
  }
  if (options.extraBody) Object.assign(payload, options.extraBody)
  if (request.answerOnly) {
    delete payload.tools
    delete payload.tool_choice
    delete payload.functions
    delete payload.function_call
    delete payload.parallel_tool_calls
  }
  const explicit = Number(options.reasoningBudgetTokens ?? 0)
  let budget =
    explicit > 0
      ? explicit
      : (ANTHROPIC_EFFORT_BUDGETS[String(options.reasoningEffort ?? '').toLowerCase()] ?? 0)
  // 强度档位按输出上限收敛，避免把 max_tokens 顶到模型上限之外。
  if (budget > 0 && explicit <= 0 && !request.answerOnly) {
    budget = maxTokens >= 2048 ? Math.min(budget, maxTokens - 1024) : 0
  }
  if (budget > 0 && !('thinking' in payload)) {
    payload.thinking = { type: 'enabled', budget_tokens: budget }
  }
  if (request.maxOutputTokens !== undefined) payload.max_tokens = maxTokens
  let thinking = payload.thinking as { type?: string; budget_tokens?: number } | undefined
  if (request.answerOnly && thinking?.type === 'enabled') {
    if (Number(payload.max_tokens) <= 1024) {
      delete payload.thinking
      thinking = undefined
    } else {
      thinking = { ...thinking, budget_tokens: 1024 }
      payload.thinking = thinking
    }
  }
  if (thinking?.type === 'enabled') {
    const actualBudget = Number(thinking.budget_tokens ?? budget)
    if (
      request.maxOutputTokens !== undefined &&
      (actualBudget < 1024 || actualBudget >= maxTokens)
    ) {
      throw new ModelRequestError('思考预算无法容纳在已验证的输出上限内', {
        code: 'output_budget_exceeded',
      })
    }
    if (request.maxOutputTokens === undefined && !request.answerOnly)
      payload.max_tokens = Math.max(
        Number(payload.max_tokens),
        actualBudget > 0 ? actualBudget + 1024 : 1024,
      )
    // Anthropic 扩展思考只接受 temperature=1。
    if (payload.temperature !== undefined && payload.temperature !== 1) payload.temperature = 1
  }
  return payload
}

function anthropicResponse(payload: AnthropicResponse): ChatResponse {
  const blocks = payload.content ?? []
  const thinkingBlocks: ThinkingBlock[] = []
  for (const block of blocks) {
    if (block.type === 'thinking') {
      thinkingBlocks.push({
        type: 'thinking',
        thinking: block.thinking ?? '',
        ...(block.signature ? { signature: block.signature } : {}),
      })
    } else if (block.type === 'redacted_thinking' && typeof block.data === 'string') {
      thinkingBlocks.push({ type: 'redacted_thinking', data: block.data })
    }
  }
  const toolCalls: ToolCall[] = blocks
    .filter((block): block is AnthropicToolUseBlock => block.type === 'tool_use')
    .map((block, index) => ({
      id: String(block.id ?? `call_${index}`),
      name: String(block.name ?? ''),
      arguments: block.input ?? {},
    }))
  const baseInput = Number(payload.usage?.input_tokens ?? 0)
  const cacheRead = Number(payload.usage?.cache_read_input_tokens ?? 0)
  const cacheCreation = Number(payload.usage?.cache_creation_input_tokens ?? 0)
  return {
    content: anthropicText(blocks) || null,
    thinking: anthropicThinking(blocks) || null,
    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
    toolCalls,
    usage: {
      inputTokens: baseInput + cacheRead + cacheCreation,
      outputTokens: Number(payload.usage?.output_tokens ?? 0),
      ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
      ...(cacheCreation > 0 ? { cacheCreationTokens: cacheCreation } : {}),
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
  let content = ''
  let thinking = ''
  let finishReason: string | undefined
  let completed = false
  let received = false
  let inputTokens = 0
  let outputTokens = 0
  let cachedInputTokens = 0
  let cacheCreationTokens = 0
  const tools = new Map<number, { id: string; name: string; arguments: string }>()
  const thinkingByIndex = new Map<
    number,
    { type: 'thinking'; thinking: string; signature: string } | { type: 'redacted_thinking'; data: string }
  >()
  await readSSE(response, touch, (frame) => {
    const event = streamPayload(frame, response)
    if (!event) return false
    received = true
    const kind = String(event.type ?? frame.event)
    if (kind === 'message_stop') {
      completed = true
      return true
    }
    if (kind === 'message_start') {
      const message = (event.message ?? {}) as AnthropicResponse
      const base = Number(message.usage?.input_tokens ?? 0)
      cachedInputTokens = Number(message.usage?.cache_read_input_tokens ?? 0)
      cacheCreationTokens = Number(message.usage?.cache_creation_input_tokens ?? 0)
      inputTokens = base + cachedInputTokens + cacheCreationTokens
    } else if (kind === 'content_block_start') {
      const index = Number(event.index ?? 0)
      const block = (event.content_block ?? {}) as Record<string, unknown>
      if (block.type === 'tool_use') {
        tools.set(index, {
          id: String(block.id ?? `call_${index}`),
          name: String(block.name ?? ''),
          arguments: '',
        })
      } else if (block.type === 'thinking') {
        thinkingByIndex.set(index, {
          type: 'thinking',
          thinking: typeof block.thinking === 'string' ? block.thinking : '',
          signature: typeof block.signature === 'string' ? block.signature : '',
        })
      } else if (block.type === 'redacted_thinking' && typeof block.data === 'string') {
        thinkingByIndex.set(index, { type: 'redacted_thinking', data: block.data })
      }
    } else if (kind === 'content_block_delta') {
      const index = Number(event.index ?? 0)
      const delta = (event.delta ?? {}) as Record<string, unknown>
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        content += delta.text
        onDelta({ content: delta.text })
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        thinking += delta.thinking
        const existing = thinkingByIndex.get(index)
        if (existing?.type === 'thinking') {
          existing.thinking += delta.thinking
        } else {
          thinkingByIndex.set(index, { type: 'thinking', thinking: delta.thinking, signature: '' })
        }
        onDelta({ thinking })
      } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
        const existing = thinkingByIndex.get(index)
        if (existing?.type === 'thinking') {
          existing.signature += delta.signature
        }
      } else if (delta.type === 'input_json_delta') {
        const tool = tools.get(index)
        if (tool && typeof delta.partial_json === 'string') tool.arguments += delta.partial_json
      }
    } else if (kind === 'message_delta') {
      const usage = (event.usage ?? {}) as { output_tokens?: number }
      outputTokens = Number(usage.output_tokens ?? outputTokens)
      const stop = String((event.delta as { stop_reason?: string } | undefined)?.stop_reason ?? '')
      if (stop) finishReason = ANTHROPIC_STOP_REASONS[stop] ?? 'stop'
    }
    return false
  })
  if (!completed) {
    throw new ModelRequestError('模型流式响应未完整结束（缺少 message_stop）', {
      code: received ? 'incomplete_stream' : 'empty_stream',
    })
  }
  const thinkingBlocks: ThinkingBlock[] = [...thinkingByIndex.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, block]) =>
      block.type === 'thinking'
        ? {
            type: 'thinking' as const,
            thinking: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
          }
        : block,
    )
  return {
    content: content || null,
    thinking: thinking || null,
    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
    toolCalls: [...tools.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, tool]) => toolCall(tool.id, tool.name, tool.arguments)),
    usage: {
      inputTokens,
      outputTokens,
      ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
      ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
    },
    finishReason: finishReason ?? 'stop',
  }
}

export function createModelClient(
  options: AnthropicClientOptions & { protocol?: string },
): StreamingClient {
  return options.protocol === 'anthropic'
    ? createAnthropicClient(options)
    : createOpenAIClient(options)
}
