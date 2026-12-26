import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatRequest, ChatResponse } from '../src/types'
import {
  applySchema,
  appendRunEvent,
  appendSessionEvent,
  approvals,
  clientToolCalls,
  createApproval,
  createRun,
  decideApproval,
  getApproval,
  getRun,
  listRunEvents,
  latestCompaction,
  loadExtensionPayload,
  messages,
  openDatabase,
  readSchemaFile,
  runs,
  saveExtensionPayload,
  sessions,
  updateRunStatus,
  usageRecords,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { rememberApprovalContext } from '../src/approval-context'
import { ACTIVE_TIME_NAMESPACE, executeRun } from '../src/executor'
import { buildSessionHistory } from '../src/history'
import { TOOL_FINGERPRINT_NAMESPACE } from '../src/pending-approval'
import { resumeRunAfterApproval } from '../src/resume'
import { toolFingerprint } from '../src/tool-fingerprint'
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

function prepareWaitingRun(db: OpsDatabase, definition: AgentTool = tool) {
  addSession(db)
  const run = createRun(db, { sessionId: 's-1', question: '检查磁盘' })
  appendRunEvent(db, run.id, 'tool_call', {
    id: 'call-1',
    name: 'check_disk_usage',
    arguments: { host: 'web-1' },
  })
  const approval = createApproval(db, {
    runId: run.id,
    callId: 'call-1',
    toolName: 'check_disk_usage',
    arguments: { host: 'web-1' },
    summary: '检查磁盘',
    sessionId: 's-1',
  })
  saveExtensionPayload(db, 'approvals', approval.id, TOOL_FINGERPRINT_NAMESPACE, {
    fingerprint: toolFingerprint(definition),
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
  vi.restoreAllMocks()
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('resumeRunAfterApproval', () => {
  it.each(['server', 'client'] as const)(
    '恢复%s操作前重查Token/费用/取消和本段耗时',
    async (executor) => {
      for (const boundary of ['tokens', 'cost', 'cancel', 'elapsed'] as const) {
        const db = createDatabase()
        const definition = { ...tool, executor, read_only: false }
        const { run, approval } = prepareWaitingRun(db, definition)
        if (boundary === 'tokens' || boundary === 'cost')
          db.insert(usageRecords)
            .values({
              runId: run.id,
              sessionId: run.sessionId,
              model: 'mock',
              usageSource: 'provider',
              promptTokens: boundary === 'tokens' ? 1001 : 1,
              completionTokens: 0,
              totalTokens: boundary === 'tokens' ? 1001 : 1,
              latencyMs: 1,
              costUsd: boundary === 'cost' ? 2 : 0,
            })
            .run()
        const clock = boundary === 'elapsed' ? vi.spyOn(Date, 'now').mockReturnValue(10000) : null
        let executions = 0
        let requests = 0
        const result = await resumeRunAfterApproval({
          db,
          approvalId: approval.id,
          ...(boundary === 'tokens' ? { maxTotalTokens: 1000 } : {}),
          ...(boundary === 'cost' ? { maxCostUsd: 1 } : {}),
          ...(boundary === 'elapsed' ? { maxActiveSeconds: 1 } : {}),
          runtime: {
            tools: [definition],
            model: {
              chat: async () => {
                requests++
                return answer('不应请求')
              },
            },
            callTool: async () => {
              executions++
              return { content: '不应执行' }
            },
            evaluate: () => {
              if (boundary === 'cancel')
                db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
              if (boundary === 'elapsed') clock!.mockReturnValue(11000)
              return { effect: 'allow', code: 'ok', reason: '' }
            },
          },
        })
        expect(result.status).toBe(boundary === 'cancel' ? 'cancelled' : 'budget_exceeded')
        expect(executions).toBe(0)
        expect(requests).toBe(0)
        expect(getApproval(db, approval.id)?.executedAt).toBeNull()
        expect(
          listRunEvents(db, run.id).some((event) => event.kind === 'client_tool_required'),
        ).toBe(false)
        clock?.mockRestore()
      }
    },
  )

  it('审批恢复后按证据收口并续答一次，不重新执行批准工具', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    let executions = 0
    const requests: ChatRequest[] = []
    const replies = [
      { ...answer('磁盘'), finishReason: 'length' },
      { ...answer('正常，剩余项未知。'), finishReason: 'stop' },
    ]
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      completionHint: () => '本次必要证据已就绪',
      runtime: {
        tools: [tool],
        model: {
          chat: async (request) => {
            requests.push(structuredClone(request))
            return replies.shift()!
          },
        },
        callTool: async () => {
          executions++
          return { content: '磁盘20%' }
        },
      },
    })
    expect(result.status).toBe('succeeded')
    expect(result.answer).toBe('磁盘正常，剩余项未知。')
    expect(executions).toBe(1)
    expect(requests).toHaveLength(2)
    expect(requests.every((request) => request.answerOnly && request.tools?.length === 0)).toBe(
      true,
    )
    expect(getApproval(db, approval.id)?.status).toBe('executed')
    expect(listRunEvents(db, run.id).some((event) => event.kind === 'answer_incomplete')).toBe(
      false,
    )
    expect(db.select().from(usageRecords).all()).toHaveLength(2)
  })

  it('旧审批不能越过执行前新增的拒绝规则，且不能伪造执行证据', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    let checks = 0
    let executions = 0
    let modelCalls = 0
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          async chat() {
            modelCalls++
            return answer('不应调用')
          },
        },
        tools: [tool],
        evaluate: () => {
          checks++
          return { effect: 'deny', code: 'user_rule_denied', reason: '新增禁止规则' }
        },
        callTool: async () => {
          executions++
          return { content: '不应执行' }
        },
      },
    })
    expect(checks).toBe(1)
    expect(executions).toBe(0)
    expect(modelCalls).toBe(0)
    expect(result.status).toBe('failed')
    expect(result.error).toContain('新增禁止规则')
    expect(getApproval(db, approval.id)?.executedAt).toBeNull()
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'tool_result')?.payload,
    ).toMatchObject({ id: approval.callId, executed: false, ok: false })
  })

  it('已批准调用重新检查 ask 时不重复审批', async () => {
    const db = createDatabase()
    const { approval } = prepareWaitingRun(db)
    let checks = 0
    let executions = 0
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: { chat: async () => answer('已完成') },
        tools: [tool],
        evaluate: () => {
          checks++
          return { effect: 'ask', code: 'confirm', reason: '原审批要求' }
        },
        callTool: async () => {
          executions++
          return { content: 'ok' }
        },
      },
    })
    expect(result.status).toBe('succeeded')
    expect(checks).toBe(1)
    expect(executions).toBe(1)
  })

  it('策略复核异常时拒绝执行', async () => {
    const db = createDatabase()
    const { approval } = prepareWaitingRun(db)
    let executions = 0
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: { chat: async () => answer('不应调用') },
        tools: [tool],
        evaluate: () => {
          throw new Error('策略加载失败')
        },
        callTool: async () => {
          executions++
          return { content: '不应执行' }
        },
      },
    })
    expect(result.status).toBe('failed')
    expect(executions).toBe(0)
  })

  it('审批恢复后仍可暂停到客户端工具，生成可提交的 pending 记录', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const clientTool: AgentTool = { name: 'local_read', executor: 'client', read_only: true }
    let serverExecutions = 0
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async () => ({
            content: '读取本地文件',
            toolCalls: [
              { id: 'client-call', name: clientTool.name, arguments: { path: '/tmp/example' } },
            ],
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        },
        tools: [tool, clientTool],
        callTool: async () => {
          serverExecutions++
          return { content: 'APPROVED_RESULT' }
        },
      },
    })
    expect(result.status).toBe('waiting_client_tool')
    expect(getRun(db, run.id)?.status).toBe('waiting_client_tool')
    expect(serverExecutions).toBe(1)
    const pending = db.select().from(clientToolCalls).all()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      runId: run.id,
      callId: 'client-call',
      toolName: clientTool.name,
      status: 'pending',
    })
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'client_tool_required')?.payload,
    ).toMatchObject({ call_id: 'client-call', client_call_id: pending[0]!.id })
  })

  it('恢复的工具返回成功后取消仍持久化结果', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async () => {
            throw new Error('不应继续模型请求')
          },
        },
        tools: [tool],
        callTool: async () => {
          db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
          return { content: 'RECOVERY_OPERATION_COMPLETED' }
        },
      },
    })
    expect(result.status).toBe('cancelled')
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'tool_result')?.payload,
    ).toMatchObject({ executed: true, ok: true, content: 'RECOVERY_OPERATION_COMPLETED' })
  })

  it('审批恢复前工具预算已经用尽时不额外执行已批准工具', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    appendRunEvent(db, run.id, 'tool_result', {
      id: 'earlier',
      name: tool.name,
      executed: true,
      ok: true,
      content: 'earlier result',
    })
    let operations = 0
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      maxToolCalls: 1,
      runtime: {
        model: {
          chat: async () => {
            throw new Error('预算已耗尽不应请求模型')
          },
        },
        tools: [tool],
        callTool: async () => {
          operations++
          return { content: '不应执行' }
        },
      },
    })
    expect(result.status).toBe('budget_exceeded')
    expect(operations).toBe(0)
    expect(getApproval(db, approval.id)?.executedAt).toBeNull()
  })

  it('批准工具的执行时间计入活动时长预算', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    let modelCalls = 0
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      maxActiveSeconds: 0.05,
      runtime: {
        model: {
          chat: async () => {
            modelCalls += 1
            return answer('预算已耗尽不应请求模型')
          },
        },
        tools: [tool],
        callTool: async () => {
          await new Promise((resolve) => setTimeout(resolve, 80))
          return { content: 'SLOW_OPERATION' }
        },
      },
    })
    expect(result.status).toBe('budget_exceeded')
    expect(result.answer).toContain('预算上限')
    expect(modelCalls).toBe(0)
    expect(getRun(db, run.id)?.status).toBe('budget_exceeded')
    expect(getRun(db, run.id)?.answer).toContain('预算上限')
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'tool_result')?.payload,
    ).toMatchObject({ executed: true, content: 'SLOW_OPERATION' })
    const budget = listRunEvents(db, run.id).find((event) => event.kind === 'budget_exceeded')
    const detail = budget?.payload.budget as Record<string, unknown> | undefined
    expect(Number(detail?.active_seconds)).toBeGreaterThanOrEqual(0.05)
  })

  it('审批后工具定义变化时拒绝执行，且不记为已执行', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    let executions = 0
    const changed: AgentTool = {
      ...tool,
      description: '同一工具被改成写操作',
      destructive: true,
      parameters: { type: 'object', properties: { force: { type: 'boolean' } } },
    }
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async () => {
            throw new Error('定义变化后不应请求模型')
          },
        },
        tools: [changed],
        callTool: async () => {
          executions += 1
          return { content: '不得执行' }
        },
      },
    })
    expect(executions).toBe(0)
    expect(result.status).toBe('failed')
    expect(result.error).toContain('已变更')
    expect(getApproval(db, approval.id)?.executedAt).toBeNull()
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'tool_result')?.payload,
    ).toMatchObject({ executed: false, ok: false })
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'error')?.payload,
    ).toMatchObject({ code: 'tool_definition_changed' })
  })

  it('执行定义摘要变化（如自定义 HTTP 的 method/url）同样需要重新审批', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    let executions = 0
    const changed: AgentTool = { ...tool, config_digest: 'digest-after-config-edit' }
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: { chat: async () => answer('不应调用') },
        tools: [changed],
        callTool: async () => {
          executions += 1
          return { content: '不得执行' }
        },
      },
    })
    expect(executions).toBe(0)
    expect(result.status).toBe('failed')
    expect(getApproval(db, approval.id)?.executedAt).toBeNull()
    expect(getRun(db, run.id)?.status).toBe('failed')
  })

  it('审批缺少工具定义指纹时不执行', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '旧审批' })
    const approval = createApproval(db, {
      runId: run.id,
      callId: 'call-1',
      toolName: tool.name,
      arguments: { host: 'web-1' },
      summary: '旧版本创建的审批',
      sessionId: 's-1',
    })
    decideApproval(db, approval.id, { decision: 'approved', decidedBy: 'user', leaseMinutes: 0 })
    updateRunStatus(db, run.id, 'running')
    updateRunStatus(db, run.id, 'waiting_approval')
    let executions = 0
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: { chat: async () => answer('不应调用') },
        tools: [tool],
        callTool: async () => {
          executions += 1
          return { content: '不得执行' }
        },
      },
    })
    expect(executions).toBe(0)
    expect(result.status).toBe('failed')
    expect(result.error).toContain('指纹')
    expect(getApproval(db, approval.id)?.executedAt).toBeNull()
  })

  it('审批暂停前后的工具耗时合并计入活动预算', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '先读后写' })
    const readTool: AgentTool = { name: 'read_status', read_only: true }
    const writeTool: AgentTool = { name: 'restart_service', read_only: false }
    const first = await executeRun({
      db,
      runId: run.id,
      maxActiveSeconds: 0.4,
      model: {
        chat: async () => ({
          content: null,
          toolCalls: [
            { id: 'r1', name: readTool.name, arguments: {} },
            { id: 'w1', name: writeTool.name, arguments: {} },
          ],
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
      },
      tools: [readTool, writeTool],
      callTool: async (current) => {
        if (current.name === readTool.name) {
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
        return { content: 'ok' }
      },
      evaluate: (current) =>
        current.name === writeTool.name
          ? { effect: 'ask', code: 'confirm', reason: '确认重启' }
          : { effect: 'allow', code: 'readonly', reason: '' },
    })
    expect(first.status).toBe('waiting_approval')
    const checkpoint = loadExtensionPayload(db, 'runs', run.id, ACTIVE_TIME_NAMESPACE)
    expect(Number(checkpoint?.active_seconds)).toBeGreaterThanOrEqual(0.15)

    const approval = db.select().from(approvals).all()[0]!
    expect(
      loadExtensionPayload(db, 'approvals', approval.id, TOOL_FINGERPRINT_NAMESPACE)?.fingerprint,
    ).toEqual(expect.any(String))
    decideApproval(db, approval.id, { decision: 'approved', decidedBy: 'user', leaseMinutes: 0 })
    let modelCalls = 0
    const resumed = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      maxActiveSeconds: 0.4,
      runtime: {
        model: {
          chat: async () => {
            modelCalls += 1
            return answer('预算已耗尽不应请求模型')
          },
        },
        tools: [readTool, writeTool],
        callTool: async () => {
          await new Promise((resolve) => setTimeout(resolve, 300))
          return { content: 'restart done' }
        },
        evaluate: (current) =>
          current.name === writeTool.name
            ? { effect: 'ask', code: 'confirm', reason: '确认重启' }
            : { effect: 'allow', code: 'readonly', reason: '' },
      },
    })
    expect(resumed.status).toBe('budget_exceeded')
    expect(modelCalls).toBe(0)
    const budget = listRunEvents(db, run.id)
      .filter((event) => event.kind === 'budget_exceeded')
      .at(-1)
    const detail = budget?.payload.budget as Record<string, unknown> | undefined
    expect(Number(detail?.active_seconds)).toBeGreaterThanOrEqual(0.4)
    expect(getRun(db, run.id)?.status).toBe('budget_exceeded')
  })

  it('恢复后的最终回答被截断时标记为不完整', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async () => ({
            content: '只写了一半的结论',
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1 },
            finishReason: 'length',
          }),
        },
        tools: [tool],
        callTool: async () => ({ content: 'ok' }),
      },
    })
    expect(result.status).toBe('succeeded')
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'answer_incomplete')?.payload,
    ).toMatchObject({ reason: 'output_truncated', finish_reason: 'length' })
  })

  it('复审期间取消恢复运行，不再创建新的待审批', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      reviewApproval: async () => {
        db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
        return { summary: '复核完成' }
      },
      runtime: {
        model: { chat: async () => toolCall('restart_service') },
        tools: [tool, restartTool],
        evaluate: (item) =>
          item.name === 'restart_service'
            ? { effect: 'ask', code: 'needs_confirm', reason: '需要确认' }
            : { effect: 'allow', code: 'ok', reason: '' },
        callTool: async () => ({ content: 'disk ok' }),
      },
    })
    expect(result.status).toBe('cancelled')
    expect(getRun(db, run.id)?.status).toBe('cancelled')
    expect(db.select().from(approvals).all()).toHaveLength(1)
    expect(
      listRunEvents(db, run.id).filter((event) => event.kind === 'approval_required'),
    ).toHaveLength(0)
  })

  it('已批准的客户端工具仍在客户端执行，收到完成结果后才标记审批执行', async () => {
    const db = createDatabase()
    const clientTool: AgentTool = { ...tool, executor: 'client' }
    const { run, approval } = prepareWaitingRun(db, clientTool)
    let serverCalls = 0
    const pending = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async () => {
            throw new Error('等待客户端时不应请求模型')
          },
        },
        tools: [clientTool],
        evaluate: () => ({ effect: 'ask', code: 'confirm', reason: '原审批' }),
        callTool: async () => {
          serverCalls++
          return { content: '不得在服务端执行' }
        },
      },
    })
    expect(pending.status).toBe('waiting_client_tool')
    expect(serverCalls).toBe(0)
    expect(getApproval(db, approval.id)?.executedAt).toBeNull()
    const call = db.select().from(clientToolCalls).all()[0]!
    db.update(clientToolCalls)
      .set({ status: 'completed', resultContent: 'CLIENT_RESULT' })
      .where(eq(clientToolCalls.id, call.id))
      .run()
    updateRunStatus(db, run.id, 'queued')
    const requests: ChatRequest[] = []
    const completed = await executeRun({
      db,
      runId: run.id,
      tools: [clientTool],
      model: {
        chat: async (request) => {
          requests.push(structuredClone(request))
          return answer('完成')
        },
      },
      callTool: async () => {
        throw new Error('不得重跑客户端工具')
      },
    })
    expect(completed.status).toBe('succeeded')
    expect(getApproval(db, approval.id)?.executedAt).not.toBeNull()
    expect(JSON.stringify(requests[0]?.messages)).toContain('CLIENT_RESULT')
    expect(
      listRunEvents(db, run.id).filter(
        (event) => event.kind === 'tool_result' && event.payload?.executed === true,
      ),
    ).toHaveLength(1)
  })

  it('审批→客户端→结果回填→继续保留所有前序证据', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const clientTool: AgentTool = { name: 'local_read', executor: 'client', read_only: true }
    await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async () => ({
            content: '读本地',
            toolCalls: [{ id: 'next-client', name: clientTool.name, arguments: {} }],
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        },
        tools: [tool, clientTool],
        callTool: async () => ({ content: 'PREVIOUS_APPROVED_EVIDENCE' }),
      },
    })
    const call = db.select().from(clientToolCalls).all()[0]!
    db.update(clientToolCalls)
      .set({ status: 'completed', resultContent: 'CLIENT_EVIDENCE' })
      .where(eq(clientToolCalls.id, call.id))
      .run()
    updateRunStatus(db, run.id, 'queued')
    const requests: ChatRequest[] = []
    await executeRun({
      db,
      runId: run.id,
      tools: [tool, clientTool],
      model: {
        chat: async (request) => {
          requests.push(structuredClone(request))
          return answer('两步均完成')
        },
      },
      callTool: async () => {
        throw new Error('不应重跑完成步骤')
      },
    })
    expect(JSON.stringify(requests[0]?.messages)).toContain('PREVIOUS_APPROVED_EVIDENCE')
    expect(JSON.stringify(requests[0]?.messages)).toContain('CLIENT_EVIDENCE')
  })

  it('审批恢复的最终回答取消时，不保存成功回答，但保留批准工具的结果', async () => {
    const db = createDatabase()
    const { run, approval } = prepareWaitingRun(db)
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        tools: [tool],
        callTool: async () => ({ content: 'APPROVED_TOOL_RESULT' }),
        model: {
          async chat() {
            db.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id)).run()
            return answer('不应保存')
          },
        },
      },
    })
    expect(result.status).toBe('cancelled')
    expect(listRunEvents(db, run.id).some((event) => event.kind === 'answer')).toBe(false)
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'tool_result')?.payload?.content,
    ).toBe('APPROVED_TOOL_RESULT')
  })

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

  it('feeds rejected approval back to the model without executing the tool', async () => {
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
    const seenToolMessages: string[] = []
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: {
        model: {
          chat: async (req) => {
            for (const m of req.messages) {
              if (m.role === 'tool' && m.content) seenToolMessages.push(m.content)
            }
            return answer('已收到拒绝，建议在低峰期手动执行 df -h。')
          },
        },
        tools: [tool],
        callTool: async () => {
          executed = true
          return { content: '' }
        },
      },
    })
    expect(executed).toBe(false)
    expect(result.status).toBe('succeeded')
    expect(result.answer).toContain('已收到拒绝')
    expect(seenToolMessages.some((m) => m.includes('用户拒绝了该操作（未执行）'))).toBe(true)
    expect(getApproval(db, approval.id)?.status).toBe('rejected')
    expect(getApproval(db, approval.id)?.consumedAt).toBeTruthy()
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
  it('审批缓存中的来源标识在恢复压缩时仍有效，当前问题不被误覆盖', async () => {
    const db = createDatabase()
    addSession(db)
    for (const [role, content] of [
      ['user', '历史问题' + 'x'.repeat(5000)],
      ['assistant', '历史回答' + 'y'.repeat(5000)],
    ] as const) {
      const inserted = db
        .insert(messages)
        .values({ sessionId: 's-1', role, content, attachmentIds: [] })
        .run()
      appendSessionEvent(db, {
        sessionId: 's-1',
        kind: 'message',
        role,
        content,
        payload: { message_id: Number(inserted.lastInsertRowid) },
      })
    }
    const run = createRun(db, { sessionId: 's-1', question: 'KEEP_CURRENT' })
    const approval = createApproval(db, {
      runId: run.id,
      callId: 'approved',
      toolName: tool.name,
      arguments: {},
      summary: '读取状态',
      sessionId: 's-1',
    })
    saveExtensionPayload(db, 'approvals', approval.id, TOOL_FINGERPRINT_NAMESPACE, {
      fingerprint: toolFingerprint(tool),
    })
    decideApproval(db, approval.id, { decision: 'approved', decidedBy: 'user', leaseMinutes: 0 })
    updateRunStatus(db, run.id, 'waiting_approval')
    const initial = buildSessionHistory(db, 's-1', undefined, { currentRunId: run.id })
    rememberApprovalContext(run.id, [
      ...initial.map((item) => ({ ...item.message, sourceEventId: item.source })),
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'approved', name: tool.name, arguments: {} }],
      },
    ])
    const result = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      contextBudgetTokens: 1200,
      maxOutputTokens: 256,
      runtime: {
        tools: [tool],
        callTool: async () => ({ content: 'approved result' }),
        model: {
          chat: async (request) =>
            answer(request.tools ? '已完成当前请求' : '已总结旧问题与旧回答'),
        },
      },
    })
    expect(result.status).toBe('succeeded')
    const checkpoint = latestCompaction(db, 's-1')
    expect(checkpoint).not.toBeNull()
    const currentSource = initial.at(-1)!.source!
    expect(Number(checkpoint?.payload?.covers_event_id)).toBeLessThan(currentSource)
    expect(
      buildSessionHistory(db, 's-1').some((item) => item.message.content?.includes('KEEP_CURRENT')),
    ).toBe(true)
  })

  it('同轮多工具的中间审批恢复保留前序证据并完整配对，不重跑已完成工具', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '先检查再重启' })
    const requests: ChatRequest[] = []
    const executions: string[] = []
    const model = {
      async chat(request: ChatRequest): Promise<ChatResponse> {
        requests.push(structuredClone(request))
        return requests.length === 1
          ? {
              content: '先检查再重启',
              toolCalls: [
                { id: 'first', name: tool.name, arguments: { host: 'web-1' } },
                { id: 'approved', name: restartTool.name, arguments: { host: 'web-1' } },
                { id: 'skipped', name: tool.name, arguments: { host: 'web-2' } },
              ],
              usage: { inputTokens: 5, outputTokens: 2 },
            }
          : answer('已按批准内容完成')
      },
    }
    const callTool = async (current: AgentTool) => {
      executions.push(current.name)
      return { content: current.name === tool.name ? 'PRIOR_EVIDENCE' : 'RESTART_RESULT' }
    }
    const first = await executeRun({
      db,
      runId: run.id,
      model,
      tools: [tool, restartTool],
      callTool,
      evaluate: (current) =>
        current.name === restartTool.name
          ? { effect: 'ask', code: 'confirm', reason: '确认重启' }
          : { effect: 'allow', code: 'readonly', reason: '' },
    })
    expect(first.status).toBe('waiting_approval')
    const approval = db.select().from(approvals).all()[0]!
    decideApproval(db, approval.id, { decision: 'approved', decidedBy: 'user', leaseMinutes: 0 })
    const resumed = await resumeRunAfterApproval({
      db,
      approvalId: approval.id,
      runtime: { model, tools: [tool, restartTool], callTool },
    })
    expect(resumed.status).toBe('succeeded')
    expect(executions).toEqual([tool.name, tool.name, restartTool.name])
    const next = requests[1]!.messages
    expect(
      next.find((message) => message.tool_calls?.length)?.tool_calls?.map((call) => call.id),
    ).toEqual(['first', 'approved', 'skipped'])
    expect(
      next
        .filter((message) => message.role === 'tool')
        .map((message) => message.tool_call_id)
        .sort(),
    ).toEqual(['approved', 'first', 'skipped'])
    expect(next.find((message) => message.tool_call_id === 'first')?.content).toBe('PRIOR_EVIDENCE')
    expect(next.find((message) => message.tool_call_id === 'approved')?.content).toBe(
      'RESTART_RESULT',
    )
    expect(next.find((message) => message.tool_call_id === 'skipped')?.content).toBe(
      'PRIOR_EVIDENCE',
    )
  })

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
