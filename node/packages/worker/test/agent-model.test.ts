import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { ChatRequest, ChatResponse, ModelClient } from '@ops-agent/core-agent'
import {
  applySchema,
  createAgent,
  createRun,
  createSession,
  openDatabase,
  publishAgent,
  readSchemaFile,
  upsertModelProvider,
  usageRecords,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { buildRunRuntime } from '../src/runtime'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-agent-model-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

const model: ModelClient = {
  async chat(_request: ChatRequest): Promise<ChatResponse> {
    return { content: '完成', toolCalls: [], usage: { inputTokens: 4, outputTokens: 2 } }
  },
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('agent version model', () => {
  it('智能体版本绑定模型时，用量按该模型记录', async () => {
    const db = createDatabase()
    upsertModelProvider(db, {
      name: '默认',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'provider-model',
      enabled: true,
      isDefault: true,
    })
    const agent = createAgent(db, {
      name: '模型专家',
      draftConfig: { model: 'agent-model', tools: ['run_shell'] },
    })
    const version = publishAgent(db, agent.id)
    expect(version).toBeTruthy()
    const session = createSession(db, { title: '模型会话' })
    const run = createRun(db, {
      sessionId: session.id,
      question: '你好',
      agentVersionId: version?.id as string,
    })
    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto' })
    await runtime.execute(run.id)

    const rows = db.select().from(usageRecords).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      runId: run.id,
      model: 'agent-model',
      promptTokens: 4,
      completionTokens: 2,
    })
  })

  it('未绑定版本模型时使用 provider 默认模型', async () => {
    const db = createDatabase()
    upsertModelProvider(db, {
      name: '默认',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'provider-model',
      enabled: true,
      isDefault: true,
    })
    const session = createSession(db, { title: '普通会话' })
    const run = createRun(db, { sessionId: session.id, question: '你好' })
    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto' })
    await runtime.execute(run.id)
    expect(db.select().from(usageRecords).all()[0]?.model).toBe('provider-model')
  })
})
