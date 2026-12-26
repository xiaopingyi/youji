import { describe, expect, it } from 'vitest'

import {
  createAnthropicClient,
  createModelClient,
  createOpenAIClient,
  ModelRequestError,
} from '../src/model'
import { formatErrorWithCause, friendlyModelError } from '../src/errors'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function sseResponse(chunks: string[]): Response {
  return new Response(chunks.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function chunkedSSEResponse(payload: string, chunkSize = 1): Response {
  const bytes = new TextEncoder().encode(payload)
  let offset = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) return controller.close()
        controller.enqueue(bytes.slice(offset, offset + chunkSize))
        offset += chunkSize
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

const baseOptions = { baseUrl: 'https://llm.example/v1', model: 'qwen3', apiKey: 'secret' }

describe('openai model client', () => {
  it('parses a plain answer, usage and finish reason', async () => {
    let captured: any
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async (_url: string, init: any) => {
        captured = JSON.parse(init.body)
        return jsonResponse({
          choices: [{ message: { content: '好的' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 3 },
        })
      }) as any,
    })
    const response = await client.chat({ messages: [{ role: 'user', content: '你好' }] })
    expect(response.content).toBe('好的')
    expect(response.usage).toEqual({ inputTokens: 10, outputTokens: 3 })
    expect(response.finishReason).toBe('stop')
    expect(captured.model).toBe('qwen3')
    expect(captured.messages).toEqual([{ role: 'user', content: '你好' }])
  })

  it('consolidates mid-conversation system messages to the beginning for strict OpenAI gateways', async () => {
    let captured: any
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async (_url: string, init: any) => {
        captured = JSON.parse(init.body)
        return jsonResponse({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        })
      }) as any,
    })
    await client.chat({
      messages: [
        { role: 'system', content: '主系统提示词' },
        { role: 'user', content: '上一轮问题' },
        { role: 'assistant', content: '上一轮回答' },
        { role: 'system', content: '中断恢复的历史工具摘要' },
        { role: 'user', content: '继续' },
      ],
    })
    expect(captured.messages).toEqual([
      { role: 'system', content: '主系统提示词\n\n中断恢复的历史工具摘要' },
      { role: 'user', content: '上一轮问题' },
      { role: 'assistant', content: '上一轮回答' },
      { role: 'user', content: '继续' },
    ])

    const cause = Object.assign(new Error('Connect Timeout Error'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    })
    const err = new TypeError('fetch failed', { cause })
    expect(formatErrorWithCause(err)).toBe(
      'fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)',
    )
    expect(friendlyModelError('fetch failed (Proxy response (407) !== 200)')).toContain('407')
  })

  it('maps tools to the openai function format', async () => {
    let captured: any
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async (_url: string, init: any) => {
        captured = JSON.parse(init.body)
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      }) as any,
    })
    await client.chat({
      messages: [{ role: 'user', content: 'x' }],
      tools: [
        {
          name: 'run_command',
          description: '执行受控命令',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
        },
      ],
    })
    expect(captured.tools[0]).toMatchObject({
      type: 'function',
      function: { name: 'run_command', description: '执行受控命令' },
    })
  })

  it('parses tool calls and their JSON arguments', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        jsonResponse({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call-1',
                    function: { name: 'run_command', arguments: '{"command":"df -h"}' },
                  },
                ],
              },
            },
          ],
        })) as any,
    })
    const response = await client.chat({ messages: [] })
    expect(response.toolCalls).toEqual([
      { id: 'call-1', name: 'run_command', arguments: { command: 'df -h' } },
    ])
  })

  it('parses multiple tool calls', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        jsonResponse({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  { id: 'a', function: { name: 'one', arguments: '{}' } },
                  { id: 'b', function: { name: 'two', arguments: '{"x":1}' } },
                ],
              },
            },
          ],
        })) as any,
    })
    const response = await client.chat({ messages: [] })
    expect(response.toolCalls.map((call) => call.name)).toEqual(['one', 'two'])
  })

  it('passes through reasoning content', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        jsonResponse({
          choices: [{ message: { content: '答案', reasoning_content: '思考' } }],
        })) as any,
    })
    expect((await client.chat({ messages: [] })).thinking).toBe('思考')
  })

  it('throws a typed error on 401 and 429', async () => {
    for (const status of [401, 429]) {
      const client = createOpenAIClient({
        ...baseOptions,
        fetchImpl: (async () => jsonResponse({ error: 'no' }, status)) as any,
      })
      await expect(client.chat({ messages: [] })).rejects.toMatchObject({
        status,
        code: status === 401 ? 'unauthorized' : 'rate_limited',
      })
    }
  })

  it('handles an empty choices array', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () => jsonResponse({ choices: [] })) as any,
    })
    const response = await client.chat({ messages: [] })
    expect(response.content).toBeNull()
    expect(response.toolCalls).toEqual([])
  })

  it('keeps invalid tool argument JSON for the loop to report', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        jsonResponse({
          choices: [
            {
              message: {
                tool_calls: [{ id: 'x', function: { name: 'bad', arguments: 'not-json' } }],
              },
            },
          ],
        })) as any,
    })
    const response = await client.chat({ messages: [] })
    expect(response.toolCalls[0]).toMatchObject({
      name: 'bad',
      arguments: {},
      invalidArguments: 'not-json',
    })
  })

  it('reads Retry-After into the request error', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        new Response('slow down', { status: 429, headers: { 'retry-after': '3' } })) as any,
    })
    await expect(client.chat({ messages: [] })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfterMs: 3000,
    })
  })

  it('aborts a stream that goes silent past the idle timeout', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      idleTimeoutMs: 30,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('data: {"choices":[{"delta":{"reasoning":"想"}}]}\n'),
            )
            init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
          },
        })
        return new Response(body, { status: 200 })
      }) as any,
    })
    await expect(client.chatStream({ messages: [] }, () => {})).rejects.toMatchObject({
      code: 'stream_idle_timeout',
    })
  })

  it('requests stream usage and drops stream_options when the gateway rejects it', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body))
        bodies.push(body)
        if (body.stream_options) {
          return new Response('unknown field stream_options', { status: 400 })
        }
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n', {
          status: 200,
        })
      }) as any,
    })
    const first = await client.chatStream({ messages: [] }, () => {})
    expect(first.content).toBe('ok')
    await client.chatStream({ messages: [] }, () => {})
    expect(bodies.map((body) => Boolean(body.stream_options))).toEqual([true, false, false])
  })

  it('sends reasoning budget and extra body from model options', async () => {
    let sent: Record<string, unknown> = {}
    const client = createOpenAIClient({
      ...baseOptions,
      reasoningEffort: 'low',
      reasoningBudgetTokens: 2048,
      extraBody: { enable_thinking: true },
      fetchImpl: (async (_url: string, init: RequestInit) => {
        sent = JSON.parse(String(init.body))
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      }) as any,
    })
    await client.chat({ messages: [] })
    expect(sent).toMatchObject({
      reasoning_effort: 'low',
      reasoning_budget_tokens: 2048,
      enable_thinking: true,
    })
  })

  it('joins base urls without double slashes', async () => {
    let url = ''
    const client = createOpenAIClient({
      ...baseOptions,
      baseUrl: 'https://llm.example/v1/',
      fetchImpl: (async (value: string) => {
        url = value
        return jsonResponse({ choices: [] })
      }) as any,
    })
    await client.chat({ messages: [] })
    expect(url).toBe('https://llm.example/v1/chat/completions')
  })

  it('merges extra body and reasoning effort', async () => {
    let captured: any
    const client = createOpenAIClient({
      ...baseOptions,
      reasoningEffort: 'low',
      extraBody: { enable_thinking: true },
      fetchImpl: (async (_url: string, init: any) => {
        captured = JSON.parse(init.body)
        return jsonResponse({ choices: [] })
      }) as any,
    })
    await client.chat({ messages: [], maxOutputTokens: 512 })
    expect(captured).toMatchObject({
      reasoning_effort: 'low',
      enable_thinking: true,
      max_tokens: 512,
    })
  })

  it('propagates abort errors', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as any,
    })
    await expect(client.chat({ messages: [] })).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('streams content deltas', async () => {
    const deltas: string[] = []
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])) as any,
    })
    const response = await client.chatStream({ messages: [] }, (delta) => {
      if (delta.content) deltas.push(delta.content)
    })
    expect(deltas).toEqual(['你', '好'])
    expect(response.content).toBe('你好')
  })

  it('streams thinking as cumulative snapshots', async () => {
    const thinking: string[] = []
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"先"}}]}\n\n',
          'data: {"choices":[{"delta":{"reasoning_content":"检查"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
          'data: [DONE]\n\n',
        ])) as any,
    })
    const response = await client.chatStream({ messages: [] }, (delta) => {
      if (delta.thinking) thinking.push(delta.thinking)
    })
    expect(thinking).toEqual(['先', '先检查'])
    expect(response.thinking).toBe('先检查')
  })

  it('accumulates streamed tool calls', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"run_command","arguments":"{\\"command\\":"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"df -h\\"}"}}]}}]}\n\n',
          'data: [DONE]\n\n',
        ])) as any,
    })
    const response = await client.chatStream({ messages: [] }, () => undefined)
    expect(response.toolCalls).toEqual([
      { id: 'c1', name: 'run_command', arguments: { command: 'df -h' } },
    ])
  })

  it('collects usage from the stream', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\n',
          'data: [DONE]\n\n',
        ])) as any,
    })
    const response = await client.chatStream({ messages: [] }, () => undefined)
    expect(response.usage).toEqual({ inputTokens: 7, outputTokens: 2 })
  })
})

describe('传输层输出上限', () => {
  it.each(['openai', 'anthropic'] as const)('%s 扩展参数不能抬高请求输出上限', async (protocol) => {
    let sent: Record<string, unknown> = {}
    const options = {
      baseUrl: 'https://example.invalid',
      model: 'test',
      extraBody: { max_tokens: 8000 },
      fetchImpl: async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        sent = JSON.parse(String(init?.body))
        return jsonResponse(
          protocol === 'anthropic'
            ? { content: [{ type: 'text', text: 'ok' }] }
            : { choices: [{ message: { content: 'ok' } }] },
        )
      },
    }
    const client =
      protocol === 'anthropic' ? createAnthropicClient(options) : createOpenAIClient(options)
    await client.chat({ messages: [], maxOutputTokens: 400 })
    expect(sent.max_tokens).toBe(400)
  })

  it('自动 thinking 强度在小输出预算下不抬高 max_tokens', async () => {
    let sent: Record<string, unknown> = {}
    const client = createAnthropicClient({
      baseUrl: 'https://example.invalid',
      model: 'test',
      reasoningEffort: 'low',
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init?.body))
        return jsonResponse({ content: [{ type: 'text', text: 'ok' }] })
      },
    })
    await client.chat({ messages: [], maxOutputTokens: 400 })
    expect(sent.max_tokens).toBe(400)
    expect(sent.thinking).toBeUndefined()
  })

  it('显式 thinking 与输出上限冲突时拒绝，不请求供应商', async () => {
    let requests = 0
    const client = createAnthropicClient({
      baseUrl: 'https://example.invalid',
      model: 'test',
      reasoningBudgetTokens: 2048,
      fetchImpl: async () => {
        requests++
        return jsonResponse({ content: [] })
      },
    })
    await expect(client.chat({ messages: [], maxOutputTokens: 400 })).rejects.toMatchObject({
      code: 'output_budget_exceeded',
    })
    expect(requests).toBe(0)
  })
})

describe('anthropic model client', () => {
  it('maps messages/tools and sends x-api-key', async () => {
    let captured: any
    let url = ''
    const client = createAnthropicClient({
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-3',
      apiKey: 'secret',
      fetchImpl: (async (requestUrl: string, init: any) => {
        url = requestUrl
        captured = { body: JSON.parse(init.body), headers: init.headers }
        return jsonResponse({
          content: [
            { type: 'thinking', thinking: '先检查' },
            { type: 'text', text: '好的' },
            { type: 'tool_use', id: 'tool-1', name: 'df', input: { path: '/' } },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 12, output_tokens: 4 },
        })
      }) as any,
    })
    const response = await client.chat({
      messages: [
        { role: 'system', content: '系统提示' },
        { role: 'user', content: '检查磁盘' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', name: 'df', arguments: { path: '/' } }],
        },
        { role: 'tool', content: 'ok', tool_call_id: 'c1', name: 'df' },
      ],
      tools: [{ name: 'df', description: '磁盘', parameters: { type: 'object' } }],
      maxOutputTokens: 100,
    })
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(captured.headers['x-api-key']).toBe('secret')
    expect(captured.headers['anthropic-version']).toBe('2023-06-01')
    expect(captured.body.system).toBe('系统提示')
    expect(captured.body.max_tokens).toBe(100)
    expect(captured.body.messages[1]).toMatchObject({ role: 'assistant' })
    expect(captured.body.messages[2]).toMatchObject({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }],
    })
    expect(captured.body.tools[0]).toMatchObject({ name: 'df', input_schema: { type: 'object' } })
    expect(response).toMatchObject({
      content: '好的',
      thinking: '先检查',
      finishReason: 'tool_calls',
      usage: { inputTokens: 12, outputTokens: 4 },
    })
    expect(response.toolCalls).toEqual([{ id: 'tool-1', name: 'df', arguments: { path: '/' } }])
  })

  it('streams anthropic thinking as cumulative snapshots', async () => {
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"检查"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]
    const client = createAnthropicClient({
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-3',
      fetchImpl: (async () => sseResponse(events)) as any,
    })
    const thinking: string[] = []
    const response = await client.chatStream(
      { messages: [{ role: 'user', content: 'x' }] },
      (delta) => {
        if (delta.thinking) thinking.push(delta.thinking)
      },
    )
    expect(thinking).toEqual(['先', '先检查'])
    expect(response.thinking).toBe('先检查')
  })

  it('parses anthropic SSE streaming events', async () => {
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":7}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"磁盘"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"df"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"/\\"}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]
    const client = createAnthropicClient({
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-3',
      fetchImpl: (async () => sseResponse(events)) as any,
    })
    const deltas: string[] = []
    const response = await client.chatStream(
      { messages: [{ role: 'user', content: 'x' }] },
      (delta) => {
        if (delta.content) deltas.push(delta.content)
      },
    )
    expect(deltas).toEqual(['磁盘'])
    expect(response.toolCalls).toEqual([{ id: 't1', name: 'df', arguments: { path: '/' } }])
    expect(response.usage).toEqual({ inputTokens: 7, outputTokens: 3 })
    expect(response.finishReason).toBe('tool_calls')
  })

  it('selects the anthropic client by protocol', async () => {
    let url = ''
    const client = createModelClient({
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-3',
      protocol: 'anthropic',
      fetchImpl: (async (requestUrl: string) => {
        url = requestUrl
        return jsonResponse({ content: [{ type: 'text', text: 'ok' }] })
      }) as any,
    })
    const response = await client.chat({ messages: [{ role: 'user', content: 'x' }] })
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(response.content).toBe('ok')
  })
})

const streamProtocols = [
  {
    name: 'openai',
    create: createOpenAIClient,
    partial: 'data: {"choices":[{"delta":{"content":"半段"}}]}\n\n',
    tool: `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 't1', function: { name: 'df', arguments: '{"path":"/"}' } },
            ],
          },
        },
      ],
    })}\n\n`,
    finish: 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    terminal: 'data: [DONE]',
    textPayload: { choices: [{ delta: { content: '你好🌍' } }] },
    textEvent: 'message',
  },
  {
    name: 'anthropic',
    create: createAnthropicClient,
    partial:
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半段"}}\n\n',
    tool:
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"df"}}\n\n' +
      `data: ${JSON.stringify({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"path":"/"}' },
      })}\n\n`,
    finish: 'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
    terminal: 'event: message_stop\ndata: {"type":"message_stop"}',
    textPayload: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: '你好🌍' },
    },
    textEvent: 'content_block_delta',
  },
]

describe.each(streamProtocols)('$name stream integrity', (protocol) => {
  const clientFor = (response: Response) =>
    protocol.create({
      ...baseOptions,
      fetchImpl: (async () => response) as typeof fetch,
    })

  it.each(['', ': keepalive\r\n\r\n', 'event: ping\n\n'])(
    'rejects empty EOF (%j)',
    async (body) => {
      await expect(
        clientFor(sseResponse([body])).chatStream({ messages: [] }, () => {}),
      ).rejects.toMatchObject({ name: 'ModelRequestError', code: 'empty_stream' })
    },
  )

  it('rejects a missing response body', async () => {
    await expect(
      clientFor(new Response(null)).chatStream({ messages: [] }, () => {}),
    ).rejects.toMatchObject({ name: 'ModelRequestError', code: 'empty_stream' })
  })

  it.each(['text', 'tool', 'text and tool'])('rejects partial EOF after %s', async (kind) => {
    const body =
      (kind.includes('text') ? protocol.partial : '') + (kind.includes('tool') ? protocol.tool : '')
    await expect(
      clientFor(chunkedSSEResponse(body)).chatStream({ messages: [] }, () => {}),
    ).rejects.toMatchObject({
      name: 'ModelRequestError',
      code: 'incomplete_stream',
      status: undefined,
    })
  })

  it('rejects malformed trailing data rather than returning accumulated tools', async () => {
    await expect(
      clientFor(sseResponse([protocol.tool, 'data: {"choices":'])).chatStream(
        { messages: [] },
        () => {},
      ),
    ).rejects.toMatchObject({ name: 'ModelRequestError', code: 'invalid_stream' })
  })

  it.each(['', '\n', '\n\n', '\r\n', '\r\n\r\n'])(
    'accepts terminal frame ending %j',
    async (ending) => {
      const response = await clientFor(
        chunkedSSEResponse(
          protocol.partial +
            protocol.tool +
            protocol.finish +
            protocol.terminal.replaceAll('\n', '\r\n') +
            ending,
        ),
      ).chatStream({ messages: [] }, () => {})
      expect(response.content).toBe('半段')
      expect(response.toolCalls).toEqual([{ id: 't1', name: 'df', arguments: { path: '/' } }])
      expect(response.finishReason).toBe('tool_calls')
    },
  )

  it('accepts a normally completed empty answer', async () => {
    const response = await clientFor(sseResponse([protocol.terminal])).chatStream(
      { messages: [] },
      () => {},
    )
    expect(response.content).toBeNull()
    expect(response.toolCalls).toEqual([])
  })

  it.each([1, 2, 7, 4096])(
    'buffers multiline CRLF frames and UTF-8 in %i-byte chunks',
    async (size) => {
      const data = JSON.stringify(protocol.textPayload, null, 2)
        .split('\n')
        .map((line) => `data: ${line}`)
        .join('\r\n')
      const body =
        `: keepalive\r\nid: ignored\r\n${data}\r\nevent: ${protocol.textEvent}\r\n\r\n` +
        protocol.terminal.replaceAll('\n', '\r\n')
      const deltas: string[] = []
      const response = await clientFor(chunkedSSEResponse(body, size)).chatStream(
        { messages: [] },
        (delta) => {
          if (delta.content) deltas.push(delta.content)
        },
      )
      expect(response.content).toBe('你好🌍')
      expect(deltas).toEqual(['你好🌍'])
    },
  )

  it('finishes on the terminal frame without waiting for transport EOF', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(protocol.partial + protocol.terminal + '\n\n'))
      },
      cancel() {
        cancelled = true
      },
    })
    const response = await clientFor(new Response(stream)).chatStream({ messages: [] }, () => {})
    expect(response.content).toBe('半段')
    expect(cancelled).toBe(true)
    expect(stream.locked).toBe(false)
  })

  it.each([
    ['event: error\n\n', ''],
    ['event: error', ''],
    ['event: error\ndata:\n\n', ''],
    ['event: error\ndata: unavailable', 'unavailable'],
    ['data: {"type":"error"}', ''],
    ['data: {"error":{"message":"failure"}}', 'failure'],
    ['event: error\ndata: {"message":"failure"}', 'failure'],
    ['data: {"error":"failure"}', 'failure'],
  ])('rejects HTTP 200 error SSE (%j)', async (frame, detail) => {
    const client = clientFor(chunkedSSEResponse(protocol.partial + protocol.tool + frame))
    const error = await client
      .chatStream({ messages: [] }, () => {})
      .catch((error: unknown) => error)
    expect(error).toBeInstanceOf(ModelRequestError)
    expect(error).toMatchObject({ code: 'request_failed', status: undefined })
    if (detail) expect((error as Error).message).toContain(detail)
  })

  it.each([
    ['overloaded_error', 'upstream_error', 529],
    ['api_error', 'upstream_error', 500],
    ['server_error', 'upstream_error', 500],
    ['rate_limit_error', 'rate_limited', 429],
    ['rate_limit_exceeded', 'rate_limited', 429],
    ['timeout_error', 'request_timeout', 408],
    ['authentication_error', 'unauthorized', 401],
    ['invalid_request_error', 'request_failed', 400],
    ['insufficient_quota', 'insufficient_quota', undefined],
    ['unknown_vendor_error', 'unknown_vendor_error', undefined],
  ])(
    'maps provider error %s without inferring retries for unknown errors',
    async (type, code, status) => {
      const frame = `data: ${JSON.stringify({ type: 'error', error: { type, message: 'failure' } })}\n\n`
      const client = clientFor(sseResponse([protocol.tool, protocol.finish, frame]))
      await expect(client.chatStream({ messages: [] }, () => {})).rejects.toMatchObject({
        name: 'ModelRequestError',
        code,
        status,
      })
    },
  )

  it.each([
    [{ error: { code: 'gateway_busy', status: 503 } }, 'gateway_busy', 503],
    [{ error: { message: 'busy' }, status_code: '429' }, 'request_failed', 429],
    [{ error: { code: 502 } }, 'request_failed', 502],
    [{ error: { type: 'overloaded_error', status: 400 } }, 'upstream_error', 400],
    [{ error: { type: 'request_timeout', status: 401 } }, 'request_failed', 401],
  ])('preserves explicit provider status (%j)', async (payload, code, status) => {
    const response = new Response(`data: ${JSON.stringify(payload)}`, {
      headers: { 'content-type': 'text/event-stream', 'retry-after': '2' },
    })
    await expect(clientFor(response).chatStream({ messages: [] }, () => {})).rejects.toMatchObject({
      name: 'ModelRequestError',
      code,
      status,
      retryAfterMs: 2000,
    })
  })

  it('keeps event:error associated with multiline data even when event follows data', async () => {
    const body = 'data: {\r\ndata: "message": "failure"\r\ndata: }\r\nevent: error'
    await expect(
      clientFor(chunkedSSEResponse(body)).chatStream({ messages: [] }, () => {}),
    ).rejects.toMatchObject({ name: 'ModelRequestError', message: '模型流式请求失败：failure' })
  })
})

describe.each(streamProtocols)('$name answer-only request isolation', (protocol) => {
  it.each(['chat', 'chatStream'] as const)(
    '%s prevents extraBody from reintroducing tools during finalization',
    async (method) => {
      const bodies: Record<string, unknown>[] = []
      const extraBody = {
        tools: [
          { name: 'injected_tool', description: 'must not run', input_schema: { type: 'object' } },
        ],
        tool_choice: 'required',
        functions: [{ name: 'legacy' }],
        function_call: 'auto',
        parallel_tool_calls: true,
      }
      const client = protocol.create({
        ...baseOptions,
        extraBody,
        fetchImpl: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)))
          return method === 'chatStream' ? sseResponse([protocol.terminal]) : jsonResponse({})
        },
      })
      for (const answerOnly of [false, true]) {
        const request = { messages: [], tools: [], maxOutputTokens: 8192, answerOnly }
        if (method === 'chatStream') await client.chatStream(request, () => {})
        else await client.chat(request)
      }
      expect(bodies[0]).toMatchObject(extraBody)
      for (const key of Object.keys(extraBody)) expect(bodies[1]).not.toHaveProperty(key)
      expect(bodies[1]).not.toHaveProperty('answerOnly')
    },
  )

  it.each(['chat', 'chatStream'] as const)(
    '%s keeps the internal flag private and does not add unsupported reasoning fields',
    async (method) => {
      let sent: Record<string, unknown> = {}
      const client = protocol.create({
        ...baseOptions,
        extraBody: { max_tokens: 9000, enable_thinking: false },
        fetchImpl: async (_url, init) => {
          sent = JSON.parse(String(init?.body))
          return method === 'chatStream' ? sseResponse([protocol.terminal]) : jsonResponse({})
        },
      })
      const request = { messages: [], maxOutputTokens: 400, answerOnly: true }
      if (method === 'chatStream') await client.chatStream(request, () => {})
      else await client.chat(request)
      expect(sent.max_tokens).toBe(400)
      expect(sent.enable_thinking).toBe(false)
      for (const field of [
        'answerOnly',
        'finalAnswer',
        'reasoning_effort',
        'reasoning_budget_tokens',
        'thinking',
      ]) {
        expect(sent).not.toHaveProperty(field)
      }
    },
  )
})

describe('openai answer-only reasoning limits', () => {
  it.each(['chat', 'chatStream'] as const)(
    '%s applies limits after extraBody without changing subsequent ordinary requests',
    async (method) => {
      const bodies: Array<Record<string, unknown>> = []
      const options = {
        ...baseOptions,
        reasoningEffort: 'high',
        reasoningBudgetTokens: 8192,
        extraBody: {
          reasoning_effort: 'high',
          reasoning_budget_tokens: 16384,
          max_tokens: 32768,
          enable_thinking: true,
        },
      }
      const before = structuredClone(options)
      const client = createOpenAIClient({
        ...options,
        fetchImpl: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)))
          return method === 'chatStream'
            ? sseResponse([
                'data: {"choices":[{"delta":{"reasoning_content":"检查","content":"答案"}}]}\n\n',
                'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
                'data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":4096}}\n\n',
                'data: [DONE]',
              ])
            : jsonResponse({
                choices: [
                  {
                    message: { reasoning_content: '检查', content: '答案' },
                    finish_reason: 'length',
                  },
                ],
                usage: { prompt_tokens: 8, completion_tokens: 4096 },
              })
        },
      })
      for (const answerOnly of [undefined, true, false, undefined]) {
        const request = { messages: [], maxOutputTokens: 8192, temperature: 0.2, answerOnly }
        const response =
          method === 'chatStream'
            ? await client.chatStream(request, () => {})
            : await client.chat(request)
        expect(response).toMatchObject({
          content: '答案',
          thinking: '检查',
          finishReason: 'length',
        })
        expect(response.usage).toEqual({ inputTokens: 8, outputTokens: 4096 })
      }
      expect(bodies.map((body) => body.reasoning_effort)).toEqual(['high', 'low', 'high', 'high'])
      expect(bodies.map((body) => body.reasoning_budget_tokens)).toEqual([
        16384, 1024, 16384, 16384,
      ])
      for (const body of bodies) {
        expect(body).toMatchObject({ max_tokens: 8192, temperature: 0.2, enable_thinking: true })
        expect(body).not.toHaveProperty('answerOnly')
        expect(body).not.toHaveProperty('finalAnswer')
      }
      expect(options).toEqual(before)
    },
  )

  it.each([
    [{ reasoning_effort: 'high' }, { reasoning_effort: 'low' }],
    [{ reasoning_budget_tokens: 8192 }, { reasoning_budget_tokens: 1024 }],
  ])(
    'limits reasoning fields configured only through extraBody (%j)',
    async (extraBody, expected) => {
      let sent: Record<string, unknown> = {}
      const client = createOpenAIClient({
        ...baseOptions,
        extraBody,
        fetchImpl: async (_url, init) => {
          sent = JSON.parse(String(init?.body))
          return jsonResponse({})
        },
      })
      await client.chat({ messages: [], answerOnly: true })
      expect(sent).toMatchObject(expected)
      if (!('reasoning_effort' in extraBody)) expect(sent).not.toHaveProperty('reasoning_effort')
      if (!('reasoning_budget_tokens' in extraBody))
        expect(sent).not.toHaveProperty('reasoning_budget_tokens')
    },
  )

  it.each([0, -1, 512, 1024, 4096])('only caps positive budgets (%i)', async (budget) => {
    let sent: Record<string, unknown> = {}
    const client = createOpenAIClient({
      ...baseOptions,
      extraBody: { reasoning_budget_tokens: budget },
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init?.body))
        return jsonResponse({})
      },
    })
    await client.chat({ messages: [], maxOutputTokens: 400, answerOnly: true })
    expect(sent.reasoning_budget_tokens).toBe(Math.min(budget, 1024))
    expect(sent.max_tokens).toBe(400)
    expect(sent).not.toHaveProperty('reasoning_effort')
  })
})

describe.each([
  { name: 'effort', options: { reasoningEffort: 'high' } },
  { name: 'explicit budget', options: { reasoningBudgetTokens: 8192 } },
  {
    name: 'extraBody thinking override',
    options: {
      reasoningBudgetTokens: 4096,
      extraBody: { max_tokens: 32768, thinking: { type: 'enabled', budget_tokens: 16384 } },
    },
  },
])('anthropic answer-only $name', ({ options }) => {
  it.each([400, 1024, 1025, 2048, 8192])(
    'uses a legal thinking budget within an actual output limit of %i',
    async (maxOutputTokens) => {
      let sent: Record<string, unknown> = {}
      const before = structuredClone(options)
      const client = createAnthropicClient({
        ...baseOptions,
        ...options,
        fetchImpl: async (_url, init) => {
          sent = JSON.parse(String(init?.body))
          return jsonResponse({})
        },
      })
      await client.chat({ messages: [], maxOutputTokens, temperature: 0.2, answerOnly: true })
      expect(sent.max_tokens).toBe(maxOutputTokens)
      if (maxOutputTokens <= 1024) {
        expect(sent).not.toHaveProperty('thinking')
        expect(sent.temperature).toBe(0.2)
      } else {
        expect(sent.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 })
        expect(1024).toBeLessThan(Number(sent.max_tokens))
        expect(sent.temperature).toBe(1)
      }
      expect(sent).not.toHaveProperty('answerOnly')
      expect(sent).not.toHaveProperty('finalAnswer')
      expect(options).toEqual(before)
    },
  )
})

describe('anthropic answer-only output boundaries', () => {
  it.each([400, 1025])('also applies thinking limits to streams (%i)', async (maxOutputTokens) => {
    let sent: Record<string, unknown> = {}
    const client = createAnthropicClient({
      ...baseOptions,
      reasoningBudgetTokens: 8192,
      extraBody: { max_tokens: 32768, thinking: { type: 'enabled', budget_tokens: 16384 } },
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init?.body))
        return sseResponse([
          'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":4096}}\n\n',
          'data: {"type":"message_stop"}',
        ])
      },
    })
    const response = await client.chatStream(
      { messages: [], maxOutputTokens, answerOnly: true },
      () => {},
    )
    expect(sent.max_tokens).toBe(maxOutputTokens)
    expect(sent.thinking).toEqual(
      maxOutputTokens <= 1024 ? undefined : { type: 'enabled', budget_tokens: 1024 },
    )
    expect(sent.stream).toBe(true)
    expect(sent).not.toHaveProperty('answerOnly')
    expect(response.finishReason).toBe('length')
    expect(response.usage).toEqual({ inputTokens: 0, outputTokens: 4096 })
  })

  it.each([
    { name: 'default', options: {}, expectedMax: 4096 },
    { name: 'configured small limit', options: { maxOutputTokens: 1024 }, expectedMax: 1024 },
    { name: 'configured legal boundary', options: { maxOutputTokens: 1025 }, expectedMax: 1025 },
    {
      name: 'extraBody small limit',
      options: { extraBody: { max_tokens: 1024 } },
      expectedMax: 1024,
    },
    {
      name: 'extraBody legal boundary',
      options: { extraBody: { max_tokens: 1025 } },
      expectedMax: 1025,
    },
  ])('does not raise $name without a per-request limit', async ({ options, expectedMax }) => {
    let sent: Record<string, unknown> = {}
    const client = createAnthropicClient({
      ...baseOptions,
      reasoningEffort: 'high',
      ...options,
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init?.body))
        return jsonResponse({})
      },
    })
    await client.chat({ messages: [], answerOnly: true })
    expect(sent.max_tokens).toBe(expectedMax)
    expect(sent.thinking).toEqual(
      expectedMax <= 1024 ? undefined : { type: 'enabled', budget_tokens: 1024 },
    )
  })

  it('keeps disabled thinking disabled', async () => {
    let sent: Record<string, unknown> = {}
    const client = createAnthropicClient({
      ...baseOptions,
      reasoningEffort: 'high',
      extraBody: { thinking: { type: 'disabled' } },
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init?.body))
        return jsonResponse({})
      },
    })
    await client.chat({ messages: [], maxOutputTokens: 8192, answerOnly: true })
    expect(sent.thinking).toEqual({ type: 'disabled' })
  })

  it('keeps ordinary and summary requests unchanged after an answer-only request', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const options = {
      ...baseOptions,
      reasoningEffort: 'high',
      reasoningBudgetTokens: 4096,
      extraBody: { thinking: { type: 'enabled', budget_tokens: 8192 } },
    }
    const before = structuredClone(options)
    const client = createAnthropicClient({
      ...options,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return jsonResponse({})
      },
    })
    for (const answerOnly of [undefined, true, false, undefined]) {
      await client.chat({ messages: [], maxOutputTokens: 16384, temperature: 0.2, answerOnly })
    }
    expect(bodies.map((body) => body.thinking)).toEqual([
      { type: 'enabled', budget_tokens: 8192 },
      { type: 'enabled', budget_tokens: 1024 },
      { type: 'enabled', budget_tokens: 8192 },
      { type: 'enabled', budget_tokens: 8192 },
    ])
    for (const body of bodies) {
      expect(body).toMatchObject({ max_tokens: 16384, temperature: 1 })
      expect(body).not.toHaveProperty('answerOnly')
    }
    expect(options).toEqual(before)
  })

  it.each([1023, 8192])(
    'still rejects an ordinary invalid extraBody thinking budget (%i)',
    async (budget) => {
      let requests = 0
      const client = createAnthropicClient({
        ...baseOptions,
        extraBody: { thinking: { type: 'enabled', budget_tokens: budget } },
        fetchImpl: async () => {
          requests++
          return jsonResponse({})
        },
      })
      await expect(client.chat({ messages: [], maxOutputTokens: 8192 })).rejects.toMatchObject({
        code: 'output_budget_exceeded',
      })
      expect(requests).toBe(0)
    },
  )
})

describe('provider-specific completion signals', () => {
  it.each(['stop', 'length', 'tool_calls', 'content_filter', 'function_call'])(
    'accepts known OpenAI finish_reason %s at EOF without DONE',
    async (reason) => {
      const client = createOpenAIClient({
        ...baseOptions,
        fetchImpl: (async () =>
          chunkedSSEResponse(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: reason }],
            })}`,
          )) as typeof fetch,
      })
      expect((await client.chatStream({ messages: [] }, () => {})).finishReason).toBe(reason)
    },
  )

  it('still reads usage after OpenAI finish_reason', async () => {
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        sseResponse([
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":3}}',
        ])) as typeof fetch,
    })
    expect((await client.chatStream({ messages: [] }, () => {})).usage).toEqual({
      inputTokens: 8,
      outputTokens: 3,
    })
  })

  it.each([null, '', 'vendor_unknown'])(
    'rejects unknown OpenAI finish_reason %j at EOF',
    async (reason) => {
      const client = createOpenAIClient({
        ...baseOptions,
        fetchImpl: (async () =>
          sseResponse([
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: reason }],
            })}`,
          ])) as typeof fetch,
      })
      await expect(client.chatStream({ messages: [] }, () => {})).rejects.toMatchObject({
        name: 'ModelRequestError',
        code: 'incomplete_stream',
      })
    },
  )

  it.each(['text', 'tool'])('rejects OpenAI %s deltas after finish_reason', async (kind) => {
    const protocol = streamProtocols[0]!
    const client = createOpenAIClient({
      ...baseOptions,
      fetchImpl: (async () =>
        sseResponse([
          protocol.finish,
          kind === 'text' ? protocol.partial : protocol.tool,
        ])) as typeof fetch,
    })
    await expect(client.chatStream({ messages: [] }, () => {})).rejects.toMatchObject({
      name: 'ModelRequestError',
      code: 'invalid_stream',
    })
  })

  it('does not treat Anthropic stop_reason as message completion', async () => {
    const protocol = streamProtocols[1]!
    const client = createAnthropicClient({
      ...baseOptions,
      fetchImpl: (async () => sseResponse([protocol.tool, protocol.finish])) as typeof fetch,
    })
    await expect(client.chatStream({ messages: [] }, () => {})).rejects.toMatchObject({
      name: 'ModelRequestError',
      code: 'incomplete_stream',
    })
  })

  it('Anthropic Prompt Caching 为长系统提示词、工具末尾与历史断点添加 ephemeral 标记并解析缓存用量', async () => {
    let sentBody: Record<string, any> = {}
    const client = createAnthropicClient({
      ...baseOptions,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body ?? '{}'))
        return jsonResponse({
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 200,
            cache_read_input_tokens: 1800,
            cache_creation_input_tokens: 100,
            output_tokens: 50,
          },
        })
      }) as typeof fetch,
    })
    const longSystem = '你是一名资深运维助手。'.repeat(160)
    const response = await client.chat({
      messages: [
        { role: 'system', content: longSystem },
        { role: 'user', content: '查磁盘' },
        { role: 'assistant', content: '好的' },
        { role: 'user', content: '继续查内存' },
      ],
      tools: [
        { name: 'df', parameters: { type: 'object' } },
        { name: 'free', parameters: { type: 'object' } },
      ],
    })
    expect(Array.isArray(sentBody.system)).toBe(true)
    expect(sentBody.system[0]?.cache_control).toEqual({ type: 'ephemeral' })
    expect(sentBody.tools[1]?.cache_control).toEqual({ type: 'ephemeral' })
    expect(sentBody.messages[1]?.content[0]?.cache_control).toEqual({ type: 'ephemeral' })
    expect(response.usage).toEqual({
      inputTokens: 2100,
      outputTokens: 50,
      cachedInputTokens: 1800,
      cacheCreationTokens: 100,
    })
  })
})
