import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-changes-api-'))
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

const payload = {
  workspace_id: 'w1',
  title: '升级 nginx',
  steps: [
    { tool_name: 'run_command', summary: '备份配置', host: 'web-1' },
    { tool_name: 'restart_service', summary: '重启 nginx', host: 'web-1' },
  ],
}

describe('ops changes api', () => {
  it('creates a change with ordered steps', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'POST', url: '/api/ops/changes', payload })
    expect(response.statusCode).toBe(201)
    const change = response.json()
    expect(change).toMatchObject({ title: '升级 nginx', status: 'draft', riskLevel: 'medium' })
    expect(change.steps.map((step: any) => step.sequence)).toEqual([1, 2])
    await app.close()
  })

  it('lists and filters changes', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({ method: 'POST', url: '/api/ops/changes', payload })
    await app.inject({
      method: 'POST',
      url: '/api/ops/changes',
      payload: { ...payload, title: '另一变更', workspace_id: 'w2' },
    })
    const all = await app.inject({ method: 'GET', url: '/api/ops/changes' })
    expect(all.json()).toHaveLength(2)
    const filtered = await app.inject({ method: 'GET', url: '/api/ops/changes?workspace_id=w1' })
    expect(filtered.json()).toHaveLength(1)
    await app.close()
  })

  it('reads, patches and deletes a change', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const change = (await app.inject({ method: 'POST', url: '/api/ops/changes', payload })).json()

    const detail = await app.inject({ method: 'GET', url: `/api/ops/changes/${change.id}` })
    expect(detail.json()).toMatchObject({ id: change.id })

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/ops/changes/${change.id}`,
      payload: { title: '改名', risk_level: 'high' },
    })
    expect(patched.json()).toMatchObject({ title: '改名', riskLevel: 'high' })

    const deleted = await app.inject({ method: 'DELETE', url: `/api/ops/changes/${change.id}` })
    expect(deleted.json()).toEqual({ id: change.id, deleted: true })

    const missing = await app.inject({ method: 'GET', url: `/api/ops/changes/${change.id}` })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })

  it('adds a step', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const change = (await app.inject({ method: 'POST', url: '/api/ops/changes', payload })).json()
    const step = await app.inject({
      method: 'POST',
      url: `/api/ops/changes/${change.id}/steps`,
      payload: { tool_name: 'run_diagnostic', summary: '验证', host: 'web-1' },
    })
    expect(step.statusCode).toBe(201)
    expect(step.json()).toMatchObject({ sequence: 3, status: 'pending' })
    await app.close()
  })

  it('runs the draft -> submitted -> executed lifecycle via remote executor', async () => {
    const { db } = createDatabase()
    const executedTools: string[] = []
    const app = buildApp({
      db,
      apiToken: null,
      remoteExecutor: {
        backupFor: async () => ({}) as never,
        resolveServer: () => null,
        exec: async () => ({ stdout: '', stderr: '', code: 0 }),
        run: async (tool) => {
          executedTools.push(tool)
          return { ok: true, content: 'ok' }
        },
        close: async () => {},
      },
    })
    const change = (await app.inject({ method: 'POST', url: '/api/ops/changes', payload })).json()
    const submitted = await app.inject({
      method: 'POST',
      url: `/api/ops/changes/${change.id}/submit`,
    })
    expect(submitted.json().status).toBe('submitted')
    const executed = await app.inject({
      method: 'POST',
      url: `/api/ops/changes/${change.id}/execute`,
    })
    expect(executed.json().status).toBe('succeeded')
    expect(executed.json().startedAt).toBeTruthy()
    expect(executedTools).toEqual(['run_command', 'restart_service'])
    await app.close()
  })

  it('cancels a change', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const change = (await app.inject({ method: 'POST', url: '/api/ops/changes', payload })).json()
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/ops/changes/${change.id}/cancel`,
    })
    expect(cancelled.json()).toMatchObject({ status: 'cancelled' })
    await app.close()
  })

  it('rejects an invalid transition with 409', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const change = (await app.inject({ method: 'POST', url: '/api/ops/changes', payload })).json()
    const response = await app.inject({
      method: 'POST',
      url: `/api/ops/changes/${change.id}/execute`,
    })
    expect(response.statusCode).toBe(409)
    await app.close()
  })

  it('supports rollback transitions', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const change = (await app.inject({ method: 'POST', url: '/api/ops/changes', payload })).json()
    // 直接构造已执行状态
    const { updateChange } = await import('@ops-agent/core-db')
    updateChange(db, change.id, { status: 'executed' })
    const rolling = await app.inject({
      method: 'POST',
      url: `/api/ops/changes/${change.id}/rollback`,
    })
    expect(rolling.json().status).toBe('rolling_back')
    const rolled = await app.inject({
      method: 'POST',
      url: `/api/ops/changes/${change.id}/rollback/execute`,
    })
    expect(rolled.json().status).toBe('rolled_back')
    await app.close()
  })

  it('creates a batch of changes', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'POST',
      url: '/api/ops/changes/batch',
      payload: { items: [payload, { ...payload, title: '第二项' }] },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toHaveLength(2)
    await app.close()
  })

  it('validates required fields', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'POST', url: '/api/ops/changes', payload: {} })
    expect(response.statusCode).toBe(422)
    expect(response.json()).toEqual({ detail: 'workspace_id 不能为空' })
    await app.close()
  })
})
