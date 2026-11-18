import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createSource,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { createMonitoringConnectivityService } from '@ops-agent/core-app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: Server[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-monitoring-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

async function mockServer(handler: (url: string, body: unknown) => unknown): Promise<string> {
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) : null
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(handler(request.url ?? '', body)))
    })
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

describe('monitoring connectivity', () => {
  it('tests Prometheus queries and returns samples', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '监控', folders: [] })
    const base = await mockServer((url) => {
      expect(url).toContain('/api/v1/query')
      return {
        status: 'success',
        data: {
          result: [
            { metric: { instance: '10.0.0.5:9100' }, value: [1700000000, '41.5'] },
            { metric: { instance: '10.0.0.6:9100' }, value: [1700000000, '52.0'] },
          ],
        },
      }
    })
    const source = createSource(db, {
      name: 'Prom',
      kind: 'prometheus',
      baseUrl: base,
      workspaceId: workspace.id,
      queries: { 'cpu.percent': 'up' } as unknown as unknown[],
    })
    const service = createMonitoringConnectivityService(db, { decrypt: (value) => value })
    const result = (await service['ops.monitor-sources'].test({ source_id: source.id })) as {
      ok: boolean
      checks: Array<{ metric: string; ok: boolean; series: number }>
    }
    expect(result.ok).toBe(true)
    expect(result.checks[0]).toMatchObject({ metric: 'cpu.percent', ok: true, series: 2 })
  })

  it('reports Zabbix API errors per metric', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '监控', folders: [] })
    const base = await mockServer(() => ({
      jsonrpc: '2.0',
      id: 1,
      error: { message: 'Auth', data: 'token 无效' },
    }))
    const source = createSource(db, {
      name: 'Zabbix',
      kind: 'zabbix',
      baseUrl: base,
      workspaceId: workspace.id,
      queries: { 'cpu.percent': 'system.cpu.util' } as unknown as unknown[],
    })
    const service = createMonitoringConnectivityService(db, { decrypt: (value) => value })
    const result = (await service['ops.monitor-sources'].test({ source_id: source.id })) as {
      ok: boolean
      checks: Array<{ ok: boolean; error?: string }>
    }
    expect(result.ok).toBe(false)
    expect(result.checks[0]?.error).toContain('token 无效')
  })
})
