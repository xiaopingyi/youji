import { afterEach, describe, expect, it, vi } from 'vitest'

import { CANCELLED_REASON, runAgentLoop } from '../src/loop'
import type { StreamingClient } from '../src/model'
import type {
  AgentEvent,
  AgentLoopOptions,
  AgentTool,
  ChatRequest,
  ChatResponse,
  GateVerdict,
  ModelClient,
  ToolCall,
  ToolExecution,
} from '../src/types'

const TOOLS: AgentTool[] = [
  { name: 'search_wiki', read_only: true },
  { name: 'read_file', read_only: true },
]

const usageOf = (inputTokens: number, outputTokens: number) => ({
  inputTokens,
  outputTokens,
})

const reply = (overrides: Partial<ChatResponse> = {}): ChatResponse => ({
  content: null,
  toolCalls: [],
  usage: usageOf(10, 5),
  ...overrides,
})

const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id,
  name,
  arguments: args,
})

function scriptedModel(script: Array<ChatResponse | Error>): {
  model: ModelClient
  requests: ChatRequest[]
} {
  const requests: ChatRequest[] = []
  const model: ModelClient = {
    async chat(request) {
      requests.push(request)
      const next = script.shift()
      if (next === undefined) {
        throw new Error(`未脚本化的模型调用：第 ${requests.length} 次`)
      }
      if (next instanceof Error) throw next
      return next
    },
  }
  return { model, requests }
}

function toolRunner() {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = []
  const callTool = async (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ): Promise<ToolExecution> => {
    calls.push({ name: tool.name, arguments: arguments_ })
    return { content: `${tool.name}:ok` }
  }
  return { calls, callTool }
}

function eventSink() {
  const events: AgentEvent[] = []
  return {
    events,
    onEvent: (event: AgentEvent) => {
      events.push(event)
    },
  }
}

function setup(script: Array<ChatResponse | Error>, overrides: Partial<AgentLoopOptions> = {}) {
  const { model, requests } = scriptedModel(script)
  const runner = toolRunner()
  const sink = eventSink()
  const options: AgentLoopOptions = {
    model,
    tools: TOOLS,
    callTool: runner.callTool,
    messages: [{ role: 'user', content: '磁盘使用率怎么样？' }],
    onEvent: sink.onEvent,
    ...overrides,
  }
  return { options, requests, calls: runner.calls, events: sink.events }
}

const kinds = (events: AgentEvent[]): string[] => events.map((event) => event.kind)

afterEach(() => {
  vi.useRealTimers()
})

describe('证据收口与有限续答', () => {
  it('证据准备完成后只请求答案，保留完整工具配对并预留正文', async () => {
    let ready = false
    const preparedTools: string[][] = []
    const { options, requests, events } = setup(
      [
        reply({ toolCalls: [call('c1', 'read_file', { host: 'a' })] }),
        reply({ content: '来源路径异常，具体节点未知。', finishReason: 'stop' }),
      ],
      {
        maxOutputTokens: 4096,
        contextBudgetTokens: 30000,
        completionHint: () => (ready ? '必要证据已就绪，按来源差异形成受限结论。' : undefined),
        callTool: async () => {
          ready = true
          return { content: '只读证据' }
        },
        prepareMessages: async (_messages, context) => {
          preparedTools.push((context?.tools ?? []).map((tool) => tool.name))
          return undefined
        },
      },
    )
    const result = await runAgentLoop(options)
    expect(result.content).toBe('来源路径异常，具体节点未知。')
    expect(requests).toHaveLength(2)
    expect(requests[0]?.answerOnly).toBeUndefined()
    expect(requests[1]).toMatchObject({ tools: [], answerOnly: true, maxOutputTokens: 8192 })
    expect(preparedTools[1]).toEqual([])
    expect(
      requests[1]?.messages
        .filter((message) => message.role === 'tool')
        .map((message) => message.tool_call_id),
    ).toEqual(['c1'])
    expect(events.some((event) => event.kind === 'answer_finalizing')).toBe(true)
  })

  it('回答截断最多续答一次，不再调用工具且累计真实用量', async () => {
    const { options, requests, calls, events } = setup(
      [
        reply({ content: '服务', finishReason: 'length', usage: usageOf(10, 4096) }),
        reply({ content: '正常。未知项已注明。', finishReason: 'stop', usage: usageOf(20, 100) }),
      ],
      { maxOutputTokens: 4096 },
    )
    const result = await runAgentLoop(options)
    expect(result.content).toBe('服务正常。未知项已注明。')
    expect(result.finishReason).toBe('stop')
    expect(result.usage).toEqual(usageOf(30, 4196))
    expect(result.steps).toBe(2)
    expect(result.toolCalls).toBe(0)
    expect(calls).toEqual([])
    expect(requests[1]).toMatchObject({ tools: [], answerOnly: true, maxOutputTokens: 8192 })
    expect(requests[1]?.messages.at(-1)?.content).toContain('直接从截断处接续')
    expect(events.filter((event) => event.kind === 'answer_continuation')).toHaveLength(1)
    expect(
      events
        .filter((event) => event.kind === 'assistant_delta')
        .map((event) => event.payload.content)
        .join(''),
    ).toBe(result.content)
  })

  it('续段返回后预算耗尽也保留已生成的完整正文', async () => {
    const { options, requests } = setup(
      [
        reply({ content: '前段', finishReason: 'length', usage: usageOf(10, 5) }),
        reply({ content: '续段', finishReason: 'stop', usage: usageOf(10, 5) }),
      ],
      { maxTotalTokens: 25 },
    )
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(result.content).toContain('前段续段')
    expect(requests).toHaveLength(2)
  })

  it('续答流式中途失败保留已返回的delta，不重复旧段', async () => {
    let turns = 0
    const { options, events } = setup([])
    options.model = {
      chat: async () => {
        throw new Error('不得使用非流式入口')
      },
      chatStream: async (_request: ChatRequest, onDelta: (delta: { content?: string }) => void) => {
        turns++
        onDelta({ content: turns === 1 ? '前段' : '续段' })
        if (turns === 2) throw new Error('流式失败')
        return reply({ content: '前段', finishReason: 'length' })
      },
    } as StreamingClient
    const result = await runAgentLoop(options)
    expect(result.content).toBe('前段续段')
    expect(result.finishReason).toBe('length')
    expect(turns).toBe(2)
    expect(
      events
        .filter((event) => event.kind === 'assistant_delta')
        .map((event) => event.payload.content)
        .join(''),
    ).toBe('前段续段')
  })

  it('续答仍截断时保留全文和length标志，不无限续答', async () => {
    const { options, requests } = setup([
      reply({ content: '前段', finishReason: 'length' }),
      reply({ content: '后段未完', finishReason: 'length' }),
    ])
    const result = await runAgentLoop(options)
    expect(result.content).toBe('前段后段未完')
    expect(result.finishReason).toBe('length')
    expect(requests).toHaveLength(2)
  })

  it.each(['empty', 'error'])('续答%s时保留已有正文并标不完整', async (failure) => {
    const { options, requests } = setup([
      reply({ content: '已写部分', finishReason: 'length' }),
      failure === 'empty' ? reply({ content: '' }) : new Error('模型不可用'),
    ])
    const result = await runAgentLoop(options)
    expect(result.content).toBe('已写部分')
    expect(result.finishReason).toBe('length')
    expect(requests).toHaveLength(2)
  })

  it('续答被内容过滤时保留过滤原因，不再续答', async () => {
    const { options, requests } = setup([
      reply({ content: '已写部分', finishReason: 'length' }),
      reply({ content: '', finishReason: 'content_filter' }),
    ])
    const result = await runAgentLoop(options)
    expect(result.content).toBe('已写部分')
    expect(result.finishReason).toBe('content_filter')
    expect(requests).toHaveLength(2)
  })

  it('内容过滤不续答', async () => {
    const { options, requests } = setup([
      reply({ content: '被过滤', finishReason: 'content_filter' }),
    ])
    expect((await runAgentLoop(options)).finishReason).toBe('content_filter')
    expect(requests).toHaveLength(1)
  })

  it('输出预留仍受小上下文预算约束', async () => {
    const { options, requests } = setup([reply({ content: '完成', finishReason: 'stop' })], {
      contextBudgetTokens: 3000,
      completionHint: () => '证据足够',
    })
    expect((await runAgentLoop(options)).stoppedReason).toBe('answer')
    expect(requests[0]?.maxOutputTokens).toBe(1000)
    expect(requests[0]?.tools).toEqual([])
  })

  it('Token预算已耗尽时保留截断正文，不请求续答', async () => {
    const { options, requests } = setup(
      [reply({ content: '已写部分', finishReason: 'length', usage: usageOf(20, 10) })],
      { maxTotalTokens: 25 },
    )
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(result.content).toContain('已写部分')
    expect(result.content).toContain('预算上限')
    expect(result.finishReason).toBe('length')
    expect(requests).toHaveLength(1)
  })

  it('轮次已到上限时不发续答，length结束原因保留', async () => {
    const { options, requests } = setup([reply({ content: '已写部分', finishReason: 'length' })], {
      maxSteps: 1,
      completionHint: () => '证据够了',
    })
    const result = await runAgentLoop(options)
    expect(result.content).toBe('已写部分')
    expect(result.finishReason).toBe('length')
    expect(requests).toHaveLength(1)
  })

  it('收口阶段返回工具调用时不执行它', async () => {
    const { options, calls } = setup([reply({ toolCalls: [call('forbidden', 'read_file')] })], {
      completionHint: () => '证据够了',
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('error')
    expect(result.error).toContain('收口阶段')
    expect(calls).toEqual([])
  })
})

describe('最终请求预算与取消', () => {
  it('动态 Schema 和召回必须计入最终预算，超限不发送请求', async () => {
    const { options, requests, calls, events } = setup([reply({ content: '不应调用' })], {
      contextBudgetTokens: 1200,
      dynamicTools: () => [{ name: 'dynamic_read', description: 'x'.repeat(8000) }],
      enrichMessages: async (messages) => [
        { role: 'system', content: 'y'.repeat(3500) },
        ...messages,
      ],
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('error')
    expect(result.error).toContain('上下文预算不足')
    expect(requests).toHaveLength(0)
    expect(calls).toHaveLength(0)
    expect(
      events.some((event) => event.kind === 'error' && event.payload.phase === 'request_budget'),
    ).toBe(true)
  })

  it('准备阶段接收到召回后的消息和实际动态工具', async () => {
    let seen: { tools: AgentTool[]; maxOutputTokens?: number } | undefined
    const { options, requests } = setup([reply({ content: '完成' })], {
      contextBudgetTokens: 1200,
      dynamicTools: () => [{ name: 'dynamic_read', description: '只读' }],
      enrichMessages: async (messages) => [{ role: 'system', content: '自动召回' }, ...messages],
      prepareMessages: async (messages, context) => {
        expect(messages[0]?.content).toBe('自动召回')
        seen = context
        return undefined
      },
    })
    expect((await runAgentLoop(options)).stoppedReason).toBe('answer')
    expect(seen?.tools.map((tool) => tool.name)).toContain('dynamic_read')
    expect(requests[0]?.maxOutputTokens).toBe(400)
  })

  it('模型返回最终回答时取消，不返回正常 answer', async () => {
    const controller = new AbortController()
    const { options } = setup([], {
      signal: controller.signal,
      model: {
        chat: async () => {
          controller.abort()
          return reply({ content: '不应提交' })
        },
      },
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('error')
    expect(result.error).toBe(CANCELLED_REASON)
    expect(result.content).toBeNull()
  })

  it('准备阶段的摘要调用计入运行 Token 预算', async () => {
    const { options, requests, events } = setup([reply({ content: '不应请求' })], {
      maxTotalTokens: 100,
      prepareMessages: async (_messages, context) => {
        context?.onUsage?.({ inputTokens: 200, outputTokens: 10 }, 5)
        return undefined
      },
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(requests).toHaveLength(0)
    expect(events.some((event) => event.kind === 'budget_exceeded')).toBe(true)
  })

  it('活动时长预算沿用恢复基线，不因恢复而归零', async () => {
    const { options, requests } = setup([reply({ content: '不应请求' })], {
      maxActiveSeconds: 1,
      baseline: {
        usage: { inputTokens: 0, outputTokens: 0 },
        steps: 0,
        toolCalls: 0,
        costUsd: 0,
        activeSeconds: 2,
      },
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(requests).toHaveLength(0)
  })

  it('最终回答保留模型结束原因', async () => {
    const { options } = setup([reply({ content: '只写了一半', finishReason: 'length' })])
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('answer')
    expect(result.finishReason).toBe('length')
  })
})

describe('runAgentLoop', () => {
  it('直接回答：没有工具调用时返回 answer', async () => {
    const { options, requests, calls, events } = setup([reply({ content: '磁盘使用率 42%' })])

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    expect(result.content).toBe('磁盘使用率 42%')
    expect(result.steps).toBe(1)
    expect(result.toolCalls).toBe(0)
    expect(result.usage).toEqual(usageOf(10, 5))
    expect(result.error).toBeUndefined()
    expect(requests).toHaveLength(1)
    expect(calls).toHaveLength(0)
    expect(kinds(events)).toEqual(['assistant_delta'])
    // 最终 assistant 回答也进入 messages
    expect(options.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: '磁盘使用率 42%',
    })
  })

  it('空 tool_calls 数组按最终回答处理', async () => {
    const { options, events } = setup([reply({ content: '没有问题', toolCalls: [] })])

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    expect(result.content).toBe('没有问题')
    expect(kinds(events)).not.toContain('tool_call')
    expect(kinds(events)).not.toContain('tool_result')
  })

  it('单工具：执行工具后把结果回填并继续', async () => {
    const { options, requests, calls } = setup([
      reply({
        content: '我先查 Wiki',
        toolCalls: [call('c1', 'search_wiki', { q: '磁盘' })],
      }),
      reply({ content: '磁盘 42%', usage: usageOf(20, 8) }),
    ])

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    expect(result.content).toBe('磁盘 42%')
    expect(result.steps).toBe(2)
    expect(result.toolCalls).toBe(1)
    expect(calls).toEqual([{ name: 'search_wiki', arguments: { q: '磁盘' } }])

    const second = requests[1]?.messages ?? []
    expect(second.map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
    expect(second[1]?.tool_calls).toHaveLength(1)
    expect(second[2]?.tool_call_id).toBe('c1')
    expect(second[2]?.content).toBe('search_wiki:ok')
  })

  it('同轮两个工具按原始顺序全部执行，只需两次模型请求完成', async () => {
    const { options, requests, calls, events } = setup([
      reply({
        toolCalls: [
          call('c1', 'search_wiki', { q: '磁盘' }),
          call('c2', 'read_file', { path: '/etc/hosts' }),
        ],
      }),
      reply({ content: '两处都查完了' }),
    ])

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    expect(result.content).toBe('两处都查完了')
    expect(result.steps).toBe(2)
    expect(result.toolCalls).toBe(2)
    expect(requests).toHaveLength(2)
    expect(calls).toEqual([
      { name: 'search_wiki', arguments: { q: '磁盘' } },
      { name: 'read_file', arguments: { path: '/etc/hosts' } },
    ])
    expect(kinds(events)).toEqual([
      'agent_step',
      'tool_call',
      'tool_result',
      'tool_call',
      'tool_result',
      'assistant_delta',
    ])
    expect(
      events.filter((event) => event.kind === 'tool_result').map((event) => event.payload),
    ).toEqual([
      expect.objectContaining({ id: 'c1', ok: true, executed: true }),
      expect.objectContaining({ id: 'c2', ok: true, executed: true }),
    ])
    const second = requests[1]?.messages ?? []
    expect(second.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'tool'])
    expect(second[1]?.tool_calls?.map((item) => item.id)).toEqual(['c1', 'c2'])
    expect(second.filter((message) => message.role === 'tool')).toEqual([
      { role: 'tool', content: 'search_wiki:ok', tool_call_id: 'c1', name: 'search_wiki' },
      { role: 'tool', content: 'read_file:ok', tool_call_id: 'c2', name: 'read_file' },
    ])
  })

  it.each(['throw', 'error', 'deny'] as const)(
    '同轮中间工具 %s 后下一工具仍执行，所有结果完整配对',
    async (failure) => {
      const runner = toolRunner()
      const { options, requests, events } = setup(
        [
          reply({
            toolCalls: [
              call('c1', 'search_wiki', { q: '磁盘' }),
              call('c2', 'read_file', { path: '/etc/hosts' }),
              call('c3', 'search_wiki', { q: '网络' }),
            ],
          }),
          reply({ content: '继续排查完成' }),
        ],
        {
          evaluate: (tool) =>
            failure === 'deny' && tool.name === 'read_file'
              ? { effect: 'deny', code: 'blocked', reason: '禁止读取' }
              : { effect: 'allow', code: 'ok', reason: '' },
          callTool: async (tool, arguments_) => {
            const execution = await runner.callTool(tool, arguments_)
            if (tool.name !== 'read_file') return execution
            if (failure === 'throw') throw new Error('ssh 连接超时')
            return { content: '文件读取失败', isError: true }
          },
        },
      )

      const result = await runAgentLoop(options)

      expect(result.stoppedReason).toBe('answer')
      expect(result.toolCalls).toBe(failure === 'deny' ? 2 : 3)
      expect(requests).toHaveLength(2)
      expect(runner.calls.map((item) => item.name)).toEqual(
        failure === 'deny'
          ? ['search_wiki', 'search_wiki']
          : ['search_wiki', 'read_file', 'search_wiki'],
      )
      expect(runner.calls.at(-1)?.arguments).toEqual({ q: '网络' })
      const results = events.filter((event) => event.kind === 'tool_result')
      expect(results.map((event) => event.payload.id)).toEqual(['c1', 'c2', 'c3'])
      expect(results.map((event) => event.payload.is_error)).toEqual([false, true, false])
      expect(results[1]?.payload.executed).toBe(failure === 'deny' ? undefined : true)
      const second = requests[1]?.messages ?? []
      expect(second[1]?.tool_calls?.map((item) => item.id)).toEqual(['c1', 'c2', 'c3'])
      const toolMessages = second.filter((message) => message.role === 'tool')
      expect(toolMessages.map((message) => message.tool_call_id)).toEqual(['c1', 'c2', 'c3'])
      expect(toolMessages[1]?.content).toContain(
        failure === 'deny' ? '权限拒绝' : failure === 'throw' ? 'ssh 连接超时' : '文件读取失败',
      )
      expect(toolMessages[2]?.content).toBe('search_wiki:ok')
    },
  )

  it.each(['approval', 'client'] as const)(
    '同轮第二工具 %s 暂停时保留后续调用，恢复直接执行并完整配对',
    async (pause) => {
      const { options, requests, calls, events } = setup(
        [
          reply({
            toolCalls: [
              call('c1', 'search_wiki', { q: '磁盘' }),
              call('c2', 'read_file', { path: '/etc/hosts' }),
              call('c3', 'search_wiki', { q: '网络' }),
            ],
          }),
          reply({ content: '恢复完成' }),
        ],
        {
          maxToolCalls: 4,
          tools: TOOLS.map((tool) =>
            pause === 'client' && tool.name === 'read_file'
              ? { ...tool, executor: 'client' }
              : tool,
          ),
          evaluate: (tool) =>
            tool.name === 'read_file' && pause === 'approval'
              ? { effect: 'ask', code: 'needs_approval', reason: '需要确认' }
              : { effect: 'allow', code: 'ok', reason: '' },
        },
      )

      const result = await runAgentLoop(options)

      const pauseKind = pause === 'approval' ? 'approval_required' : 'client_tool_required'
      expect(result.stoppedReason).toBe(pauseKind)
      expect(result.steps).toBe(1)
      expect(result.toolCalls).toBe(1)
      expect(requests).toHaveLength(1)
      expect(calls).toEqual([{ name: 'search_wiki', arguments: { q: '磁盘' } }])
      expect(events.find((event) => event.kind === pauseKind)?.payload).toMatchObject({
        [pause === 'approval' ? 'id' : 'call_id']: 'c2',
        name: 'read_file',
        arguments: { path: '/etc/hosts' },
      })
      const results = events.filter((event) => event.kind === 'tool_result')
      expect(results.map((event) => event.payload.id)).toEqual(['c1'])
      expect(results[0]?.payload).toMatchObject({ ok: true, executed: true })
      expect(
        events.some((event) => event.kind === 'tool_queued' && event.payload.id === 'c3'),
      ).toBe(true)
      expect(
        events.filter((event) => event.kind === 'tool_call').map((event) => event.payload.id),
      ).toEqual(['c1', 'c2', 'c3'])
      expect(options.messages[1]?.tool_calls?.map((item) => item.id)).toEqual(['c1', 'c2', 'c3'])
      const pausedMessages = options.messages.filter((message) => message.role === 'tool')
      expect(pausedMessages.map((message) => message.tool_call_id)).toEqual(['c1'])
      expect(pausedMessages[0]?.content).toBe('search_wiki:ok')

      // 暂停工具仍由调用方完成并回填，循环不伪造它的执行结果。
      options.messages.push({
        role: 'tool',
        content: 'read_file:resumed',
        tool_call_id: 'c2',
        name: 'read_file',
      })
      options.baseline = { usage: result.usage, steps: result.steps, toolCalls: 2, costUsd: 0 }
      options.initialToolCalls = [{ call: call('c3', 'search_wiki', { q: '网络' }) }]
      const resumed = await runAgentLoop(options)

      expect(resumed.stoppedReason).toBe('answer')
      expect(resumed.steps).toBe(2)
      expect(resumed.toolCalls).toBe(3)
      expect(requests).toHaveLength(2)
      expect(calls).toHaveLength(2)
      const second = requests[1]?.messages ?? []
      expect(second.map((message) => message.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'tool',
        'tool',
      ])
      const ids = second[1]?.tool_calls?.map((item) => item.id)
      expect(ids).toEqual(['c1', 'c2', 'c3'])
      const toolMessages = second.filter((message) => message.role === 'tool')
      expect(toolMessages).toHaveLength(3)
      expect(toolMessages.map((message) => message.tool_call_id).sort()).toEqual(ids)
      expect(toolMessages.find((message) => message.tool_call_id === 'c1')?.content).toBe(
        'search_wiki:ok',
      )
      expect(toolMessages.find((message) => message.tool_call_id === 'c2')?.content).toBe(
        'read_file:resumed',
      )
      expect(toolMessages.find((message) => message.tool_call_id === 'c3')?.content).toBe(
        'search_wiki:ok',
      )
    },
  )

  it('多轮：连续两轮工具后给出回答', async () => {
    const { options, requests } = setup([
      reply({ toolCalls: [call('c1', 'search_wiki')] }),
      reply({ toolCalls: [call('c2', 'read_file')] }),
      reply({ content: '汇总完成' }),
    ])

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    expect(result.content).toBe('汇总完成')
    expect(result.steps).toBe(3)
    expect(result.toolCalls).toBe(2)
    expect(requests).toHaveLength(3)
    const last = requests[2]?.messages ?? []
    expect(last.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
    ])
  })

  it('deny：不执行工具，回填错误结果并继续下一轮', async () => {
    const evaluate = (): GateVerdict => ({
      effect: 'deny',
      code: 'read_only_mode',
      reason: '只读模式不允许该工具',
    })
    const { options, calls, events } = setup(
      [reply({ toolCalls: [call('c1', 'read_file')] }), reply({ content: '那就先不读了' })],
      { evaluate },
    )

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    expect(result.content).toBe('那就先不读了')
    expect(result.toolCalls).toBe(0)
    expect(calls).toHaveLength(0)

    const toolResult = events.find((event) => event.kind === 'tool_result')
    expect(toolResult?.payload.is_error).toBe(true)
    expect(String(toolResult?.payload.content)).toContain('权限拒绝')
    expect(kinds(events)).not.toContain('approval_required')
  })

  it('ask：发 approval_required 事件后停止，不执行工具', async () => {
    const evaluate = (tool: AgentTool): GateVerdict =>
      tool.name === 'read_file'
        ? { effect: 'ask', code: 'needs_approval', reason: '写操作需要审批' }
        : { effect: 'allow', code: 'read_only', reason: '只读放行' }
    const { options, calls, events } = setup(
      [reply({ toolCalls: [call('c1', 'read_file', { path: '/etc/hosts' })] })],
      { evaluate },
    )

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('approval_required')
    expect(result.steps).toBe(1)
    expect(result.toolCalls).toBe(0)
    expect(calls).toHaveLength(0)

    const approval = events.find((event) => event.kind === 'approval_required')
    expect(approval?.payload).toMatchObject({
      id: 'c1',
      name: 'read_file',
      code: 'needs_approval',
    })
    expect(kinds(events)).not.toContain('tool_result')

    // 中断时保留 assistant(tool_calls)，方便调用方恢复会话
    const last = options.messages.at(-1)
    expect(last?.role).toBe('assistant')
    expect(last?.tool_calls).toHaveLength(1)
  })

  it('预算：累计 token 超过 maxTotalTokens 后停止且不再调模型', async () => {
    const { options, requests, events } = setup(
      [
        reply({
          toolCalls: [call('c1', 'search_wiki')],
          usage: usageOf(60, 60),
        }),
        reply({ content: '不该走到这里' }),
      ],
      { maxTotalTokens: 100 },
    )

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(result.steps).toBe(1)
    expect(result.toolCalls).toBe(0)
    expect(result.usage).toEqual(usageOf(60, 60))
    expect(requests).toHaveLength(1)
    const budget = events.find((event) => event.kind === 'budget_exceeded')
    expect(budget?.payload.maxTotalTokens).toBe(100)
  })

  it('步数：达到 maxSteps 后停止并返回 max_steps', async () => {
    const { options, requests, calls } = setup(
      [
        reply({ toolCalls: [call('c1', 'search_wiki')] }),
        reply({ toolCalls: [call('c2', 'read_file')] }),
        reply({ content: '不该走到这里' }),
      ],
      { maxSteps: 2 },
    )

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('max_steps')
    expect(result.steps).toBe(2)
    expect(result.toolCalls).toBe(2)
    expect(requests).toHaveLength(2)
    expect(calls).toHaveLength(2)
  })

  it('工具异常：作为工具错误回填给模型，运行继续', async () => {
    const { options, requests } = setup(
      [reply({ toolCalls: [call('c1', 'search_wiki')] }), reply({ content: '换个方式查' })],
      {
        callTool: async () => {
          throw new Error('ssh 连接超时')
        },
      },
    )

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    const toolMessage = requests[1]?.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('ssh 连接超时')
  })

  it('工具抛出取消错误时按取消结束', async () => {
    const { options } = setup([reply({ toolCalls: [call('c1', 'search_wiki')] })], {
      callTool: async () => {
        throw new Error('运行已取消')
      },
    })
    const result = await runAgentLoop(options)
    expect(result.error).toBe(CANCELLED_REASON)
  })

  it('参数不是合法 JSON：回填参数错误让模型重试', async () => {
    const { options, requests, calls } = setup([
      reply({
        toolCalls: [
          { id: 'c1', name: 'read_file', arguments: {}, invalidArguments: '{"path": "/etc' },
        ],
        finishReason: 'length',
      }),
      reply({ content: '已修正' }),
    ])
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('answer')
    expect(calls).toHaveLength(0)
    const toolMessage = requests[1]?.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('不是合法 JSON')
    expect(toolMessage?.content).toContain('截断')
  })

  it('429/5xx 按 Retry-After 或指数退避重试，不可重试错误直接失败', async () => {
    const delays: number[] = []
    const limited = Object.assign(new Error('模型请求失败（429）'), {
      status: 429,
      retryAfterMs: 1500,
    })
    const upstream = Object.assign(new Error('模型请求失败（503）'), { status: 503 })
    const { options, requests, events } = setup([limited, upstream, reply({ content: '好了' })], {
      sleep: async (ms) => {
        delays.push(ms)
      },
    })
    const result = await runAgentLoop(options)
    expect(result.content).toBe('好了')
    expect(requests).toHaveLength(3)
    expect(delays[0]).toBe(1500)
    expect(delays[1]).toBeGreaterThanOrEqual(2000)
    expect(events.filter((event) => event.kind === 'model_retry')).toHaveLength(2)

    const unauthorized = Object.assign(new Error('模型请求失败（401）'), { status: 401 })
    const failing = setup([unauthorized], { sleep: async () => {} })
    expect((await runAgentLoop(failing.options)).stoppedReason).toBe('error')
    expect(failing.requests).toHaveLength(1)
  })

  it('后续轮次的工具需要审批时正确暂停', async () => {
    const { options, calls } = setup(
      [
        reply({ toolCalls: [call('c1', 'search_wiki')] }),
        reply({ toolCalls: [call('c2', 'read_file')] }),
      ],
      {
        evaluate: (tool) =>
          tool.name === 'read_file'
            ? { effect: 'ask', code: 'needs_review', reason: '需要确认' }
            : { effect: 'allow', code: 'ok', reason: '' },
      },
    )
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('approval_required')
    expect(calls.map((item) => item.name)).toEqual(['search_wiki'])
  })

  it('相同参数重复调用达到上限后不再执行', async () => {
    const same = () =>
      reply({ toolCalls: [call(`c${Math.random()}`, 'search_wiki', { q: 'disk' })] })
    const { options, calls, requests } = setup([
      same(),
      same(),
      same(),
      same(),
      reply({ content: '结论' }),
    ])
    const result = await runAgentLoop(options)
    expect(result.content).toBe('结论')
    expect(calls).toHaveLength(3)
    const last = requests[4]?.messages.filter((message) => message.role === 'tool').at(-1)
    expect(last?.content).toContain('重复调用')
  })

  it('审批恢复沿用已消耗的预算', async () => {
    const { options } = setup([reply({ content: '不会执行到' })], {
      maxTotalTokens: 100,
      baseline: { usage: usageOf(90, 20), steps: 3, toolCalls: 2, costUsd: 0 },
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(result.steps).toBe(3)
  })

  it('模型异常：发 error 事件并返回 error', async () => {
    const { options, events } = setup([new Error('模型网关 502')])

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('error')
    expect(result.error).toContain('模型网关 502')
    expect(result.steps).toBe(0)
    const error = events.find((event) => event.kind === 'error')
    expect(error?.payload.phase).toBe('model')
  })

  it('带工具调用的一轮会先发 agent_step，带上步骤说明与计划工具', async () => {
    const { options, events } = setup([
      reply({ content: '先查磁盘。', toolCalls: [call('c1', 'search_wiki', { q: 'disk' })] }),
      reply({ content: '磁盘正常。' }),
    ])
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('answer')
    const step = events.find((event) => event.kind === 'agent_step')
    expect(step?.payload).toMatchObject({
      narration: '先查磁盘。',
      tools: ['search_wiki'],
    })
    const kinds = events.map((event) => event.kind)
    expect(kinds.indexOf('agent_step')).toBeLessThan(kinds.indexOf('tool_call'))
  })

  it('事件顺序：thinking → delta → tool_call → tool_result → delta', async () => {
    const { options, events } = setup([
      reply({
        thinking: '先查 Wiki 再回答',
        content: '正在检索',
        toolCalls: [call('c1', 'search_wiki')],
      }),
      reply({ content: '查到了' }),
    ])

    await runAgentLoop(options)

    expect(kinds(events)).toEqual([
      'assistant_thinking',
      'assistant_delta',
      'agent_step',
      'tool_call',
      'tool_result',
      'assistant_delta',
    ])
  })

  it('usage 在多轮之间累计', async () => {
    const { options } = setup([
      reply({
        toolCalls: [call('c1', 'search_wiki')],
        usage: usageOf(100, 20),
      }),
      reply({ content: '完成', usage: usageOf(150, 30) }),
    ])

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    expect(result.usage).toEqual(usageOf(250, 50))
  })

  it('信号取消：先记录已返回的成功结果，再停止同轮后续工具和模型请求', async () => {
    const controller = new AbortController()
    const callTool = vi.fn(async () => {
      controller.abort()
      return { content: '已完成操作' }
    })
    const { options, requests, events } = setup(
      [reply({ toolCalls: [call('c1', 'search_wiki'), call('c2', 'read_file')] })],
      { signal: controller.signal, maxToolCalls: 1, callTool },
    )

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('error')
    expect(result.error).toBe(CANCELLED_REASON)
    expect(result.toolCalls).toBe(1)
    expect(requests).toHaveLength(1)
    expect(callTool).toHaveBeenCalledTimes(1)
    const results = events.filter((event) => event.kind === 'tool_result')
    expect(results.map((event) => event.payload)).toEqual([
      expect.objectContaining({
        id: 'c1',
        content: '已完成操作',
        ok: true,
        is_error: false,
        executed: true,
      }),
    ])
    expect(options.messages.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'c1',
      content: '已完成操作',
    })
    expect(kinds(events).indexOf('tool_result')).toBeLessThan(kinds(events).indexOf('error'))
    expect(kinds(events)).not.toContain('budget_exceeded')
  })

  it('信号已取消：不调用模型直接返回', async () => {
    const controller = new AbortController()
    controller.abort()
    const { options, requests } = setup([reply({ content: '不该走到这里' })], {
      signal: controller.signal,
    })

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('error')
    expect(result.error).toBe(CANCELLED_REASON)
    expect(result.steps).toBe(0)
    expect(requests).toHaveLength(0)
  })

  it('未知工具：回填错误结果并让模型继续', async () => {
    const { options, calls } = setup([
      reply({ toolCalls: [call('c1', 'no_such_tool')] }),
      reply({ content: '我换个工具' }),
    ])

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    expect(result.toolCalls).toBe(0)
    expect(calls).toHaveLength(0)
    const toolMessage = options.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('未知工具')
  })

  it('优先使用 chatStream 并逐段发出增量事件', async () => {
    const deltas: string[] = []
    const streamingModel: StreamingClient = {
      chat: async () => {
        throw new Error('不应回退到非流式')
      },
      chatStream: async (
        _request: ChatRequest,
        onDelta: (delta: { content?: string; thinking?: string }) => void,
      ) => {
        onDelta({ thinking: '先检查磁盘' })
        onDelta({ content: '磁盘' })
        onDelta({ content: '正常' })
        return reply({ content: '磁盘正常' })
      },
    }
    const { options, events } = setup([], { model: streamingModel })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('answer')
    expect(result.content).toBe('磁盘正常')
    const thinking = kinds(events).filter((kind) => kind === 'assistant_thinking')
    const content = events.filter((event) => event.kind === 'assistant_delta')
    expect(thinking).toHaveLength(1)
    expect(content.map((event) => event.payload.content).join('')).toBe('磁盘正常')
    expect(content).toHaveLength(2)
  })

  describe.each([1, 2, 3])('工具调用预算 maxToolCalls=%i', (maxToolCalls) => {
    it.each([0, 1])('单轮请求 N+%i 个工具，只执行 exact N 且不再请求模型', async (extra) => {
      const pending = Array.from({ length: maxToolCalls + extra }, (_, index) =>
        call(`c${index + 1}`, 'search_wiki', { q: `disk-${index}` }),
      )
      const { options, requests, calls, events } = setup(
        [reply({ toolCalls: pending }), reply({ content: '不会到这里' })],
        { maxToolCalls },
      )

      const result = await runAgentLoop(options)

      expect(result.stoppedReason).toBe('budget_exceeded')
      expect(result.steps).toBe(1)
      expect(result.toolCalls).toBe(maxToolCalls)
      expect(calls.map((item) => item.arguments)).toEqual(
        pending.slice(0, maxToolCalls).map((item) => item.arguments),
      )
      expect(requests).toHaveLength(1)
      const results = events.filter((event) => event.kind === 'tool_result')
      expect(results.map((event) => event.payload.id)).toEqual(
        pending.slice(0, maxToolCalls).map((item) => item.id),
      )
      expect(results.every((event) => event.payload.executed === true)).toBe(true)
      expect(options.messages.filter((message) => message.role === 'tool')).toHaveLength(
        maxToolCalls,
      )
      const budget = events.find((event) => event.kind === 'budget_exceeded')
      expect(budget?.payload.reasons).toEqual([
        `工具调用预算已用尽（${maxToolCalls}/${maxToolCalls}）`,
      ])
      expect(budget?.payload.budget).toMatchObject({
        tool_calls: maxToolCalls,
        max_tool_calls: maxToolCalls,
      })
    })

    it.each([0, 1])('多轮请求 N+%i 个工具，只发 N 次模型请求并执行 exact N', async (extra) => {
      const script = Array.from({ length: maxToolCalls + extra }, (_, index) =>
        reply({ toolCalls: [call(`c${index + 1}`, 'search_wiki', { q: `disk-${index}` })] }),
      )
      const { options, requests, calls, events } = setup(
        [...script, reply({ content: '不会到这里' })],
        { maxToolCalls },
      )

      const result = await runAgentLoop(options)

      expect(result.stoppedReason).toBe('budget_exceeded')
      expect(result.steps).toBe(maxToolCalls)
      expect(result.toolCalls).toBe(maxToolCalls)
      expect(calls).toHaveLength(maxToolCalls)
      expect(requests).toHaveLength(maxToolCalls)
      expect(events.filter((event) => event.kind === 'tool_result')).toHaveLength(maxToolCalls)
    })

    it('baseline 已到 N 时，不准备上下文、不请求模型、不执行工具', async () => {
      const prepareMessages = vi.fn(async () => undefined)
      const enrichMessages = vi.fn(async () => undefined)
      const { options, requests, calls } = setup([reply({ content: '不会到这里' })], {
        maxToolCalls,
        baseline: { usage: usageOf(20, 10), steps: 2, toolCalls: maxToolCalls, costUsd: 0 },
        prepareMessages,
        enrichMessages,
      })

      const result = await runAgentLoop(options)

      expect(result.stoppedReason).toBe('budget_exceeded')
      expect(result.steps).toBe(2)
      expect(result.toolCalls).toBe(maxToolCalls)
      expect(result.usage).toEqual(usageOf(20, 10))
      expect(requests).toHaveLength(0)
      expect(calls).toHaveLength(0)
      expect(prepareMessages).not.toHaveBeenCalled()
      expect(enrichMessages).not.toHaveBeenCalled()
    })

    it('baseline 为 N-1 时，恢复后只允许执行剩余一次', async () => {
      const { options, requests, calls, events } = setup(
        [reply({ toolCalls: [call('c1', 'search_wiki'), call('c2', 'read_file')] })],
        {
          maxToolCalls,
          baseline: { usage: usageOf(20, 10), steps: 2, toolCalls: maxToolCalls - 1, costUsd: 0 },
        },
      )

      const result = await runAgentLoop(options)

      expect(result.stoppedReason).toBe('budget_exceeded')
      expect(result.steps).toBe(3)
      expect(result.toolCalls).toBe(maxToolCalls)
      expect(result.usage).toEqual(usageOf(30, 15))
      expect(requests).toHaveLength(1)
      expect(calls).toEqual([{ name: 'search_wiki', arguments: {} }])
      expect(events.filter((event) => event.kind === 'tool_result')).toHaveLength(1)
    })
  })

  it('deny、invalid 和未知工具不消耗实际次数预算', async () => {
    const { options, requests, calls, events } = setup(
      [
        reply({
          toolCalls: [
            call('denied', 'read_file'),
            { ...call('invalid', 'search_wiki'), invalidArguments: '{' },
            call('unknown', 'no_such_tool'),
            call('executed', 'search_wiki'),
            call('blocked', 'search_wiki', { q: 'next' }),
          ],
        }),
      ],
      {
        maxToolCalls: 1,
        evaluate: (tool) =>
          tool.name === 'read_file'
            ? { effect: 'deny', code: 'blocked', reason: '禁止读取' }
            : { effect: 'allow', code: 'ok', reason: '' },
      },
    )

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(result.toolCalls).toBe(1)
    expect(requests).toHaveLength(1)
    expect(calls).toEqual([{ name: 'search_wiki', arguments: {} }])
    const results = events.filter((event) => event.kind === 'tool_result')
    expect(results.map((event) => event.payload.id)).toEqual([
      'denied',
      'invalid',
      'unknown',
      'executed',
    ])
    expect(results.map((event) => event.payload.executed)).toEqual([
      undefined,
      undefined,
      undefined,
      true,
    ])
  })

  it.each(['throw', 'error'] as const)(
    '实际执行工具 %s 仍消耗次数并保留失败结果',
    async (failure) => {
      const callTool = vi.fn(async () => {
        if (failure === 'throw') throw new Error('ssh 连接超时')
        return { content: '读取失败', isError: true }
      })
      const { options, requests, events } = setup(
        [reply({ toolCalls: [call('c1', 'search_wiki'), call('c2', 'read_file')] })],
        { maxToolCalls: 1, callTool },
      )

      const result = await runAgentLoop(options)

      expect(result.stoppedReason).toBe('budget_exceeded')
      expect(result.toolCalls).toBe(1)
      expect(callTool).toHaveBeenCalledTimes(1)
      expect(requests).toHaveLength(1)
      expect(
        events.filter((event) => event.kind === 'tool_result').map((event) => event.payload),
      ).toEqual([expect.objectContaining({ id: 'c1', ok: false, is_error: true, executed: true })])
      expect(options.messages.at(-1)?.content).toContain(
        failure === 'throw' ? 'ssh 连接超时' : '读取失败',
      )
    },
  )

  it('重复拦截的未执行调用不消耗次数预算，仍允许第四次不同参数执行', async () => {
    const pending = [
      ...Array.from({ length: 4 }, (_, index) =>
        call(`c${index + 1}`, 'search_wiki', { q: 'disk' }),
      ),
      call('c5', 'search_wiki', { q: 'network' }),
      call('c6', 'read_file'),
    ]
    const { options, requests, calls, events } = setup([reply({ toolCalls: pending })], {
      maxToolCalls: 4,
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(result.toolCalls).toBe(4)
    expect(requests).toHaveLength(1)
    expect(calls.map((item) => item.arguments)).toEqual([
      { q: 'disk' },
      { q: 'disk' },
      { q: 'disk' },
      { q: 'network' },
    ])
    const results = events.filter((event) => event.kind === 'tool_result')
    expect(results.map((event) => event.payload.id)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5'])
    expect(results[3]?.payload.executed).toBeUndefined()
    expect(String(results[3]?.payload.content)).toContain('重复调用')
  })

  it('0 保留不限语义，Token/时长/次数/费用不会误停', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const pending = Array.from({ length: 4 }, (_, index) =>
      call(`c${index}`, 'search_wiki', { q: `disk-${index}` }),
    )
    const { options, requests, calls } = setup(
      [reply({ toolCalls: pending, usage: usageOf(300_000, 100_000) }), reply({ content: '完成' })],
      {
        maxToolCalls: 0,
        maxTotalTokens: 0,
        maxActiveSeconds: 0,
        maxCostUsd: 0,
        pricing: { inputPricePerMillion: 1_000_000, outputPricePerMillion: 1_000_000 },
        prepareMessages: async () => {
          vi.setSystemTime(Date.now() + 60_000)
          return undefined
        },
      },
    )
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('answer')
    expect(result.toolCalls).toBe(4)
    expect(result.usage).toEqual(usageOf(300_010, 100_005))
    expect(calls).toHaveLength(4)
    expect(requests).toHaveLength(2)
  })

  it('baseline 步数达到 maxSteps 时，即使次数有余额也不再请求', async () => {
    const { options, requests, calls } = setup([reply({ content: '不会到这里' })], {
      maxSteps: 2,
      maxToolCalls: 3,
      baseline: { usage: usageOf(20, 10), steps: 2, toolCalls: 1, costUsd: 0 },
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('max_steps')
    expect(result.steps).toBe(2)
    expect(result.toolCalls).toBe(1)
    expect(requests).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it('Token/费用恰好等于响应后上限时不误判为次数或时长硬边界', async () => {
    const { options, requests, calls } = setup(
      [
        reply({ toolCalls: [call('c1', 'search_wiki')], usage: usageOf(10, 5) }),
        reply({ content: '完成', usage: usageOf(0, 0) }),
      ],
      {
        maxTotalTokens: 15,
        maxCostUsd: 10,
        pricing: { inputPricePerMillion: 1_000_000, outputPricePerMillion: 0 },
      },
    )
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('answer')
    expect(result.usage).toEqual(usageOf(10, 5))
    expect(requests).toHaveLength(2)
    expect(calls).toHaveLength(1)
  })

  it('费用预算按 token 单价累计后停止', async () => {
    const { options, events } = setup([reply({ content: '完成' })], {
      maxCostUsd: 0.000001,
      pricing: { inputPricePerMillion: 1_000_000, outputPricePerMillion: 0 },
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('budget_exceeded')
    const budget = events.find((item) => item.kind === 'budget_exceeded')
    expect(budget?.payload.reasons).toEqual([expect.stringContaining('费用预算')])
  })

  describe('异步边界预算与取消', () => {
    it.each(['prepareMessages', 'enrichMessages'] as const)(
      '%s 恰好耗尽时长，不新发模型请求',
      async (phase) => {
        vi.useFakeTimers()
        vi.setSystemTime(0)
        const enrichMessages = vi.fn(async () => undefined)
        const prepareMessages = vi.fn(async () => undefined)
        const { options, requests, calls, events } = setup([reply({ content: '不会到这里' })], {
          maxActiveSeconds: 1,
          enrichMessages,
          prepareMessages,
          [phase]: async () => {
            await new Promise((resolve) => setTimeout(resolve, 1000))
            return undefined
          },
        })

        const running = runAgentLoop(options)
        await vi.advanceTimersByTimeAsync(1000)
        const result = await running

        expect(result.stoppedReason).toBe('budget_exceeded')
        expect(result.steps).toBe(0)
        expect(requests).toHaveLength(0)
        expect(calls).toHaveLength(0)
        if (phase === 'enrichMessages') expect(options.prepareMessages).not.toHaveBeenCalled()
        expect(
          events.find((event) => event.kind === 'budget_exceeded')?.payload.budget,
        ).toMatchObject({
          active_seconds: 1,
          max_active_seconds: 1,
        })
      },
    )

    it.each(['prepareMessages', 'enrichMessages'] as const)(
      '%s 等待中取消，不新发模型请求',
      async (phase) => {
        vi.useFakeTimers()
        const controller = new AbortController()
        const { options, requests } = setup([reply({ content: '不会到这里' })], {
          signal: controller.signal,
          [phase]: async () => {
            await new Promise((resolve) => setTimeout(resolve, 100))
            controller.abort()
            return undefined
          },
        })

        const running = runAgentLoop(options)
        await vi.advanceTimersByTimeAsync(100)
        const result = await running

        expect(result.error).toBe(CANCELLED_REASON)
        expect(result.steps).toBe(0)
        expect(requests).toHaveLength(0)
      },
    )

    it('prepare 与 enrich 的时长累加，召回超期抛错也不能新发请求', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(0)
      const { options, requests, events } = setup([reply({ content: '不会到这里' })], {
        maxActiveSeconds: 1,
        prepareMessages: async () => {
          await new Promise((resolve) => setTimeout(resolve, 600))
          return undefined
        },
        enrichMessages: async () => {
          await new Promise((resolve) => setTimeout(resolve, 401))
          throw new Error('召回失败')
        },
      })
      const running = runAgentLoop(options)
      await vi.advanceTimersByTimeAsync(1001)
      const result = await running
      expect(result.stoppedReason).toBe('budget_exceeded')
      expect(requests).toHaveLength(0)
      expect(events.find((event) => event.kind === 'error')?.payload.phase).toBe('enrich_messages')
    })

    it('尚未到时长边界时仍可请求模型并执行工具', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(0)
      const { options, requests, calls } = setup(
        [reply({ toolCalls: [call('c1', 'search_wiki')] }), reply({ content: '完成' })],
        {
          maxActiveSeconds: 1,
          prepareMessages: async () => {
            await new Promise((resolve) => setTimeout(resolve, 499))
            return undefined
          },
        },
      )
      const running = runAgentLoop(options)
      await vi.advanceTimersByTimeAsync(998)
      const result = await running
      expect(result.stoppedReason).toBe('answer')
      expect(requests).toHaveLength(2)
      expect(calls).toHaveLength(1)
    })

    it.each(['chat', 'chatStream'] as const)(
      '%s 退避最多等到预算到期，届时不发第二次尝试',
      async (method) => {
        vi.useFakeTimers()
        vi.setSystemTime(0)
        const limited = Object.assign(new Error('429'), { status: 429, retryAfterMs: 1500 })
        const { options, requests, events } = setup([limited, reply({ content: '不会到这里' })], {
          maxActiveSeconds: 1,
        })
        if (method === 'chatStream') {
          const chat = options.model.chat.bind(options.model)
          options.model = { chat, chatStream: (request) => chat(request) } as StreamingClient
        }
        const running = runAgentLoop(options)
        await vi.advanceTimersByTimeAsync(1000)
        const result = await running
        expect(result.stoppedReason).toBe('budget_exceeded')
        expect(result.steps).toBe(0)
        expect(requests).toHaveLength(1)
        expect(Date.now()).toBe(1000)
        expect(events.find((event) => event.kind === 'model_retry')?.payload.delay_ms).toBe(1000)
      },
    )

    it('自定义退避超期返回后重查预算，不新发请求', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(0)
      const limited = Object.assign(new Error('429'), { status: 429, retryAfterMs: 100 })
      const { options, requests } = setup([limited, reply({ content: '不会到这里' })], {
        maxActiveSeconds: 1,
        sleep: async () => {
          await new Promise((resolve) => setTimeout(resolve, 1001))
        },
      })
      const running = runAgentLoop(options)
      await vi.advanceTimersByTimeAsync(1001)
      const result = await running
      expect(result.stoppedReason).toBe('budget_exceeded')
      expect(requests).toHaveLength(1)
    })

    it('退避中取消后不新发请求', async () => {
      vi.useFakeTimers()
      const controller = new AbortController()
      const limited = Object.assign(new Error('429'), { status: 429, retryAfterMs: 1500 })
      const { options, requests } = setup([limited, reply({ content: '不会到这里' })], {
        signal: controller.signal,
      })
      const running = runAgentLoop(options)
      await vi.advanceTimersByTimeAsync(100)
      controller.abort()
      const result = await running
      expect(result.error).toBe(CANCELLED_REASON)
      expect(requests).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('模型失败时已经到期，不开始退避或重试', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(0)
      const chat = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        throw Object.assign(new Error('429'), { status: 429, retryAfterMs: 1500 })
      })
      const sleep = vi.fn(async () => {})
      const { options, events } = setup([], { model: { chat }, maxActiveSeconds: 1, sleep })
      const running = runAgentLoop(options)
      await vi.advanceTimersByTimeAsync(1000)
      const result = await running
      expect(result.stoppedReason).toBe('budget_exceeded')
      expect(chat).toHaveBeenCalledTimes(1)
      expect(sleep).not.toHaveBeenCalled()
      expect(kinds(events)).not.toContain('model_retry')
    })

    it.each(['time', 'abort'] as const)(
      '工具入口再次检查 %s，策略返回放行也不能执行',
      async (boundary) => {
        vi.useFakeTimers()
        vi.setSystemTime(0)
        const controller = new AbortController()
        const { options, requests, calls } = setup(
          [reply({ toolCalls: [call('c1', 'search_wiki')] })],
          {
            signal: controller.signal,
            maxActiveSeconds: 1,
            evaluate: () => {
              if (boundary === 'time') vi.setSystemTime(1000)
              else controller.abort()
              return { effect: 'allow', code: 'ok', reason: '' }
            },
          },
        )
        const result = await runAgentLoop(options)
        expect(result.stoppedReason).toBe(boundary === 'time' ? 'budget_exceeded' : 'error')
        if (boundary === 'abort') expect(result.error).toBe(CANCELLED_REASON)
        expect(requests).toHaveLength(1)
        expect(calls).toHaveLength(0)
        expect(result.toolCalls).toBe(0)
      },
    )

    it('没有 deadline 的进行中请求返回后仍计量，但到期不执行工具或新发请求', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(0)
      const onUsage = vi.fn()
      const chat = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1001))
        return reply({ toolCalls: [call('c1', 'search_wiki')], usage: usageOf(30, 10) })
      })
      const { options, calls } = setup([], { model: { chat }, maxActiveSeconds: 1, onUsage })
      const running = runAgentLoop(options)
      await vi.advanceTimersByTimeAsync(1001)
      const result = await running
      expect(result.stoppedReason).toBe('budget_exceeded')
      expect(result.usage).toEqual(usageOf(30, 10))
      expect(onUsage).toHaveBeenCalledWith(usageOf(30, 10), 1001)
      expect(chat).toHaveBeenCalledTimes(1)
      expect(calls).toHaveLength(0)
    })

    it.each([false, true])(
      '工具超期返回时保留真实结果（isError=%s），停止同轮后续工具',
      async (isError) => {
        vi.useFakeTimers()
        vi.setSystemTime(0)
        const callTool = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1000))
          return { content: '实际执行结果', isError }
        })
        const { options, requests, events } = setup(
          [reply({ toolCalls: [call('c1', 'search_wiki'), call('c2', 'read_file')] })],
          { callTool, maxActiveSeconds: 1 },
        )
        const running = runAgentLoop(options)
        await vi.advanceTimersByTimeAsync(1000)
        const result = await running
        expect(result.stoppedReason).toBe('budget_exceeded')
        expect(result.toolCalls).toBe(1)
        expect(requests).toHaveLength(1)
        expect(callTool).toHaveBeenCalledTimes(1)
        expect(
          events.filter((event) => event.kind === 'tool_result').map((event) => event.payload),
        ).toEqual([
          expect.objectContaining({
            id: 'c1',
            content: '实际执行结果',
            executed: true,
            is_error: isError,
            ok: !isError,
          }),
        ])
        expect(options.messages.at(-1)).toMatchObject({
          role: 'tool',
          tool_call_id: 'c1',
          content: '实际执行结果',
        })
      },
    )
  })

  it('执行时长预算用尽后停止', async () => {
    const { options, events } = setup([], {
      maxActiveSeconds: 0.01,
      model: {
        chat: async () => {
          await new Promise((resolve) => setTimeout(resolve, 30))
          return reply({ content: '慢回答' })
        },
      },
    })
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(result.content).toContain('预算上限')
    const budget = events.find((item) => item.kind === 'budget_exceeded')
    expect(budget?.payload.reasons).toEqual([expect.stringContaining('执行时长预算')])
  })

  it('prepareMessages：替换后的消息进入模型请求与后续上下文', async () => {
    let calls = 0
    const { options, requests } = setup([reply({ content: '完成' })], {
      prepareMessages: async (messages) => {
        calls += 1
        return [{ role: 'system', content: '压缩摘要' }, ...messages]
      },
    })

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('answer')
    expect(calls).toBe(1)
    expect(requests[0]?.messages.map((message) => message.content)).toContain('压缩摘要')
    expect(options.messages[0]?.content).toBe('压缩摘要')
  })

  it('prepareMessages 抛错时以 error 结束并发出事件', async () => {
    const { options, events, requests } = setup([reply({ content: '不会用到' })], {
      prepareMessages: async () => {
        throw new Error('压缩失败')
      },
    })

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('error')
    expect(result.error).toContain('压缩失败')
    expect(requests).toHaveLength(0)
    expect(kinds(events)).toContain('error')
  })

  it('动态工具：每轮合并进可见工具并可实际调用', async () => {
    const extra: AgentTool = { name: 'mcp__disk__usage', read_only: true }
    const { options, requests, calls } = setup(
      [reply({ toolCalls: [call('c1', 'mcp__disk__usage')] }), reply({ content: '磁盘 42%' })],
      { tools: [], dynamicTools: () => [extra] },
    )

    const result = await runAgentLoop(options)

    expect(requests[0]?.tools?.map((tool) => tool.name)).toContain('mcp__disk__usage')
    expect(calls).toEqual([{ name: 'mcp__disk__usage', arguments: {} }])
    expect(result.content).toBe('磁盘 42%')
  })
})

describe('enrichMessages', () => {
  it('在每次模型调用前可以注入自动召回附件', async () => {
    const { model, requests } = scriptedModel([
      reply({ toolCalls: [call('c1', 'search_wiki', { query: 'mdc' })] }),
      reply({ content: '完成' }),
    ])
    const runner = {
      async run() {
        return { content: 'ok' }
      },
    }
    const result = await runAgentLoop({
      model,
      tools: TOOLS,
      callTool: () => runner.run() as Promise<ToolExecution>,
      messages: [{ role: 'user', content: '帮我查 MDC' }],
      enrichMessages: async (messages, meta) => [
        ...messages,
        {
          role: 'system',
          content: `RECALL-CONTEXT step=${meta.step} tools=${meta.toolCalls}`,
        },
      ],
    })
    expect(result.stoppedReason).toBe('answer')
    expect(JSON.stringify(requests[0]?.messages)).toContain('RECALL-CONTEXT step=0 tools=0')
    expect(JSON.stringify(requests[1]?.messages)).toContain('RECALL-CONTEXT step=1 tools=1')
  })
})

describe('normalizeArguments', () => {
  it('会话只选一台主机时自动补全 host', async () => {
    const { model } = scriptedModel([
      reply({ toolCalls: [call('c1', 'run_shell', { command: 'hostname' })] }),
      reply({ content: '完成' }),
    ])
    const seen: Array<Record<string, unknown>> = []
    await runAgentLoop({
      model,
      tools: [
        {
          name: 'run_shell',
          read_only: false,
          parameters: { properties: { host: {}, command: {} } },
        },
      ],
      callTool: async (_tool, arguments_) => {
        seen.push(arguments_)
        return { content: 'ok' }
      },
      messages: [{ role: 'user', content: '看主机' }],
      normalizeArguments: (_tool, arguments_) => ({ ...arguments_, host: 'shengluosai' }),
    })
    expect(seen[0]).toMatchObject({ host: 'shengluosai', command: 'hostname' })
  })
})

describe('model transient retry', () => {
  it('没有输出正文时对 fetch failed 自动重试', async () => {
    const requests: ChatRequest[] = []
    const model: ModelClient = {
      async chat(request) {
        requests.push(request)
        if (requests.length === 1) throw new Error('fetch failed')
        return reply({ content: '重试后完成' })
      },
    }
    const events: AgentEvent[] = []
    const result = await runAgentLoop({
      model,
      tools: [],
      callTool: async () => ({ content: 'ok' }),
      messages: [{ role: 'user', content: '测试重试' }],
      onEvent: (event) => events.push(event),
    })
    expect(result.stoppedReason).toBe('answer')
    expect(result.content).toBe('重试后完成')
    expect(requests).toHaveLength(2)
    expect(events.some((event) => event.kind === 'model_retry')).toBe(true)
  })
})

describe('tool 消息配对清理', () => {
  it('发送前丢弃孤立工具结果与结果不齐的调用', async () => {
    const requests: ChatRequest[] = []
    const model: ModelClient = {
      async chat(request) {
        requests.push(request)
        return reply({ content: '完成' })
      },
    }
    await runAgentLoop({
      model,
      tools: TOOLS,
      callTool: async () => ({ content: 'ok' }),
      maxSteps: 1,
      messages: [
        { role: 'user', content: '开始' },
        { role: 'tool', content: '孤儿结果', tool_call_id: 'missing' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'a1', name: 'search_wiki', arguments: {} },
            { id: 'a2', name: 'read_file', arguments: {} },
          ],
        },
        { role: 'tool', content: '只有一半', tool_call_id: 'a1' },
        { role: 'assistant', content: '继续' },
      ],
    })
    const sent = requests[0]?.messages ?? []
    expect(sent.some((message) => message.role === 'tool')).toBe(false)
    expect(sent.some((message) => message.tool_calls?.length)).toBe(false)
    expect(sent.map((message) => message.content)).toEqual(['开始', '继续'])
  })

  it('检测到 A-B-A-B-A-B 震荡后发出 loop_detected 并注入纠偏提示', async () => {
    const requests: ChatRequest[] = []
    let turn = 0
    const model: ModelClient = {
      async chat(request) {
        requests.push({ ...request, messages: [...request.messages] })
        turn += 1
        if (turn <= 6) {
          const name = turn % 2 === 1 ? 'search_wiki' : 'read_file'
          return reply({ toolCalls: [{ id: `c${turn}`, name, arguments: { q: turn } }] })
        }
        return reply({ content: '已跳出震荡并总结结论' })
      },
    }
    const events: Array<{ kind: string; payload: Record<string, unknown> }> = []
    const result = await runAgentLoop({
      model,
      tools: TOOLS,
      callTool: async () => ({ content: 'ok' }),
      maxSteps: 10,
      messages: [{ role: 'user', content: '排查' }],
      onEvent: (event) => events.push(event),
    })
    expect(result.stoppedReason).toBe('answer')
    expect(events.some((e) => e.kind === 'loop_detected' && e.payload.kind === 'oscillation')).toBe(
      true,
    )
    expect(
      requests[6]?.messages.some((m) => String(m.content ?? '').includes('陷入重复或震荡')),
    ).toBe(true)
  })

  it('运行中纠偏指令会在下一次模型调用前注入上下文并发出 steer_applied', async () => {
    const queue: string[] = []
    const requests: ChatRequest[] = []
    let turn = 0
    const model: ModelClient = {
      async chat(request) {
        requests.push({ ...request, messages: [...request.messages] })
        turn += 1
        if (turn === 1) {
          return reply({ toolCalls: [{ id: 'c1', name: 'search_wiki', arguments: { q: 'nginx' } }] })
        }
        return reply({ content: '已改查 openresty' })
      },
    }
    const events: Array<{ kind: string; payload: Record<string, unknown> }> = []
    const result = await runAgentLoop({
      model,
      tools: TOOLS,
      callTool: async () => {
        queue.push('别查 nginx 了，改查 openresty')
        return { content: 'nginx status' }
      },
      consumeSteering: () => queue.splice(0),
      maxSteps: 5,
      messages: [{ role: 'user', content: '排查 502' }],
      onEvent: (event) => events.push(event),
    })
    expect(result.content).toBe('已改查 openresty')
    expect(events.some((e) => e.kind === 'steer_applied')).toBe(true)
    expect(
      requests[1]?.messages.some((m) =>
        String(m.content ?? '').includes('别查 nginx 了，改查 openresty'),
      ),
    ).toBe(true)
  })

  it('零工具调用却编造端口探测结果时自动拦截纠偏并触发真实工具调用', async () => {
    let turn = 0
    const called: string[] = []
    const events: Array<{ kind: string; payload: Record<string, unknown> }> = []
    const model: ModelClient = {
      async chat() {
        turn += 1
        if (turn === 1) {
          return reply({
            content:
              '从本机探测 192.168.1.226：\n| 19999 | `refused` | ~5ms |\n本轮仅做了本地端口探测与配置读取。',
          })
        }
        if (turn === 2) {
          return reply({
            toolCalls: [{ id: 'p1', name: 'search_wiki', arguments: { q: '19999' } }],
          })
        }
        return reply({ content: '已通过工具真实核实，19999 端口开放。' })
      },
    }
    const result = await runAgentLoop({
      model,
      tools: TOOLS,
      callTool: async (tool) => {
        called.push(tool.name)
        return { content: 'port 19999 open' }
      },
      maxSteps: 5,
      messages: [{ role: 'user', content: '测试 192.168.1.226:19999' }],
      onEvent: (event) => events.push(event),
    })
    expect(called).toEqual(['search_wiki'])
    expect(result.content).toBe('已通过工具真实核实，19999 端口开放。')
    expect(
      events.some(
        (e) =>
          e.kind === 'answer_continuation' && e.payload.reason === 'unverified_execution_claim',
      ),
    ).toBe(true)
  })
})
