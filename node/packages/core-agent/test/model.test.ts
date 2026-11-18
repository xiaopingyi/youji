import { describe, expect, it } from 'vitest'

import {
  createAnthropicClient,
  createModelClient,
  createOpenAIClient,
  ModelRequestError,
} from '../src/model'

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
