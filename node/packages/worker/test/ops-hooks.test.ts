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
import { executeRun } from '@ops-agent/core-agent'

import { opsApprovalReviewer } from '../src/ops-hooks'
import type { AgentTool, ChatRequest, ChatResponse } from '@ops-agent/core-agent'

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

describe('opsApprovalReviewer', () => {
  it('运维审批补充写入 AI 风险复核与五级风险字段', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '执行脚本' })
    const review = JSON.stringify({
      risk: 'high',
      summary: '递归删除 /opt/app',
      categories: ['destructive'],
      evidence: ["rmtree('/opt/app')"],
      recommendation: 'deny',
      confidence: 'high',
    })
    const result = await executeRun({
      db,
      runId: run.id,
      model: fakeModel([
        toolCall('run_command', { command: 'python3 -c "rmtree()"', host: 'web-1' }),
        answer(review),
      ]),
      tools: [tool],
      callTool: async () => ({ content: 'should not run' }),
      evaluate: () => ({ effect: 'ask', code: 'policy_unresolved', reason: '需要确认' }),
      modelName: 'review-model',
      reviewApproval: opsApprovalReviewer,
    })
    expect(result.status).toBe('waiting_approval')
    const event = listRunEvents(db, run.id).find((item) => item.kind === 'approval_required')
    expect(event?.payload).toMatchObject({
      risk_level: 'high',
      risk_source: 'policy',
      dangerous: false,
      parser_status: 'unresolved',
      risk_review: { status: 'ok', risk: 'high', recommendation: 'deny' },
    })
    const approval = db.select().from(approvals).all()[0]
    expect(approval).toBeDefined()
    const payload = loadExtensionPayload(db, 'approvals', approval?.id ?? '', 'ops.approval_policy')
    expect(payload).toMatchObject({
      risk_level: 'high',
      parser_status: 'unresolved',
      risk_review: { risk: 'high' },
    })
  })
})
