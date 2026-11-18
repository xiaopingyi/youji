import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { createRpcGateway } from '@ops-agent/rpc'

import { buildApp } from '../src/app'
import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-parity-'))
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

const cases: Array<[string, string]> = [
  ['/api/sessions', 'sessions.list'],
  ['/api/settings/model-providers', 'settings.model-providers.list'],
  ['/api/ops/check-rules', 'ops.check-rules.list'],
  ['/api/knowledge/documents', 'knowledge.documents.list'],
]

describe('rpc / fastify parity', () => {
  it('returns the same body for read endpoints', async () => {
    for (const [path, method] of cases) {
      const { db } = createDatabase()
      const app = buildApp({ db, apiToken: null, logger: false })
      await app.ready()
      const gateway = createRpcGateway({ services: createRpcServices(db) })
      const rest = await app.inject({ method: 'GET', url: path })
      const rpc = await gateway.invoke(method, {})
      expect(rest.statusCode, path).toBe(200)
      expect(JSON.parse(rest.body), path).toEqual(rpc)
      await app.close()
    }
  })

  it('returns mcp servers with the same snake_case fields as REST', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/mcp-servers',
      payload: { name: 'parity-mcp', command: 'npx', allowed_tools: ['list'] },
    })
    expect(created.statusCode).toBe(201)
    const rest = await app.inject({ method: 'GET', url: '/api/settings/mcp-servers' })
    const rpc = await gateway.invoke('settings.mcp-servers.list', {})
    expect(rest.statusCode).toBe(200)
    expect(JSON.parse(rest.body)).toEqual(rpc)
    await app.close()
  })
})

/** RPC 结果既可能是裸对象，也可能被 `{ ok, result }` 包一层。 */
function unwrap(value: unknown): Record<string, unknown> {
  const obj = value as Record<string, unknown> | null
  if (obj && typeof obj === 'object' && 'ok' in obj && 'result' in obj) {
    return obj.result as Record<string, unknown>
  }
  return (obj ?? {}) as Record<string, unknown>
}

/** 比较前剔除服务端生成的标识与时间戳，只比业务字段。 */
const VOLATILE = ['id', 'created_at', 'updated_at', 'archived_at']

interface WriteCase {
  path: string
  method: string
  payload: Record<string, unknown>
  /** 已知差异字段（见用例内断言），先剔除再比较其余业务字段。 */
  knownDiff?: string[]
}

const writeCases: WriteCase[] = [
  { path: '/api/sessions', method: 'sessions.create', payload: { title: 'parity 会话' } },
  {
    path: '/api/knowledge/documents',
    method: 'knowledge.documents.create',
    payload: { title: 'parity 文档', content: '第一段内容。' },
    // REST 路由会切分并写入 document_chunks 后回读；RPC 只建文档行，chunk_count 恒为 0。
    knownDiff: ['chunk_count'],
  },
  {
    path: '/api/ops/check-rules',
    method: 'ops.check-rules.create',
    payload: {
      name: 'parity 规则',
      category: 'security_baseline',
      severity: 'warning',
      check_type: 'ssh_option',
    },
  },
]

describe('rpc / fastify parity on write paths', () => {
  it('creates the same resource through REST and RPC', async () => {
    for (const { path, method, payload, knownDiff = [] } of writeCases) {
      const { db } = createDatabase()
      const app = buildApp({ db, apiToken: null, logger: false })
      await app.ready()
      const gateway = createRpcGateway({ services: createRpcServices(db) })
      const rest = await app.inject({ method: 'POST', url: path, payload })
      const restBody = JSON.parse(rest.body) as Record<string, unknown>
      const rpcBody = unwrap(await gateway.invoke(method, payload))

      expect(rest.statusCode, path).toBe(201)
      expect(typeof restBody.id, path).toBe('string')
      expect(typeof rpcBody.id, path).toBe('string')
      const skip = new Set([...VOLATILE, ...knownDiff])
      const pick = (body: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(body).filter(([key]) => !skip.has(key)))
      expect(pick(restBody), path).toEqual(pick(rpcBody))
      await app.close()
    }
  })

  it('returns the same knowledge document after create', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const payload = writeCases[1]!.payload
    const rest = await app.inject({ method: 'POST', url: '/api/knowledge/documents', payload })
    const restBody = JSON.parse(rest.body) as Record<string, unknown>
    const rpcBody = unwrap(await gateway.invoke('knowledge.documents.create', payload))

    expect(restBody.chunk_count).toBe(1)
    expect(rpcBody.chunk_count).toBe(1)
    const strip = (body: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(body).filter(([key]) => !['id', 'created_at', 'updated_at'].includes(key)),
      )
    expect(strip(rpcBody)).toEqual(strip(restBody))
    await app.close()
  })

  it('maps snake_case body fields the same way as REST on create', async () => {
    const { db } = createDatabase()
    const workspace = createWorkspace(db, { name: 'parity 空间', folders: [] })
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const payload = {
      name: 'parity 规则',
      workspace_id: workspace.id,
      category: 'security_baseline',
      severity: 'warning',
      check_type: 'ssh_option',
    }
    const rest = await app.inject({ method: 'POST', url: '/api/ops/check-rules', payload })
    const restBody = JSON.parse(rest.body) as Record<string, unknown>
    const rpcBody = unwrap(await gateway.invoke('ops.check-rules.create', payload))

    expect(rpcBody.workspace_id).toBe(restBody.workspace_id)
    expect(rpcBody.check_type).toBe(restBody.check_type)
    expect(rpcBody.workspace_id).toBe(workspace.id)
    expect(rpcBody.check_type).toBe('ssh_option')
    const strip = (body: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(body).filter(([key]) => !['id', 'created_at', 'updated_at'].includes(key)),
      )
    expect(strip(rpcBody)).toEqual(strip(restBody))
    await app.close()
  })
})
