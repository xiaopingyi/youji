import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  alertInstances,
  applySchema,
  createAlertRule,
  createServerTarget,
  createSource,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { createMonitoringSyncService } from '@ops-agent/core-app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: Server[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-monitoring-sync-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

async function prometheusMock(values: { current: number[] }): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        status: 'success',
        data: {
          result: values.current.map((value) => ({
            metric: { instance: '10.0.0.5:9100' },
            value: [1700000000, String(value)],
          })),
        },
      }),
    )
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

async function zabbixMock(): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: [
          { key_: 'system.cpu.load[percpu,avg1]', lastvalue: '0.42', hosts: [{ host: 'web1' }] },
          { key_: 'vfs.fs.size[/,pused]', lastvalue: '55', hosts: [{ host: 'web1' }] },
        ],
      }),
    )
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server 启动失败')
  return `http://127.0.0.1:${address.port}`
}

describe('monitoring sync', () => {
  it('stores samples and transitions alerts on consecutive breaches and recovery', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '监控同步', folders: [] })
    const target = createServerTarget(db, {
      alias: 'web1',
      name: 'web1',
      address: '10.0.0.5',
    })
    const values = { current: [60, 61, 62] }
    const baseUrl = await prometheusMock(values)
    const source = createSource(db, {
      name: 'Prom',
      kind: 'prometheus',
      baseUrl,
      workspaceId: workspace.id,
      queries: { 'cpu.percent': 'up' } as unknown as unknown[],
    })
    createAlertRule(db, {
      workspaceId: workspace.id,
      name: 'CPU 高',
      metric: 'cpu.percent',
      comparator: '>',
      threshold: 50,
      recoveryThreshold: 40,
      consecutive: 3,
      severity: 'warning',
    })
    const service = createMonitoringSyncService(db, { decrypt: (value) => value })

    const first = (await service['ops.monitor-sources.sync'].create({ source_id: source.id })) as {
      sample_count: number
      transitions: number
      notifications: number
      servers: string[]
      errors: unknown[]
    }
    expect(first.errors).toEqual([])
    expect(first.sample_count).toBe(3)
    expect(first.transitions).toBe(1)
    expect(first.notifications).toBe(0)
    expect(first.servers).toEqual([target.id])
    expect(db.select().from(alertInstances).all()[0]?.conditionState).toBe('firing')

    const second = (await service['ops.monitor-sources.sync'].create({ source_id: source.id })) as {
      transitions: number
    }
    expect(second.transitions).toBe(0)

    values.current = [20, 21, 19]
    const third = (await service['ops.monitor-sources.sync'].create({ source_id: source.id })) as {
      transitions: number
    }
    expect(third.transitions).toBe(1)
    expect(db.select().from(alertInstances).all()[0]?.conditionState).toBe('recovered')
  })

  it('syncs Zabbix items and maps hosts to servers', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: 'Zabbix 同步', folders: [] })
    const target = createServerTarget(db, { alias: 'web1', name: 'web1', address: '10.0.0.5' })
    const baseUrl = await zabbixMock()
    const source = createSource(db, {
      name: 'Zabbix',
      kind: 'zabbix',
      baseUrl,
      workspaceId: workspace.id,
      queries: { 'load.1': 'system.cpu.load[percpu,avg1]' } as unknown as unknown[],
    })
    const service = createMonitoringSyncService(db, { decrypt: (value) => value })
    const result = (await service['ops.monitor-sources.sync'].create({ source_id: source.id })) as {
      sample_count: number
      servers: string[]
      errors: unknown[]
    }
    expect(result.errors).toEqual([])
    expect(result.sample_count).toBe(2)
    expect(result.servers).toEqual([target.id])
  })
})
