import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import {
  appendCompaction,
  appendSessionEvent,
  applySchema,
  approvals,
  createRun,
  getRun,
  latestCompaction,
  listRunEvents,
  searchSessionEvents,
  sessionEvents,
  loadExtensionPayload,
  messages,
  openDatabase,
  readSchemaFile,
  runs,
  sessions,
  usageRecords,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { executeRun } from '../src/executor'
import { createAnthropicClient, createOpenAIClient } from '../src/model'
import type { AgentTool, ChatRequest, ChatResponse } from '../src/types'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-executor-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function addSession(db: OpsDatabase, id = 's-1'): void {
  db.insert(sessions)
    .values({
      id,
      title: id,
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
}

function fakeModel(responses: ChatResponse[], requests: ChatRequest[] = []) {
  return {
    chat: async (request: ChatRequest) => {
      requests.push(request)
      const response = responses.shift()
      if (!response) throw new Error('没有更多模型响应')
      return response
    },
  }
}

const answer = (content: string, input = 10, output = 2): ChatResponse => ({
  content,
  toolCalls: [],
  usage: { inputTokens: input, outputTokens: output },
})

const toolCall = (name: string, arguments_: Record<string, unknown>): ChatResponse => ({
  content: null,
  toolCalls: [{ id: 'call-1', name, arguments: arguments_ }],
  usage: { inputTokens: 10, outputTokens: 2 },
})

const tool: AgentTool = { name: 'run_command', description: '命令' }

function addMessage(
  db: OpsDatabase,
  sessionId: string,
  role: 'user' | 'assistant',
  content: string,
) {
  const inserted = db.insert(messages).values({ sessionId, role, content, attachmentIds: [] }).run()
  appendSessionEvent(db, {
    sessionId,
    kind: 'message',
    role,
    content,
    payload: { message_id: Number(inserted.lastInsertRowid) },
  })
}

function seedLongHistory(db: OpsDatabase, turns = 6): void {
  for (let index = 0; index < turns; index += 1) {
    addMessage(db, 's-1', 'user', `旧问题 ${index}：${'x'.repeat(400)}`)
    addMessage(db, 's-1', 'assistant', `旧回答 ${index}：${'y'.repeat(400)}`)
  }
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('executeRun', () => {
  it('截断回答一次续答后完整落库，不再标记不完整', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '给出结论' })
    const requests: ChatRequest[] = []
    const result = await executeRun({
      db,
      runId: run.id,
      tools: [],
      model: fakeModel(
        [
          { ...answer('已有证据：'), finishReason: 'length' },
          { ...answer('路径异常，具体节点未知。'), finishReason: 'stop' },
        ],
        requests,
      ),
      callTool: async () => {
        throw new Error('续答不得执行工具')
      },
    })
    expect(result.status).toBe('succeeded')
    expect(getRun(db, run.id)?.answer).toBe('已有证据：路径异常，具体节点未知。')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ tools: [], answerOnly: true })
    expect(listRunEvents(db, run.id).some((event) => event.kind === 'answer_incomplete')).toBe(
      false,
    )
    expect(db.select().from(usageRecords).all()).toHaveLength(2)
    expect(
      db
        .select()
        .from(messages)
        .all()
        .filter((message) => message.role === 'assistant'),
    ).toHaveLength(1)
  })

  it('证据收口回调经执行器传入，不消耗剩余工具预算', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '已完成必要核验' })
    const requests: ChatRequest[] = []
    const result = await executeRun({
      db,
      runId: run.id,
      tools: [tool],
      model: fakeModel([answer('形成受限结论。')], requests),
      completionHint: () => '已经具备必要诊断证据',
      callTool: async () => {
        throw new Error('不得再执行工具')
      },
    })
    expect(result.status).toBe('succeeded')
    expect(requests[0]).toMatchObject({ tools: [], answerOnly: true })
    expect(listRunEvents(db, run.id).some((event) => event.kind === 'answer_finalizing')).toBe(true)
  })

  it('persists a simple answer', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '你好' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([answer('你好！')]),
      tools: [],
      callTool: async () => ({ content: '' }),
    })
    expect(result.status).toBe('succeeded')
    expect(getRun(db, run.id)?.status).toBe('succeeded')
    expect(getRun(db, run.id)?.answer).toBe('你好！')
    const stored = db.select().from(messages).all()
    expect(stored.at(-1)).toMatchObject({ role: 'assistant', content: '你好！' })
    const kinds = listRunEvents(db, run.id).map((event) => event.kind)
    expect(kinds).toContain('status')
    expect(kinds).toContain('assistant_delta')
    expect(kinds).toContain('answer')
  })

  it('每步说明同时写入会话事件，可在会话历史中搜索', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '查磁盘' })
    await executeRun({
      db,
      runId: run.id,
      model: fakeModel([
        {
          content: '先查磁盘使用率，确认是否接近阈值。',
          toolCalls: [{ id: 'call-1', name: 'run_command', arguments: { command: 'df -h' } }],
          usage: { inputTokens: 5, outputTokens: 3 },
        },
        answer('磁盘 45%，正常'),
      ]),
      tools: [tool],
      callTool: async () => ({ content: '45%' }),
    })
    const step = db
      .select()
      .from(sessionEvents)
      .all()
      .find((row) => row.kind === 'agent_step')
    expect(step?.content).toContain('先查磁盘使用率')
    const hits = searchSessionEvents(db, 's-1', '先查磁盘使用率')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]?.snippet ?? '').toContain('先查磁盘')
  })

  it('records per-call usage with model and latency', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '你好' })
    await executeRun({
      db,
      runId: run.id,
      model: fakeModel([answer('你好！', 11, 5)]),
      modelName: 'demo-model',
      pricing: { inputPricePerMillion: 2, outputPricePerMillion: 4 },
      tools: [],
      callTool: async () => ({ content: '' }),
    })
    const rows = db.select().from(usageRecords).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      runId: run.id,
      sessionId: 's-1',
      model: 'demo-model',
      promptTokens: 11,
      completionTokens: 5,
      totalTokens: 16,
      usageSource: 'provider',
    })
    expect(rows[0]?.latencyMs).toBeGreaterThanOrEqual(0)
    expect(rows[0]?.costUsd).toBeCloseTo(0.000042, 10)
  })

  it('executes a tool then answers', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '检查磁盘' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([toolCall('run_command', { command: 'df -h' }), answer('磁盘正常')]),
      tools: [tool],
      callTool: async () => ({ content: 'disk ok' }),
    })
    expect(result.status).toBe('succeeded')
    const kinds = listRunEvents(db, run.id).map((event) => event.kind)
    expect(kinds).toContain('tool_call')
    expect(kinds).toContain('tool_result')
    expect(getRun(db, run.id)?.answer).toBe('磁盘正常')
  })

  it('feeds a thrown tool error back to the model instead of failing the run', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '检查' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([toolCall('run_command', { command: 'df' }), answer('ssh 不通，稍后再试')]),
      tools: [tool],
      callTool: async () => {
        throw new Error('ssh 超时')
      },
    })
    expect(result.status).toBe('succeeded')
    const toolResult = listRunEvents(db, run.id).find((event) => event.kind === 'tool_result')
    expect(toolResult?.payload).toMatchObject({ is_error: true })
    expect(String(toolResult?.payload.content)).toContain('ssh 超时')
  })

  it('fails the run when the model throws', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '你好' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: {
        chat: async () => {
          throw new Error('模型不可用')
        },
      },
      tools: [],
      callTool: async () => ({ content: '' }),
    })
    expect(result.status).toBe('failed')
    expect(getRun(db, run.id)?.error).toContain('模型不可用')
  })

  it.each(['openai', 'anthropic'] as const)(
    'HTTP 200 的 %s 流内错误落为失败且不执行工具',
    async (protocol) => {
      const db = createDatabase()
      addSession(db)
      const run = createRun(db, { sessionId: 's-1', question: '读取状态' })
      const payload =
        protocol === 'anthropic'
          ? 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"partial","name":"run_command","input":{}}}\n\nevent: error\ndata: {"type":"error","error":{"type":"permission_error","message":"stream rejected"}}\n\n'
          : 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"partial","function":{"name":"run_command","arguments":"{}"}}]}}]}\n\nevent: error\ndata: {"error":{"code":403,"message":"stream rejected"}}\n\n'
      const options = {
        baseUrl: 'http://127.0.0.1',
        model: 'test',
        fetchImpl: async () =>
          new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      }
      const model =
        protocol === 'anthropic' ? createAnthropicClient(options) : createOpenAIClient(options)
      let operations = 0
      const result = await executeRun({
        db,
        runId: run.id,
        model,
        tools: [tool],
        callTool: async () => {
          operations++
          return { content: '不应执行' }
        },
      })
      expect(result.status).toBe('failed')
      expect(operations).toBe(0)
      const events = listRunEvents(db, run.id)
      expect(
        events.some((event) => event.kind === 'error' && event.payload?.phase === 'model'),
      ).toBe(true)
      expect(events.some((event) => event.kind === 'answer')).toBe(false)
    },
  )

  it('模型鉴权失败时返回友好提示与错误事件', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '你好' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: {
        chat: async () => {
          throw new Error('HTTP 401 Unauthorized: invalid api key')
        },
      },
      tools: [],
      callTool: async () => ({ content: '' }),
    })
    expect(result.status).toBe('failed')
    expect(result.error).toContain('鉴权失败')
    expect(getRun(db, run.id)?.error).toContain('鉴权失败')
    const event = listRunEvents(db, run.id).find((item) => item.kind === 'error')
    expect(event?.payload).toMatchObject({
      model_unavailable: true,
      detail: expect.stringContaining('401'),
    })
  })

  it('取消请求会中止进行中的模型调用', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '慢请求' })
    let startedResolve: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const model = {
      chat: (request: ChatRequest) =>
        new Promise<ChatResponse>((_resolve, reject) => {
          startedResolve()
          request.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    }
    const pending = executeRun({
      db,
      runId: run.id,
      model,
      tools: [],
      callTool: async () => ({ content: '' }),
    })
    await started
    db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
    const result = await pending
    expect(result.status).toBe('cancelled')
    expect(getRun(db, run.id)?.status).toBe('cancelled')
  })

  it('模型请求客户端工具时收到取消，不下发新的 pending', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '读取本地文件' })
    const clientTool: AgentTool = { name: 'local_read', executor: 'client', read_only: true }
    const result = await executeRun({
      db,
      runId: run.id,
      tools: [clientTool],
      model: {
        async chat() {
          db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
          return {
            content: null,
            toolCalls: [{ id: 'cancelled-client', name: clientTool.name, arguments: {} }],
            usage: { inputTokens: 1, outputTokens: 1 },
          }
        },
      },
      callTool: async () => {
        throw new Error('不得执行客户端工具')
      },
    })
    const { clientToolCalls } = await import('@ops-agent/core-db')
    expect(result.status).toBe('cancelled')
    expect(db.select().from(clientToolCalls).all()).toHaveLength(0)
    expect(listRunEvents(db, run.id).some((event) => event.kind === 'client_tool_required')).toBe(
      false,
    )
  })

  it('工具成功返回时即使收到取消，也保留结果并停止后续调用', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '执行两步' })
    let operations = 0
    let modelCalls = 0
    const result = await executeRun({
      db,
      runId: run.id,
      tools: [tool],
      model: {
        async chat() {
          modelCalls += 1
          return {
            content: null,
            toolCalls: [
              { id: 'completed', name: tool.name, arguments: {} },
              { id: 'next', name: tool.name, arguments: {} },
            ],
            usage: { inputTokens: 1, outputTokens: 1 },
          }
        },
      },
      callTool: async () => {
        operations += 1
        db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
        return { content: 'OPERATION_COMPLETED' }
      },
    })
    expect(operations).toBe(1)
    expect(modelCalls).toBe(1)
    expect(result.status).toBe('cancelled')
    const results = listRunEvents(db, run.id).filter((event) => event.kind === 'tool_result')
    expect(results).toHaveLength(1)
    expect(results[0]?.payload).toMatchObject({
      id: 'completed',
      ok: true,
      executed: true,
      content: 'OPERATION_COMPLETED',
    })
  })

  it.each([false, true])('最终回答返回时取消，summary=%s，不保存成功答复', async (summary) => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '回答取消边界' })
    let calls = 0
    const result = await executeRun({
      db,
      runId: run.id,
      tools: [tool],
      maxSteps: summary ? 1 : 100,
      model: {
        async chat() {
          calls++
          if (summary && calls === 1) return toolCall(tool.name, {})
          db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
          return answer('不应保存的最终答复')
        },
      },
      callTool: async () => ({ content: 'ok' }),
    })
    expect(result.status).toBe('cancelled')
    expect(getRun(db, run.id)?.answer).toBeNull()
    expect(listRunEvents(db, run.id).some((event) => event.kind === 'answer')).toBe(false)
    expect(
      db
        .select()
        .from(messages)
        .all()
        .some((message) => message.content === '不应保存的最终答复'),
    ).toBe(false)
  })

  it('动态 Schema 大于预算时不触发模型调用，且当前问题保持完整', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '不能截断的当前问题' })
    let requests = 0
    const result = await executeRun({
      db,
      runId: run.id,
      contextBudgetTokens: 1200,
      tools: [],
      dynamicTools: () => [{ name: 'dynamic', description: 'x'.repeat(8000) }],
      model: {
        async chat() {
          requests++
          return answer('不应请求')
        },
      },
      callTool: async () => ({ content: '不应执行' }),
    })
    expect(result.status).toBe('failed')
    expect(requests).toBe(0)
    expect(getRun(db, run.id)?.question).toBe(run.question)
    expect(latestCompaction(db, 's-1')).toBeNull()
  })

  it('包括回合上限总结在内的模型请求全部满足最终上下文预算', async () => {
    const db = createDatabase()
    addSession(db)
    seedLongHistory(db, 4)
    const run = createRun(db, { sessionId: 's-1', question: '查看状态' })
    const requests: ChatRequest[] = []
    const { estimateMessageTokens, estimateToolSchemaTokens } = await import('../src/compaction')
    await executeRun({
      db,
      runId: run.id,
      contextBudgetTokens: 1200,
      maxSteps: 1,
      tools: [tool],
      dynamicTools: () => [{ name: 'dynamic', description: 'x'.repeat(200) }],
      enrichMessages: async (messages) => [{ role: 'system', content: '召回资料' }, ...messages],
      model: {
        async chat(request) {
          requests.push(structuredClone(request))
          if (request.temperature === 0) return answer('旧记录已压缩')
          return requests.filter((item) => item.temperature !== 0).length === 1
            ? toolCall(tool.name, {})
            : answer('上限总结')
        },
      },
      callTool: async () => ({ content: '日志'.repeat(6000) }),
    })
    expect(requests.filter((request) => request.temperature !== 0)).toHaveLength(2)
    for (const request of requests) {
      const used =
        request.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0) +
        estimateToolSchemaTokens(request.tools ?? []) +
        (request.maxOutputTokens ?? 0)
      expect(used).toBeLessThanOrEqual(1200)
    }
  })

  it('stops on the token budget', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '你好' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([answer('x', 100, 10)]),
      tools: [],
      callTool: async () => ({ content: '' }),
      maxTotalTokens: 5,
    })
    expect(result.status).toBe('budget_exceeded')
    expect(getRun(db, run.id)?.status).toBe('budget_exceeded')
  })

  it('summarizes instead of failing after the maximum number of steps', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '循环' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([
        toolCall('run_command', { command: 'df' }),
        answer('已基于已完成步骤总结'),
      ]),
      tools: [tool],
      callTool: async () => ({ content: 'ok' }),
      maxSteps: 1,
    })
    expect(result.status).toBe('succeeded')
    expect(result.answer).toContain('已完成步骤')
    expect(getRun(db, run.id)?.status).toBe('succeeded')
    const events = listRunEvents(db, run.id)
    expect(events.some((event) => event.kind === 'limit_reached')).toBe(true)
    expect(events.some((event) => event.kind === 'answer')).toBe(true)
  })

  it('回合上限总结把运行推过 Token 预算时保留总结但不记成功', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '循环' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([
        toolCall('run_command', { command: 'df' }),
        {
          content: '总结不应算成功',
          toolCalls: [],
          usage: { inputTokens: 300, outputTokens: 50 },
        },
      ]),
      tools: [tool],
      callTool: async () => ({ content: 'ok' }),
      maxSteps: 1,
      maxTotalTokens: 100,
    })
    expect(result.status).toBe('budget_exceeded')
    expect(result.answer).toContain('总结不应算成功')
    expect(getRun(db, run.id)?.status).toBe('budget_exceeded')
    expect(getRun(db, run.id)?.answer).toContain('总结不应算成功')
    const events = listRunEvents(db, run.id)
    expect(events.some((event) => event.kind === 'answer')).toBe(false)
    const budget = events.find((event) => event.kind === 'budget_exceeded')
    expect(budget?.payload?.phase).toBe('max_steps_summary')
  })

  it('自动压缩的摘要用量进入运行账本与 Token 预算', async () => {
    const db = createDatabase()
    addSession(db)
    seedLongHistory(db, 4)
    const run = createRun(db, { sessionId: 's-1', question: '当前问题' })
    const requests: ChatRequest[] = []
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel(
        [
          {
            content: '模型压缩摘要',
            toolCalls: [],
            usage: { inputTokens: 2000, outputTokens: 50 },
          },
        ],
        requests,
      ),
      tools: [],
      callTool: async () => ({ content: '' }),
      contextBudgetTokens: 800,
      maxOutputTokens: 200,
      maxTotalTokens: 500,
    })
    expect(result.status).toBe('budget_exceeded')
    expect(requests).toHaveLength(1)
    const ledger = db.select().from(usageRecords).all()
    expect(ledger.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(2050)
    const usageEvents = listRunEvents(db, run.id).filter((event) => event.kind === 'context_usage')
    expect(usageEvents.at(-1)?.payload).toMatchObject({ run_tokens: 2050 })
  })

  it('输出达到上限的最终回答保留内容但标记为不完整', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '长回答' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([
        {
          content: '只写了一半的结论',
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 2 },
          finishReason: 'length',
        },
      ]),
      tools: [],
      callTool: async () => ({ content: '' }),
    })
    expect(result.status).toBe('succeeded')
    const events = listRunEvents(db, run.id)
    expect(events.some((event) => event.kind === 'answer')).toBe(true)
    expect(events.find((event) => event.kind === 'answer_incomplete')?.payload).toMatchObject({
      reason: 'output_truncated',
      finish_reason: 'length',
    })
  })

  it('passes prior messages to the model', async () => {
    const db = createDatabase()
    addSession(db)
    db.insert(messages)
      .values({ sessionId: 's-1', role: 'assistant', content: '上一轮回答', attachmentIds: [] })
      .run()
    const run = createRun(db, { sessionId: 's-1', question: '继续' })
    const requests: ChatRequest[] = []
    await executeRun({
      db,
      runId: run.id,
      model: fakeModel([answer('好的')], requests),
      tools: [],
      callTool: async () => ({ content: '' }),
    })
    const contents = requests[0]?.messages.map((message) => message.content)
    expect(contents).toContain('上一轮回答')
    expect(contents).toContain('继续')
  })

  it('creates an approval and waits when the gate asks', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '重启' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([toolCall('run_command', { command: 'systemctl restart nginx' })]),
      tools: [tool],
      callTool: async () => ({ content: 'restarted' }),
      evaluate: () => ({ effect: 'ask', code: 'tool_requires_approval', reason: '需要审批' }),
    })
    expect(result.status).toBe('waiting_approval')
    expect(getRun(db, run.id)?.status).toBe('waiting_approval')
    const approvalRows = db.select().from(approvals).all()
    expect(approvalRows).toHaveLength(1)
    const event = listRunEvents(db, run.id).find((item) => item.kind === 'approval_required')
    expect(event?.payload).toMatchObject({
      approval_id: approvalRows[0]?.id,
      call_id: 'call-1',
      tool: 'run_command',
    })
  })

  it('审批前调用注入的审批补充，并把摘要、扩展字段和事件字段落库', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '执行脚本' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([toolCall('run_command', { command: 'python3 -c "x"', host: 'web-1' })]),
      tools: [tool],
      callTool: async () => ({ content: 'should not run' }),
      evaluate: () => ({ effect: 'ask', code: 'policy_unresolved', reason: '需要确认' }),
      reviewApproval: async ({ pending }) => ({
        summary: `复核 ${pending.toolName}`,
        ttlMinutes: 30,
        extension: { key: 'test.review', payload: { level: 'high' } },
        eventFields: { risk_level: 'high' },
      }),
    })
    expect(result.status).toBe('waiting_approval')
    const event = listRunEvents(db, run.id).find((item) => item.kind === 'approval_required')
    expect(event?.payload).toMatchObject({ risk_level: 'high', summary: '复核 run_command' })
    const approval = db.select().from(approvals).all()[0]
    expect(loadExtensionPayload(db, 'approvals', approval?.id ?? '', 'test.review')).toEqual({
      level: 'high',
    })
  })

  it('审批补充失败时仍然创建审批', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '执行脚本' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([toolCall('run_command', { command: 'ls', host: 'web-1' })]),
      tools: [tool],
      callTool: async () => ({ content: 'should not run' }),
      evaluate: () => ({ effect: 'ask', code: 'needs_review', reason: '需要确认' }),
      reviewApproval: async () => {
        throw new Error('review down')
      },
    })
    expect(result.status).toBe('waiting_approval')
    expect(db.select().from(approvals).all()[0]?.summary).toBe('需要确认')
  })

  it('风险评估期间取消运行，不再创建审批或回到等待状态', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '执行脚本' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([toolCall('run_command', { command: 'ls', host: 'web-1' })]),
      tools: [tool],
      callTool: async () => ({ content: 'should not run' }),
      evaluate: () => ({ effect: 'ask', code: 'needs_review', reason: '需要确认' }),
      reviewApproval: async () => {
        db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
        return { summary: '复核完成' }
      },
    })
    expect(result.status).toBe('cancelled')
    expect(getRun(db, run.id)?.status).toBe('cancelled')
    expect(db.select().from(approvals).all()).toHaveLength(0)
    expect(listRunEvents(db, run.id).some((event) => event.kind === 'approval_required')).toBe(
      false,
    )
  })

  it('records a gate denial and continues to the answer', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '执行' })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([toolCall('run_command', { command: 'rm -rf /' }), answer('已拒绝')]),
      tools: [tool],
      callTool: async () => ({ content: 'should not run' }),
      evaluate: () => ({ effect: 'deny', code: 'catastrophic_command', reason: '灾难命令' }),
    })
    expect(result.status).toBe('succeeded')
    const results = listRunEvents(db, run.id).filter((event) => event.kind === 'tool_result')
    expect(results[0]?.payload).toMatchObject({ is_error: true })
  })

  it('压缩检查点覆盖的旧消息不再注入模型', async () => {
    const db = createDatabase()
    addSession(db)
    db.insert(messages)
      .values({
        sessionId: 's-1',
        role: 'user',
        content: '旧问题：磁盘满了',
        attachmentIds: [],
        createdAt: '2026-01-01 00:00:00',
      })
      .run()
    appendCompaction(db, 's-1', { summary: '旧对话摘要', coversEventId: 0 })
    const run = createRun(db, { sessionId: 's-1', question: '新问题' })
    const inserted = db
      .insert(messages)
      .values({ sessionId: 's-1', role: 'assistant', content: '新回答', attachmentIds: [] })
      .run()
    const newMessageId = Number(inserted.lastInsertRowid)
    appendSessionEvent(db, {
      sessionId: 's-1',
      runId: run.id,
      kind: 'message',
      role: 'assistant',
      content: '新回答',
      payload: { message_id: newMessageId },
    })
    const requests: ChatRequest[] = []
    await executeRun({
      db,
      runId: run.id,
      model: fakeModel([answer('完成')], requests),
      tools: [],
      callTool: async () => ({ content: '' }),
    })
    const contents = requests[0]?.messages.map((message) => message.content ?? '').join('\n') ?? ''
    expect(contents).toContain('旧对话摘要')
    expect(contents).not.toContain('旧问题：磁盘满了')
    expect(contents).toContain('新回答')
  })

  it('超出上下文预算时自动压缩并写入检查点', async () => {
    const db = createDatabase()
    addSession(db)
    seedLongHistory(db)
    const run = createRun(db, { sessionId: 's-1', question: '当前问题' })
    const requests: ChatRequest[] = []
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([answer('模型压缩摘要'), answer('完成')], requests),
      tools: [],
      callTool: async () => ({ content: '' }),
      contextBudgetTokens: 1000,
      maxOutputTokens: 300,
    })

    expect(result.status).toBe('succeeded')
    // 第一次请求是摘要，第二次才是真正的作答。
    expect(requests).toHaveLength(2)
    expect(requests[0]?.tools).toBeUndefined()
    const contents = requests[1]?.messages.map((message) => message.content ?? '').join('\n') ?? ''
    expect(contents).toContain('模型压缩摘要')
    expect(contents).not.toContain('旧问题 0')
    expect(contents).toContain('旧问题 5')
    expect(contents).toContain('当前问题')

    const compaction = latestCompaction(db, 's-1')
    expect(compaction?.content).toBe('模型压缩摘要')
    expect(compaction?.payload).toMatchObject({
      method: 'llm',
      covers_event_id: expect.any(Number),
    })
    expect(
      Number((compaction?.payload as Record<string, unknown>).covers_event_id),
    ).toBeGreaterThan(0)
    expect(Number((compaction?.payload as Record<string, unknown>).event_count)).toBeGreaterThan(0)

    const kinds = listRunEvents(db, run.id).map((event) => event.kind)
    expect(kinds).toContain('context_compacting')
    expect(kinds).toContain('context_compacted')
  })

  it('压缩检查点让后续运行不再注入被覆盖的消息', async () => {
    const db = createDatabase()
    addSession(db)
    seedLongHistory(db, 4)
    const first = createRun(db, { sessionId: 's-1', question: '第一次问题' })
    await executeRun({
      db,
      runId: first.id,
      model: fakeModel([answer('第一次摘要'), answer('第一次回答')]),
      tools: [],
      callTool: async () => ({ content: '' }),
      contextBudgetTokens: 800,
      maxOutputTokens: 250,
    })

    const checkpoint = latestCompaction(db, 's-1')
    expect(
      Number((checkpoint?.payload as Record<string, unknown>)?.covers_event_id),
    ).toBeGreaterThan(0)

    const second = createRun(db, { sessionId: 's-1', question: '第二次问题' })
    const requests: ChatRequest[] = []
    await executeRun({
      db,
      runId: second.id,
      model: fakeModel([answer('第二次回答')], requests),
      tools: [],
      callTool: async () => ({ content: '' }),
    })
    const contents = requests[0]?.messages.map((message) => message.content ?? '').join('\n') ?? ''
    expect(contents).toContain('第一次摘要')
    expect(contents).not.toContain('旧问题 0')
    expect(contents).toContain('第二次问题')
  })

  it('摘要模型失败时回退确定性摘要', async () => {
    const db = createDatabase()
    addSession(db)
    seedLongHistory(db, 5)
    const run = createRun(db, { sessionId: 's-1', question: '当前问题' })
    let calls = 0
    const model = {
      chat: async () => {
        calls += 1
        if (calls === 1) throw new Error('摘要模型不可用')
        return answer('完成')
      },
    }
    const result = await executeRun({
      db,
      runId: run.id,
      model,
      tools: [],
      callTool: async () => ({ content: '' }),
      contextBudgetTokens: 900,
      maxOutputTokens: 300,
    })
    expect(result.status).toBe('succeeded')
    const compaction = latestCompaction(db, 's-1')
    expect(compaction?.payload).toMatchObject({ method: 'deterministic' })
    expect(compaction?.content).toContain('[较早对话]')
  })

  it('上下文未超预算时不压缩', async () => {
    const db = createDatabase()
    addSession(db)
    addMessage(db, 's-1', 'user', '短消息')
    const run = createRun(db, { sessionId: 's-1', question: '当前问题' })
    await executeRun({
      db,
      runId: run.id,
      model: fakeModel([answer('完成')]),
      tools: [],
      callTool: async () => ({ content: '' }),
      contextBudgetTokens: 12000,
      maxOutputTokens: 4096,
    })
    expect(latestCompaction(db, 's-1')).toBeNull()
  })

  it('throws for an unknown run', async () => {
    const db = createDatabase()
    await expect(
      executeRun({
        db,
        runId: 'missing',
        model: fakeModel([answer('x')]),
        tools: [],
        callTool: async () => ({ content: '' }),
      }),
    ).rejects.toThrow('运行不存在')
  })
})
