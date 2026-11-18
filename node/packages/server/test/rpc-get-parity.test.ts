import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'
import { createRpcGateway } from '@ops-agent/rpc'
import { readFileSync } from 'node:fs'

import { buildApp } from '../src/app'
import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const manifest = JSON.parse(
  readFileSync(resolve(process.cwd(), '..', 'contracts', 'rpc-manifest.json'), 'utf8'),
)
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-get-parity-'))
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

interface ManifestEntry {
  rpc: string
  streaming: boolean
  http?: { method: string; path: string }
}

// 只测无路径参数、非流式、返回 JSON 的只读接口；导出类接口返回二进制/文本，单独覆盖。
const SKIP_PATHS = new Set([
  '/api/audit-logs/export',
  '/api/ops/alert-rules/export',
  '/api/ops/check-rules/export',
  '/api/workspaces/browse',
  // 必须带 workspace/server/path 参数（缺失时两端都 422），由各自专项用例覆盖。
  '/api/ops/backups',
  '/api/ops/backups/cleanup-plan',
  '/api/ops/finding-exceptions',
  // 需要 Agent 会话令牌，REST 同样拒绝匿名请求；令牌链路由 agent-protocol 测试覆盖。
  '/api/agent/me',
  // 必须带 q，下面用独立用例带查询参数对比。
  '/api/ops/wiki/search',
])

const cases = (manifest as { methods: ManifestEntry[] }).methods.filter(
  (entry) =>
    entry.http?.method === 'GET' &&
    !entry.streaming &&
    !entry.http.path.includes('{') &&
    !SKIP_PATHS.has(entry.http.path),
)

describe('全部无参数 GET：RPC 与 REST 同形', () => {
  it('ops.wiki.search 带查询参数时与 REST 一致', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const rest = await app.inject({ method: 'GET', url: '/api/ops/wiki/search?q=磁盘' })
    const result = await gateway.invoke('ops.wiki.search.list', { q: '磁盘' })
    expect(rest.statusCode).toBe(200)
    expect(JSON.parse(rest.body)).toEqual(result)
    await app.close()
  })

  it.each(cases.map((entry) => [entry.http!.path, entry.rpc]))(
    '%s 与 %s 返回一致',
    async (path, rpc) => {
      const { db } = createDatabase()
      const app = buildApp({ db, apiToken: null, logger: false })
      await app.ready()
      const gateway = createRpcGateway({ services: createRpcServices(db) })
      const rest = await app.inject({ method: 'GET', url: path })
      const result = await gateway.invoke(rpc, {})
      expect(rest.statusCode, `${path} REST 状态`).toBe(200)
      expect(JSON.parse(rest.body), `${path} <- ${rpc}`).toEqual(result)
      await app.close()
    },
  )
})
