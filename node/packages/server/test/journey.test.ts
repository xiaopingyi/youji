import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { ChatResponse } from '@ops-agent/core-agent'
import {
  applySchema,
  getRun,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { buildRunRuntime, startWorker } from '@ops-agent/worker'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-journey-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForStatus(
  db: ReturnType<typeof createDatabase>['db'],
  runId: string,
  expected: string,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (getRun(db, runId)?.status === expected) return
    await delay(20)
  }
  throw new Error(`运行没有进入 ${expected}`)
}

const answer = (content: string): ChatResponse => ({
  content,
  toolCalls: [],
  usage: { inputTokens: 5, outputTokens: 2 },
})

const toolCall = (name: string, arguments_: Record<string, unknown>): ChatResponse => ({
  content: null,
  toolCalls: [{ id: 'call-1', name, arguments: arguments_ }],
  usage: { inputTokens: 5, outputTokens: 2 },
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('node backend journey', () => {
  it('creates a session and run over HTTP, executes in the worker, and returns the answer', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} })
    expect(created.statusCode).toBe(201)
    const session = created.json()

    const runResponse = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/runs`,
      payload: { question: '你好' },
    })
    expect(runResponse.statusCode).toBe(201)
    const run = runResponse.json()

    const runtime = buildRunRuntime({
      db,
      model: { chat: async () => answer('你好，我是 Node 后端') },
      exec: async () => ({ stdout: '', stderr: '', code: 0 }),
    })
    const worker = startWorker({ db, execute: runtime.execute, pollIntervalMs: 10 })
    await waitForStatus(db, run.id, 'succeeded')
    await worker.stop()

    const fetched = await app.inject({ method: 'GET', url: `/api/runs/${run.id}` })
    expect(fetched.json()).toMatchObject({
      id: run.id,
      status: 'succeeded',
      answer: '你好，我是 Node 后端',
    })

    const messages = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/messages`,
    })
    expect(messages.json().at(-1)).toMatchObject({
      role: 'assistant',
      content: '你好，我是 Node 后端',
    })

    const history = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/events/history` })
    const kinds = history.json().map((event: { kind: string }) => event.kind)
    expect(kinds).toContain('answer')
    expect(kinds).toContain('status')
    await app.close()
  })

  it('runs a builtin tool through the worker and records the event stream', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const session = (await app.inject({ method: 'POST', url: '/api/sessions', payload: {} })).json()
    const run = (
      await app.inject({
        method: 'POST',
        url: `/api/sessions/${session.id}/runs`,
        payload: { question: '检查磁盘' },
      })
    ).json()

    const responses = [toolCall('check_disk_usage', { host: 'web-1' }), answer('磁盘使用率 80%')]
    const commands: string[] = []
    const runtime = buildRunRuntime({
      db,
      model: {
        chat: async () => {
          const response = responses.shift()
          if (!response) throw new Error('没有更多响应')
          return response
        },
      },
      exec: async (_host, command) => {
        commands.push(command)
        return { stdout: '/dev/sda1 80% /', stderr: '', code: 0 }
      },
    })
    const worker = startWorker({ db, execute: runtime.execute, pollIntervalMs: 10 })
    await waitForStatus(db, run.id, 'succeeded')
    await worker.stop()

    expect(commands).toEqual(['df -Pk'])
    const history = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/events/history` })
    const kinds = history.json().map((event: { kind: string }) => event.kind)
    expect(kinds).toContain('tool_call')
    expect(kinds).toContain('tool_result')
    expect(kinds).toContain('answer')
    await app.close()
  })
})
