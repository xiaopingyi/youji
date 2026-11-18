import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  appendRunEvent,
  applySchema,
  createRun,
  finishRun,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const previousDataDir = process.env.OPS_AGENT_DATA_DIR

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-stream-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = join(dir, 'data')
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = previousDataDir
})

function addSession(db: any) {
  db.insert(sessions)
    .values({
      id: 's-1',
      title: '会话',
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

describe('rpc stream and binary', () => {
  it('streams run events over /api/rpc/subscribe', async () => {
    const { db } = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '你好' })
    appendRunEvent(db, run.id, 'answer', { content: 'hi' })
    finishRun(db, run.id, { status: 'succeeded', answer: 'hi' })
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'POST',
      url: '/api/rpc/subscribe',
      payload: { method: 'runs.events', payload: { run_id: run.id } },
    })
    expect(response.statusCode).toBe(200)
    expect(response.body).toContain('event: message')
    expect(response.body).toContain('"kind":"answer"')
    await app.close()
  })

  it('returns attachment bytes through rpc', async () => {
    const { db } = createDatabase()
    addSession(db)
    const app = buildApp({ db, apiToken: null })
    const content = Buffer.from('binary-data').toString('base64')
    const uploaded = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/attachments',
      payload: {
        filename: 'a.bin',
        content_type: 'application/octet-stream',
        data_base64: content,
      },
    })
    const id = uploaded.json().id
    const response = await app.inject({
      method: 'POST',
      url: '/api/rpc',
      payload: { method: 'attachments.download.list', payload: { attachment_id: id } },
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('application/octet-stream')
    expect(response.rawPayload.toString()).toBe('binary-data')
    await app.close()
  })
})
