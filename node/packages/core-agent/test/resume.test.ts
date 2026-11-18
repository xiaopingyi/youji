import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import type { ChatRequest, ChatResponse } from '../src/types'
import {
  applySchema,
  approvals,
  createApproval,
  createRun,
  decideApproval,
  getApproval,
  getRun,
  listRunEvents,
  openDatabase,
  readSchemaFile,
  runs,
  sessions,
  updateRunStatus,
  usageRecords,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { rememberApprovalContext } from '../src/approval-context'
import { resumeRunAfterApproval } from '../src/resume'
import type { AgentTool } from '../src/types'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-resume-'))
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

function prepareWaitingRun(db: OpsDatabase) {
  addSession(db)
  const run = createRun(db, { sessionId: 's-1', question: '检查磁盘' })
  const approval = createApproval(db, {
    runId: run.id,
    callId: 'call-1',
    toolName: 'check_disk_usage',
    arguments: { host: 'web-1' },
    summary: '检查磁盘',
    sessionId: 's-1',
  })
  decideApproval(db, approval.id, { decision: 'approved', decidedBy: 'user', leaseMinutes: 0 })
  updateRunStatus(db, run.id, 'running')
  updateRunStatus(db, run.id, 'waiting_approval')
  return { run, approval }
}

const tool: AgentTool = { name: 'check_disk_usage', read_only: true }
const restartTool: AgentTool = { name: 'restart_service', read_only: false }

const answer = (content: string): ChatResponse => ({
  content,
  toolCalls: [],
  usage: { inputTokens: 5, outputTokens: 2 },
})

const toolCall = (name: string): ChatResponse => ({
  content: null,
  toolCalls: [{ id: 'call-2', name, arguments: { host: 'web-1', service: 'nginx' } }],
  usage: { inputTokens: 5, outputTokens: 2 },
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('resumeRunAfterApproval', () => {
  it('executes the approved tool and continues to an answer', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const executions: Array<Record<string, unknown>> = []
    const requests: ChatRequest[] = []
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async (request) => {
            requests.push(request)
            return answer('磁盘使用率 80%')
          },
        },
        tools: [tool],
        callTool: async (_tool, arguments_) => {
          executions.push(arguments_)
          return { content: '/dev/sda1 80% /' }
        },
      },
    })
    expect(result.status).toBe('succeeded')
    expect(executions).toEqual([{ host: 'web-1' }])
    expect(getRun(db, run.id)?.answer).toBe('磁盘使用率 80%')
    expect(getApproval(db, approval.id)?.status).toBe('executed')
    const kinds = listRunEvents(db, run.id).map((event) => event.kind)
    expect(kinds).toContain('tool_result')
    expect(kinds).toContain('answer')
    const toolMessage = requests[0]?.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('80%')
  })

  it('counts usage spent before the approval against the run budget', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    db.insert(usageRecords)
      .values({
        runId: run.id,
        sessionId: 's-1',
        model: 'm',
        promptTokens: 990,
        completionTokens: 5,
        totalTokens: 995,
        usageSource: 'provider',
        latencyMs: 1,
        costUsd: 0,
      })
      .run()
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      maxTotalTokens: 1000,
      runtime: {
        model: { chat: async () => answer('不应成为最终回答') },
        tools: [tool],
        callTool: async () => ({ content: '/dev/sda1 80% /' }),
      },
    })
    expect(result.status).toBe('budget_exceeded')
    const executed = listRunEvents(db, run.id).find((event) => event.kind === 'tool_result')
    expect(executed?.payload).toMatchObject({ executed: true })
  })

  it('records a cancellation during resume as cancelled', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async () => {
            db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
            throw new Error('运行已取消')
          },
        },
        tools: [tool],
        callTool: async () => ({ content: 'ok' }),
      },
    })
    expect(result.status).toBe('cancelled')
    expect(getRun(db, run.id)?.status).toBe('cancelled')
  })

  it('does nothing when the approval was rejected', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '检查磁盘' })
    const approval = createApproval(db, {
      runId: run.id,
      callId: 'call-1',
      toolName: 'check_disk_usage',
      arguments: { host: 'web-1' },
      summary: '检查磁盘',
      sessionId: 's-1',
    })
    decideApproval(db, approval.id, { decision: 'rejected', decidedBy: 'user' })
    updateRunStatus(db, run.id, 'running')
    updateRunStatus(db, run.id, 'waiting_approval')
    let executed = false
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: { chat: async () => answer('x') },
        tools: [tool],
        callTool: async () => {
          executed = true
          return { content: '' }
        },
      },
    })
    expect(executed).toBe(false)
    expect(result.error).toContain('尚未通过')
  })

  it('returns not_found for a missing approval', async () => {
    const db = createDatabase()
    const result = await resumeRunAfterApproval({
      db,
      approvalId: 'missing',
      runtime: {
        model: { chat: async () => answer('x') },
        tools: [],
        callTool: async () => ({ content: '' }),
      },
    })
    expect(result.status).toBe('not_found')
  })

  it('refuses to resume a run that is not waiting for approval', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    updateRunStatus(db, run.id, 'succeeded')
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: { chat: async () => answer('x') },
        tools: [tool],
        callTool: async () => ({ content: '' }),
      },
    })
    expect(result.error).toContain('不在等待审批状态')
  })

  it('feeds a tool error back to the model and still finishes', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: { chat: async () => answer('执行失败，已记录') },
        tools: [tool],
        callTool: async () => {
          throw new Error('ssh 超时')
        },
      },
    })
    expect(result.status).toBe('succeeded')
    expect(getRun(db, run.id)?.answer).toBe('执行失败，已记录')
    const toolResult = listRunEvents(db, run.id).find((event) => event.kind === 'tool_result')
    expect(toolResult?.payload).toMatchObject({ is_error: true })
  })

  it('creates a second approval when the next tool also asks', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: { chat: async () => toolCall('restart_service') },
        tools: [tool, restartTool],
        callTool: async () => ({ content: 'ok' }),
        evaluate: () => ({ effect: 'ask', code: 'tool_requires_approval', reason: '需要审批' }),
      },
    })
    expect(result.status).toBe('waiting_approval')
    expect(getRun(db, run.id)?.status).toBe('waiting_approval')
    const created = db.select().from(approvals).all()
    expect(created).toHaveLength(2)
    const required = listRunEvents(db, run.id)
      .filter((event) => event.kind === 'approval_required')
      .at(-1)
    expect(required?.payload).toMatchObject({
      approval_id: created[1]!.id,
      call_id: 'call-2',
    })
  })

  it('finishes the run when the model errors', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async () => {
            throw new Error('模型不可用')
          },
        },
        tools: [tool],
        callTool: async () => ({ content: '' }),
      },
    })
    expect(result.status).toBe('failed')
    expect(getRun(db, run.id)?.error).toContain('模型不可用')
  })
})


describe('resume keeps approval-time context', () => {
  it('reuses the full in-memory messages instead of rebuilding from the DB', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    rememberApprovalContext(run.id, [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '排查 NAS' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call-0', name: 'check_disk_usage', arguments: { host: 'web-1' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'call-0',
        name: 'check_disk_usage',
        content: 'LONG-CONTEXT-XYZ 这是审批前刚查到的关键证据',
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call-1', name: 'check_disk_usage', arguments: { host: 'web-1' } }],
      },
    ])
    const requests: ChatRequest[] = []
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          async chat(request: ChatRequest) {
            requests.push(request)
            return answer('已基于刚才的证据继续')
          },
        },
        tools: [tool],
        callTool: async () => ({ content: 'disk 42%' }),
      },
    })
    expect(result.status).toBe('succeeded')
    const flattened = JSON.stringify(requests[0]?.messages ?? [])
    expect(flattened).toContain('LONG-CONTEXT-XYZ')
    expect(flattened).toContain('disk 42%')
    expect(flattened).toContain('call-1')
  })
})
