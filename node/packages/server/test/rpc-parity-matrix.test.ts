import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import manifest from '../../../../contracts/rpc-manifest.json'
import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'
import { createRpcGateway } from '@ops-agent/rpc'

import { buildApp } from '../src/app'
import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-parity-matrix-'))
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

const VOLATILE_KEYS = new Set(['id', 'created_at', 'updated_at', 'generated_at', 'last_checked_at'])

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !VOLATILE_KEYS.has(key))
        .map(([key, item]) => [key, normalize(item)]),
    )
  }
  return value
}

interface Entry {
  rpc: string
  streaming: boolean
  binary?: boolean
  http: { method: string; path: string }
}

/**
 * 已记录且可解释的差异：
 * - agent.me：REST 由 HTTP 鉴权层返回 401，RPC 由服务层返回，body 形状不同；
 * - workspaces.browse：RPC 版本有根目录 jail 且返回隐藏目录/快捷入口，比 REST 更严格；
 * - ops.wiki.search：缺 q 时两端都 422，但错误体是协议约定的不同形状。
 */
const KNOWN_DIFFERENCES = new Set([
  'agent.me.list',
  'workspaces.browse.list',
  'ops.wiki.search.list',
  // 缺少必填 workspace/server/path 时两端都 422，错误体形状不同，由专项用例覆盖。
  'ops.backups.list',
  'ops.backups.cleanup-plan.list',
  'ops.finding-exceptions.list',
])

describe('rpc / fastify parity matrix', () => {
  it('matches REST for every parameterless GET route', async () => {
    const entries = (manifest as { methods: Entry[] }).methods.filter(
      (entry) =>
        entry.http.method === 'GET' &&
        !entry.streaming &&
        !entry.binary &&
        !entry.http.path.includes('{') &&
        !KNOWN_DIFFERENCES.has(entry.rpc),
    )
    const mismatches: string[] = []
    for (const entry of entries) {
      const { db } = createDatabase()
      const app = buildApp({ db, apiToken: null, logger: false })
      await app.ready()
      const gateway = createRpcGateway({ services: createRpcServices(db) })
      const rest = await app.inject({ method: 'GET', url: entry.http.path })
      let rpcBody: unknown
      let rpcStatus = 200
      try {
        rpcBody = await gateway.invoke(entry.rpc, {})
      } catch (error) {
        rpcStatus = 500
        rpcBody = { error: error instanceof Error ? error.message : String(error) }
      }
      const restBody =
        rest.headers['content-type']?.includes('application/json') === true
          ? (rest.json() as unknown)
          : rest.body
      if (rest.statusCode !== rpcStatus) {
        mismatches.push(`${entry.rpc}: status ${rest.statusCode} vs ${rpcStatus}`)
      } else if (JSON.stringify(normalize(restBody)) !== JSON.stringify(normalize(rpcBody))) {
        mismatches.push(
          `${entry.rpc}: body ${JSON.stringify(normalize(restBody)).slice(0, 120)} vs ${JSON.stringify(
            normalize(rpcBody),
          ).slice(0, 120)}`,
        )
      }
      await app.close()
    }
    expect(mismatches).toEqual([])
  }, 120_000)
})
