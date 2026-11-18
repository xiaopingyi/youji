import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import manifest from '../../../../contracts/rpc-manifest.json'
import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'
import { createRpcGateway } from '@ops-agent/rpc'
import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-availability-'))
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

describe('rpc availability', () => {
  it('registers every manifest method', () => {
    const { db } = createDatabase()
    const services = createRpcServices(db)
    const unavailable = manifest.methods.filter(
      (entry) =>
        !entry.streaming && typeof services[entry.service]?.[entry.operation] !== 'function',
    )
    console.log(JSON.stringify({ total: manifest.methods.length, unavailable: unavailable.length }))
    expect(unavailable.map((entry) => entry.rpc)).toEqual([])
  })

  it('never answers a migrated method with the migration-missing error', async () => {
    const { db } = createDatabase()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    // 只冒烟不依赖真实外部系统的域；SSH/MCP/模型厂商/文件系统浏览等
    // 需要真实外部会话，注册完整性已由上一个用例覆盖，这里不触发。
    const prefixes = [
      'sessions',
      'runs',
      'approvals',
      'knowledge',
      'ops.wiki',
      'ops.check-rules',
      'ops.alert-rules',
      'ops.findings',
      'ops.finding',
      'attachments',
      'agent.',
      'config-plans',
      'tools.catalog',
      'needs-me',
      'ops.runs.artifacts',
      'ops.projects.capacity',
      'ops.projects.data-source-metrics',
      'workspaces.reorder',
    ]
    const missing: string[] = []
    for (const entry of manifest.methods) {
      if (entry.streaming) continue
      if (!prefixes.some((prefix) => entry.rpc.startsWith(prefix))) continue
      try {
        await gateway.invoke(entry.rpc, {})
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('尚未迁移到 Application Service')) missing.push(entry.rpc)
      }
    }
    expect(missing).toEqual([])
  })
})
