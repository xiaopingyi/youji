import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createCrudPilotServices } from '@ops-agent/core-app'
import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'
import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-crud-pilot-'))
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

async function rpc(app: any, method: string, payload: unknown) {
  return (
    await app.inject({ method: 'POST', url: '/api/rpc', payload: { method, payload } })
  ).json()
}

describe('crud factory pilot', () => {
  it('finding exceptions list matches REST', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({
      method: 'POST',
      url: '/api/ops/finding-exceptions',
      payload: {
        workspace_id: 'w1',
        server_id: 'web-1',
        rule_id: 'r1',
        fingerprint: 'fp',
        reason: '已知问题',
      },
    })
    const rest = (
      await app.inject({ method: 'GET', url: '/api/ops/finding-exceptions?workspace_id=w1' })
    ).json()
    const viaRpc = await rpc(app, 'ops.finding-exceptions.list', { workspace_id: 'w1' })
    expect(viaRpc).toEqual({ ok: true, result: rest })
    await app.close()
  })

  it('finding exception delete matches REST', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/ops/finding-exceptions',
        payload: {
          workspace_id: 'w1',
          server_id: 'web-1',
          rule_id: 'r1',
          fingerprint: 'fp',
          reason: '已知问题',
        },
      })
    ).json()
    const viaRpc = await rpc(app, 'ops.finding-exceptions.delete', { exception_id: created.id })
    expect(viaRpc).toEqual({ ok: true, result: { id: created.id, deleted: true } })
    const list = (
      await app.inject({ method: 'GET', url: '/api/ops/finding-exceptions?workspace_id=w1' })
    ).json()
    expect(list).toEqual([])
    await app.close()
  })

  it('connection groups list matches REST', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({
      method: 'POST',
      url: '/api/settings/servers',
      payload: { alias: 'web-1', name: 'Web', group_name: '生产' },
    })
    const rest = (
      await app.inject({ method: 'GET', url: '/api/settings/connection-groups' })
    ).json()
    const viaRpc = await rpc(app, 'settings.connection-groups.list', {})
    expect(viaRpc).toEqual({ ok: true, result: rest })
    await app.close()
  })

  it('factory alert escalations produce the same rows as handwritten service', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({
      method: 'POST',
      url: '/api/ops/alert-escalations',
      payload: { name: '15m', after_minutes: 15, channel_ids: ['c1'] },
    })
    const rest = (await app.inject({ method: 'GET', url: '/api/ops/alert-escalations' })).json()
    const pilot = createCrudPilotServices(db)
    const rows = await pilot['ops.alert-escalations'].list!({})
    expect(rows).toEqual(rest)
    await app.close()
  })
})
