import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createAccessNode,
  createConnectionLink,
  createInteractionProfile,
  createServerTarget,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-read-rpc-'))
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

async function getList(app: any, url: string): Promise<any[]> {
  const response = await app.inject({ method: 'GET', url })
  expect(response.statusCode).toBe(200)
  return response.json()
}

describe('settings read routes via SettingsService', () => {
  it('returns an empty servers list', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    expect(await getList(app, '/api/settings/servers')).toEqual([])
    await app.close()
  })

  it('lists servers with repository row fields', async () => {
    const { db } = createDatabase()
    createServerTarget(db, {
      alias: 'web-1',
      name: 'Web 服务器',
      address: '10.0.0.1',
      sshUser: 'ubuntu',
      sshPort: 22,
      groupName: '生产',
    })
    const app = buildApp({ db, apiToken: null })
    const rows = await getList(app, '/api/settings/servers')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      alias: 'web-1',
      name: 'Web 服务器',
      address: '10.0.0.1',
      ssh_user: 'ubuntu',
      ssh_port: 22,
      group_name: '生产',
      has_password: false,
    })
    expect(rows[0].id).toBeTruthy()
    await app.close()
  })

  it('returns an empty access nodes list', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    expect(await getList(app, '/api/settings/access-nodes')).toEqual([])
    await app.close()
  })

  it('lists access nodes with repository row fields', async () => {
    const { db } = createDatabase()
    createAccessNode(db, { name: '跳板机', kind: 'jump', address: '10.0.0.2', sshUser: 'ops' })
    const app = buildApp({ db, apiToken: null })
    const rows = await getList(app, '/api/settings/access-nodes')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      name: '跳板机',
      kind: 'jump',
      address: '10.0.0.2',
      ssh_user: 'ops',
      ssh_port: 22,
    })
    await app.close()
  })

  it('returns an empty connections list', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    expect(await getList(app, '/api/settings/connections')).toEqual([])
    await app.close()
  })

  it('lists connection links with repository row fields', async () => {
    const { db } = createDatabase()
    const target = createServerTarget(db, { alias: 'web-1', name: 'Web' })
    createConnectionLink(db, {
      name: '默认链路',
      targetId: target.id,
      nodeIds: [],
      resourcePattern: 'hw-*',
    })
    const app = buildApp({ db, apiToken: null })
    const rows = await getList(app, '/api/settings/connections')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      name: '默认链路',
      target_id: target.id,
      resource_pattern: 'hw-*',
      enabled: true,
    })
    await app.close()
  })

  it('returns an empty interaction profiles list', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    expect(await getList(app, '/api/settings/interaction-profiles')).toEqual([])
    await app.close()
  })

  it('lists interaction profiles with repository row fields', async () => {
    const { db } = createDatabase()
    createInteractionProfile(db, { name: '残联网关', steps: '1\n2\n3', timeoutSeconds: 90 })
    const app = buildApp({ db, apiToken: null })
    const rows = await getList(app, '/api/settings/interaction-profiles')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: '残联网关', timeout_seconds: 90, enabled: true })
    await app.close()
  })
})
