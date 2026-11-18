import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createCustomTool,
  openDatabase,
  readSchemaFile,
  upsertSecret,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { createCustomToolTestService } from '@ops-agent/core-app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: Server[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-custom-tool-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

async function mockServer(handler: (url: string) => unknown): Promise<string> {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(handler(request.url ?? '')))
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server 启动失败')
  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  )
})

describe('custom tool test', () => {
  it('renders GET templates and returns the response body', async () => {
    const db = createDatabase()
    const base = await mockServer((url) => ({ url }))
    const tool = createCustomTool(db, {
      name: 'demo-tool',
      description: 'demo',
      method: 'GET',
      url: `${base}/items/{id}`,
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      allowedHosts: ['127.0.0.1'],
      readOnly: true,
    })
    upsertSecret(db, `secret://custom_tool/${tool.id}/headers`, JSON.stringify({ 'x-test': '1' }))
    const service = createCustomToolTestService(db, { decrypt: (value) => value })
    const result = (await service['settings.custom-tools'].test({
      tool_id: tool.id,
      arguments: { id: '42', page: 2 },
    })) as { ok: boolean; output?: string }
    expect(result.ok).toBe(true)
    expect(JSON.parse(result.output ?? '{}')).toEqual({ url: '/items/42?page=2' })
  })

  it('rejects hosts outside the allowlist and write tools', async () => {
    const db = createDatabase()
    const tool = createCustomTool(db, {
      name: 'blocked-tool',
      description: 'demo',
      method: 'GET',
      url: 'http://example.com/{id}',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      allowedHosts: ['api.example.com'],
      readOnly: true,
    })
    const service = createCustomToolTestService(db, { decrypt: (value) => value })
    const blocked = (await service['settings.custom-tools'].test({
      tool_id: tool.id,
      arguments: { id: '1' },
    })) as { ok: boolean; error?: string }
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('不在允许列表')

    const writer = createCustomTool(db, {
      name: 'writer-tool',
      description: 'demo',
      method: 'POST',
      url: 'http://example.com/hook',
      inputSchema: { type: 'object', properties: {} },
      allowedHosts: ['example.com'],
      readOnly: false,
    })
    const rejected = (await service['settings.custom-tools'].test({
      tool_id: writer.id,
      arguments: {},
    })) as { ok: boolean; error?: string }
    expect(rejected.ok).toBe(false)
    expect(rejected.error).toContain('只读 GET')
  })
})
