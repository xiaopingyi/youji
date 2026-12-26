import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'

import { buildApp } from '../src/app'
import { decryptSecret } from '../src/secret-box'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-conn-'))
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

const server = {
  alias: 'web-1',
  name: 'Web 服务器',
  address: '10.0.0.1',
  ssh_user: 'ubuntu',
  ssh_port: 22,
  group_name: '生产',
}

describe('servers settings', () => {
  it('creates, lists, updates and deletes a server', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/servers',
      payload: server,
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({ alias: 'web-1', ssh_port: 22, has_password: false })

    const listed = await app.inject({ method: 'GET', url: '/api/settings/servers' })
    expect(listed.json()).toHaveLength(1)

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/settings/servers/${row.id}`,
      payload: { enabled: false },
    })
    expect(updated.json()).toMatchObject({ enabled: false })

    const deleted = await app.inject({ method: 'DELETE', url: `/api/settings/servers/${row.id}` })
    expect(deleted.json()).toEqual({ id: row.id, deleted: true })
    await app.close()
  })

  it('does not echo passwords and rejects duplicate aliases', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/servers',
      payload: { ...server, auth_method: 'password', password: 'secret' },
    })
    expect(created.json().has_password).toBe(true)
    expect(created.json().password_ciphertext).toBeUndefined()
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/settings/servers',
      payload: server,
    })
    expect(duplicate.statusCode).toBe(409)
    await app.close()
  })

  it('encrypts passwords on write and keeps the saved one when blank', async () => {
    const { db, sqlite } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/servers',
      payload: { ...server, auth_method: 'password', password: 'MyNasPass1' },
    })
    const id = created.json().id
    const stored = () =>
      (sqlite.prepare('select password_ciphertext from server_targets where id = ?').get(id) as {
        password_ciphertext: string | null
      }).password_ciphertext
    expect(stored()).not.toBe('MyNasPass1')
    expect(decryptSecret(stored() as string)).toBe('MyNasPass1')

    await app.inject({
      method: 'PUT',
      url: `/api/settings/servers/${id}`,
      payload: { enabled: false, password: null },
    })
    expect(decryptSecret(stored() as string)).toBe('MyNasPass1')

    await app.inject({
      method: 'PUT',
      url: `/api/settings/servers/${id}`,
      payload: { password: 'Rotated-Pass' },
    })
    expect(decryptSecret(stored() as string)).toBe('Rotated-Pass')
    await app.close()
  })

  it('ignores empty passwords when creating a server', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/servers',
      payload: { ...server, auth_method: 'password', password: null },
    })
    expect(created.json().has_password).toBe(false)
    await app.close()
  })

  it('validates and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const invalid = await app.inject({ method: 'POST', url: '/api/settings/servers', payload: {} })
    expect(invalid.statusCode).toBe(422)
    const missing = await app.inject({ method: 'DELETE', url: '/api/settings/servers/missing' })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})

describe('access nodes settings', () => {
  const node = {
    name: '跳板机',
    kind: 'jump',
    address: '10.0.0.2',
    ssh_user: 'ops',
    group_name: '生产',
  }

  it('creates, updates and deletes an access node', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/access-nodes',
      payload: node,
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({ name: '跳板机', kind: 'jump', ssh_port: 22 })

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/settings/access-nodes/${row.id}`,
      payload: { enabled: false },
    })
    expect(updated.json()).toMatchObject({ enabled: false })

    const listed = await app.inject({ method: 'GET', url: '/api/settings/access-nodes' })
    expect(listed.json()).toHaveLength(1)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/access-nodes/${row.id}`,
    })
    expect(deleted.json()).toEqual({ id: row.id, deleted: true })
    await app.close()
  })
})

describe('connection groups', () => {
  it('lists, renames and deletes groups', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({ method: 'POST', url: '/api/settings/servers', payload: server })
    const groups = await app.inject({ method: 'GET', url: '/api/settings/connection-groups' })
    expect(groups.json()).toEqual([
      { name: '生产', servers: 1, nodes: 0, links: 0, otp: 0, total: 1 },
    ])
    const renamed = await app.inject({
      method: 'POST',
      url: '/api/settings/connection-groups/rename',
      payload: { from: '生产', to: 'Prod' },
    })
    expect(renamed.json()).toEqual({ from: '生产', to: 'Prod' })
    const after = await app.inject({ method: 'GET', url: '/api/settings/connection-groups' })
    expect(after.json()).toEqual([
      { name: 'Prod', servers: 1, nodes: 0, links: 0, otp: 0, total: 1 },
    ])
    const deleted = await app.inject({
      method: 'POST',
      url: '/api/settings/connection-groups/delete',
      payload: { name: 'Prod' },
    })
    expect(deleted.json()).toEqual({ name: 'Prod', deleted: true })
    const empty = await app.inject({ method: 'GET', url: '/api/settings/connection-groups' })
    expect(empty.json()).toEqual([])
    await app.close()
  })
})
