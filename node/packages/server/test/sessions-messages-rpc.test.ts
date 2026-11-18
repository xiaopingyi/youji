import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  appendSessionEvent,
  applySchema,
  createSession,
  messages,
  openDatabase,
  readSchemaFile,
  upsertModelProvider,
  upsertProviderModel,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { createRpcGateway } from '@ops-agent/rpc'

import { buildApp } from '../src/app'
import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-session-messages-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('sessions.messages RPC', () => {
  it('与 REST 返回同一份消息视图（attachments 始终是数组）', async () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '消息视图一致性' })
    db.insert(messages)
      .values({
        sessionId: session.id,
        role: 'user',
        content: '检查磁盘',
        attachmentIds: [],
      })
      .run()

    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const rest = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/messages`,
    })
    const rpc = await gateway.invoke('sessions.messages.list', { session_id: session.id })

    expect(rest.statusCode).toBe(200)
    expect(JSON.parse(rest.body)).toEqual(rpc)
    const [message] = rpc as Array<Record<string, unknown>>
    expect(message?.role).toBe('user')
    expect(message?.content).toBe('检查磁盘')
    expect(Array.isArray(message?.attachments)).toBe(true)
    expect(message?.attachment_ids).toEqual([])
    await app.close()
  })

  it('sessions.snapshot 也返回同一份消息视图', async () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '快照一致性' })
    db.insert(messages)
      .values({ sessionId: session.id, role: 'assistant', content: '已检查', attachmentIds: [] })
      .run()

    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const rest = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/snapshot` })
    const rpc = (await gateway.invoke('sessions.snapshot.list', {
      session_id: session.id,
    })) as { messages: Array<Record<string, unknown>> }

    expect(rest.statusCode).toBe(200)
    expect(JSON.parse(rest.body)).toEqual(rpc)
    expect(Array.isArray(rpc.messages[0]?.attachments)).toBe(true)
    await app.close()
  })

  it('从会话事件还原助手消息的 run_id', async () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '消息归属' })
    const inserted = db
      .insert(messages)
      .values({ sessionId: session.id, role: 'assistant', content: '回答', attachmentIds: [] })
      .returning({ id: messages.id })
      .get()
    appendSessionEvent(db, {
      sessionId: session.id,
      kind: 'message',
      role: 'assistant',
      content: '回答',
      runId: 'run-x',
      payload: { message_id: inserted?.id },
    })
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const rest = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/messages` })
    expect(JSON.parse(rest.body)[0].run_id).toBe('run-x')
    await app.close()
  })

  it('settings.model-providers 带 models，REST 与 RPC 同形', async () => {
    const { db } = createDatabase()
    const provider = upsertModelProvider(db, {
      name: '本地模型',
      baseUrl: 'http://127.0.0.1:9000/v1',
      model: 'demo-model',
    })
    upsertProviderModel(db, { providerId: provider.id, modelId: 'demo-model' })

    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const rest = await app.inject({ method: 'GET', url: '/api/settings/model-providers' })
    const rpc = (await gateway.invoke('settings.model-providers.list', {})) as Array<
      Record<string, unknown>
    >

    expect(rest.statusCode).toBe(200)
    expect(JSON.parse(rest.body)).toEqual(rpc)
    expect(Array.isArray(rpc[0]?.models)).toBe(true)
    expect((rpc[0]?.models as Array<unknown>).length).toBe(1)
    expect(rpc[0]?.default_model_name).toBe('demo-model')
    await app.close()
  })
})
