import { describe, expect, it } from 'vitest'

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

  it('每轮只执行一个工具，其余回填未执行，下一轮继续', async () => {
    const { options, calls, events } = setup([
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
    expect(result.toolCalls).toBe(1)
    expect(calls.map((item) => item.name)).toEqual(['search_wiki'])
    const skipped = events.find(
      (event) => event.kind === 'tool_result' && event.payload.id === 'c2',
    )
    expect(String(skipped?.payload.content)).toContain('超过上限')
  })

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
        toolCalls: [{ id: 'c1', name: 'read_file', arguments: {}, invalidArguments: '{"path": "/etc' }],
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
    const same = () => reply({ toolCalls: [call(`c${Math.random()}`, 'search_wiki', { q: 'disk' })] })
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

  it('信号取消：工具执行后检测到 abort 即停止', async () => {
    const controller = new AbortController()
    const { options, requests, events } = setup(
      [reply({ toolCalls: [call('c1', 'search_wiki')] })],
      {
        signal: controller.signal,
        callTool: async () => {
          controller.abort()
          return { content: '已完成一半' }
        },
      },
    )

    const result = await runAgentLoop(options)

    expect(result.stoppedReason).toBe('error')
    expect(result.error).toBe(CANCELLED_REASON)
    expect(requests).toHaveLength(1)
    expect(kinds(events)).toContain('error')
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

  it('工具调用次数预算用尽后停止', async () => {
    const { options, calls } = setup(
      [
        reply({ toolCalls: [call('c1', 'search_wiki')] }),
        reply({ toolCalls: [call('c2', 'read_file')] }),
        reply({ content: '不会到这里' }),
      ],
      { maxToolCalls: 1, maxSteps: 5 },
    )
    const result = await runAgentLoop(options)
    expect(result.stoppedReason).toBe('budget_exceeded')
    expect(calls).toHaveLength(2)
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
      tools: [{ name: 'run_shell', read_only: false, parameters: { properties: { host: {}, command: {} } } }],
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
        { role: 'assistant', content: null, tool_calls: [{ id: 'a1', name: 'search_wiki', arguments: {} }, { id: 'a2', name: 'read_file', arguments: {} }] },
        { role: 'tool', content: '只有一半', tool_call_id: 'a1' },
        { role: 'assistant', content: '继续' },
      ],
    })
    const sent = requests[0]?.messages ?? []
    expect(sent.some((message) => message.role === 'tool')).toBe(false)
    expect(sent.some((message) => message.tool_calls?.length)).toBe(false)
    expect(sent.map((message) => message.content)).toEqual(['开始', '继续'])
  })
})
