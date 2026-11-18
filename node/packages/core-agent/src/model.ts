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

  constructor(message: string, options: { status?: number; code?: string } = {}) {
    super(message)
    this.name = 'ModelRequestError'
    this.status = options.status
    this.code = options.code
  }
}

export interface OpenAIClientOptions {
  baseUrl: string
  model: string
  apiKey?: string
  fetchImpl?: typeof fetch
  reasoningEffort?: string
  extraBody?: Record<string, unknown>
  timeoutMs?: number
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

function combinedSignal(request: ChatRequest, timeoutMs: number): AbortSignal | undefined {
  const signals: AbortSignal[] = []
  if (request.signal) signals.push(request.signal)
  if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs))
  if (signals.length === 0) return undefined
  if (signals.length === 1) return signals[0]
  return AbortSignal.any(signals)
}

function parseArguments(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    throw new ModelRequestError('工具参数不是合法 JSON', { code: 'invalid_tool_arguments' })
  }
}

function parseToolCalls(raw: RawToolCall[] | undefined): ToolCall[] {
  return (raw ?? []).map((item, index) => ({
    id: String(item.id ?? `call_${index}`),
    name: String(item.function?.name ?? ''),
    arguments: parseArguments(item.function?.arguments),
  }))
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
  return new ModelRequestError(`模型请求失败（${response.status}）${detail ? `：${detail}` : ''}`, {
    status: response.status,
    code,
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

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`

  async function chat(request: ChatRequest): Promise<ChatResponse> {
    const response = await fetchImpl(endpoint(options.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(buildBody(request, options, false)),
      signal: combinedSignal(request, timeoutMs),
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
  }

  async function chatStream(
    request: ChatRequest,
    onDelta: (delta: { content?: string; thinking?: string }) => void,
  ): Promise<ChatResponse> {
    const response = await fetchImpl(endpoint(options.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(buildBody(request, options, true)),
      signal: combinedSignal(request, timeoutMs),
    })
    if (!response.ok) throw await errorFrom(response)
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
      .map(([, value], index) => ({
        id: value.id || `call_${index}`,
        name: value.name,
        arguments: parseArguments(value.arguments),
      }))

    return {
      content: content || null,
      thinking: thinking || null,
      toolCalls,
      usage,
      finishReason,
    }
  }

  return { chat, chatStream }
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
  return new ModelRequestError(
    `模型请求失败（${response.status}）${detail ? `：${detail.slice(0, 500)}` : ''}`,
    { status: response.status, code: 'model_request_failed' },
  )
}

export function createAnthropicClient(options: AnthropicClientOptions): StreamingClient {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 0
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'anthropic-version': options.anthropicVersion ?? '2023-06-01',
  }
  if (options.apiKey) headers['x-api-key'] = options.apiKey

  async function chat(request: ChatRequest): Promise<ChatResponse> {
    const response = await fetchImpl(anthropicEndpoint(options.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(anthropicBody(request, options)),
      signal: combinedSignal(request, timeoutMs),
    })
    if (!response.ok) throw await anthropicErrorFrom(response)
    return anthropicResponse((await response.json()) as AnthropicResponse)
  }

  async function chatStream(
    request: ChatRequest,
    onDelta: (delta: { content?: string; thinking?: string }) => void,
  ): Promise<ChatResponse> {
    const response = await fetchImpl(anthropicEndpoint(options.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...anthropicBody(request, options), stream: true }),
      signal: combinedSignal(request, timeoutMs),
    })
    if (!response.ok) throw await anthropicErrorFrom(response)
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
        .map(([, tool]) => ({
          id: tool.id,
          name: tool.name,
          arguments: parseArguments(tool.arguments),
        })),
      usage: { inputTokens, outputTokens },
      finishReason,
    }
  }

  return { chat, chatStream }
}

export function createModelClient(
  options: OpenAIClientOptions & { protocol?: string },
): StreamingClient {
  return options.protocol === 'anthropic'
    ? createAnthropicClient(options)
    : createOpenAIClient(options)
}
