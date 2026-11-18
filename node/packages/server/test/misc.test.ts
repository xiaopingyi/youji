import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  contextRefs,
  fileCheckpoints,
  openDatabase,
  readSchemaFile,
  sessions,
  usageRecords,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const previousRestore = process.env.OPS_AGENT_ALLOW_CHECKPOINT_RESTORE

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-misc-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function addSession(db: any): void {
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

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousRestore === undefined) delete process.env.OPS_AGENT_ALLOW_CHECKPOINT_RESTORE
  else process.env.OPS_AGENT_ALLOW_CHECKPOINT_RESTORE = previousRestore
})

describe('usage api', () => {
  it('aggregates usage by model', async () => {
    const { db } = createDatabase()
    for (const [model, tokens, cost] of [
      ['qwen', 100, 0.01],
      ['qwen', 50, 0.005],
      ['gpt', 30, 0.02],
    ] as const) {
      db.insert(usageRecords)
        .values({
          model,
          promptTokens: tokens,
          completionTokens: 0,
          totalTokens: tokens,
          usageSource: 'provider',
          latencyMs: 10,
          costUsd: cost,
        })
        .run()
    }
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/usage/summary' })
    expect(response.json()).toMatchObject({
      days: 7,
      totals: { calls: 3, total_tokens: 180, cost_usd: 0.035 },
      by_model: [
        { model: 'gpt', calls: 1, total_tokens: 30, cost_usd: 0.02 },
        { model: 'qwen', calls: 2, total_tokens: 150, cost_usd: 0.015 },
      ],
    })
    const qwen = response.json().by_model.find((item: any) => item.model === 'qwen')
    expect(qwen).toMatchObject({ total_tokens: 150, calls: 2 })
    await app.close()
  })
})

describe('context refs api', () => {
  it('returns stored content and 404s', async () => {
    const { db } = createDatabase()
    addSession(db)
    const dir = mkdtempSync(join(tmpdir(), 'ops-ref-'))
    dirs.push(dir)
    const storage = join(dir, 'ref.txt')
    writeFileSync(storage, '完整内容')
    db.insert(contextRefs)
      .values({
        id: 'ref-1',
        sessionId: 's-1',
        kind: 'tool_result',
        label: '结果',
        preview: '预览',
        sizeBytes: 4,
        storedBytes: 4,
        storagePath: storage,
      })
      .run()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/context-refs/ref-1' })
    expect(response.json()).toMatchObject({ id: 'ref-1', content: '完整内容' })
    const missing = await app.inject({ method: 'GET', url: '/api/context-refs/missing' })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})

describe('file checkpoints api', () => {
  it('lists checkpoints and returns a diff', async () => {
    const { db } = createDatabase()
    addSession(db)
    db.insert(fileCheckpoints)
      .values({
        id: 'cp-1',
        sessionId: 's-1',
        path: '/tmp/a.txt',
        operation: 'write',
        beforeExists: true,
        beforeContent: 'old',
        sizeBytes: 3,
        status: 'pending',
      })
      .run()
    const app = buildApp({ db, apiToken: null })
    const listed = await app.inject({
      method: 'GET',
      url: '/api/sessions/s-1/file-checkpoints',
    })
    expect(listed.json()).toHaveLength(1)
    const diff = await app.inject({ method: 'GET', url: '/api/file-checkpoints/cp-1/diff' })
    expect(diff.json()).toMatchObject({ id: 'cp-1', before_content: 'old', operation: 'write' })
    await app.close()
  })

  it('refuses restore unless explicitly enabled', async () => {
    const { db } = createDatabase()
    addSession(db)
    db.insert(fileCheckpoints)
      .values({
        id: 'cp-1',
        sessionId: 's-1',
        path: '/tmp/a.txt',
        operation: 'write',
        beforeExists: true,
        beforeContent: 'old',
        sizeBytes: 3,
        status: 'pending',
      })
      .run()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'POST',
      url: '/api/file-checkpoints/cp-1/restore',
    })
    expect(response.statusCode).toBe(409)
    await app.close()
  })

  it('restores a checkpoint when enabled', async () => {
    const { db } = createDatabase()
    addSession(db)
    const dir = mkdtempSync(join(tmpdir(), 'ops-checkpoint-'))
    dirs.push(dir)
    const target = join(dir, 'a.txt')
    writeFileSync(target, 'current')
    db.insert(fileCheckpoints)
      .values({
        id: 'cp-1',
        sessionId: 's-1',
        path: target,
        operation: 'write',
        beforeExists: true,
        beforeContent: 'old',
        sizeBytes: 3,
        status: 'pending',
      })
      .run()
    process.env.OPS_AGENT_ALLOW_CHECKPOINT_RESTORE = '1'
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'POST',
      url: '/api/file-checkpoints/cp-1/restore',
    })
    expect(response.json()).toMatchObject({ id: 'cp-1', restored: true })
    expect(readFileSync(target, 'utf8')).toBe('old')
    await app.close()
  })
})
