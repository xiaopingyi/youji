import { afterEach, describe, expect, it } from 'vitest'
import {
  applySchema,
  createRun,
  createSession,
  decideApproval,
  getRun,
  listApprovals,
  listRunEvents,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { resolve } from 'node:path'
import { executeRun } from '../src/executor'
import { resumeRunAfterApproval } from '../src/resume'
import { createToolBatchStore } from '../src/tool-batch'
import { runAgentLoop } from '../src/loop'
import type { AgentTool, ChatRequest, ChatResponse } from '../src/types'

const handles: DatabaseHandle[] = []
const schema = resolve(process.cwd(), '../contracts/schema.sql')
afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
})
function setup() {
  const handle = openDatabase(':memory:')
  handles.push(handle)
  applySchema(handle.sqlite, readSchemaFile(schema))
  const session = createSession(handle.db, { title: '批次测试', shareMemory: false })
  const run = createRun(handle.db, {
    sessionId: session.id,
    question: '先确认变更，另一台服务器独立检查',
  })
  return { db: handle.db, run }
}
const answer = (): ChatResponse => ({
  content: '完成',
  toolCalls: [],
  usage: { inputTokens: 1, outputTokens: 1 },
})
const write: AgentTool = { name: 'write', read_only: false }
const read: AgentTool = { name: 'read', read_only: true }

describe('persistent tool batches', () => {
  it('独立只读调用在另一主机等待审批时仍执行，剩余调用恢复时不重规划', async () => {
    const { db, run } = setup()
    const requests: ChatRequest[] = []
    const executed: string[] = []
    const model = {
      chat: async (request: ChatRequest) => {
        requests.push(structuredClone(request))
        return requests.length === 1
          ? {
              content: '独立检查',
              toolCalls: [
                { id: 'a', name: 'write', arguments: { host: 'a' } },
                { id: 'b', name: 'read', arguments: { host: 'b' } },
                { id: 'c', name: 'read', arguments: { host: 'a' } },
              ],
              usage: { inputTokens: 1, outputTokens: 1 },
            }
          : answer()
      },
    }
    const callTool = async (tool: AgentTool, args: Record<string, unknown>) => {
      executed.push(`${tool.name}:${args.host}`)
      return { content: `结果:${args.host}` }
    }
    const first = await executeRun({
      db,
      runId: run.id,
      tools: [write, read],
      model,
      callTool,
      evaluate: (tool) => ({
        effect: tool.name === 'write' ? 'ask' : 'allow',
        code: 'check',
        reason: '确认',
      }),
    })
    expect(first.status).toBe('waiting_approval')
    expect(executed).toEqual(['read:b'])
    expect(
      createToolBatchStore(db, run.id)
        .snapshot()
        ?.pending.map((item) => item.call.id),
    ).toEqual(['c'])
    const approval = listApprovals(db, run.id)[0]!
    decideApproval(db, approval.id, { decision: 'approved', decidedBy: 'test', leaseMinutes: 0 })
    const resumed = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: { tools: [write, read], model, callTool },
    })
    expect(resumed.status).toBe('succeeded')
    expect(executed).toEqual(['read:b', 'write:a', 'read:a'])
    expect(requests).toHaveLength(2)
    expect(
      requests[1]?.messages
        .filter((item) => item.role === 'tool')
        .map((item) => item.tool_call_id)
        .sort(),
    ).toEqual(['a', 'b', 'c'])
    expect(
      listRunEvents(db, run.id).filter(
        (event) => event.kind === 'tool_result' && event.payload.executed,
      ),
    ).toHaveLength(3)
  })

  it.each(['result', 'throw'])(
    '前置操作失败（%s）不执行依赖写入，独立证据保留且消息配对完整',
    async (failure) => {
      const { db, run } = setup()
      const requests: ChatRequest[] = []
      const executed: string[] = []
      const backup: AgentTool = { name: 'backup', read_only: false }
      const model = {
        chat: async (request: ChatRequest) => {
          requests.push(structuredClone(request))
          return requests.length === 1
            ? {
                content: null,
                toolCalls: [
                  { id: 'a', name: 'backup', arguments: { host: 'a' } },
                  { id: 'b', name: 'read', arguments: { host: 'b' } },
                  { id: 'c', name: 'write', arguments: { host: 'a' } },
                ],
                usage: { inputTokens: 1, outputTokens: 1 },
              }
            : answer()
        },
      }
      const callTool = async (tool: AgentTool) => {
        executed.push(tool.name)
        if (tool.name === 'backup') {
          if (failure === 'throw') throw new Error('备份失败')
          return { content: '备份失败', isError: true }
        }
        return { content: '独立证据' }
      }
      expect(
        (
          await executeRun({
            db,
            runId: run.id,
            tools: [backup, write, read],
            model,
            callTool,
            evaluate: (tool) => ({
              effect: tool.name === 'backup' ? 'ask' : 'allow',
              code: 'check',
              reason: '确认',
            }),
          })
        ).status,
      ).toBe('waiting_approval')
      expect(createToolBatchStore(db, run.id).snapshot()?.pending[0]?.dependsOn).toBe('a')
      const approval = listApprovals(db, run.id)[0]!
      decideApproval(db, approval.id, { decision: 'approved', decidedBy: 'test', leaseMinutes: 0 })
      expect(
        (
          await resumeRunAfterApproval({
            db,
            approvalId: approval.id,
            runtime: { tools: [backup, write, read], model, callTool },
          })
        ).status,
      ).toBe('succeeded')
      expect(executed).toEqual(['read', 'backup'])
      const results = requests[1]!.messages.filter((message) => message.role === 'tool')
      expect(results.map((message) => message.tool_call_id).sort()).toEqual(['a', 'b', 'c'])
      expect(results.find((message) => message.tool_call_id === 'c')?.content).toContain(
        '依赖调用未执行',
      )
      expect(
        listRunEvents(db, run.id).find(
          (event) => event.kind === 'tool_result' && event.payload.id === 'c',
        )?.payload.executed,
      ).not.toBe(true)
    },
  )

  it.each(['always_ask', 'sensitive_path', 'host_outside_selection'])(
    '客户端安全审批 %s 不被转成执行请求',
    async (code) => {
      const { db, run } = setup()
      const client: AgentTool = {
        name: 'client',
        executor: 'client',
        read_only: true,
        requires_approval: false,
      }
      let executions = 0
      const result = await executeRun({
        db,
        runId: run.id,
        tools: [client],
        model: {
          chat: async () => ({
            content: null,
            toolCalls: [{ id: 'a', name: 'client', arguments: {} }],
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        },
        callTool: async () => {
          executions++
          return { content: '不得执行' }
        },
        evaluate: () => ({ effect: 'ask', code, reason: '确认' }),
      })
      expect(result.status).toBe('waiting_approval')
      expect(listApprovals(db, run.id)).toHaveLength(1)
      expect(listRunEvents(db, run.id).some((event) => event.kind === 'client_tool_required')).toBe(
        false,
      )
      expect(executions).toBe(0)
    },
  )

  it('短路未执行结果不计为实际执行', async () => {
    let turns = 0
    const events: Array<{ kind: string; payload: Record<string, unknown> }> = []
    await runAgentLoop({
      tools: [read],
      messages: [{ role: 'user', content: '检查' }],
      model: {
        chat: async () =>
          ++turns === 1
            ? {
                content: null,
                toolCalls: [{ id: 'a', name: 'read', arguments: {} }],
                usage: { inputTokens: 1, outputTokens: 1 },
              }
            : answer(),
      },
      callTool: async () => ({ content: '连接失败后短路，未执行', isError: true, executed: false }),
      onEvent: (event) => events.push(event),
    })
    expect(events.find((event) => event.kind === 'tool_result')?.payload.executed).not.toBe(true)
  })

  it('结果未知的已认领调用不自动执行第二次', async () => {
    const { db, run } = setup()
    const store = createToolBatchStore(db, run.id)
    const call = { id: 'a', name: 'write', arguments: {} }
    store.start([call], [{ role: 'user', content: '执行' }])
    store.update(call, 'running', [{ role: 'user', content: '执行' }])
    let executions = 0
    const result = await executeRun({
      db,
      runId: run.id,
      tools: [write],
      model: { chat: async () => answer() },
      callTool: async () => {
        executions++
        return { content: '不能重试' }
      },
    })
    expect(result.status).toBe('failed')
    expect(executions).toBe(0)
    expect(getRun(db, run.id)?.error).toContain('未知')
  })

  it('最多两个独立只读调用并发，同主机调用串行', async () => {
    let active = 0
    let maximum = 0
    const hosts = new Set<string>()
    let collision = false
    let turns = 0
    const result = await runAgentLoop({
      tools: [read],
      messages: [{ role: 'user', content: '检查' }],
      model: {
        chat: async () =>
          ++turns === 1
            ? {
                content: null,
                toolCalls: ['a', 'b', 'b', 'c'].map((host, index) => ({
                  id: String(index),
                  name: 'read',
                  arguments: { host },
                })),
                usage: { inputTokens: 1, outputTokens: 1 },
              }
            : answer(),
      },
      callTool: async (_tool, args) => {
        const host = String(args.host)
        if (hosts.has(host)) collision = true
        hosts.add(host)
        active++
        maximum = Math.max(maximum, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        hosts.delete(host)
        active--
        return { content: host }
      },
    })
    expect(result.stoppedReason).toBe('answer')
    expect(maximum).toBe(2)
    expect(collision).toBe(false)
  })
})
