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
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-tooling-'))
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

const custom = {
  name: 'weather',
  description: '查询天气',
  method: 'GET',
  url: 'https://api.example/weather',
  allowed_hosts: ['api.example'],
  read_only: true,
}

describe('custom tools settings', () => {
  it('creates, lists, updates and deletes a custom tool', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/custom-tools',
      payload: custom,
    })
    expect(created.statusCode).toBe(201)
    const tool = created.json()
    expect(tool).toMatchObject({ name: 'weather', method: 'GET', read_only: true })

    const listed = await app.inject({ method: 'GET', url: '/api/settings/custom-tools' })
    expect(listed.json()).toHaveLength(1)

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/settings/custom-tools/${tool.id}`,
      payload: { enabled: false },
    })
    expect(updated.json()).toMatchObject({ enabled: false })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/custom-tools/${tool.id}`,
    })
    expect(deleted.json()).toEqual({ id: tool.id, deleted: true })
    await app.close()
  })

  it('rejects duplicate names and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({ method: 'POST', url: '/api/settings/custom-tools', payload: custom })
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/settings/custom-tools',
      payload: custom,
    })
    expect(duplicate.statusCode).toBe(409)
    const missing = await app.inject({
      method: 'DELETE',
      url: '/api/settings/custom-tools/missing',
    })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})

describe('mcp servers settings', () => {
  const server = {
    name: 'filesystem',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
    allowed_tools: ['read_file'],
  }

  it('creates, lists, updates and deletes an MCP server', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/mcp-servers',
      payload: server,
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({ name: 'filesystem', command: 'npx', enabled: true })

    const listed = await app.inject({ method: 'GET', url: '/api/settings/mcp-servers' })
    expect(listed.json()).toHaveLength(1)

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/settings/mcp-servers/${row.id}`,
      payload: { enabled: false, timeout_seconds: 30 },
    })
    expect(updated.json()).toMatchObject({ enabled: false, timeout_seconds: 30 })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/mcp-servers/${row.id}`,
    })
    expect(deleted.json()).toEqual({ id: row.id, deleted: true })
    await app.close()
  })

  it('validates names and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/settings/mcp-servers',
      payload: {},
    })
    expect(invalid.statusCode).toBe(422)
    const missing = await app.inject({
      method: 'DELETE',
      url: '/api/settings/mcp-servers/missing',
    })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})
