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
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-links-'))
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

async function target(app: any): Promise<any> {
  return (
    await app.inject({
      method: 'POST',
      url: '/api/settings/servers',
      payload: { alias: 'web-1', name: 'Web' },
    })
  ).json()
}

describe('connection links settings', () => {
  it('creates, lists, reads, updates and deletes a link', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const server = await target(app)
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/connections',
      payload: {
        name: '默认链路',
        target_id: server.id,
        node_ids: [],
        resource_pattern: 'hw-*',
      },
    })
    expect(created.statusCode).toBe(201)
    const link = created.json()
    expect(link).toMatchObject({ name: '默认链路', target_id: server.id, enabled: true })

    const listed = await app.inject({ method: 'GET', url: '/api/settings/connections' })
    expect(listed.json()).toHaveLength(1)
    const detail = await app.inject({ method: 'GET', url: `/api/settings/connections/${link.id}` })
    expect(detail.json()).toMatchObject({ id: link.id })

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/settings/connections/${link.id}`,
      payload: { enabled: false },
    })
    expect(updated.json()).toMatchObject({ enabled: false })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/connections/${link.id}`,
    })
    expect(deleted.json()).toEqual({ id: link.id, deleted: true })
    await app.close()
  })

  it('rejects duplicate names and missing targets', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const server = await target(app)
    const payload = { name: '链路', target_id: server.id }
    await app.inject({ method: 'POST', url: '/api/settings/connections', payload })
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/settings/connections',
      payload,
    })
    expect(duplicate.statusCode).toBe(409)
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/settings/connections',
      payload: { name: 'x' },
    })
    expect(invalid.statusCode).toBe(422)
    await app.close()
  })
})

describe('interaction profiles settings', () => {
  it('creates, lists, updates and deletes a profile', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/interaction-profiles',
      payload: { name: '残联网关', steps: '1\\n2\\n3', timeout_seconds: 90 },
    })
    expect(created.statusCode).toBe(201)
    const profile = created.json()
    expect(profile).toMatchObject({ name: '残联网关', timeout_seconds: 90 })

    const listed = await app.inject({ method: 'GET', url: '/api/settings/interaction-profiles' })
    expect(listed.json()).toHaveLength(1)

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/settings/interaction-profiles/${profile.id}`,
      payload: { enabled: false },
    })
    expect(updated.json()).toMatchObject({ enabled: false })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/interaction-profiles/${profile.id}`,
    })
    expect(deleted.json()).toEqual({ id: profile.id, deleted: true })
    await app.close()
  })

  it('404s for missing profiles', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'GET',
      url: '/api/settings/interaction-profiles/missing',
    })
    expect(response.statusCode).toBe(404)
    await app.close()
  })
})
